/**
 * 远端服务器资源采样，供底部状态栏展示当前标签所连主机的 CPU / 内存 / 磁盘 / 负载。
 *
 * 一次 exec 取回 /proc/stat、/proc/meminfo、df、/proc/loadavg 的原始文本，再解析成
 * {@link RemoteStatsVO}。采样全程走独立的 exec 通道，既不复用终端 shell，也不在远端留下任何文件。
 * 解析拆成纯函数 {@link parseRemoteStats}：远端环境差异大（macOS 没有 /proc、容器里没有 df），
 * 只有能注入文本单测，这些缺失分支才验证得到。
 */
import type { RemoteStatsVO } from '@shared/types'
import type { SshSessionManager } from './ssh'

/** 采样命令的超时毫秒数：状态栏按轮询刷新，命令卡住必须尽早放弃，否则请求会越积越多 */
export const STATS_TIMEOUT_MS = 4000

/** 单次采样命令：两条 cpu 行之间隔 0.3 秒才能算出使用率；每段都带 2>/dev/null，缺文件只影响对应字段 */
export const STATS_COMMAND =
  'cat /proc/stat 2>/dev/null | head -1; ' +
  'sleep 0.3; ' +
  'cat /proc/stat 2>/dev/null | head -1; ' +
  "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo 2>/dev/null; " +
  'df -kP / 2>/dev/null | tail -1; ' +
  'cat /proc/loadavg 2>/dev/null'

/** 拿不到 /proc/stat 时的统一原因（macOS / BSD 等非 Linux 主机，或受限环境） */
const NON_LINUX_REASON = '当前仅支持 Linux 主机'

/** 解析整体失败时的兜底原因 */
const PARSE_FAILED_REASON = '远端资源数据解析失败'

/** 四舍五入到 1 位小数，避免把 23.076923076923077 这样的原始值直接丢给界面 */
function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/**
 * 由两次 /proc/stat 的 cpu 行差值算 CPU 使用率。
 * 只认「cpu 开头且后接空白」的聚合行，cpu0 这类分核行不会命中。
 * 空闲时间取 idle + iowait 两列之和（列序为 user nice system idle iowait irq softirq steal），
 * 与 top 的口径对齐：等待磁盘 IO 的时间同样不算 CPU 忙，否则 IO 重的机器会出现
 * 「状态栏 CPU 很低、top 上很高」的割裂。
 * @param lines 采样输出的全部行
 * @returns 使用率百分比，两次采样之间没有时钟推进或列数不足时返回 null
 */
function parseCpuPercent(lines: string[]): number | null {
  const samples = lines.filter((line) => /^cpu\s/.test(line)).slice(0, 2)
  if (samples.length < 2) return null
  const first = samples[0].trim().split(/\s+/).slice(1).map(Number)
  const second = samples[1].trim().split(/\s+/).slice(1).map(Number)
  // 少于 5 列就拿不到 idle 与 iowait（user nice system idle iowait ...），差值无从谈起
  if (first.length < 5 || second.length < 5) return null
  const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0)
  /** 空闲时间 = idle + iowait，第 4 列是 idle、第 5 列是 iowait */
  const idleOf = (values: number[]): number => values[3] + values[4]
  const totalDelta = sum(second) - sum(first)
  const idleDelta = idleOf(second) - idleOf(first)
  // 计数器回绕、两次采样取到同一行时差值非正，算出来的比例没有意义，宁可置 null
  if (!(totalDelta > 0) || idleDelta < 0) return null
  // 夹到 0-100：steal 等字段的异常波动会让原始比例越界，界面不应显示 -3% 或 120%
  return round1(Math.min(100, Math.max(0, 100 * (1 - idleDelta / totalDelta))))
}

/**
 * 解析 /proc/meminfo 的 MemTotal 与 MemAvailable（单位 kB），换算成字节。
 * 只有 MemTotal 时总量可用而已用量未知，此时 used 置 null，不拿总量当已用去误导用户。
 * @param lines 采样输出的全部行
 * @returns 已用与总内存字节数，取不到为 null
 */
function parseMemory(lines: string[]): Pick<RemoteStatsVO, 'memoryUsed' | 'memoryTotal'> {
  const readKb = (key: string): number | null => {
    const line = lines.find((item) => item.startsWith(`${key}:`))
    if (!line) return null
    const value = Number(
      line
        .slice(key.length + 1)
        .trim()
        .split(/\s+/)[0]
    )
    return Number.isFinite(value) ? value * 1024 : null
  }
  const memoryTotal = readKb('MemTotal')
  const available = readKb('MemAvailable')
  return {
    memoryTotal,
    memoryUsed: memoryTotal !== null && available !== null ? memoryTotal - available : null
  }
}

/**
 * 解析 `df -kP /` 数据行的第 2、3 列（1K 块）并换算成字节。
 * 文件系统名带空格时 df 会折行，因此按「后两列是纯数字」识别，而不是死认某一行。
 * @param lines 采样输出的全部行
 * @returns 根分区已用与总容量字节数，取不到为 null
 */
function parseDisk(lines: string[]): Pick<RemoteStatsVO, 'diskUsed' | 'diskTotal'> {
  for (const line of lines) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 3) continue
    // 排除 cpu 行与 meminfo 的「键: 值」行：它们的数字列与 df 长得一样，不排除会把 CPU 时间当成磁盘容量
    if (/^cpu\d*$/.test(fields[0]) || fields[0].endsWith(':')) continue
    if (/^\d+$/.test(fields[1]) && /^\d+$/.test(fields[2])) {
      return { diskTotal: Number(fields[1]) * 1024, diskUsed: Number(fields[2]) * 1024 }
    }
  }
  return { diskUsed: null, diskTotal: null }
}

/**
 * 解析 /proc/loadavg 的前三列（1 / 5 / 15 分钟平均负载）。
 * 只认前三列都是数字的行，避免把别的输出误当负载。
 * @param lines 采样输出的全部行
 * @returns 平均负载数组，取不到时为空数组
 */
function parseLoadAverage(lines: string[]): number[] {
  for (const line of lines) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 3) continue
    const values = fields.slice(0, 3).map(Number)
    if (values.every((value) => Number.isFinite(value))) return values
  }
  return []
}

/**
 * 把一次采样的原始输出解析成状态栏入参。
 * 纯函数：除了取当前时间外不依赖任何外部状态，方便用固定文本单测各分支。
 * 单个字段取不到只置 null 不给原因；完全没有 /proc/stat 时统一给出「当前仅支持 Linux 主机」。
 * @param text 采样命令的完整标准输出
 * @returns 采样结果，取不到的字段为 null，loadAverage 取不到时为空数组
 */
export function parseRemoteStats(text: string): RemoteStatsVO {
  const lines = text.split('\n')
  const vo: RemoteStatsVO = {
    sampledAt: Date.now(),
    cpuPercent: parseCpuPercent(lines),
    ...parseMemory(lines),
    ...parseDisk(lines),
    loadAverage: parseLoadAverage(lines)
  }
  // 没有 cpu 行说明远端没有 /proc/stat（macOS / BSD 或空响应）：给出唯一原因，其余字段能取多少算多少
  if (!lines.some((line) => /^cpu\s/.test(line))) vo.unavailableReason = NON_LINUX_REASON
  return vo
}

/**
 * 采集指定会话所连远端主机的资源占用。
 * 采样走独立 exec 通道，不占用也不污染终端 shell；命令全部带 2>/dev/null，
 * 远端缺文件时只是对应字段为 null，不会让整次采样失败。
 * @param sessions 终端会话管理器
 * @param sessionId 会话 id
 * @returns 采样结果；会话已关闭、连接已断开、命令超时这类连接层错误会直接抛出，由调用方提示用户
 */
export async function collectRemoteStats(
  sessions: SshSessionManager,
  sessionId: string
): Promise<RemoteStatsVO> {
  const text = await sessions.exec(sessionId, STATS_COMMAND, STATS_TIMEOUT_MS)
  try {
    return parseRemoteStats(text)
  } catch {
    // 解析失败不能让状态栏整个报错：降级成「不可用 + 原因」，下一轮轮询再试
    return {
      sampledAt: Date.now(),
      cpuPercent: null,
      memoryUsed: null,
      memoryTotal: null,
      diskUsed: null,
      diskTotal: null,
      loadAverage: [],
      unavailableReason: PARSE_FAILED_REASON
    }
  }
}
