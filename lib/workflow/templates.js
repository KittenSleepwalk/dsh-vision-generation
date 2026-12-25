/**
 * 工作流模板：给本机模型一个“能直接改”的起点，而不是从零写图。
 *
 * 模板只写 IR，不写引擎节点；换引擎/换模型时由 compiler + profile 决定原生节点。
 */

import { DEFAULT_PARAMS, IR_SCHEMA } from './ir.js'
import { profileForModel } from './profiles.js'

function filesOf(model) {
  return (model && model.files) || {}
}

function requireKeys(model, keys) {
  const files = filesOf(model)
  const missing = keys.filter((key) => !files[key])
  if (missing.length) {
    throw new Error(`模型 ${model && model.id ? model.id : '(未命名)'} 缺少文件字段：${missing.join(', ')}`)
  }
  return files
}

/**
 * 文生图 IR。
 * @param {object} input
 * @param {object} input.model 注册表里的 model（含 family/files）
 * @param {object} [input.profile] 可覆盖 profile
 * @param {object} [input.params] 默认参数
 * @param {string} [input.name]
 */
export function buildT2iIr(input) {
  const model = input.model || {}
  const profile = input.profile || profileForModel(model)
  const defaults = { ...DEFAULT_PARAMS, ...(profile.defaults || {}), ...(input.params || {}) }
  const nodes = []

  if (profile.loader === 'unet') {
    const files = requireKeys(model, ['unet', 'clip', 'vae'])
    nodes.push(
      { id: 'unet', op: 'model.load', role: 'unet', file: '$model.files.unet' },
      { id: 'clip', op: 'model.load', role: 'clip', file: '$model.files.clip' },
      { id: 'vae', op: 'model.load', role: 'vae', file: '$model.files.vae' }
    )
    if (!files.unet) throw new Error('缺少 unet 文件')
  } else {
    requireKeys(model, ['checkpoint'])
    nodes.push({ id: 'ckpt', op: 'checkpoint.load', file: '$model.files.checkpoint' })
  }

  const clipRef = profile.loader === 'unet' ? 'clip' : 'ckpt.clip'
  const modelRef = profile.loader === 'unet' ? 'unet' : 'ckpt.model'
  const vaeRef = profile.loader === 'unet' ? 'vae' : 'ckpt.vae'
  const zeroOut = profile.negative === 'zero_out'
  const sampleModelRef = profile.sampling ? 'sampling' : modelRef
  const negativeRef = zeroOut ? 'negative' : 'encode.negative'

  nodes.push({
    id: 'encode',
    op: 'text.encode',
    clip: clipRef,
    positive: '$prompt',
    ...(zeroOut ? {} : { negative: '$negative_prompt' })
  })
  if (zeroOut) nodes.push({ id: 'negative', op: 'conditioning.zero_out', conditioning: 'encode' })
  if (profile.sampling) nodes.push({ id: 'sampling', op: 'model.sampling', model: modelRef })
  nodes.push(
    {
      id: 'latent',
      op: 'latent.empty',
      width: '$width',
      height: '$height',
      batch: '$batch'
    },
    {
      id: 'sample',
      op: 'sample',
      model: sampleModelRef,
      positive: 'encode',
      negative: negativeRef,
      latent: 'latent',
      steps: '$steps',
      cfg: '$cfg',
      sampler: '$sampler',
      scheduler: '$scheduler',
      seed: '$seed',
      denoise: '$denoise'
    },
    { id: 'decode', op: 'vae.decode', samples: 'sample', vae: vaeRef },
    { id: 'save', op: 'save', images: 'decode', prefix: '$prefix', format: 'png' }
  )

  return {
    schema: IR_SCHEMA,
    task: 't2i',
    family: profile.id,
    name: input.name || `${model.name || profile.label} 文生图`,
    params: defaults,
    nodes
  }
}

/**
 * 图生图 IR（保留入口，给后续 edit_image 迁移用）。
 * image 参数是 ComfyUI input 目录里的文件名或绝对路径（由运行器复制）。
 */
export function buildImg2ImgIr(input) {
  const model = input.model || {}
  const profile = input.profile || profileForModel(model)
  const defaults = { ...DEFAULT_PARAMS, ...(profile.defaults || {}), denoise: 0.6, ...(input.params || {}) }
  const nodes = []

  if (profile.loader === 'unet') {
    requireKeys(model, ['unet', 'clip', 'vae'])
    nodes.push(
      { id: 'unet', op: 'model.load', role: 'unet', file: '$model.files.unet' },
      { id: 'clip', op: 'model.load', role: 'clip', file: '$model.files.clip' },
      { id: 'vae', op: 'model.load', role: 'vae', file: '$model.files.vae' }
    )
  } else {
    requireKeys(model, ['checkpoint'])
    nodes.push({ id: 'ckpt', op: 'checkpoint.load', file: '$model.files.checkpoint' })
  }

  const clipRef = profile.loader === 'unet' ? 'clip' : 'ckpt.clip'
  const modelRef = profile.loader === 'unet' ? 'unet' : 'ckpt.model'
  const vaeRef = profile.loader === 'unet' ? 'vae' : 'ckpt.vae'
  const zeroOut = profile.negative === 'zero_out'
  const sampleModelRef = profile.sampling ? 'sampling' : modelRef
  const negativeRef = zeroOut ? 'negative' : 'encode.negative'

  nodes.push({ id: 'input', op: 'image.load', image: '$image' })
  nodes.push({ id: 'encoded', op: 'vae.encode', image: 'input.image', vae: vaeRef })
  nodes.push({
    id: 'encode',
    op: 'text.encode',
    clip: clipRef,
    positive: '$prompt',
    ...(zeroOut ? {} : { negative: '$negative_prompt' })
  })
  if (zeroOut) nodes.push({ id: 'negative', op: 'conditioning.zero_out', conditioning: 'encode' })
  if (profile.sampling) nodes.push({ id: 'sampling', op: 'model.sampling', model: modelRef })
  nodes.push(
    {
      id: 'sample',
      op: 'sample',
      model: sampleModelRef,
      positive: 'encode',
      negative: negativeRef,
      latent: 'encoded',
      steps: '$steps',
      cfg: '$cfg',
      sampler: '$sampler',
      scheduler: '$scheduler',
      seed: '$seed',
      denoise: '$denoise'
    },
    { id: 'decode', op: 'vae.decode', samples: 'sample', vae: vaeRef },
    { id: 'save', op: 'save', images: 'decode', prefix: '$prefix', format: 'png' }
  )

  return {
    schema: IR_SCHEMA,
    task: 'img2img',
    family: profile.id,
    name: input.name || `${model.name || profile.label} 图生图`,
    params: defaults,
    nodes
  }
}

/** 注册表里的 workflow 条目（带 id/状态，便于 UI 与工具存储）。 */
export function buildDefaultWorkflow(input) {
  const model = input.model || {}
  const ir = input.task === 'img2img' ? buildImg2ImgIr({ ...input, model }) : buildT2iIr({ ...input, model })
  const id = input.id || `t2i-${String(model.family || 'generic').replace(/[^a-z0-9._-]+/gi, '-')}`
  return {
    id,
    name: input.name || ir.name,
    task: ir.task,
    family: ir.family,
    ir,
    status: 'unvalidated',
    source: input.source || 'template',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
}

/** 给工具返回的“脚手架”：IR + 一句怎么改。 */
export function buildScaffold(input) {
  const workflow = buildDefaultWorkflow(input)
  return {
    workflowId: workflow.id,
    name: workflow.name,
    task: workflow.task,
    family: workflow.family,
    ir: workflow.ir,
    hint: '这是可用的起点。通常只需改 params 默认值，或增删节点；保存前先调用 workflow.validate。'
  }
}
