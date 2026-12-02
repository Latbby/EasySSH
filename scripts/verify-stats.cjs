/**
 * 验证「远端资源采样」：src/main/ssh.ts 的 withClient / exec 与 src/main/stats.ts 的解析。
 *
 * 做法沿用仓库既有 verify-* 脚本：用 typescript.transpileModule 把真实主进程源码转成 CJS 后加载，
 * 只把 electron 换成可控桩，再用 ssh2 的 Server 起一个真实 SSH 服务端，因此测的是产品代码本身。
 *
 * 覆盖四条验证要求：
 *   1 正常 Linux 数据解析正确（固定文本单测 + 真实 exec 通道端到端）
 *   2 withClient 引用计数正确（采样在飞行中关闭终端会话，连接不能被提前关掉）
 *   3 超时能返回错误而不是永久挂起（显式 300ms 与默认 4000ms）
 *   4 连接断开后采样报可读错误（会话已关闭 / 连接已断开，且错误冒泡而非降级成 VO）
 */
const fs = require('fs')
const path = require('path')
const Module = require('module')
const { createRequire } = require('module')

const REPO = path.resolve(__dirname, '..')
const requireRepo = createRequire(path.join(REPO, 'package.json'))
const ts = requireRepo('typescript')
const { Server } = requireRepo('ssh2')
const { generateHostKeyPair } = require('./host-key.cjs')

const ROOT = path.resolve(__dirname, '..')
const BUILD = path.join(ROOT, '.verify-build')
const DATA = fs.mkdtempSync(path.join(require('os').tmpdir(), 'easyssh-stats-verify-'))
const HOST = '127.0.0.1'
const PORT = 2223

let passed = 0
const failures = []

function check(ok, label, detail) {
  if (ok) {
    passed += 1
    console.log(`[通过] ${label}${detail ? ` —— ${detail}` : ''}`)
  } else {
    failures.push(label)
    console.log(`[失败] ${label}${detail ? ` —— ${detail}` : ''}`)
  }
}

// ---------------------------------------------------------------------------
// 编译真实源码 + electron 桩
// ---------------------------------------------------------------------------

function compile(srcRel, outName) {
  const source = fs.readFileSync(path.join(REPO, srcRel), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    },
    fileName: path.basename(srcRel)
  })
  fs.writeFileSync(path.join(BUILD, outName), outputText, 'utf8')
}

const electronStub = {
  app: { getPath: () => DATA },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(plain, 'utf8'),
    decryptString: (buffer) => buffer.toString('utf8')
  },
  clipboard: { readText: () => '', writeText: () => undefined },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined }
}

function loadWithStub(entry) {
  const original = Module._load
  Module._load = function (request, ...rest) {
    if (request === 'electron') return electronStub
    if (request === '@shared/errors') return require(path.join(BUILD, 'shared-errors.js'))
    // 编译产物在 %TEMP%，裸包名（ssh2 等）从仓库 node_modules 解析
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
      try {
        return requireRepo(request)
      } catch {
        /* 落到原始解析 */
      }
    }
    return original.call(this, request, ...rest)
  }
  try {
    delete require.cache[entry]
    return require(entry)
  } finally {
    Module._load = original
  }
}

// ---------------------------------------------------------------------------
// 固定采样文本（模拟远端输出）
// ---------------------------------------------------------------------------

const LINUX_OUTPUT = [
  'cpu  1000 200 500 8000 100 50 30 0 0 0',
  'cpu  1010 210 510 8100 150 50 30 0 0 0',
  'MemTotal:       16384000 kB',
  'MemAvailable:    4096000 kB',
  '/dev/sda1       104857600 52428800 52428800  50% /',
  '0.52 0.58 0.59 1/234 5678',
  ''
].join('\n')

// macOS 形态：没有 /proc/stat、没有 /proc/meminfo，df 正常
const MAC_OUTPUT = ['/dev/disk3s1s1 971350180 12345678 958000000 2% /', ''].join('\n')

// 部分可用：有 cpu 与内存，没有 df 与 loadavg（对应「有内存没磁盘」）
const PARTIAL_OUTPUT = [
  'cpu  1000 200 500 8000 100 50 30 0 0 0',
  'cpu  1010 210 510 8100 150 50 30 0 0 0',
  'MemTotal:        2048000 kB',
  'MemAvailable:     512000 kB',
  ''
].join('\n')

// 计数器没有推进：两行完全相同
const ZERO_DELTA_OUTPUT = [
  'cpu  1000 200 500 8000 100 50 30 0 0 0',
  'cpu  1000 200 500 8000 100 50 30 0 0 0',
  ''
].join('\n')

// iowait 占主导：差值 idle=100、iowait=900、total=1300。
// 口径必须是 idle+iowait → 100*(1-1000/1300)=23.1；若有人改回只算 idle 会得到 92.3，本用例即红。
const IOWAIT_HEAVY_OUTPUT = [
  'cpu  300 0 0 100 900 0 0 0 0 0',
  'cpu  600 0 0 200 1800 0 0 0 0 0',
  ''
].join('\n')

const EXPECT = {
  cpuPercent: 16.7,
  memoryTotal: 16384000 * 1024,
  memoryUsed: 12288000 * 1024,
  diskTotal: 104857600 * 1024,
  diskUsed: 52428800 * 1024,
  loadAverage: [0.52, 0.58, 0.59]
}

// ---------------------------------------------------------------------------
// 测试用的 SSH 服务端
// ---------------------------------------------------------------------------

let shellOpened = 0
let shellInput = ''
const execCommands = []
const hangingStreams = []
let sampleOutput = LINUX_OUTPUT
let sampleFails = false

function handleExec(stream, command) {
  // 永不响应，用于超时验证
  if (command.includes('sleep 999')) {
    hangingStreams.push(stream)
    return
  }
  if (command.startsWith('slow-echo')) {
    setTimeout(() => {
      stream.write('SLOW-OK\n')
      stream.exit(0)
      stream.end()
    }, 600)
    return
  }
  if (sampleFails) {
    stream.stderr.write('sh: 1: cat: not found\n')
    setTimeout(() => {
      stream.exit(127)
      stream.end()
    }, 30)
    return
  }
  stream.write(sampleOutput)
  stream.exit(0)
  stream.end()
}

function startServer() {
  const { private: hostKey } = generateHostKeyPair()
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('authentication', (ctx) => ctx.accept())
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('pty', (acceptPty) => acceptPty())
        session.on('window-change', (acceptChange) => {
          if (acceptChange) acceptChange()
        })
        session.on('shell', (acceptShell) => {
          const stream = acceptShell()
          shellOpened += 1
          stream.on('data', (chunk) => {
            shellInput += chunk.toString('utf8')
          })
        })
        session.on('exec', (acceptExec, _rejectExec, info) => {
          execCommands.push(info.command)
          handleExec(acceptExec(), info.command)
        })
      })
    })
  })
  return new Promise((resolve) => {
    server.listen(PORT, HOST, () => {
      server.on('error', () => undefined)
      resolve(server)
    })
  })
}

function makeConfig(tag) {
  return {
    connectionId: `verify-stats-${tag}`,
    title: '验证目标',
    host: HOST,
    port: PORT,
    username: 'tester',
    password: 'any'
  }
}

function waitFor(predicate, label, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() - start > timeout) {
        clearInterval(timer)
        reject(new Error(`等待超时：${label}`))
      }
    }, 20)
  })
}

/** 捕获一次调用的成功值或错误 */
async function capture(promise) {
  try {
    return { value: await promise, error: null }
  } catch (err) {
    return { value: null, error: err }
  }
}

// ---------------------------------------------------------------------------

async function main() {
  fs.rmSync(BUILD, { recursive: true, force: true })
  fs.rmSync(DATA, { recursive: true, force: true })
  fs.mkdirSync(BUILD, { recursive: true })
  fs.mkdirSync(DATA, { recursive: true })
  compile('src/main/ssh.ts', 'ssh.js')
  compile('src/main/stats.ts', 'stats.js')
  compile('src/main/errors.ts', 'errors.js')
  compile('src/shared/errors.ts', 'shared-errors.js')

  const stats = require(path.join(BUILD, 'stats.js'))
  const ssh = loadWithStub(path.join(BUILD, 'ssh.js'))
  console.log(`[信息] 编译产物：${BUILD}`)
  console.log(
    `[信息] stats.js 的运行时依赖：${(fs.readFileSync(path.join(BUILD, 'stats.js'), 'utf8').match(/require\([^)]*\)/g) || []).join(', ') || '（无，import type 已被擦除）'}`
  )
  console.log(`[信息] 采样命令：${stats.STATS_COMMAND}`)

  // -------------------------------------------------------------------------
  // 验证 ①-A：解析函数单测（注入固定文本）
  // -------------------------------------------------------------------------
  const linux = stats.parseRemoteStats(LINUX_OUTPUT)
  check(
    linux.cpuPercent === EXPECT.cpuPercent,
    '①-A CPU 使用率解析正确（idle+iowait 口径）',
    `期望 ${EXPECT.cpuPercent}，实际 ${linux.cpuPercent}（差值 total=180、idle+iowait=(8100+150)-(8000+100)=150 → 100*(1-150/180)）`
  )
  // 口径回归：iowait 占主导时必须把它算进空闲时间，防止以后有人改回只算 idle
  const iowaitHeavy = stats.parseRemoteStats(IOWAIT_HEAVY_OUTPUT)
  const idleOnly = Math.round(100 * (1 - 100 / 1300) * 10) / 10
  check(
    iowaitHeavy.cpuPercent === 23.1,
    '①-A iowait 占主导时按 idle+iowait 计算（防止退回只算 idle）',
    `差值 idle=100、iowait=900、total=1300 → 期望 23.1，实际 ${iowaitHeavy.cpuPercent}（若只算 idle 会得到 ${idleOnly}）`
  )
  check(
    iowaitHeavy.unavailableReason === undefined,
    '①-A iowait 用例仍有 cpu 行，不给 unavailableReason',
    `unavailableReason=${String(iowaitHeavy.unavailableReason)}`
  )
  check(
    linux.memoryTotal === EXPECT.memoryTotal && linux.memoryUsed === EXPECT.memoryUsed,
    '①-A 内存解析正确',
    `total=${linux.memoryTotal} used=${linux.memoryUsed}`
  )
  check(
    linux.diskTotal === EXPECT.diskTotal && linux.diskUsed === EXPECT.diskUsed,
    '①-A 磁盘解析正确',
    `total=${linux.diskTotal} used=${linux.diskUsed}`
  )
  check(
    JSON.stringify(linux.loadAverage) === JSON.stringify(EXPECT.loadAverage),
    '①-A 平均负载解析正确',
    `实际 ${JSON.stringify(linux.loadAverage)}`
  )
  check(
    linux.unavailableReason === undefined,
    '①-A 字段齐全时不给 unavailableReason',
    `unavailableReason=${String(linux.unavailableReason)}`
  )
  check(
    typeof linux.sampledAt === 'number' && Math.abs(Date.now() - linux.sampledAt) < 5000,
    '①-A sampledAt 为当前毫秒时间戳',
    `sampledAt=${linux.sampledAt}`
  )

  const mac = stats.parseRemoteStats(MAC_OUTPUT)
  check(
    mac.cpuPercent === null && mac.unavailableReason === '当前仅支持 Linux 主机',
    '①-A 非 Linux：cpu 为 null 且给出中文原因',
    `cpuPercent=${mac.cpuPercent} reason=${mac.unavailableReason}`
  )
  check(
    mac.diskTotal === 971350180 * 1024 && mac.loadAverage.length === 0,
    '①-A 非 Linux：其余能取的字段照常返回（磁盘可用、负载为空数组）',
    `diskTotal=${mac.diskTotal} load=${JSON.stringify(mac.loadAverage)}`
  )

  const partial = stats.parseRemoteStats(PARTIAL_OUTPUT)
  check(
    partial.cpuPercent === EXPECT.cpuPercent &&
      partial.diskTotal === null &&
      partial.unavailableReason === undefined,
    '①-A 仅部分字段可用（有内存没磁盘）：缺失字段置 null 但不给 reason',
    `cpu=${partial.cpuPercent} disk=${partial.diskTotal} reason=${String(partial.unavailableReason)}`
  )
  check(
    partial.memoryTotal === 2048000 * 1024 && partial.memoryUsed === 1536000 * 1024,
    '①-A 仅部分字段可用：内存数值正确',
    `total=${partial.memoryTotal} used=${partial.memoryUsed}`
  )

  const zeroDelta = stats.parseRemoteStats(ZERO_DELTA_OUTPUT)
  check(
    zeroDelta.cpuPercent === null && zeroDelta.unavailableReason === undefined,
    '①-A 差值<=0 时 cpuPercent 置 null 且不给 reason',
    `cpuPercent=${zeroDelta.cpuPercent} reason=${String(zeroDelta.unavailableReason)}`
  )

  // -------------------------------------------------------------------------
  // 起真实 SSH 服务端
  // -------------------------------------------------------------------------
  const server = await startServer()
  console.log(`[信息] 测试 SSH 服务已启动 ${HOST}:${PORT}`)

  const pool = new ssh.SshConnectionPool()
  const exits = []
  const terminal = new ssh.SshSessionManager(
    pool,
    () => undefined,
    (sessionId, reason) => exits.push(`${sessionId}:${reason}`)
  )

  const config = makeConfig('main')
  const opened = await terminal.open(config, 80, 24)
  const sessionId = opened.sessionId
  const pooled = () => pool.pool.get(config.connectionId)

  check(pooled() !== undefined && pooled().refs === 1, '② 开终端后引用计数=1', `refs=${pooled().refs}`)

  // -------------------------------------------------------------------------
  // 验证 ①-B：真实 exec 通道端到端采样
  // -------------------------------------------------------------------------
  const live = await stats.collectRemoteStats(terminal, sessionId)
  check(
    live.cpuPercent === EXPECT.cpuPercent &&
      live.memoryTotal === EXPECT.memoryTotal &&
      live.memoryUsed === EXPECT.memoryUsed &&
      live.diskTotal === EXPECT.diskTotal &&
      live.diskUsed === EXPECT.diskUsed &&
      JSON.stringify(live.loadAverage) === JSON.stringify(EXPECT.loadAverage),
    '①-B 真实 exec 通道采样端到端数值正确',
    `cpu=${live.cpuPercent}% mem=${live.memoryUsed}/${live.memoryTotal} disk=${live.diskUsed}/${live.diskTotal} load=${JSON.stringify(live.loadAverage)}`
  )
  check(
    execCommands.length === 1 && execCommands[0] === stats.STATS_COMMAND,
    '①-B 采样经独立 exec 通道下发（终端 shell 未被使用）',
    `服务端收到 exec 命令 ${execCommands.length} 条，shell 通道打开 ${shellOpened} 次，shell 收到输入 ${JSON.stringify(shellInput)}`
  )
  check(pooled().refs === 1, '② 采样结束后引用计数回到 1（未泄漏）', `refs=${pooled().refs}`)

  // 非 Linux 场景走同一条链路
  sampleOutput = MAC_OUTPUT
  const macLive = await stats.collectRemoteStats(terminal, sessionId)
  check(
    macLive.cpuPercent === null && macLive.unavailableReason === '当前仅支持 Linux 主机',
    '①-B 真实链路下的非 Linux 文案正确',
    `reason=${macLive.unavailableReason} diskTotal=${macLive.diskTotal}`
  )

  // 部分字段 + 非 0 退出码：有 stdout 就照常返回
  sampleOutput = PARTIAL_OUTPUT
  const partialLive = await stats.collectRemoteStats(terminal, sessionId)
  check(
    partialLive.cpuPercent === EXPECT.cpuPercent &&
      partialLive.memoryTotal === 2048000 * 1024 &&
      partialLive.diskTotal === null &&
      partialLive.unavailableReason === undefined,
    '①-B 部分字段在真实链路上仍可返回（缺磁盘不给 reason）',
    `cpu=${partialLive.cpuPercent} mem=${partialLive.memoryUsed}/${partialLive.memoryTotal} disk=${partialLive.diskTotal} reason=${String(partialLive.unavailableReason)}`
  )

  // 完全没输出：抛错并带上 stderr 摘要
  sampleFails = true
  const failed = await capture(stats.collectRemoteStats(terminal, sessionId))
  check(
    failed.error !== null &&
      /没有输出/.test(failed.error.message) &&
      /not found/.test(failed.error.message) &&
      /127/.test(failed.error.message),
    '③-A 完全没输出时抛错并带 stderr 摘要与退出码',
    `实际错误：${failed.error ? failed.error.message : '（未抛错）'}`
  )
  sampleFails = false
  sampleOutput = LINUX_OUTPUT

  // -------------------------------------------------------------------------
  // 验证 ③：超时
  // -------------------------------------------------------------------------
  const t0 = Date.now()
  const timeoutErr = await capture(terminal.exec(sessionId, 'sleep 999', 300))
  const elapsedExplicit = Date.now() - t0
  check(
    timeoutErr.error !== null && /超时/.test(timeoutErr.error.message) && elapsedExplicit < 2000,
    '③-B 显式 300ms 超时：快速报错而非永久挂起',
    `耗时 ${elapsedExplicit}ms，错误：${timeoutErr.error ? timeoutErr.error.message : '（未抛错）'}`
  )
  check(pooled().refs === 1, '② 超时后引用计数仍回到 1（finally 释放）', `refs=${pooled().refs}`)

  const t1 = Date.now()
  const defaultTimeout = await capture(terminal.exec(sessionId, 'sleep 999'))
  const elapsedDefault = Date.now() - t1
  check(
    defaultTimeout.error !== null &&
      /4000 毫秒/.test(defaultTimeout.error.message) &&
      elapsedDefault >= 3900 &&
      elapsedDefault < 6000,
    '③-C 不传 timeoutMs 时默认 4000ms 生效',
    `耗时 ${elapsedDefault}ms，错误：${defaultTimeout.error ? defaultTimeout.error.message : '（未抛错）'}`
  )

  // -------------------------------------------------------------------------
  // 验证 ②：withClient 引用计数（采样在飞行中关闭终端会话）
  // -------------------------------------------------------------------------
  // 取出同一个 client 句柄，用于观察连接最终是否被关闭
  const client = await pool.acquire(config)
  pool.release(config.connectionId)
  let clientClosed = false
  client.on('close', () => {
    clientClosed = true
  })

  const pendingExec = terminal.exec(sessionId, 'slow-echo', 8000)
  await waitFor(() => pooled() !== undefined && pooled().refs === 2, '采样期间引用计数升到 2')
  check(pooled().refs === 2, '② 采样在飞行中占用一次引用（refs=2）', `refs=${pooled().refs}`)

  // 会话关闭会释放它那一次引用：若 withClient 没有占引用，连接会在这里被关掉
  terminal.close(sessionId, '验证关闭')
  check(
    pooled() !== undefined && pooled().refs === 1,
    '② 终端会话关闭后连接仍在（refs=1，未被提前关闭）',
    `refs=${pooled() ? pooled().refs : '连接已从池中移除'}`
  )
  const slow = await capture(pendingExec)
  check(
    slow.value === 'SLOW-OK\n',
    '② 飞行中的采样仍成功返回（连接没被提前关掉）',
    `返回值 ${JSON.stringify(slow.value)}，错误 ${slow.error ? slow.error.message : '无'}`
  )

  await waitFor(() => pooled() === undefined, '采样结束后连接从池中移除')
  await waitFor(() => clientClosed, '底层连接最终被关闭')
  check(
    pooled() === undefined && clientClosed,
    '② 采样结束后引用归零，底层连接正常关闭（无引用泄漏）',
    `池中条目=${pooled() === undefined ? '已移除' : '仍存在'}，client close=${clientClosed}`
  )

  // run 抛错时同样要释放
  await pool.acquire(config)
  const thrown = await capture(
    pool.withClient(config.connectionId, async () => {
      throw new Error('模拟采样内部失败')
    })
  )
  check(
    thrown.error !== null && thrown.error.message === '模拟采样内部失败' && pooled().refs === 1,
    '② run 抛错时 try/finally 仍然释放（refs 回到 1）',
    `refs=${pooled().refs}，错误：${thrown.error ? thrown.error.message : '（未抛错）'}`
  )
  pool.release(config.connectionId)

  // -------------------------------------------------------------------------
  // 验证 ④：连接断开后的可读错误
  // -------------------------------------------------------------------------
  const dropConfig = makeConfig('drop')
  const dropOpened = await terminal.open(dropConfig, 80, 24)
  const dropSession = dropOpened.sessionId
  check(
    pool.pool.get(dropConfig.connectionId).refs === 1,
    '④ 断开前连接正常（refs=1）',
    `refs=${pool.pool.get(dropConfig.connectionId).refs}`
  )

  // 从本地主动结束底层连接：等价于链路断开，池会通知会话管理器回收会话
  const dropClient = await pool.acquire(dropConfig)
  pool.release(dropConfig.connectionId)
  dropClient.end()
  await waitFor(() => pool.pool.get(dropConfig.connectionId) === undefined, '断开的连接从池中移除')

  const deadExec = await capture(terminal.exec(dropSession, 'echo hi'))
  check(
    deadExec.error !== null && /会话已关闭/.test(deadExec.error.message),
    '④ 断开后 exec 报可读中文错误（会话已关闭）',
    `错误：${deadExec.error ? deadExec.error.message : '（未抛错）'}`
  )
  check(
    exits.some((item) => item.startsWith(`${dropSession}:`)),
    '④ 断开后会话被回收并通知退出',
    `退出回调：${exits.join(' | ')}`
  )

  const deadClient = await capture(
    pool.withClient(dropConfig.connectionId, async () => 'never')
  )
  check(
    deadClient.error !== null && deadClient.error.message === '连接已断开，请重新打开标签',
    '④ 连接不存在时 withClient 报可读中文错误（连接已断开）',
    `错误：${deadClient.error ? deadClient.error.message : '（未抛错）'}`
  )

  const deadStats = await capture(stats.collectRemoteStats(terminal, dropSession))
  check(
    deadStats.error !== null && deadStats.value === null,
    '④ 断开后采样错误冒泡（不降级成带 reason 的 VO）',
    `错误：${deadStats.error ? deadStats.error.message : '（未抛错）'}`
  )
  const missing = await capture(stats.collectRemoteStats(terminal, 'not-exist-session'))
  check(
    missing.error !== null && /会话已关闭/.test(missing.error.message),
    '④ 会话不存在时采样报可读中文错误',
    `错误：${missing.error ? missing.error.message : '（未抛错）'}`
  )

  // -------------------------------------------------------------------------
  // 收尾
  // -------------------------------------------------------------------------
  hangingStreams.forEach((stream) => {
    try {
      stream.close()
    } catch {
      /* 忽略 */
    }
  })
  pool.dispose()
  await new Promise((resolve) => server.close(resolve))

  console.log(`\n[统计] 采样命令共下发 ${execCommands.length} 次，均为 exec 通道；shell 输入累计 ${shellInput.length} 字节`)
  if (failures.length) {
    console.log(`\n[结果] 失败 ${failures.length} 项，通过 ${passed} 项：${failures.join('；')}`)
    process.exitCode = 1
  } else {
    console.log(`\n[结果] 全部通过，共 ${passed} 项`)
  }
  // 超时用例在服务端留下了未响应的通道，显式退出避免进程挂住
  setTimeout(() => process.exit(process.exitCode || 0), 200)
}

main().catch((err) => {
  console.error(`\n[异常] ${err && err.stack ? err.stack : err}`)
  process.exit(1)
})
