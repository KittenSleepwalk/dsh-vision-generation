/**
 * 释放显存接口与跨插件总线测试。
 * 全程使用临时 home + 本地 mock ComfyUI，不触碰真实注册表/真实 ComfyUI。
 * 运行：node scripts/test-vram-release.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.join(here, '..')

// 必须在动态 import lib/* 之前改 home：config.js 在模块加载时确定 CONFIG_DIR
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vision-vram-'))
process.env.USERPROFILE = tmpHome
process.env.HOME = tmpHome

function closePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

const freeBodies = []
let queueRunning = []
let failFree = false

const mock = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/system_stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ system: { comfyui_version: 'mock' }, devices: [{ name: 'mock-device' }] }))
    return
  }
  if (req.method === 'GET' && url.pathname === '/queue') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ queue_running: queueRunning, queue_pending: [] }))
    return
  }
  if (req.method === 'POST' && url.pathname === '/free') {
    freeBodies.push(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
    if (failFree) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('free failed')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{}')
    return
  }
  res.writeHead(404)
  res.end('not found')
})

await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
const mockBase = `http://127.0.0.1:${mock.address().port}`

const api = await import(pathToFileURL(path.join(rootDir, 'lib', 'api.js')).href)
const registryMod = await import(pathToFileURL(path.join(rootDir, 'lib', 'registry.js')).href)
const serverMod = await import(pathToFileURL(path.join(rootDir, 'lib', 'server.js')).href)

let handler = null
const dispose = api.registerApi({
  effect(fn) { return fn() },
  webServer: { register(route) { handler = route.handler; return () => {} } }
}, {})
assert.equal(typeof handler, 'function', 'registerApi 应返回路由 handler')

const offlinePort = await closePort()
const baseEngines = [
  { id: 'mock-comfy', name: '模拟引擎', adapter: 'comfyui', endpoint: mockBase, models: [] },
  { id: 'offline-comfy', name: '离线引擎', adapter: 'comfyui', endpoint: `http://127.0.0.1:${offlinePort}`, models: [] },
  { id: 'generic-engine', name: '其他引擎', adapter: 'generic', endpoint: mockBase, models: [] }
]
registryMod.writeRegistry({
  schemaVersion: 2,
  engines: baseEngines,
  active: { engineId: 'mock-comfy', modelId: null, workflowId: null }
})

function call(route) {
  const req = { method: 'POST', url: `/dsh-vision-generation/api${route}`, headers: {}, async *[Symbol.asyncIterator]() {} }
  const res = {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(chunk) { if (chunk) this.body += String(chunk) }
  }
  return handler(req, res).then(() => ({ status: res.status, json: JSON.parse(res.body) }))
}

// 1) 运行中的 comfyui 引擎被释放，离线/其他适配器被跳过，body 为 /free 标准参数
queueRunning = []
failFree = false
freeBodies.length = 0
let out = await call('/vram/release')
assert.equal(out.status, 200)
assert.equal(out.json.ok, true)
assert.deepEqual(out.json.released, ['mock-comfy'])
assert.deepEqual(out.json.failed, [])
assert.deepEqual(out.json.skipped.map((s) => s.engineId).sort(), ['generic-engine', 'offline-comfy'])
assert.equal(out.json.skipped.find((s) => s.engineId === 'offline-comfy').reason, 'offline')
assert.equal(out.json.skipped.find((s) => s.engineId === 'generic-engine').reason, 'unsupported')
assert.equal(freeBodies.length, 1, '/free 只应发给运行中的 comfyui 引擎')
assert.deepEqual(freeBodies[0], { unload_models: true, free_memory: true })
assert.match(out.json.text, /已释放显存：模拟引擎/)
assert.match(out.json.text, /未运行：离线引擎/)
assert.match(out.json.text, /不支持释放显存：其他引擎/)

// 2) 生成中（queue_running 非空）跳过，不调用 /free
queueRunning = [[1, 'running-prompt', {}, {}, []]]
freeBodies.length = 0
out = await call('/vram/release')
assert.equal(out.json.released.length, 0)
assert.equal(out.json.skipped.find((s) => s.engineId === 'mock-comfy').reason, 'busy')
assert.equal(freeBodies.length, 0, '生成中不得调用 /free')
assert.match(out.json.text, /正在生成中，未释放：模拟引擎/)

// 3) /free 失败进入 failed，ok 仍为 true（请求已处理），text 含失败原因
queueRunning = []
failFree = true
freeBodies.length = 0
out = await call('/vram/release')
assert.equal(out.json.ok, true)
assert.deepEqual(out.json.released, [])
assert.equal(out.json.failed[0].engineId, 'mock-comfy')
assert.match(out.json.text, /释放失败：模拟引擎/)

// 4) 没有运行中的引擎：不启动任何进程
failFree = false
registryMod.writeRegistry({
  schemaVersion: 2,
  engines: [{ id: 'empty-engine', name: '无地址引擎', adapter: 'comfyui', root: '', endpoint: '', models: [] }],
  active: { engineId: 'empty-engine', modelId: null, workflowId: null }
})
freeBodies.length = 0
out = await call('/vram/release')
assert.deepEqual(out.json.released, [])
assert.equal(out.json.skipped[0].reason, 'offline')
assert.equal(freeBodies.length, 0)
assert.equal(serverMod.ownedInfo(), null, '释放显存不得拉起 ComfyUI 进程')
assert.match(out.json.text, /没有运行中的生图\/视频引擎，无需释放/)
assert.match(out.json.text, /未运行：无地址引擎/)

// 5) 没有任何登记引擎
registryMod.writeRegistry({ schemaVersion: 2, engines: [], active: { engineId: null, modelId: null, workflowId: null } })
out = await call('/vram/release')
assert.equal(out.json.text, '还没有登记生图/视频引擎')
assert.deepEqual(out.json.released, [])

// 6) 客户端：注册总线 handler、单实例头部按钮、自愈接管
const clientSource = fs.readFileSync(path.join(rootDir, 'lib', 'client.js'), 'utf8')

function loadVisionClient(options = {}) {
  const registered = []
  const entries = options.slots && options.slots.entries ? options.slots.entries : []
  const listeners = new Map()
  const intervals = []
  const cleanups = []
  const fetchCalls = []
  const respond = options.respond || { ok: true, status: 200, body: { ok: true, text: '已释放显存：模拟引擎', failed: [] } }
  const fetchImpl = (url, init) => {
    fetchCalls.push({ url, method: (init && init.method) || 'GET', body: init && init.body })
    return Promise.resolve({
      ok: respond.ok !== false,
      status: respond.status || 200,
      text: async () => JSON.stringify(respond.body)
    })
  }
  const win = {
    __ModuleLoader__: { load(entry) { loaded.push(entry) } },
    fetch: fetchImpl,
    setTimeout: (fn) => { return setTimeout(fn, 0) },
    clearTimeout,
    setInterval: (fn) => { intervals.push(fn); return intervals.length },
    clearInterval: () => {}
  }
  const loaded = []
  const styleEls = []
  const document = {
    head: {
      appendChild(el) { el.parentNode = this; styleEls.push(el) },
      removeChild(el) { el.parentNode = null }
    },
    getElementById(id) { return styleEls.find((el) => el.id === id) || null },
    createElement(tag) { return { tagName: String(tag).toUpperCase(), id: '', textContent: '', parentNode: null } }
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial }),
    Fragment: 'Fragment'
  }
  const sandbox = {
    console,
    window: win,
    document,
    setTimeout: globalThis.setTimeout,
    clearTimeout,
    setInterval: win.setInterval,
    clearInterval: () => {},
    fetch: fetchImpl,
    Promise
  }
  vm.createContext(sandbox)
  vm.runInContext(clientSource, sandbox, { filename: 'client.js' })
  assert.equal(loaded.length, 1)
  const exports = loaded[0].factory((name) => {
    if (name === 'react') return React
    throw new Error('未知依赖：' + name)
  })
  const slots = {
    entriesOfSlot: (name) => (name === 'conversation.session.header.actions' ? entries : []),
    subscribe: (name, fn) => {
      const set = listeners.get(name) || new Set()
      set.add(fn)
      listeners.set(name, set)
      return () => set.delete(fn)
    },
    inject: (name, fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    register: (meta, component) => {
      const entry = { options: meta, component }
      entries.push(entry)
      registered.push({ meta, component })
      return () => {
        const idx = entries.indexOf(entry)
        if (idx >= 0) entries.splice(idx, 1)
      }
    }
  }
  const ctx = {
    locale: { register: () => {} },
    slots,
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') cleanups.push(d)
    }
  }
  exports.apply(ctx)
  return {
    win,
    registered,
    entries,
    intervals,
    cleanups,
    fetchCalls,
    headerEntries: () => entries.filter((e) => e.options && e.options.id === 'local-gpu-unload-ks'),
    dispose() { cleanups.splice(0).forEach((fn) => fn()) }
  }
}

// 6a. 空槽位：注册 handler + 挂上头部按钮；点击走总线，其他插件 handler 也被触发
{
  const env = loadVisionClient()
  const bus = env.win.__DSH_VRAM_RELEASE__
  assert.ok(bus, '应创建共享总线')
  assert.equal(bus.version, 1)
  assert.equal(typeof bus.handlers['vision-generation'], 'function')
  assert.equal(env.headerEntries().length, 1, '空槽位应挂上头部按钮')
  assert.equal(env.headerEntries()[0].options.name, 'conversation.session.header.actions')
  assert.equal(env.headerEntries()[0].options.order, 60)
  assert.equal(typeof env.headerEntries()[0].component, 'function')
  assert.equal(env.win.__ModuleLoader__ && true, true)

  // 直接调用 handler 等价于点击按钮触发的释放分支
  const own = await bus.handlers['vision-generation']()
  assert.deepEqual({ ...own }, { ok: true, message: '已释放显存：模拟引擎' })
  const lastCall = env.fetchCalls[env.fetchCalls.length - 1]
  assert.equal(lastCall.url, '/dsh-vision-generation/api/vram/release')
  assert.equal(lastCall.method, 'POST')

  let otherCalled = 0
  bus.register('other-plugin', async () => { otherCalled += 1; return { ok: true, message: 'ok' } })
  const agg = await bus.release()
  assert.equal(agg.ok, true)
  assert.equal(otherCalled, 1)
  assert.deepEqual(agg.results.map((r) => r.id).sort(), ['other-plugin', 'vision-generation'])

  env.dispose()
  assert.equal(bus.handlers['vision-generation'], undefined, '清理后应注销 handler')
}

// 6b. 已有 local-gpu-unload-ks：不重复注册；原持有者消失后自愈接管
{
  const foreign = { options: { id: 'local-gpu-unload-ks', order: 60 } }
  const entries = [foreign]
  const env = loadVisionClient({ slots: { entries } })
  assert.equal(env.headerEntries().length, 1, '已有同 id 按钮时不得重复注册')
  assert.equal(env.registered.filter((r) => r.meta.id === 'local-gpu-unload-ks').length, 0)
  entries.splice(entries.indexOf(foreign), 1)
  env.intervals.forEach((fn) => fn())
  assert.equal(env.headerEntries().length, 1, '原按钮消失后应自动补挂')
  assert.equal(env.headerEntries()[0].component.name, 'VramHeaderAction')
  env.dispose()
}

// 6c. 设置导航图标：与设置分区共用 id；图标用用户提供的简徽蒙版，并随 currentColor 着色
{
  const env = loadVisionClient()
  const section = env.registered.find((r) => r.meta.name === 'settings.section')
  const icon = env.registered.find((r) => r.meta.name === 'settings.section.icon')
  assert.ok(section, '应注册 settings.section')
  assert.ok(icon, '应注册 settings.section.icon')
  assert.equal(icon.meta.id, 'ks-image-generation')
  assert.equal(icon.meta.id, section.meta.id, '图标与分区必须共用同一个设置项 id')
  assert.equal(icon.meta.order, 120)
  assert.equal(icon.component.name, 'SigilMark')

  const vnode = icon.component({ size: 20 })
  const style = vnode.props.style
  assert.equal(style.width, 20)
  assert.equal(style.height, 20)
  assert.equal(style.position, 'relative')
  assert.equal(vnode.children.length, 2, '简徽应为线稿层 + 火焰层')
  const line = vnode.children[0].props.style
  const flame = vnode.children[1].props.style
  assert.equal(line.backgroundColor, 'currentColor')
  assert.equal(flame.backgroundColor, '#F47910')
  assert.match(String(line.WebkitMaskImage), /name=sigil-mark-line&v=3/)
  assert.match(String(flame.WebkitMaskImage), /name=sigil-mark-flame&v=3/)
  assert.equal(line.WebkitMaskSize, 'contain')
  assert.equal(flame.maskRepeat, 'no-repeat')

  for (const file of ['sigil-mark.png', 'sigil-mark-line.png', 'sigil-mark-flame.png']) {
    const asset = fs.readFileSync(path.join(rootDir, 'assets', file))
    assert.ok(asset.length > 1000, '简徽 PNG 不能是空文件：' + file)
    assert.equal(asset.subarray(1, 4).toString(), 'PNG')
  }
  const pngSize = (file) => {
    const b = fs.readFileSync(path.join(rootDir, 'assets', file))
    return [b.readUInt32BE(16), b.readUInt32BE(20)]
  }
  assert.deepEqual(pngSize('sigil-mark-line.png'), [456, 370], '线稿蒙版应紧裁为 456×370')
  assert.deepEqual(pngSize('sigil-mark-flame.png'), [456, 370], '火焰蒙版应与线稿同框 456×370')
  env.dispose()
}

mock.close()
registryMod.writeRegistry({ schemaVersion: 2, engines: [], active: { engineId: null, modelId: null, workflowId: null } })
fs.rmSync(tmpHome, { recursive: true, force: true })
dispose()
console.log('test-vram-release passed: host /vram/release + client bus/header + settings icon')
