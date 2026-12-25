/**
 * Z-Image Turbo 离线编译与 catalog 推荐检查。
 * 真实 object_info 校验在安装完成后由 test-mock / 手工 validate 完成。
 */
import assert from 'node:assert/strict'
import { MODELS, rankModels } from '../lib/catalog.js'
import { buildT2iIr } from '../lib/workflow/templates.js'
import { compileWorkflow } from '../lib/workflow/compiler.js'

const model = MODELS.find((item) => item.id === 'z-image-turbo-int8')
assert.ok(model, 'catalog 缺少 z-image-turbo-int8')
assert.equal(model.family, 'z-image')
assert.equal(model.minVramGb, 12)
assert.deepEqual(model.files, {
  unet: 'split_files/diffusion_models/z_image_turbo_int8_convrot.safetensors',
  clip: 'split_files/text_encoders/qwen_3_4b_fp8_mixed.safetensors',
  vae: 'split_files/vae/ae.safetensors'
})

const ranked = rankModels(MODELS, { vramMb: 16376, limit: 5 })
assert.equal(ranked[0].id, 'z-image-turbo-int8', `16GB 推荐第一位应是 Z-Image，实际 ${ranked[0].id}`)

const ir = buildT2iIr({
  model,
  params: { width: 1024, height: 1024, steps: 8, cfgScale: 1, sampler: 'res_multistep', scheduler: 'simple' }
})
const compiled = compileWorkflow(ir, { model })
assert.equal(compiled.nodeCount, 10, `节点数 ${compiled.nodeCount}`)
for (const type of [
  'UNETLoader',
  'CLIPLoader',
  'VAELoader',
  'CLIPTextEncode',
  'ConditioningZeroOut',
  'ModelSamplingAuraFlow',
  'EmptySD3LatentImage',
  'KSampler',
  'VAEDecode',
  'PreviewImage'
]) {
  assert.ok(compiled.classTypes.includes(type), `缺少节点 ${type}`)
}
const clip = Object.values(compiled.workflow).find((node) => node.class_type === 'CLIPLoader')
assert.equal(clip.inputs.type, 'lumina2', 'CLIPLoader.type 应为 lumina2')
const ksampler = Object.values(compiled.workflow).find((node) => node.class_type === 'KSampler')
assert.equal(ksampler.inputs.steps, 8)
assert.equal(ksampler.inputs.cfg, 1)

console.log(JSON.stringify({
  ok: true,
  recommended: ranked.slice(0, 3).map((item) => ({ id: item.id, name: item.name, fit: item.fit })),
  nodeCount: compiled.nodeCount,
  classTypes: compiled.classTypes
}, null, 2))
