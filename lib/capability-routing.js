/**
 * 能力路由：图/视频生成只按「文生图 / 图生图 / 文生视频 / 图生视频」四类能力选模型。
 *
 * 选中的是模型，不是某一个工作流；具体工作流仍由 args.task（以及参数体现的
 * 媒体形态）在模型内匹配。v2v、续写、二采、补帧等高级任务继续由旧的任务
 * 搜索路径处理。本模块不依赖 registry.js，避免和注册表 normalize 形成环。
 */

import { CODES, ImagePluginError } from './errors.js'

export const CAPABILITIES_VERSION = 1

export const CAPABILITIES = [
  { id: 't2i', label: '文生图', description: '用文字描述生成图片。' },
  { id: 'i2i', label: '图生图', description: '以已有图片为输入，进行编辑、局部重绘、扩图、放大或参考图生图。' },
  { id: 't2v', label: '文生视频', description: '用文字描述生成视频。' },
  { id: 'i2v', label: '图生视频', description: '以首帧、尾帧、参考图或关键帧生成视频。' }
]

export const CAPABILITY_IDS = CAPABILITIES.map((item) => item.id)
export const CAPABILITY_LABELS = Object.fromEntries(CAPABILITIES.map((item) => [item.id, item.label]))

export const CAPABILITY_TASKS = {
  t2i: ['t2i'],
  i2i: ['i2i', 'inpaint', 'outpaint', 'upscale', 'ref2i'],
  t2v: ['t2v'],
  i2v: ['i2v', 'flf2v', 'ref2v', 'keyframes']
}

const TASK_TO_CAPABILITY = new Map()
for (const capabilityId of CAPABILITY_IDS) {
  for (const task of CAPABILITY_TASKS[capabilityId]) TASK_TO_CAPABILITY.set(task, capabilityId)
}

const TASK_ALIASES = {
  t2i: 't2i', text2img: 't2i', txt2img: 't2i', 'text-to-image': 't2i',
  i2i: 'i2i', img2img: 'i2i', image2image: 'i2i', 'image-to-image': 'i2i', edit: 'i2i', 'image-edit': 'i2i',
  inpaint: 'inpaint', outpaint: 'outpaint', upscale: 'upscale', 'image-upscale': 'upscale', ref2i: 'ref2i',
  t2v: 't2v', text2video: 't2v', 'text-to-video': 't2v',
  i2v: 'i2v', image2video: 'i2v', 'image-to-video': 'i2v',
  flf2v: 'flf2v', 'first-last': 'flf2v', 'first-last-frame': 'flf2v', 'first-to-last': 'flf2v',
  ref2v: 'ref2v', reference: 'ref2v', 'reference-to-video': 'ref2v',
  v2v: 'v2v', video2video: 'v2v', 'video-to-video': 'v2v',
  continuation: 'continuation', 'video-continuation': 'continuation',
  keyframes: 'keyframes', keyframe: 'keyframes',
  'second-pass': 'second-pass', secondpass: 'second-pass', refine: 'second-pass',
  'video-upscale': 'video-upscale', 'video-interp': 'video-interp', interpolate: 'video-interp',
  video: 'video'
}

const TAG_WORDS = {
  t2i: '文生图',
  i2i: '图生图',
  inpaint: '局部重绘',
  outpaint: '扩图',
  upscale: '放大',
  ref2i: '参考图生图',
  t2v: '文生视频',
  i2v: '图生视频',
  flf2v: '首尾帧',
  ref2v: '参考',
  keyframes: '关键帧引导',
  v2v: '视频转视频',
  continuation: '续写',
  'second-pass': '二采',
  'video-upscale': '视频放大',
  'video-interp': '补帧'
}

/** 任务别名归一：把常见的 img2img / image2video 等别名映射到工作流 kind。 */
export function normalizeTaskName(task) {
  const raw = String(task || '').trim().toLowerCase()
  return TASK_ALIASES[raw] || raw
}

export function capabilityForTask(task) {
  return TASK_TO_CAPABILITY.get(normalizeTaskName(task)) || null
}

function listHas(value) {
  return value !== undefined && value !== null && value !== '' && (!Array.isArray(value) || value.length > 0)
}

export function hasMediaArgs(args = {}) {
  return listHas(args.references) || listHas(args.reference) || listHas(args.images) || listHas(args.image)
    || Boolean(args.first_frame || args.firstFrame) || Boolean(args.last_frame || args.lastFrame)
    || listHas(args.keyframes) || Boolean(args.video || args.source_video)
    || Boolean(args.continuationFrom || args.continuation_from)
}

/**
 * 推断本次生成应走哪一类能力。显式 task 永远优先；未给 task 时按工具类型
 * 与媒体参数推断。仍无法判断时返回 null，交给旧路径处理。
 */
export function inferGenerationTask(mediaKind, args = {}) {
  const explicit = normalizeTaskName(args.task)
  if (explicit) return explicit
  if (mediaKind === 'video') {
    if (args.continuationFrom || args.continuation_from) return 'continuation'
    if (listHas(args.video) || listHas(args.source_video)) return 'v2v'
    if (listHas(args.keyframes)) return 'keyframes'
    if ((args.first_frame || args.firstFrame) && (args.last_frame || args.lastFrame)) return 'flf2v'
    if (listHas(args.references) || listHas(args.reference)) return 'ref2v'
    if (args.first_frame || args.firstFrame || listHas(args.images) || args.image) return 'i2v'
    return 't2v'
  }
  if (mediaKind === 'image') {
    if (args.mask !== undefined && args.mask !== null && args.mask !== '') return 'inpaint'
    if (listHas(args.images) || args.image) return 'i2i'
    if (listHas(args.references) || listHas(args.reference)) return 'ref2i'
    return 't2i'
  }
  return null
}

export function capabilityForGeneration(mediaKind, args = {}) {
  return capabilityForTask(inferGenerationTask(mediaKind, args))
}

function taskAliases(task) {
  if (task === 'video') return ['t2v', 'i2v', 'flf2v', 'ref2v']
  if (['flf2v', 'keyframes', 'continuation'].includes(task)) return [task, 'i2v']
  if (task === 'ref2i') return ['ref2i', 'i2i']
  return [task]
}

function workflowMatchesTask(workflow, task) {
  if (!workflow) return false
  const alias = taskAliases(task)
  if (alias.includes(workflow.kind) || alias.includes(workflow.task)) return true
  const wanted = alias.map((item) => TAG_WORDS[item]).filter(Boolean)
  if (!wanted.length) return false
  return Array.isArray(workflow.tags)
    && workflow.tags.some((tag) => wanted.some((word) => String(tag).includes(word)))
}

/** 在某个模型的工作流里按任务选一个；未命中返回 null。 */
export function matchWorkflowByTask(workflows, args = {}) {
  const task = normalizeTaskName(typeof args === 'string' ? args : args.task)
  if (!task || !Array.isArray(workflows) || !workflows.length) return null
  // 精确任务优先：模型同时有 i2v 与 flf2v 时，首尾帧不能被排在前面的通用 i2v 截走；
  // 只有没有精确工作流时才退回别名（flf2v→i2v、ref2i→i2i）。
  const exact = workflows.find((wf) => wf
    && (normalizeTaskName(wf.kind) === task || normalizeTaskName(wf.task) === task))
  if (exact) return exact
  return workflows.find((wf) => workflowMatchesTask(wf, task)) || null
}

export function modelWorkflowCountForTask(model, task) {
  if (!model || !Array.isArray(model.workflows)) return 0
  const alias = taskAliases(normalizeTaskName(task))
  return model.workflows.filter((wf) => wf && (alias.includes(wf.kind) || alias.includes(wf.task))).length
}

export function modelSupportsCapability(model, capabilityId) {
  const tasks = CAPABILITY_TASKS[capabilityId]
  if (!tasks || !model) return false
  return tasks.some((task) => Boolean(matchWorkflowByTask(model.workflows, task)))
}

export function capabilityWorkflowCount(model, capabilityId) {
  const tasks = CAPABILITY_TASKS[capabilityId] || []
  if (!model || !Array.isArray(model.workflows)) return 0
  // 同一套工作流可能同时匹配分类里的多个任务（flf2v 与 i2v 共用、ref2i 与 i2i 共用）；
  // 设置页显示的是"几套工作流"，必须按工作流去重，不能按任务累加。
  const ids = new Set()
  for (const task of tasks) {
    for (const workflow of model.workflows) {
      if (workflowMatchesTask(workflow, task)) ids.add(workflow.id || workflow)
    }
  }
  return ids.size
}

export function normalizeCapabilities(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [engineId, groups] of Object.entries(raw)) {
    if (!engineId || !groups || typeof groups !== 'object' || Array.isArray(groups)) continue
    const clean = {}
    for (const capabilityId of CAPABILITY_IDS) {
      const entry = groups[capabilityId]
      const modelId = entry && typeof entry === 'object' ? entry.modelId : (typeof entry === 'string' ? entry : null)
      if (typeof modelId === 'string' && modelId) clean[capabilityId] = { modelId }
    }
    if (Object.keys(clean).length) out[engineId] = clean
  }
  return out
}

function findEngineIn(registry, engineId) {
  return registry && Array.isArray(registry.engines)
    ? registry.engines.find((engine) => engine.id === engineId) || null
    : null
}

function findModelIn(engine, modelId) {
  return engine && Array.isArray(engine.models)
    ? engine.models.find((model) => model.id === modelId) || null
    : null
}

/**
 * 旧注册表没有能力选择。首次读取时，把 active 模型支持的能力各绑定一次。
 * 只执行一次；之后没有绑定就是用户尚未选择，不会自动补选。
 */
export function migrateCapabilities(registry) {
  if (!registry || typeof registry !== 'object') return false
  if (Number(registry.capabilitiesVersion) >= CAPABILITIES_VERSION) return false
  const capabilities = normalizeCapabilities(registry.capabilities)
  const engineId = registry.active && registry.active.engineId
  const modelId = registry.active && registry.active.modelId
  const engine = findEngineIn(registry, engineId)
  const model = findModelIn(engine, modelId)
  if (engine && model) {
    for (const capabilityId of CAPABILITY_IDS) {
      if (!capabilities[engine.id] || !capabilities[engine.id][capabilityId]) {
        if (!modelSupportsCapability(model, capabilityId)) continue
        if (!capabilities[engine.id]) capabilities[engine.id] = {}
        capabilities[engine.id][capabilityId] = { modelId: model.id }
      }
    }
  }
  registry.capabilities = capabilities
  registry.capabilitiesVersion = CAPABILITIES_VERSION
  return true
}

export function bindingForCapability(registry, engineId, capabilityId) {
  const group = registry && registry.capabilities && registry.capabilities[engineId]
  const entry = group && group[capabilityId]
  return entry && typeof entry.modelId === 'string' ? entry.modelId : null
}

export function validateCapabilityBinding(registry, selection = {}) {
  const engineId = String(selection.engineId || '').trim()
  const capability = String(selection.capability || selection.capabilityId || '').trim()
  const modelId = String(selection.modelId || '').trim()
  if (!CAPABILITY_IDS.includes(capability)) {
    throw new ImagePluginError(CODES.BAD_ARGS, `未知能力分类：${capability || '（空）'}`, '分类只能是 t2i / i2i / t2v / i2v')
  }
  const engine = findEngineIn(registry, engineId)
  if (!engine) throw new ImagePluginError(CODES.BAD_ARGS, `引擎不存在：${engineId || '（空）'}`, '先在会话里让助手安装并登记引擎')
  const model = findModelIn(engine, modelId)
  if (!model) throw new ImagePluginError(CODES.BAD_ARGS, `模型不存在：${modelId || '（空）'}`, '重新选择模型')
  if (!modelSupportsCapability(model, capability)) {
    throw new ImagePluginError(
      CODES.BAD_ARGS,
      `模型「${model.name}」不支持「${CAPABILITY_LABELS[capability]}」`,
      '在该分类下选择支持此能力的模型，或为模型导入对应工作流'
    )
  }
  return { engine, model, capability }
}

/** 写入一个分类的模型选择。返回更新后的 registry。 */
export function setCapabilityBinding(registry, selection = {}) {
  const { engine, model, capability } = validateCapabilityBinding(registry, selection)
  const capabilities = normalizeCapabilities(registry.capabilities)
  if (!capabilities[engine.id]) capabilities[engine.id] = {}
  capabilities[engine.id][capability] = { modelId: model.id }
  registry.capabilities = capabilities
  return registry
}

/**
 * 当前引擎的四类能力与可选模型。只暴露分类和已渲染的模型，不让前端解析工作流。
 * 无效的旧绑定保留在 selectedModelId 里，由前端显示“需重新选择”，不静默改选。
 */
export function capabilityState(registry) {
  const engines = registry && Array.isArray(registry.engines) ? registry.engines : []
  const active = (registry && registry.active) || {}
  const engine = findEngineIn(registry, active.engineId) || engines[0] || null
  const groups = CAPABILITIES.map((capability) => {
    const selectedModelId = engine ? bindingForCapability(registry, engine.id, capability.id) : null
    const boundModel = selectedModelId ? findModelIn(engine, selectedModelId) : null
    const selectedModelName = boundModel ? boundModel.name : null
    const selectedValid = Boolean(boundModel && modelSupportsCapability(boundModel, capability.id))
    const options = (engine ? engine.models || [] : [])
      .filter((model) => modelSupportsCapability(model, capability.id))
      .map((model) => ({
        id: model.id,
        name: model.name,
        workflowCount: capabilityWorkflowCount(model, capability.id)
      }))
    return {
      id: capability.id,
      label: capability.label,
      description: capability.description,
      selectedModelId,
      selectedModelName,
      selectedValid,
      options
    }
  })
  return {
    engineId: engine ? engine.id : null,
    engineName: engine ? engine.name : null,
    groups,
    readyCount: groups.filter((group) => group.selectedValid).length,
    totalCount: groups.length
  }
}

/**
 * 解析生成目标：先看显式 workflowId；再按任务归属的四类能力找当前引擎的
 * 绑定模型；属于四类能力但未绑定/失效就报错，不跨模型或回退 active。返回
 * null 表示不属于四类能力（高级任务），调用方走旧的任务搜索路径。
 */
export function resolveCapabilityTarget(registry, active, args = {}, options = {}) {
  const mediaKind = options.mediaKind
  const task = inferGenerationTask(mediaKind, args)
  if (!task) return null
  const capability = capabilityForTask(task)
  if (!capability) return null
  const engine = active && active.engine
  if (!engine) return null
  const modelId = bindingForCapability(registry, engine.id, capability)
  if (!modelId) {
    throw new ImagePluginError(
      CODES.BAD_ARGS,
      `还没有为「${CAPABILITY_LABELS[capability]}」选择模型`,
      '打开 DSH 设置 → 图像与视频生成 → 能力簿，为这个分类选择一个模型'
    )
  }
  const model = findModelIn(engine, modelId)
  if (!model) {
    throw new ImagePluginError(
      CODES.BAD_ARGS,
      `「${CAPABILITY_LABELS[capability]}」选择的模型已不存在：${modelId}`,
      '打开 DSH 设置 → 图像与视频生成 → 能力簿，重新选择模型'
    )
  }
  if (!modelSupportsCapability(model, capability)) {
    throw new ImagePluginError(
      CODES.BAD_ARGS,
      `模型「${model.name}」不再支持「${CAPABILITY_LABELS[capability]}」`,
      '打开 DSH 设置 → 图像与视频生成 → 能力簿，重新选择模型或补回对应工作流'
    )
  }
  const workflow = matchWorkflowByTask(model.workflows, { ...args, task })
  if (!workflow) {
    throw new ImagePluginError(
      CODES.WORKFLOW_INVALID,
      `模型「${model.name}」没有可用于任务 ${task} 的工作流`,
      `在「${CAPABILITY_LABELS[capability]}」分类改选支持该任务的模型，或导入对应工作流`
    )
  }
  return { model, workflow, capability, task }
}

export { CAPABILITIES as CAPABILITY_GROUPS }
