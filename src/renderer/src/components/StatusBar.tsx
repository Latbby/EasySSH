import { useEffect, useState } from 'react'
import type { RemoteStatsVO } from '@shared/types'
import { toMessage } from '../utils'

interface Props {
  /** 当前激活的终端会话 id；为 null 时（没有终端标签）状态栏只显示占位提示 */
  sessionId: string | null
  /** 展示用的会话标题，通常是连接名 */
  title?: string
  /** 连接详情（用户名@主机:端口），用于悬停提示 */
  detail?: string
}

/** 采样间隔：5 秒足够及时，也不会给远端带来可见负担 */
const POLL_INTERVAL_MS = 5000

/** 使用率超过该百分比后标黄 */
const WARN_PERCENT = 70

/** 使用率超过该百分比后标红 */
const DANGER_PERCENT = 90

/**
 * 把字节数格式化成便于阅读的容量。
 * @param bytes 字节数
 * @returns 例如 `7.8 GB`；入参为空时返回 `—`
 */
function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  // 大于 100 时小数位没有意义，保持窄状态栏里数字长度稳定
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/**
 * 计算百分比并收拢到 0-100。
 * @param used 已用量
 * @param total 总量
 * @returns 百分比；任一为空或总量为 0 时返回 null
 */
function percentOf(used: number | null, total: number | null): number | null {
  if (used === null || total === null || total <= 0) return null
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)))
}

/**
 * 按使用率给出颜色档位，供样式表上色。
 * @param percent 百分比
 * @returns 档位类名后缀：normal / warn / danger
 */
function levelOf(percent: number | null): 'normal' | 'warn' | 'danger' {
  if (percent === null) return 'normal'
  if (percent >= DANGER_PERCENT) return 'danger'
  if (percent >= WARN_PERCENT) return 'warn'
  return 'normal'
}

/**
 * 底部状态栏：显示当前标签所连远端服务器的 CPU / 内存 / 磁盘与负载。
 * 按固定间隔向主进程采样（主进程复用该会话已有连接执行一次 exec），
 * 窗口不可见或没有终端会话时自动停止，避免无谓的远端开销。
 * @param props 见 Props
 * @returns 状态栏元素
 */
function StatusBar({ sessionId, title, detail }: Props): React.JSX.Element {
  const [stats, setStats] = useState<RemoteStatsVO | null>(null)
  /** 采样失败时的简短说明，例如连接已断开 */
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!sessionId) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null

    /**
     * 采样一次，完成后安排下一次；窗口隐藏或会话切换时不再继续。
     */
    const tick = async (): Promise<void> => {
      if (!alive) return
      if (document.visibilityState === 'visible') {
        try {
          const vo = await window.api.stats.remote(sessionId)
          // 会话已切换（effect 已清理）时丢弃结果，避免把上一台机器的数字留在状态栏里
          if (alive) {
            setStats(vo)
            setError(null)
          }
        } catch (err) {
          if (alive) {
            setStats(null)
            // 走统一的中文化：去掉 "Error invoking remote method ..." 这类 IPC 包装
            setError(toMessage(err))
          }
        }
      }
      if (alive) timer = setTimeout(() => void tick(), POLL_INTERVAL_MS)
    }

    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [sessionId])

  const cpuLevel = levelOf(stats?.cpuPercent ?? null)
  const memoryPercent = percentOf(stats?.memoryUsed ?? null, stats?.memoryTotal ?? null)
  const diskPercent = percentOf(stats?.diskUsed ?? null, stats?.diskTotal ?? null)
  const unavailable = stats?.unavailableReason ?? (error ? `取不到数据：${error}` : null)

  return (
    <footer className="server-bar" role="status" aria-live="off">
      {!sessionId && (
        <span className="server-bar-hint">未连接会话 —— 打开一个终端后显示服务器状态</span>
      )}

      {sessionId && (
        <>
          <span className="server-bar-host" title={detail}>
            <span className={`server-bar-dot ${error ? 'down' : stats ? 'up' : ''}`} aria-hidden />
            {title || '当前会话'}
          </span>

          <span className={`server-bar-item ${cpuLevel}`}>
            CPU <b>{stats?.cpuPercent ?? '—'}</b>
            {stats?.cpuPercent !== null && stats?.cpuPercent !== undefined ? '%' : ''}
          </span>

          <span className={`server-bar-item ${levelOf(memoryPercent)}`}>
            内存 <b>{formatBytes(stats?.memoryUsed ?? null)}</b> /{' '}
            {formatBytes(stats?.memoryTotal ?? null)}
            {memoryPercent !== null && <em>{memoryPercent}%</em>}
          </span>

          <span className={`server-bar-item ${levelOf(diskPercent)}`}>
            磁盘 <b>{formatBytes(stats?.diskUsed ?? null)}</b> /{' '}
            {formatBytes(stats?.diskTotal ?? null)}
            {diskPercent !== null && <em>{diskPercent}%</em>}
          </span>

          {stats && stats.loadAverage.length > 0 && (
            <span className="server-bar-item">
              负载 <b>{stats.loadAverage.map((item) => item.toFixed(2)).join(' ')}</b>
            </span>
          )}

          <span className="server-bar-spacer" />

          {unavailable && (
            <span className="server-bar-note" title={unavailable}>
              {unavailable}
            </span>
          )}
          {!unavailable && stats && (
            <span className="server-bar-note">
              每 {POLL_INTERVAL_MS / 1000} 秒刷新 · {new Date(stats.sampledAt).toLocaleTimeString()}
            </span>
          )}
        </>
      )}
    </footer>
  )
}

export default StatusBar
