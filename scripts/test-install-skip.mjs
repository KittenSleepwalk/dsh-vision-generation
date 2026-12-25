/** 安装/登记离线校验：已有引擎目录 + skipDownload 时不得触网下载。 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const home = path.resolve('.testhome', `install-${Date.now().toString(36)}`)
fs.mkdirSync(home, { recursive: true })
process.env.USERPROFILE = home
process.env.HOME = home

const { createEngineTool } = await import('../lib/tools/engine.js')
const { evaluatePreflight } = await import('../lib/preflight.js')
const { readRegistry, getActive, ensureRegistry, REGISTRY_FILE } = await import('../lib/registry.js')

const root = path.join(home, 'engines', 'ComfyUI')
const files = {
  unet: 'qwen_image_2.1_int8_convrot.safetensors',
  clip: 'qwen3vl_8b_int8_convrot.safetensors',
  vae: 'qwen_image_2.1_vae_bf16.safetensors'
}
const folders = { unet: 'diffusion_models', clip: 'text_encoders', vae: 'vae' }
fs.mkdirSync(root, { recursive: true })
fs.writeFileSync(path.join(root, 'main.py'), '# fake\n', 'utf8')
for (const [role, file] of Object.entries(files)) {
  const dir = path.join(root, 'models', folders[role])
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, file), 'fake weight', 'utf8')
}

const tool = createEngineTool({})
const result = await tool.execute({
  action: 'install',
  frameworkId: 'comfyui',
  modelId: 'qwen-image-2.1-int8',
  root,
  skipDownload: true,
  confirm: true
}, { agent: { cwd: home } })

assert.equal(result.success, true, result.text)
const registry = readRegistry()
const { engine, model } = getActive(registry)
assert.ok(engine && engine.id, 'engine not registered')
assert.ok(model && model.id, 'model not registered')
assert.equal(model.workflows.length, 0, 'install must not fabricate a default workflow')
assert.ok(fs.existsSync(path.join(home, '.dsh-vision-generation', 'registry.json')))

const preflight = await evaluatePreflight({ config: {} })
assert.equal(preflight.state, 'workflow_required', `expected workflow_required, got ${preflight.state}: ${preflight.message}`)
assert.ok(preflight.scaffold && preflight.scaffold.ir, 'scaffold missing')

fs.writeFileSync(REGISTRY_FILE, '{ this is not json', 'utf8')
const corrupt = ensureRegistry()
assert.equal(corrupt.registry.corrupt, true, 'corrupt registry must stay corrupt, not be replaced by legacy migration')
const corruptPreflight = await evaluatePreflight({ config: {} })
assert.equal(corruptPreflight.state, 'registry_corrupt', `expected registry_corrupt, got ${corruptPreflight.state}`)
assert.ok(corruptPreflight.options.some((o) => o.id === 'rebuild_registry'), 'rebuild_registry option missing')

fs.rmSync(home, { recursive: true, force: true })
console.log('ok  install(skipDownload): registry written, no workflow; corrupt registry detected and not overwritten')
