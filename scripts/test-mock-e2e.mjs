/**
 * 端到端（无需 GPU/真实权重）：临时 HOME + 注册表 + mock ComfyUI。
 *
 * 覆盖：注册表 → 预检 ready → 工作流编译 → 提交 → 轮询 → 下载 → PNG 门禁 → sidecar。
 * 不覆盖：真实 ComfyUI 启动、模型下载、显存 OOM。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve('.testhome', `e2e-${Date.now().toString(36)}`)
fs.mkdirSync(root, { recursive: true })
// config.js 在模块加载时读 os.homedir()，所以必须在 import 之前改环境。
process.env.USERPROFILE = root
process.env.HOME = root

const { startMockComfy } = await import('../tests/mock-comfy.mjs')
const { createGenerateImageTool } = await import('../lib/tool.js')
const { writeRegistry, normalizeRegistry, normalizeEngine, normalizeModel, normalizeWorkflow } = await import('../lib/registry.js')
const { buildT2iIr } = await import('../lib/workflow/templates.js')
const { evaluatePreflight } = await import('../lib/preflight.js')

const comfyRoot = path.join(root, 'fake', 'ComfyUI')
const files = {
  unet: 'qwen_image_2.1_int8_convrot.safetensors',
  clip: 'qwen3vl_8b_int8_convrot.safetensors',
  vae: 'qwen_image_2.1_vae_bf16.safetensors'
}
const folders = { unet: 'diffusion_models', clip: 'text_encoders', vae: 'vae' }
fs.mkdirSync(comfyRoot, { recursive: true })
fs.writeFileSync(path.join(comfyRoot, 'main.py'), '# mock\n', 'utf8')
for (const [role, name] of Object.entries(files)) {
  const dir = path.join(comfyRoot, 'models', folders[role])
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), 'mock weight', 'utf8')
}

const mock = await startMockComfy()
const model = {
  id: 'mock-model',
  name: 'Mock Qwen',
  family: 'qwen-image',
  files,
  minVramGb: 8,
  source: 'test'
}
const workflow = {
  id: 'mock-t2i',
  name: 'Mock 文生图',
  task: 't2i',
  family: 'qwen-image',
  status: 'valid',
  source: 'test',
  ir: buildT2iIr({ model })
}
const engine = {
  id: 'mock-comfy',
  name: 'ComfyUI (mock)',
  adapter: 'comfyui',
  root: comfyRoot,
  endpoint: mock.baseUrl,
  models: [{ ...model, workflows: [workflow] }]
}
writeRegistry(normalizeRegistry({
  engines: [normalizeEngine(engine)],
  active: { engineId: 'mock-comfy', modelId: 'mock-model', workflowId: 'mock-t2i' }
}))

const preflight = await evaluatePreflight({ config: { keepComfyOutput: false } })
assert.equal(preflight.state, 'ready', `preflight should be ready, got ${preflight.state}: ${preflight.message}`)
assert.equal(preflight.compiled.nodeCount, 8)
assert.equal(preflight.workflow.id, 'mock-t2i')

const output = path.join(root, 'out', 'mock.png')
const tool = createGenerateImageTool({})
const result = await tool.execute({
  prompt: 'a small cat',
  width: 1024,
  height: 1024,
  steps: 4,
  seed: 42,
  output_path: output,
  single_image_ok: true
}, { cwd: root })

assert.equal(result.success, true, `generate failed: ${result.text}`)
assert.equal(result.state, 'ready')
assert.ok(fs.existsSync(output), 'output file missing')
assert.ok(fs.statSync(output).size > 8 * 1024, 'output too small, gate likely failed')
assert.ok(fs.existsSync(result.sidecar), `sidecar missing: ${result.sidecar}; files=${result.files}`)
assert.ok(mock.requests.some((r) => r.path === '/prompt'), 'prompt not submitted')
assert.ok(mock.requests.some((r) => r.path === '/view'), 'image not downloaded')
assert.equal(result.workflow.id, 'mock-t2i')
assert.equal(result.model.id, 'mock-model')

// API：/state 与 /generate、/image
const http = await import('node:http')
const { registerApi } = await import('../lib/api.js')
let apiHandler = null
registerApi({
  webServer: {
    register: ({ handler }) => {
      apiHandler = handler
      return () => {}
    }
  }
}, { outputDir: path.join(root, 'out') })
assert.ok(apiHandler, 'api handler not registered')
const apiServer = http.createServer(apiHandler)
await new Promise((resolve, reject) => {
  apiServer.once('error', reject)
  apiServer.listen(0, '127.0.0.1', resolve)
})
const apiBase = `http://127.0.0.1:${apiServer.address().port}/dsh-vision-generation/api`
const state = await (await fetch(`${apiBase}/state`)).json()
assert.equal(state.ok, true)
assert.equal(state.engines.length, 1)
assert.equal(state.online.ready, true)
const generated = await (await fetch(`${apiBase}/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ prompt: 'api cat', width: 1024, height: 1024, steps: 4, seed: 7, output_path: path.join(root, 'out', 'api.png') })
})).json()
assert.equal(generated.ok, true, JSON.stringify(generated))
const picture = await fetch(`${apiBase}/image?file=${encodeURIComponent(generated.file)}`)
assert.equal(picture.status, 200)
assert.match(picture.headers.get('content-type'), /image\/png/)
await new Promise((resolve) => apiServer.close(resolve))

await mock.close()
fs.rmSync(root, { recursive: true, force: true })
console.log('ok  mock e2e: registry → preflight → compile → submit → download → gate → sidecar')
