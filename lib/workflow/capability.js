/**
 * 工作流能力推断（参考 dsh-dream-studio 的工作流模型层）。
 *
 * 输入可以是 ComfyUI API 格式的节点图（graph），也可以是本插件原有的
 * 引擎无关 IR。输出统一的 family / kind / modes / limits / tags，
 * 供注册表、工具选择、模型列表中文标签与生成路由使用。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const RESOURCES_DIR = path.resolve(HERE, '..', '..', 'resources')
export const WORKFLOW_TEMPLATE_DIR = path.join(RESOURCES_DIR, 'workflows')

/** ComfyUI 模型目录（按角色顺序列出，与 dream-studio 对齐并覆盖原插件角色）。 */
export const MODEL_FOLDERS = [
  'checkpoints',
  'unet',
  'diffusion_models',
  'clip',
  'text_encoders',
  'vae',
  'loras',
  'latent_upscale_models'
]

export const MODEL_ROLE_FOLDERS = {
  checkpoint: ['checkpoints'],
  unet: ['diffusion_models', 'unet'],
  clip: ['text_encoders', 'clip'],
  vae: ['vae'],
  lora: ['loras'],
  lora1: ['loras'],
  lora2: ['loras'],
  lora3: ['loras'],
  text_encoder: ['text_encoders', 'clip'],
  video_vae: ['vae'],
  audio_vae: ['vae'],
  interp: ['latent_upscale_models', 'upscale_models'],
  upscale: ['latent_upscale_models', 'upscale_models']
}

export const KIND_LABELS = {
  t2i: '文生图',
  i2i: '图生图',
  inpaint: '局部重绘',
  outpaint: '扩图',
  upscale: '图像放大',
  t2v: '文生视频',
  i2v: '图生视频',
  v2v: '视频转视频',
  flf2v: '首尾帧',
  ref2v: '参考生视频',
  continuation: '视频续写',
  'second-pass': '二采',
  'video-upscale': '视频放大',
  'video-interp': '视频补帧',
  other: '自定义工作流'
}

export const ALL_KINDS = Object.keys(KIND_LABELS)

export const FILM_KINDS = new Set(['t2v', 'i2v', 'v2v', 'flf2v', 'ref2v', 'continuation', 'second-pass', 'video-upscale', 'video-interp'])

const CAPABILITY_TAGS = [
  '文生图', '图生图', '参考图生图', '局部重绘', '扩图', '图像放大', '多图参考',
  '文生视频', '图生视频', '首尾帧', '参考生视频', '视频续写', '二采',
  '视频放大', '2K放大', '4K放大', '视频补帧', '关键帧引导', 'LoRA', '音频'
]

export function taskLabel(task) {
  return KIND_LABELS[task] || String(task || '工作流')
}

export function asGraph(source) {
  if (!source) return null
  if (source.graph && typeof source.graph === 'object') return source.graph
  if (source.ir && typeof source.ir === 'object') return null
  if (Array.isArray(source)) return null
  const proto = Object.getPrototypeOf(source)
  if (proto === null || proto === Object.prototype) {
    const values = Object.values(source)
    if (values.length && values.every((node) => node && typeof node === 'object' && (node.class_type || node.op))) return source
  }
  return null
}

export function classTypesOf(graph) {
  if (!graph || typeof graph !== 'object') return []
  return Object.values(graph)
    .map((node) => (node && (node.class_type || node.type)) || '')
    .filter(Boolean)
}

function countType(types, pattern) {
  return types.filter((type) => pattern.test(type)).length
}

export function familyOfGraph(graph) {
  const types = classTypesOf(graph)
  if (types.some((type) => /^MiniMaxH3|^MinimaxH3|MMH3/i.test(type))) return 'film'
  if (types.some((type) => /^(RelayVSR|VSRDecode)/i.test(type))) return 'video-upscale'
  if (types.some((type) => /^(FrameInterpolate|FrameInterpolationModelLoader)/i.test(type))) return 'video-interp'
  if (types.some((type) => /^(LoadVideo|LoadVideoUpload|VHS_LoadVideo)/i.test(type))) return 'film'
  if (types.some((type) => /^(DreamStudio_LatentLoad|TimeRiver_LatentLoad)/i.test(type))) return 'second-pass'
  if (types.some((type) => /^(LazySwitchKJ)/i.test(type)) && types.some((type) => /^ImageResizeKJv2$/i.test(type)) && !types.some((type) => /^MiniMaxH3Easy$/i.test(type))) return 'second-pass'
  if (types.some((type) => /^(SaveImage|SaveImageAdvanced)$/i.test(type))) return 'picture'
  return 'other'
}

export function modesOfGraph(graph) {
  const types = classTypesOf(graph)
  const film = types.some((type) => /^MiniMaxH3|^MinimaxH3/i.test(type))
  if (!film) return []
  const easy = types.some((type) => /^MiniMaxH3Easy$/i.test(type))
  return easy ? ['frames', 'reference'] : ['reference']
}

export function kindOfGraph(graph) {
  const types = classTypesOf(graph)
  const has = (re) => types.some((type) => re.test(type))
  if (has(/^(RelayVSRConditioning|VSRDecode|RelayVSR)/i) || (has(/^SaveVideo$/) && has(/^LoadVideo$/i) && has(/VSR/i))) return 'video-upscale'
  if (has(/^(FrameInterpolate|FrameInterpolationModelLoader)/i)) return 'video-interp'
  if (has(/^(DreamStudio_LatentLoad|TimeRiver_LatentLoad)/i)) return 'second-pass'
  if (has(/^SaveImage(Advanced)?$/i) && has(/^LoadImage$/i) && !has(/^EmptySD3LatentImage|^EmptyLatentImage/i)) return 'i2i'
  if (has(/^SaveImage(Advanced)?$/i)) return 't2i'
  if (has(/^SaveVideo$/) || has(/^CreateVideo$/)) {
    if (has(/^MiniMaxH3Easy$/)) {
      return has(/^MiniMaxH3MotionContext$/i) ? 'i2v' : 'i2v'
    }
    if (has(/^LoadVideo$/i) || has(/^LoadVideoUpload$/i) || has(/^VHS_LoadVideo/i)) return 'v2v'
    return 't2v'
  }
  if (has(/^MiniMaxH3Easy$/)) return 'i2v'
  if (has(/^LoadVideo$/i) || has(/^VHS_LoadVideo/i)) return 'v2v'
  return 'other'
}

export function limitsOfGraph(graph) {
  const types = classTypesOf(graph)
  const nodes = Object.values(graph || {})
  let mediaSlots = 0
  for (const node of nodes) {
    const inputs = (node && node.inputs) || {}
    for (const key of Object.keys(inputs)) {
      const match = /^media_(\d+)$/.exec(key)
      if (match) mediaSlots = Math.max(mediaSlots, Number(match[1]))
    }
  }
  const film = familyOfGraph(graph) === 'film'
  const picture = familyOfGraph(graph) === 'picture'
  const loadImages = countType(types, /^LoadImage$/i)
  return {
    referenceImages: film ? Math.max(mediaSlots, 10) : 0,
    pictureReferences: picture ? loadImages : 0,
    guideStages: countType(types, /^MiniMaxH3AddGuide$/i),
    loraSlots: countType(types, /^(LoraLoader|LoraLoaderModelOnly)$/i),
    secondPass: countType(types, /^LazySwitchKJ$/i) + countType(types, /SecondPass/i),
    continuation: types.some((type) => /^(MiniMaxH3MotionContext|LoadVideo)$/i.test(type)),
    hasAudio: types.some((type) => /Audio|audio_vae/i.test(type)),
    maxFrames: null
  }
}

export function tagsFor({ kind, family, modes, limits, explicit } = {}) {
  const tags = new Set()
  for (const tag of Array.isArray(explicit) ? explicit : []) if (tag) tags.add(String(tag))
  const label = KIND_LABELS[kind] || null
  if (label) tags.add(label)
  if (kind === 'i2v' && (modes || []).includes('frames')) tags.add('首尾帧')
  if (['i2v', 'ref2v', 'flf2v', 'v2v', 'continuation', 'keyframes'].includes(kind)) tags.add('图生视频')
  if ((limits && limits.guideStages) > 0 && (limits.guideStages > 1 || kind === 'i2v')) tags.add('关键帧引导')
  if ((limits && limits.loraSlots) > 0) tags.add('LoRA')
  if (limits && limits.hasAudio) tags.add('音频')
  if ((modes || []).includes('reference')) tags.add('参考生视频')
  if (kind === 'i2i') tags.add('图生图')
  // 依赖 limit 的标签在最前，功能标签随后，保持输出稳定
  return [...tags].sort((a, b) => {
    const ia = CAPABILITY_TAGS.indexOf(a)
    const ib = CAPABILITY_TAGS.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b, 'zh-Hans-CN')
  })
}

export function inferCapabilitiesFromGraph(graph, meta = {}) {
  const family = meta.family || familyOfGraph(graph)
  const kind = meta.kind || kindOfGraph(graph)
  const modes = Array.isArray(meta.modes) ? meta.modes : modesOfGraph(graph)
  const limits = { ...limitsOfGraph(graph), ...(meta.limits || {}) }
  const tags = tagsFor({ kind, family, modes, limits, explicit: meta.tags })
  return { family, kind, modes, limits, tags }
}

function tasksFromIr(ir) {
  if (!ir) return []
  if (Array.isArray(ir.tasks) && ir.tasks.length) return ir.tasks.map(String)
  const tasks = []
  if (ir.task) tasks.push(String(ir.task))
  const ops = (Array.isArray(ir.nodes) ? ir.nodes : []).map((node) => node && node.op).filter(Boolean)
  if (ops.includes('image.load') || ops.includes('vae.encode')) tasks.push('img2img')
  if (ops.includes('sample') && !tasks.length) tasks.push('t2i')
  return [...new Set(tasks)]
}

export function inferCapabilitiesFromIr(ir, meta = {}) {
  const tasks = tasksFromIr(ir)
  const task = meta.kind || (tasks.includes('inpaint') ? 'inpaint' : tasks.includes('img2img') ? 'i2i' : tasks.includes('upscale') ? 'upscale' : 't2i')
  const family = meta.family || (FILM_KINDS.has(task) ? 'film' : 'picture')
  const tags = tagsFor({ kind: task, family, modes: [], limits: {}, explicit: meta.tags })
  if (tasks.includes('img2img') && task === 't2i') tags.push('图生图')
  return { family, kind: task, modes: [], limits: { pictureReferences: tasks.includes('img2img') ? 1 : 0 }, tags: [...new Set(tags)] }
}

export function inferCapabilities(source, meta = {}) {
  const graph = asGraph(source)
  if (graph) return inferCapabilitiesFromGraph(graph, meta)
  const ir = source && source.ir ? source.ir : source
  if (ir && typeof ir === 'object') return inferCapabilitiesFromIr(ir, meta)
  return { family: meta.family || 'other', kind: meta.kind || 'other', modes: Array.isArray(meta.modes) ? meta.modes : [], limits: meta.limits || {}, tags: tagsFor({ kind: meta.kind || 'other', explicit: meta.tags }) }
}

/** 给工作流记录补齐能力字段（就地返回新对象，不改入参）。 */
export function decorateWorkflow(workflow) {
  const wf = workflow && typeof workflow === 'object' ? workflow : {}
  const graph = asGraph(wf)
  const source = graph || wf.ir
  const inferred = source ? inferCapabilities(source, { family: wf.family && wf.family !== 'generic' ? wf.family : undefined, kind: wf.kind || (graph ? undefined : wf.task), tags: wf.tags, modes: wf.modes, limits: wf.limits }) : null
  if (!inferred) {
    const tags = tagsFor({ kind: wf.task || 'other', explicit: wf.tags })
    return { ...wf, kind: wf.kind || wf.task || null, tags }
  }
  return {
    ...wf,
    family: wf.family && wf.family !== 'generic' ? wf.family : inferred.family,
    kind: wf.kind || inferred.kind,
    modes: Array.isArray(wf.modes) ? wf.modes : inferred.modes,
    limits: { ...(wf.limits || {}), ...inferred.limits },
    tags: tagsFor({ kind: wf.kind || inferred.kind, family: wf.family && wf.family !== 'generic' ? wf.family : inferred.family, modes: Array.isArray(wf.modes) ? wf.modes : inferred.modes, limits: { ...inferred.limits, ...(wf.limits || {}) }, explicit: wf.tags && wf.tags.length ? wf.tags : inferred.tags })
  }
}

export function loadTemplateManifest(dir = WORKFLOW_TEMPLATE_DIR) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'templates.json'), 'utf8'))
    return Array.isArray(raw.templates) ? raw.templates : []
  } catch {
    return []
  }
}

export function loadTemplateDefinitions(dir = WORKFLOW_TEMPLATE_DIR) {
  const manifest = loadTemplateManifest(dir)
  const out = []
  for (const meta of manifest) {
    const file = path.join(dir, meta.file)
    try {
      const graph = JSON.parse(fs.readFileSync(file, 'utf8'))
      const inferred = inferCapabilitiesFromGraph(graph, meta)
      out.push({ ...meta, ...inferred, graph })
    } catch {
      /* 模板文件缺失时跳过，不让注册表加载失败 */
    }
  }
  return out
}

export function findTemplate(name, dir = WORKFLOW_TEMPLATE_DIR) {
  return loadTemplateDefinitions(dir).find((item) => item.name === name || item.file === name) || null
}

export function tagsFromNested(obj) {
  const set = new Set()
  const walk = (value) => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value.tags)) for (const tag of value.tags) if (typeof tag === 'string') set.add(tag)
    for (const child of Object.values(value)) if (child && typeof child === 'object') walk(child)
  }
  walk(obj)
  return [...set]
}
