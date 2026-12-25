/**
 * 无 GPU / 无权重冒烟测试：
 *   mock ComfyUI HTTP → 注册表 → 工作流校验 → 运行器 → 产物门禁。
 *
 * 运行：node tests/run-mock.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { startMockComfy } from './mock-comfy.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const workspace = path.resolve(here, '..')
const tempRoot = path.join(workspace, '.testhome', `mock-${process.pid}`)
const fakeRoot = path.join(tempRoot, 'fake')
const outputDir = path.join(tempRoot, 'out')

fs.rmSync(tempRoot, { recursive: true, force: true })
fs.mkdirSync(path.join(fakeRoot, 'ComfyUI', 'models', 'diffusion_models'), { recursive: true })
fs.mkdirSync(path.join(fakeRoot, 'ComfyUI', 'models', 'text_encoders'), { recursive: true })
fs.mkdirSync(path.join(fakeRoot, 'ComfyUI', 'models', 'vae'), { recursive: true })
fs.writeFileSync(path.join(fakeRoot, 'ComfyUI', 'main.py'), '# mock comfy entry\n')
fs.writeFileSync(path.join(fakeRoot, 'ComfyUI', 'models', 'diffusion_models', 'qwen_image_2.1_int8_convrot.safetensors'), '')
fs.writeFileSync(path.join(fakeRoot, 'ComfyUI', 'models', 'text_encoders', 'qwen3vl_8b_int8_convrot.safetensors'), '')
fs.writeFileSync(path.join(fakeRoot, 'ComfyUI', 'models', 'vae', 'qwen_image_2.1_vae_bf16.safetensors'), '')

// 必须在 import 配置/注册表模块之前改 home，避免读取真实用户目录。
process.env.USERPROFILE = tempRoot

const mock = await startMockComfy()
const { resolveConfig } = await import('../lib/config.js')
const { writeRegistry } = await import('../lib/registry.js')
const { buildDefaultWorkflow } = await import('../lib/workflow/templates.js')
const { validateWorkflow } = await import('../lib/workflow/validator.js')
const { ComfyClient } = await import('../lib/comfy.js')
const { runWorkflowGeneration } = await import('../lib/runner.js')

const model = {
  id: 'model-qwen-2.1-int8',
  name: 'Qwen-Image 2.1 INT8（mock）',
  family: 'qwen-image',
  files: {
    unet: 'qwen_image_2.1_int8_convrot.safetensors',
    clip: 'qwen3vl_8b_int8_convrot.safetensors',
    vae: 'qwen_image_2.1_vae_bf16.safetensors'
  },
  minVramGb: 12
}
const workflow = buildDefaultWorkflow({ model, source: 'test', name: 'mock t2i' })
const engine = {
  id: 'engine-mock',
  name: 'Mock ComfyUI',
  adapter: 'comfyui',
  root: fakeRoot,
  endpoint: mock.baseUrl,
  status: 'ready',
  version: '0.48.0-mock',
  models: [{ ...model, status: 'ready', workflows: [workflow] }]
}
writeRegistry({
  schemaVersion: 2,
  engines: [engine],
  active: { engineId: engine.id, modelId: model.id, workflowId: workflow.id }
})

const config = resolveConfig({ outputDir })
const client = new ComfyClient(mock.baseUrl)

const validation = await validateWorkflow({
  ir: workflow.ir,
  model,
  comfy: client,
  runtimeModels: {
    unet: ['qwen_image_2.1_int8_convrot.safetensors'],
    clip: ['qwen3vl_8b_int8_convrot.safetensors'],
    vae: ['qwen_image_2.1_vae_bf16.safetensors']
  }
})
assert.equal(validation.ok, true, JSON.stringify(validation.errors, null, 2))
assert.equal(validation.compiled.nodeCount, 8)

const run = await runWorkflowGeneration({
  args: { prompt: '一只坐在窗台上的猫，午后逆光', width: 1024, height: 1024, steps: 4, seed: 42 },
  cwd: tempRoot,
  config
})

assert.equal(fs.existsSync(run.file), true)
assert.ok(run.file.endsWith('.png'))
assert.equal(run.gate.passed, true, JSON.stringify(run.gate.checks, null, 2))
assert.equal(run.promptId, 'mock-prompt-1')
assert.equal(run.validation.ok, true)

const sidecar = JSON.parse(fs.readFileSync(run.sidecar, 'utf8'))
assert.equal(sidecar.mode, 'workflow')
assert.equal(sidecar.engine.adapter, 'comfyui')
assert.equal(sidecar.workflow.id, workflow.id)

const { createGenerateImageTool } = await import('../lib/tool.js')
const toolResult = await createGenerateImageTool().execute(
  { prompt: '一只猫', single_image_ok: true, steps: 2, seed: 7 },
  { agent: { cwd: tempRoot } }
)
assert.equal(toolResult.success, true, JSON.stringify(toolResult, null, 2))
assert.equal(toolResult.state, 'ready')
assert.ok(toolResult.path && fs.existsSync(toolResult.path))
assert.ok(Array.isArray(toolResult.files) && toolResult.files.length >= 1)

console.log(JSON.stringify({
  ok: true,
  file: run.file,
  bytes: fs.statSync(run.file).size,
  gate: run.gate.passed,
  nodes: validation.compiled.nodeCount,
  toolPath: toolResult.path,
  requests: mock.requests.map((item) => `${item.method} ${item.path}`),
  sidecarMode: sidecar.mode
}, null, 2))

await mock.close()
process.exit(0)
