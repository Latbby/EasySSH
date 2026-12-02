/**
 * 开发态 Electron 可执行文件定位助手，供 e2e-smoke.cjs / ui-shot.cjs 复用。
 *
 * 解决两个反复踩到的环境坑：
 *   1. 工作区被 Windows 沙箱打标后，node_modules/electron/dist 下的文件带 Low Mandatory Level，
 *      Electron 会在加载应用前以 0x80000003（STATUS_BREAKPOINT）静默退出；
 *   2. **必须复制整个 electron dist 目录**，只复制 electron.exe 会因为缺 icudtl.dat / *.pak /
 *      locales 而以 `Invalid file descriptor to ICU data` 退出——现象很像完整性标签问题，实际是资源缺失；
 *      而且复制会继承源文件的 Low 标签，复制完必须再执行一次
 *      `icacls "<目录>" /setintegritylevel Medium /T /C` 才算修好。
 *
 * 因此本模块统一：优先采纳调用方指定的 E2E_ELECTRON_BIN（若它确实指向一份完整的 dist），
 * 否则把 node_modules/electron/dist 整体复制到 %TEMP% 下一次、重置完整性标签、写好标记后复用。
 */
const { spawnSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const PROJECT_ROOT = path.resolve(__dirname, '..')

/** 复制目标目录：固定路径便于跨脚本复用，避免每次都重拷约 200MB */
const COPY_DIR = path.join(os.tmpdir(), 'easyssh-electron-dist')

/** 复制并重置完整性标签完成后写入的标记，命中即跳过重复的复制与打标 */
const MARKER_FILE = '.easyssh-integrity-medium'

/**
 * 判定一份 electron 目录是否完整：只看 Chromium 初始化必需的那几个资源文件。
 * 单独一个 electron.exe 会通过“存在性”检查却启动失败，正是 ICU 报错的根源。
 */
const REQUIRED_FILES = [
  'electron.exe',
  'icudtl.dat',
  'resources.pak',
  'chrome_100_percent.pak',
  'v8_context_snapshot.bin',
  path.join('locales', 'zh-CN.pak')
]

/**
 * 判断目录里是不是一份完整的 electron dist。
 * @param {string} dir 目录
 * @returns {boolean} 必需文件是否齐全
 */
function isCompleteDist(dir) {
  if (!dir || !fs.existsSync(dir)) return false
  return REQUIRED_FILES.every((name) => fs.existsSync(path.join(dir, name)))
}

/**
 * 把目录的完整性标签重置为 Medium（复制会继承源文件的 Low 标签）。
 * @param {string} dir 目标目录
 * @returns {boolean} icacls 是否成功
 */
function resetIntegrityLevel(dir) {
  const result = spawnSync('icacls', [dir, '/setintegritylevel', 'Medium', '/T', '/C'], {
    stdio: 'ignore'
  })
  return result.status === 0
}

/**
 * 把源 dist 整体复制到 %TEMP% 并重置完整性标签。
 * @param {string} sourceDir 源 electron dist 目录
 * @returns {string} 复制后的 electron.exe 路径
 */
function copyDistToTemp(sourceDir) {
  fs.rmSync(COPY_DIR, { recursive: true, force: true })
  // 复制整个目录：只拷 exe 会缺 ICU 数据与 pak 资源，启动时报 Invalid file descriptor to ICU data
  fs.cpSync(sourceDir, COPY_DIR, { recursive: true, force: true })
  const relabeled = resetIntegrityLevel(COPY_DIR)
  console.log(
    `[信息] 已把 electron dist 复制到 ${COPY_DIR}（整体复制，含 ICU / pak 资源）` +
      (relabeled
        ? '，并将完整性标签重置为 Medium'
        : '，但 icacls 重置完整性标签失败，启动可能仍被拦截')
  )
  if (relabeled) fs.writeFileSync(path.join(COPY_DIR, MARKER_FILE), `${Date.now()}\n`, 'utf8')
  return path.join(COPY_DIR, 'electron.exe')
}

/**
 * 取一份可用的开发态 electron.exe。
 * 顺序：E2E_ELECTRON_BIN（完整 dist 才采纳）→ %TEMP% 里已就绪的副本 → 从 node_modules 整体复制。
 * @param {{ quiet?: boolean }} [options] quiet 为真时减少日志
 * @returns {{ path: string, source: 'env' | 'temp-copy' | 'fresh-copy' }} 可执行文件与来源
 */
function ensureElectronDist(options = {}) {
  const fromEnv = process.env.E2E_ELECTRON_BIN
  if (fromEnv) {
    if (!fs.existsSync(fromEnv)) {
      throw new Error(`E2E_ELECTRON_BIN 指向的文件不存在：${fromEnv}`)
    }
    const dir = path.dirname(fromEnv)
    // 只指向 electron.exe（目录里缺资源）时不能直接用，否则会以 ICU 报错退出
    if (isCompleteDist(dir)) {
      return { path: fromEnv, source: 'env' }
    }
    console.log(
      `[警告] E2E_ELECTRON_BIN 指向的目录不是完整的 electron dist（${dir}），` +
        '缺少 icudtl.dat / *.pak / locales 等资源，将自动改用整体复制的副本'
    )
  }

  const copiedExe = path.join(COPY_DIR, 'electron.exe')
  if (isCompleteDist(COPY_DIR) && fs.existsSync(path.join(COPY_DIR, MARKER_FILE))) {
    return { path: copiedExe, source: 'temp-copy' }
  }
  // 走到这里说明既没有可用的环境变量，也没有现成的副本：从 node_modules 整体复制一份
  const sourceDir = path.join(PROJECT_ROOT, 'node_modules', 'electron', 'dist')
  if (!isCompleteDist(sourceDir)) {
    throw new Error(
      `node_modules/electron/dist 不完整（${sourceDir}），请先 npm install 让 postinstall 准备 electron`
    )
  }
  if (!options.quiet)
    console.log('[信息] 未提供可用的 E2E_ELECTRON_BIN，改用自动准备的 electron 副本')
  return { path: copyDistToTemp(sourceDir), source: 'fresh-copy' }
}

module.exports = { ensureElectronDist, isCompleteDist, COPY_DIR }
