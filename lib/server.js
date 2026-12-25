/**
 * ComfyUI 进程生命周期：探活 → 选端口 → 拉起 → 等就绪 → 空闲自动关。
 *
 * 端口策略（回答“开端口要不要人管”）：
 *   1. 按 portCandidates 顺序尝试，8188 是 ComfyUI 官方默认，撞车概率最低；
 *   2. 端口上已经有 ComfyUI → 直接复用（不重复起进程）；
 *   3. 端口被别的程序占用 → 跳过，试下一个；全被占才报错并给出改配置的位置；
 *   4. 最终端口写入 runtime.json，DSH 重启后仍然复用同一个实例。
 */

import { spawn, spawnSync } from 'node:child_process'
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'

import { ComfyClient } from './comfy.js'
import { ImagePluginError, CODES } from './errors.js'
import { clearRuntime, ensureDir, LOG_DIR, readRuntime, writeRuntime } from './config.js'
import { timestamp } from './files.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let owned = null
let idleTimer = null
let starting = null
let serviceStarting = null
let serviceStopping = false
let serviceError = null

export function isOwnedRunning() {
  return Boolean(owned && owned.child && owned.child.exitCode === null && !owned.error)
}

export function ownedInfo() {
  if (!owned) return null
  return { port: owned.port, pid: owned.child.pid, baseUrl: owned.baseUrl, startedAt: owned.startedAt, logPath: owned.logPath }
}

/**
 * 设置页用的服务状态。只探活，绝不在这里启动或关闭 ComfyUI。
 * owned 只表示“本进程自己拉起、可以直接关闭”的实例；从旧进程复用的
 * runtime.json 实例仍算外部实例，避免误杀别的进程。
 */
export async function getServiceState(config, timeoutMs = 1600) {
  const ownedRef = isOwnedRunning() ? ownedInfo() : null
  const running = await findRunningServer(config, timeoutMs)
  const online = Boolean(running)
  let state = 'offline'
  if (serviceStopping) state = 'stopping'
  else if (serviceStarting || starting) state = 'starting'
  else if (online) state = 'online'
  else if (serviceError) state = 'error'
  return {
    state,
    online,
    owned: Boolean(ownedRef),
    url: running ? running.baseUrl : (ownedRef ? ownedRef.baseUrl : (config && config.baseUrl) || null),
    source: running ? running.source : null,
    pid: ownedRef ? ownedRef.pid : null,
    logPath: ownedRef ? ownedRef.logPath : null,
    error: serviceError
  }
}

/**
 * 后台启动服务。调用方不要等待 HTTP 请求超时；返回同一个进行中的 Promise，
 * 重复点击不会拉起第二个 ComfyUI。失败只记在 serviceError 里，由状态接口读取。
 */
export function startService(config, options = {}) {
  if (serviceStopping) {
    return Promise.reject(new ImagePluginError(CODES.SERVER_START_FAILED, 'ComfyUI 正在关闭，请稍后再启动', '等待关闭完成后重试'))
  }
  if (serviceStarting) return serviceStarting
  serviceError = null
  serviceStarting = (async () => {
    try {
      const result = await ensureServer(config, options)
      serviceError = null
      return result
    } catch (error) {
      serviceError = error && error.message ? error.message : String(error)
      throw error
    } finally {
      serviceStarting = null
    }
  })()
  return serviceStarting
}

/**
 * 只关闭本进程自己拉起的实例。外部 ComfyUI 返回明确的冲突错误，不尝试 taskkill。
 */
export async function stopService(config, options = {}) {
  if (serviceStarting || starting) {
    throw new ImagePluginError(CODES.SERVER_START_FAILED, 'ComfyUI 正在启动，请稍后再关闭', '等启动完成后重试')
  }
  if (!isOwnedRunning()) {
    const running = await findRunningServer(config, 1200)
    if (running) {
      throw new ImagePluginError(
        CODES.SERVER_DOWN,
        '当前是外部启动的 ComfyUI，插件不会关闭它',
        '请在启动它的窗口或进程里关闭它'
      )
    }
    serviceError = null
    return false
  }
  serviceStopping = true
  try {
    const stopped = await shutdownOwnedServer(config, options)
    serviceError = null
    return stopped
  } finally {
    serviceStopping = false
  }
}

export function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

export function portUrl(port) {
  return `http://127.0.0.1:${port}`
}

export async function healthAt(baseUrl, timeoutMs = 2500) {
  if (!baseUrl) return null
  return new ComfyClient(baseUrl, { timeoutMs }).health(timeoutMs)
}

/**
 * 只查找“正在运行”的 ComfyUI，绝不启动新进程、不改空闲计时器。
 * 用于释放显存：引擎没在跑就直接跳过，不能把用户的服务拉起来。
 * 探测顺序与 ensureServer 的前三步一致：显式 baseUrl → runtime.json → 自己起的进程。
 */
export async function findRunningServer(config, timeoutMs = 2500) {
  if (!config) return null
  if (config.baseUrl) {
    const stats = await healthAt(config.baseUrl, timeoutMs)
    if (stats) return { baseUrl: config.baseUrl, source: 'config', stats }
  }
  const runtime = readRuntime(config)
  if (runtime && runtime.port) {
    const url = portUrl(runtime.port)
    const stats = await healthAt(url, timeoutMs)
    if (stats) return { baseUrl: url, source: 'runtime', stats }
  }
  if (isOwnedRunning()) {
    const stats = await healthAt(owned.baseUrl, timeoutMs)
    if (stats) return { baseUrl: owned.baseUrl, source: 'owned', stats }
  }
  return null
}

/** 端口是否空闲（能 bind 就说明没有别的进程监听）。 */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once('error', () => resolve(false))
    server.once('listening', () => {
      server.close(() => resolve(true))
    })
    try {
      server.listen(port, '127.0.0.1')
    } catch {
      resolve(false)
    }
  })
}

function tailLog(logPath, lines = 30) {
  try {
    const text = fs.readFileSync(logPath, 'utf8').trim()
    return text.split(/\r?\n/).slice(-lines).join('\n')
  } catch {
    return ''
  }
}

function startProcess(config, port) {
  ensureDir(LOG_DIR)
  const logPath = path.join(LOG_DIR, `comfyui-${timestamp()}.log`)
  const fd = fs.openSync(logPath, 'a')
  const args = [
    config.comfy.main,
    '--port',
    String(port),
    '--listen',
    config.comfy.listenHost || '127.0.0.1',
    ...(config.comfy.args || [])
  ]
  const child = spawn(config.comfy.python, args, {
    cwd: config.comfy.cwd,
    stdio: ['ignore', fd, fd],
    windowsHide: true
  })
  const ref = {
    child,
    port,
    logPath,
    baseUrl: portUrl(port),
    startedAt: Date.now(),
    error: null
  }
  child.once('error', (error) => {
    ref.error = error
  })
  child.once('exit', () => {
    if (owned && owned.child === child) owned = null
  })
  return ref
}

function stopProcess(ref) {
  if (!ref || !ref.child) return
  const pid = ref.child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      ref.child.kill('SIGTERM')
    }
  } catch {
    /* 忽略：关不掉也不该影响出图结果 */
  }
}

async function waitReady(ref, timeoutMs) {
  const client = new ComfyClient(ref.baseUrl, { timeoutMs: 3000 })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (ref.error) return null
    if (ref.child.exitCode !== null) return null
    const stats = await client.health(3000)
    if (stats) return stats
    await sleep(1200)
  }
  return null
}

function startFailure(ref, config) {
  const tail = tailLog(ref.logPath)
  const reason = ref.error ? `进程无法启动：${ref.error.message}` : '进程启动后未能就绪'
  return new ImagePluginError(
    CODES.SERVER_START_FAILED,
    `无法拉起 ComfyUI（${reason}，端口 ${ref.port}）\n日志：${ref.logPath}\n${tail}`,
    '检查 ~/.dsh-vision-generation/config.json 里的 comfy.python / comfy.main 路径；或手动运行 ComfyUI 的 run_nvidia_gpu.bat'
  )
}

async function pickAndStart(config, log) {
  const hintPort = (() => {
    if (!config.baseUrl) return null
    try {
      const url = new URL(config.baseUrl)
      return Number(url.port || 80)
    } catch {
      return null
    }
  })()
  const candidates = hintPort
    ? [hintPort, ...config.comfy.portCandidates.filter((port) => port !== hintPort)]
    : config.comfy.portCandidates

  for (const port of candidates) {
    const url = portUrl(port)
    const existing = await healthAt(url)
    if (existing) {
      log(`端口 ${port} 上已有 ComfyUI，直接复用`)
      writeRuntime(config, { port, baseUrl: url, startedByUs: false, adopted: true })
      return { baseUrl: url, startedByUs: false, stats: existing }
    }
    const free = await isPortFree(port)
    if (!free) {
      log(`端口 ${port} 被其它程序占用，顺延`)
      continue
    }
    log(`在端口 ${port} 上拉起 ComfyUI：${config.comfy.python} ${config.comfy.main}`)
    const ref = startProcess(config, port)
    const stats = await waitReady(ref, config.comfy.startTimeoutMs)
    if (!stats) {
      stopProcess(ref)
      throw startFailure(ref, config)
    }
    owned = ref
    writeRuntime(config, {
      port,
      pid: ref.child.pid,
      baseUrl: ref.baseUrl,
      startedByUs: true,
      logPath: ref.logPath
    })
    log(`ComfyUI 就绪：${ref.baseUrl}（pid=${ref.child.pid}，日志 ${ref.logPath}）`)
    return { baseUrl: ref.baseUrl, startedByUs: true, stats }
  }

  throw new ImagePluginError(
    CODES.SERVER_START_FAILED,
    `端口候选全部不可用：${candidates.join(', ')}`,
    '在 ~/.dsh-vision-generation/config.json 里改 comfy.portCandidates（加一个空闲端口即可）'
  )
}

/**
 * 保证有一个可用的 ComfyUI。
 * @returns {Promise<{baseUrl: string, startedByUs: boolean, stats: object}>}
 */
export async function ensureServer(config, options = {}) {
  const log = options.log || (() => {})
  // 新任务开始时取消上一次的空闲关机计时；否则上一次留下的 15 分钟计时器
  // 可能在新任务采样到一半时把 ComfyUI 关掉。
  clearIdleTimer()

  // 1) 显式配置了 baseUrl 且能连上 → 直接用
  if (config.baseUrl) {
    const stats = await healthAt(config.baseUrl)
    if (stats) return { baseUrl: config.baseUrl, startedByUs: false, stats }
    if (config.comfy.mode !== 'auto') {
      throw new ImagePluginError(
        CODES.SERVER_DOWN,
        `连不上 ${config.baseUrl}（comfy.mode=${config.comfy.mode}，不会帮你启动）`,
        '启动 ComfyUI，或把 comfy.mode 改成 auto 让插件代劳'
      )
    }
  }

  if (config.comfy.mode === 'off' || config.comfy.mode === 'external') {
    throw new ImagePluginError(
      CODES.SERVER_DOWN,
      'ComfyUI 未运行，且配置为不自动启动（comfy.mode=' + config.comfy.mode + '）',
      '手动启动（插件目录 start-server.cmd），或把 comfy.mode 改成 auto'
    )
  }

  // 2) 复用上一次运行留下的实例
  const runtime = readRuntime(config)
  if (runtime && runtime.port) {
    const stats = await healthAt(portUrl(runtime.port))
    if (stats) return { baseUrl: portUrl(runtime.port), startedByUs: false, stats }
    clearRuntime(config)
  }

  // 3) 当前进程自己起过且在跑
  if (isOwnedRunning()) {
    const stats = await healthAt(owned.baseUrl)
    if (stats) return { baseUrl: owned.baseUrl, startedByUs: true, stats }
  }

  // 4) 并发调用只启动一次
  if (starting) return starting
  starting = (async () => {
    try {
      return await pickAndStart(config, log)
    } finally {
      starting = null
    }
  })()
  return starting
}

/** 空闲自动关：释放约 13 GB 内存；只在“是自己起的”时候生效。 */
export function scheduleIdleShutdown(config, options = {}) {
  clearIdleTimer()
  const idleMs = config.comfy.idleShutdownMs
  if (!idleMs || !isOwnedRunning()) return
  const client = new ComfyClient(owned.baseUrl)
  const log = options.log || (() => {})
  idleTimer = setTimeout(async () => {
    idleTimer = null
    const ref = owned
    if (!ref) return
    try {
      if (config.comfy.unloadBeforeShutdown) await client.free({ unloadModels: true, freeMemory: true })
    } catch {
      /* 忽略 */
    }
    stopProcess(ref)
    owned = null
    clearRuntime(config)
    log(`空闲 ${Math.round(idleMs / 1000)} 秒，已关闭自己拉起的 ComfyUI（释放内存）`)
  }, idleMs)
  if (idleTimer.unref) idleTimer.unref()
}

/** 立即关掉自己起的实例（doctor / 卸载时用）。 */
export async function shutdownOwnedServer(config, options = {}) {
  clearIdleTimer()
  if (!isOwnedRunning()) return false
  const ref = owned
  const client = new ComfyClient(ref.baseUrl)
  try {
    if (!options.skipFree) await client.free({ unloadModels: true, freeMemory: true })
  } catch {
    /* 忽略 */
  }
  stopProcess(ref)
  owned = null
  if (config) clearRuntime(config)
  return true
}
