/**
 * 宿主侧 HTTP 接口（仅 Web 宿主有 webServer 时注册）。
 *
 * 设置页用：
 *   GET  /state                 注册表 + 硬件 + 引擎/模型/工作流
 *   POST /engines/...           复用 image_engine 工具的动作
 *   POST /workflows/...         复用 workflow 工具的动作
 *   POST /catalog/search        联网检索框架/模型
 *   POST /generate              走预检 + 当前工作流出图
 *   POST /generate-batch        多方案批量
 *   GET  /image?file=           取回产物（白名单目录）
 *
 * 路由前缀仍由 config.apiPath 决定，默认 /dsh-vision-generation/api。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from './config.js'
import { createEngineTool } from './tools/engine.js'
import { createWorkflowTool } from './tools/workflow.js'
import { evaluatePreflight, summarizePreflight } from './preflight.js'
import { runWorkflowGeneration } from './runner.js'
import { runVariants } from './batch.js'
import { searchCatalog } from './catalog.js'
import { getActive, ensureRegistry, writeRegistry } from './registry.js'
import { releaseEngineVram } from './engines/comfyui.js'
import { healthAt, getServiceState, startService, stopService } from './server.js'
import { capabilityState, setCapabilityBinding } from './capability-routing.js'
import { renderFailureText, formatResult } from './result.js'
import { logDebug } from './log.js'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const ASSET_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets')
const ASSETS = {
  emblem: { file: 'emblem.png', type: 'image/png' },
  'sigil-mark': { file: 'sigil-mark.png', type: 'image/png' },
  'sigil-mark-line': { file: 'sigil-mark-line.png', type: 'image/png' },
  'sigil-mark-flame': { file: 'sigil-mark-flame.png', type: 'image/png' },
  'feather-mark': { file: 'feather-mark.svg', type: 'image/svg+xml; charset=utf-8' },
  'cloud-mark': { file: 'cloud-mark.svg', type: 'image/svg+xml; charset=utf-8' }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

async function readJsonBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

/** 在宿主操作系统上用默认浏览器打开 URL（Windows / macOS / Linux）。 */
export function openInDefaultBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '""', url], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore'
      })
      child.unref()
      return true
    }
    const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(command, [url], { detached: true, stdio: 'ignore' })
    child.unref()
    return true
  } catch (error) {
    logDebug('openInDefaultBrowser failed', error.message)
    return false
  }
}

function toolExecCwd(config) {
  return config.outputDir || process.cwd()
}

async function callEngineTool(pluginConfig, args) {
  const tool = createEngineTool(pluginConfig)
  return tool.execute(args, { agent: { cwd: toolExecCwd(resolveConfig(pluginConfig)) } })
}

async function callWorkflowTool(pluginConfig, args) {
  const tool = createWorkflowTool(pluginConfig)
  return tool.execute(args, { agent: { cwd: toolExecCwd(resolveConfig(pluginConfig)) } })
}

function resolveImageFile(config, url) {
  const explicit = url.searchParams.get('file')
  const name = url.searchParams.get('name')
  const allowedDirs = [config.outputDir, path.join(process.cwd(), 'gen')].filter(Boolean).map((dir) => path.resolve(dir))
  if (explicit) {
    const file = path.resolve(explicit)
    if (!allowedDirs.some((dir) => file === dir || file.startsWith(dir + path.sep))) return null
    return file
  }
  if (!name) return null
  for (const dir of allowedDirs) {
    const candidate = path.resolve(dir, path.basename(name))
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

/** 把各引擎的释放结果拼成一句中文提示（设置页按钮与头部按钮共用）。 */
function formatVramReleaseText(engines, results) {
  if (!engines.length) return '还没有登记生图/视频引擎'
  const released = results.filter((item) => item.status === 'released')
  const busy = results.filter((item) => item.status === 'skipped' && item.reason === 'busy')
  const offline = results.filter((item) => item.status === 'skipped' && item.reason === 'offline')
  const unsupported = results.filter((item) => item.status === 'skipped' && item.reason === 'unsupported')
  const failed = results.filter((item) => item.status === 'failed')
  const names = (list) => list.map((item) => item.name || item.engineId || '引擎').join('、')
  const parts = []
  if (released.length) parts.push(`已释放显存：${names(released)}`)
  if (busy.length) parts.push(`正在生成中，未释放：${names(busy)}（生成结束后再试）`)
  if (offline.length) parts.push(`未运行：${names(offline)}`)
  if (unsupported.length) parts.push(`不支持释放显存：${names(unsupported)}`)
  if (failed.length) {
    parts.push(`释放失败：${failed.map((item) => `${item.name || item.engineId}（${item.error || '未知错误'}）`).join('、')}`)
  }
  if (!released.length && !busy.length && !failed.length) {
    return ['没有运行中的生图/视频引擎，无需释放'].concat(parts).join('；')
  }
  return parts.join('；')
}

/**
 * 注册 HTTP 路由。返回 disposer（cordis effect 里用）。
 * @param {object} ctx 宿主上下文（需有 webServer）
 * @param {unknown} pluginConfig
 */
export function registerApi(ctx, pluginConfig) {
  const config = resolveConfig(pluginConfig)
  const prefix = config.apiPath

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = url.pathname.slice(prefix.length).replace(/\/+$/, '') || '/'
    const method = (req.method || 'GET').toUpperCase()
    const cfg = resolveConfig(pluginConfig)
    try {
      if (method === 'GET' && (route === '/' || route === '/state')) {
        const engine = await callEngineTool(pluginConfig, { action: 'status', includeIr: true })
        const registry = ensureRegistry({ legacyConfig: cfg }).registry
        const active = getActive(registry)
        let online = null
        if (active.engine) {
          const reachable = active.engine.endpoint
            ? await healthAt(active.engine.endpoint, 1200)
            : null
          online = {
            ready: Boolean(reachable),
            checked: Boolean(active.engine.endpoint),
            adapter: active.engine.adapter,
            endpoint: active.engine.endpoint || ''
          }
        }
        return sendJson(res, 200, {
          ok: true,
          registry: engine.registrySummary || null,
          hardware: engine.hardware || null,
          engines: engine.engines || [],
          active: engine.active || null,
          capabilities: capabilityState(registry),
          online,
          plugin: { name: 'dsh-vision-generation', version: '0.4.1', apiPath: prefix }
        })
      }

      if (method === 'POST' && route.startsWith('/engines/')) {
        const body = await readJsonBody(req)
        const action = route.slice('/engines/'.length)
        const args = { ...body, action }
        if (action === 'install') args.confirm = body.confirm === true
        return sendJson(res, 200, { ok: true, result: await callEngineTool(pluginConfig, args) })
      }

      if (method === 'POST' && route === '/catalog/search') {
        const body = await readJsonBody(req)
        const result = await searchCatalog({
          query: body.query || '',
          family: body.family || '',
          kind: body.kind || 'all',
          online: body.online !== false,
          limit: body.limit || 12
        })
        return sendJson(res, 200, { ok: true, ...result })
      }

      if (method === 'POST' && route.startsWith('/workflows/')) {
        const body = await readJsonBody(req)
        const action = route.slice('/workflows/'.length)
        return sendJson(res, 200, { ok: true, result: await callWorkflowTool(pluginConfig, { ...body, action }) })
      }

      if (method === 'GET' && route === '/capabilities') {
        const registry = ensureRegistry({ legacyConfig: cfg }).registry
        return sendJson(res, 200, { ok: true, capabilities: capabilityState(registry) })
      }

      if (method === 'POST' && route === '/capabilities/select') {
        const body = await readJsonBody(req)
        const registry = ensureRegistry({ legacyConfig: cfg }).registry
        const active = getActive(registry)
        const selection = {
          engineId: body.engineId || (active.engine && active.engine.id),
          capability: body.capability || body.capabilityId,
          modelId: body.modelId
        }
        setCapabilityBinding(registry, selection)
        const saved = writeRegistry(registry)
        return sendJson(res, 200, { ok: true, capabilities: capabilityState(saved) })
      }

      if (method === 'GET' && route === '/service/state') {
        return sendJson(res, 200, { ok: true, service: await getServiceState(cfg, 1200) })
      }

      if (method === 'POST' && (route === '/service/start' || route === '/start')) {
        const registry = ensureRegistry({ legacyConfig: cfg }).registry
        const active = getActive(registry)
        if (!active.engine) {
          return sendJson(res, 400, { ok: false, error: '还没有登记引擎，先在会话里让助手安装并登记 ComfyUI' })
        }
        const current = await getServiceState(cfg, 1200)
        if (current.state === 'stopping') {
          return sendJson(res, 409, { ok: false, error: 'ComfyUI 正在关闭，请稍后再启动', service: current })
        }
        if (current.online) {
          return sendJson(res, 200, { ok: true, alreadyRunning: true, service: current })
        }
        if (current.state === 'starting') {
          return sendJson(res, 202, { ok: true, alreadyStarting: true, service: current })
        }
        startService(cfg, { log: (msg) => logDebug('service', msg) }).catch(() => {})
        return sendJson(res, 202, {
          ok: true,
          service: { ...current, state: 'starting', error: null }
        })
      }

      if (method === 'POST' && route === '/service/stop') {
        try {
          const stopped = await stopService(cfg)
          return sendJson(res, 200, { ok: true, stopped, service: await getServiceState(cfg, 1200) })
        } catch (error) {
          if (error && error.name === 'ImagePluginError') {
            return sendJson(res, 409, {
              ok: false,
              error: renderFailureText(error),
              service: await getServiceState(cfg, 1200)
            })
          }
          throw error
        }
      }

      if (method === 'POST' && route === '/open') {
        const current = await getServiceState(cfg, 1200)
        if (!current.online || !current.url) {
          return sendJson(res, 409, {
            ok: false,
            error: 'ComfyUI 还没有运行，请先点“启动服务”',
            service: current
          })
        }
        const target = `${String(current.url).replace(/\/+$/, '')}/`
        const opened = openInDefaultBrowser(target)
        return sendJson(res, 200, { ok: true, url: target, opened, service: current })
      }

      if (method === 'POST' && route === '/vram/release') {
        const registry = ensureRegistry({ legacyConfig: cfg }).registry
        const engines = Array.isArray(registry && registry.engines) ? registry.engines : []
        const results = []
        for (const engine of engines) {
          results.push(await releaseEngineVram(engine, cfg))
        }
        const released = results.filter((item) => item.status === 'released').map((item) => item.engineId)
        const skipped = results
          .filter((item) => item.status === 'skipped')
          .map((item) => ({ engineId: item.engineId, reason: item.reason }))
        const failed = results
          .filter((item) => item.status === 'failed')
          .map((item) => ({ engineId: item.engineId, error: item.error || '未知错误' }))
        return sendJson(res, 200, {
          ok: true,
          text: formatVramReleaseText(engines, results),
          released,
          skipped,
          failed
        })
      }

      if (method === 'POST' && route === '/generate') {
        const body = await readJsonBody(req)
        const preflight = await evaluatePreflight({ config: cfg, mediaKind: 'image' })
        if (preflight.state !== 'ready') {
          return sendJson(res, 200, {
            ok: false,
            state: preflight.state,
            text: summarizePreflight(preflight),
            options: preflight.options || [],
            scaffold: preflight.scaffold || null,
            catalog: preflight.catalog || null,
            hardware: preflight.hardware || null
          })
        }
        const run = await runWorkflowGeneration({
          args: body,
          cwd: toolExecCwd(cfg),
          config: cfg,
          log: (msg) => logDebug('api', msg)
        })
        const formatted = formatResult(run)
        return sendJson(res, 200, {
          ok: true,
          name: path.basename(run.file),
          file: run.file,
          url: `${prefix}/image?file=${encodeURIComponent(run.file)}`,
          ...formatted
        })
      }

      if (method === 'POST' && route === '/generate-batch') {
        const body = await readJsonBody(req)
        const run = await runVariants({
          variants: body.variants || [],
          cwd: toolExecCwd(cfg),
          config: cfg,
          log: (msg) => logDebug('api', msg)
        })
        const results = run.results.map((item) => ({
          index: item.index,
          label: item.label,
          name: path.basename(item.file),
          file: item.file,
          url: `${prefix}/image?file=${encodeURIComponent(item.file)}`,
          seed: item.seed,
          width: item.width,
          height: item.height,
          durationMs: item.durationMs,
          gate: item.gate
        }))
        return sendJson(res, 200, { ok: true, totalMs: run.totalMs, results })
      }

      if (method === 'GET' && route === '/image') {
        const file = resolveImageFile(cfg, url)
        if (!file || !/\.(png|webp)$/i.test(file) || !fs.existsSync(file)) {
          return sendJson(res, 404, { ok: false, error: '图片不存在或路径不合法' })
        }
        const data = fs.readFileSync(file)
        res.writeHead(200, {
          'Content-Type': file.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/png',
          'Content-Length': data.length,
          'Cache-Control': 'no-store'
        })
        res.end(data)
        return
      }

      if (method === 'GET' && route === '/asset') {
        const asset = ASSETS[url.searchParams.get('name') || '']
        if (!asset) return sendJson(res, 404, { ok: false, error: '资源不存在' })
        const file = path.join(ASSET_DIR, asset.file)
        if (!fs.existsSync(file)) return sendJson(res, 404, { ok: false, error: '资源文件不存在' })
        const data = fs.readFileSync(file)
        res.writeHead(200, {
          'Content-Type': asset.type,
          'Content-Length': data.length,
          'Cache-Control': 'public, max-age=3600'
        })
        res.end(data)
        return
      }

      return sendJson(res, 404, { ok: false, error: `未知接口 ${method} ${route}` })
    } catch (error) {
      logDebug('api error', error.message)
      return sendJson(res, 500, { ok: false, error: renderFailureText(error) })
    }
  }

  return ctx.webServer.register({ kind: 'prefix', path: prefix, handler })
}
