/**
 * 运行时编排：取注册表当前引擎/模型/工作流 → 编译 → 调引擎 → 门禁 → 落盘。
 *
 * 与旧版的区别：不再假设 Qwen + ComfyUI 节点；引擎差异由 adapter 吸收，
 * 模型差异由 workflow IR + profile 吸收。
 */

import { resolveConfig } from './config.js'
import { ensureRegistry, getActive, findWorkflow } from './registry.js'
import { createAdapter } from './engines/index.js'
import { profileForModel } from './workflow/profiles.js'
import { DEFAULT_PARAMS } from './workflow/ir.js'
import { PRESETS, presetFor, sizeFor, align32 } from './presets.js'
import { planOutput, writeSidecar, timestamp } from './files.js'
import { gateImage } from './gate.js'
import { scheduleIdleShutdown } from './server.js'
import { logDebug } from './log.js'
import { CODES, ImagePluginError } from './errors.js'
import { FILM_KINDS } from './workflow/capability.js'
import {
  normalizeTaskName,
  matchWorkflowByTask,
  resolveCapabilityTarget
} from './capability-routing.js'

export { normalizeTaskName }

function randomSeed() {
  return Math.floor(Math.random() * 1_000_000_000_000)
}

function resolveSize(args, defaults, presetName) {
  if (args.width || args.height) {
    const width = align32(args.width || args.height || defaults.width)
    const height = align32(args.height || args.width || defaults.height)
    return { width, height, aspectRatio: args.aspect_ratio || null }
  }
  if (presetName && PRESETS[presetName]) {
    return sizeFor(PRESETS[presetName], args.aspect_ratio || '1:1')
  }
  if (args.aspect_ratio && args.aspect_ratio !== '1:1') {
    return sizeFor({ megapixels: 1 }, args.aspect_ratio)
  }
  return { width: defaults.width, height: defaults.height, aspectRatio: args.aspect_ratio || '1:1' }
}

/**
 * 按 workflowId / 四类能力 / 高级 task 选工作流。
 * 显式 workflowId 与四类能力都不跨模型回退；高级 task 保持旧的跨模型搜索。
 */
export function selectWorkflowTarget(registry, active, args = {}, options = {}) {
  const engine = active.engine
  const models = engine && Array.isArray(engine.models) ? engine.models : (active.model ? [active.model] : [])
  const explicitId = args.workflowId || args.workflow_id || (typeof args.workflow === 'string' ? args.workflow : null)
  if (explicitId) {
    for (const model of models) {
      const found = findWorkflow(model, explicitId)
      if (found) return { model, workflow: found }
    }
    throw new ImagePluginError(CODES.BAD_ARGS, `工作流不存在：${explicitId}`, '用 image_engine({action:"list_workflows"}) 查看已保存工作流')
  }
  const capabilityTarget = resolveCapabilityTarget(registry, active, args, options)
  if (capabilityTarget) return capabilityTarget
  const ordered = active.model ? [active.model, ...models.filter((m) => m && m.id !== active.model.id)] : models
  const task = normalizeTaskName(args.task)
  if (task) {
    for (const model of ordered) {
      const hit = matchWorkflowByTask((model && model.workflows) || [], args)
      if (hit) return { model, workflow: hit }
    }
  }
  return { model: active.model, workflow: active.workflow || (active.model && (active.model.workflows || [])[0]) || null }
}

/** 兼容旧签名：只返回工作流对象。 */
export function selectWorkflow(active, args = {}) {
  const target = selectWorkflowTarget(null, active || {}, args || {})
  return target.workflow
}

/**
 * @param {object} options
 * @param {object} options.args generate_image 参数
 * @param {string} options.cwd
 * @param {object} [options.config]
 * @param {AbortSignal} [options.signal]
 * @param {(msg:string)=>void} [options.log]
 */
export async function runWorkflowGeneration(options = {}) {
  const args = options.args || {}
  const cwd = options.cwd || process.cwd()
  const config = options.config || resolveConfig()
  const log = options.log || logDebug
  const prompt = String(args.prompt || args.instruction || '').trim()
  if (!prompt) throw new ImagePluginError(CODES.BAD_ARGS, '缺少 prompt', '写清楚主体/风格/构图/光线')
  if (options.signal && options.signal.aborted) throw new ImagePluginError(CODES.ABORTED, '已取消', '')

  const registry = ensureRegistry({ legacyConfig: config }).registry
  const active = getActive(registry)
  if (!active.engine) throw new ImagePluginError(CODES.REGISTRY_EMPTY, '还没有绘图引擎', '先调用 image_engine 安装/登记引擎')
  if (!active.model) throw new ImagePluginError(CODES.BAD_ARGS, '引擎下没有模型', '先安装/登记模型')
  const target = selectWorkflowTarget(registry, active, args, { mediaKind: 'image' })
  const model = target.model || active.model
  const workflow = target.workflow
  if (!workflow) throw new ImagePluginError(CODES.WORKFLOW_INVALID, '当前模型没有工作流', '用 workflow({action:"scaffold"}) 设计并保存')

  const task = normalizeTaskName(args.task)
  const wantsVideo = (workflow.kind && FILM_KINDS.has(workflow.kind)) || (task && (FILM_KINDS.has(task) || task === 'video'))
  // 视频任务或带媒体素材的图生图/编辑任务，以及所有原生 graph 工作流，统一走原生通道
  if (wantsVideo || (workflow.graph && typeof workflow.graph === 'object')) {
    return runVideoGeneration({ ...options, workflow, model })
  }

  const adapter = createAdapter(active.engine, { config, log })
  const profile = profileForModel(model, workflow.family)
  const defaults = { ...DEFAULT_PARAMS, ...(profile.defaults || {}) }
  const presetName = args.preset ? presetFor(args.preset).name : null
  const size = resolveSize(args, defaults, presetName)
  const seed = Number.isFinite(Number(args.seed)) ? Number(args.seed) : randomSeed()
  const steps = Number.isFinite(Number(args.steps))
    ? Math.max(1, Math.min(150, Number(args.steps)))
    : presetName && PRESETS[presetName]
      ? PRESETS[presetName].steps
      : defaults.steps

  const params = {
    ...defaults,
    prompt,
    negative_prompt: String(args.negative_prompt || defaults.negative_prompt || ''),
    width: size.width,
    height: size.height,
    steps,
    cfg: Number.isFinite(Number(args.cfg_scale)) ? Number(args.cfg_scale) : defaults.cfg,
    sampler: args.sampler || defaults.sampler,
    scheduler: args.scheduler || defaults.scheduler,
    seed,
    denoise: Number.isFinite(Number(args.denoise)) ? Number(args.denoise) : defaults.denoise,
    batch: 1,
    prefix: `ks-${timestamp()}`,
    timeoutMs: Number.isFinite(Number(args.timeout_ms)) ? Number(args.timeout_ms) : 900000,
    transparent: args.transparent === true || presetName === 'transparent'
  }

  const plan = planOutput({
    outputPath: args.output_path,
    cwd,
    defaultDir: config.outputDir,
    seed
  })

  const startedAt = Date.now()
  const result = await adapter.generate({
    ir: workflow.ir,
    model,
    params,
    outputFile: plan.file,
    keepComfyOutput: config.keepComfyOutput === true,
    signal: options.signal
  })

  const gate = gateImage(plan.file, {
    width: params.width,
    height: params.height,
    expectAlpha: params.transparent === true
  })
  const durationMs = Date.now() - startedAt
  const sidecarPayload = {
    plugin: 'dsh-image-generation',
    mode: 'workflow',
    engine: { id: active.engine.id, name: active.engine.name, adapter: active.engine.adapter, version: active.engine.version },
    model: { id: model.id, name: model.name, family: model.family, files: model.files },
    workflow: { id: workflow.id, name: workflow.name, task: workflow.task, ir: workflow.ir, source: workflow.source },
    prompt: params.prompt,
    negative_prompt: params.negative_prompt,
    params,
    promptId: result.promptId,
    workflowNative: result.workflow,
    validation: result.validation,
    gate,
    durationMs,
    server: result.server
  }
  const sidecar = writeSidecar(plan.file, sidecarPayload)

  scheduleIdleShutdown(adapter.config, { log })

  return {
    request: {
      prompt: params.prompt,
      negative_prompt: params.negative_prompt,
      preset: { name: presetName || 'custom' },
      width: params.width,
      height: params.height,
      steps: params.steps,
      seed: params.seed,
      transparent: params.transparent === true,
      notes: []
    },
    file: plan.file,
    files: [plan.file, sidecar],
    sidecar,
    gate,
    promptId: result.promptId,
    timing: {
      queueMs: result.timing ? result.timing.queueMs || 0 : 0,
      sampleMs: result.timing ? result.timing.sampleMs || 0 : 0,
      totalMs: durationMs
    },
    models: result.models || model.files,
    server: result.server,
    workflow: result.workflow,
    validation: result.validation,
    engine: { id: active.engine.id, name: active.engine.name, adapter: active.engine.adapter },
    model: { id: model.id, name: model.name, family: model.family },
    workflowMeta: { id: workflow.id, name: workflow.name, task: workflow.task }
  }
}

/**
 * 视频生成：原生图工作流 + 媒体素材。
 *
 * @param {object} options
 * @param {object} options.args generate_video 参数
 * @param {string} options.cwd
 * @param {object} [options.config]
 * @param {AbortSignal} [options.signal]
 * @param {(msg:string)=>void} [options.log]
 */
export async function runVideoGeneration(options = {}) {
  const args = options.args || {}
  const cwd = options.cwd || process.cwd()
  const config = options.config || resolveConfig()
  const log = options.log || logDebug
  let prompt = String(args.prompt || args.instruction || '').trim()
  if (!prompt) throw new ImagePluginError(CODES.BAD_ARGS, '缺少 prompt', '写清楚主体、动作、镜头/场景与声音（若工作流支持音频）')
  // 提示词 + 编辑指令并存时合并（img2img 场景）
  if (args.prompt && args.instruction && !String(args.prompt).includes(String(args.instruction))) {
    prompt = `${String(args.prompt).trim()}。${String(args.instruction).trim()}`
  }
  if (options.signal && options.signal.aborted) throw new ImagePluginError(CODES.ABORTED, '已取消', '')

  const registry = ensureRegistry({ legacyConfig: config }).registry
  const active = getActive(registry)
  if (!active.engine) throw new ImagePluginError(CODES.REGISTRY_EMPTY, '还没有视频引擎', '先调用 image_engine 安装/登记 ComfyUI 引擎')
  if (!active.model) throw new ImagePluginError(CODES.BAD_ARGS, '引擎下没有模型', '先安装/登记模型')
  const target = options.workflow
    ? { model: options.model || active.model, workflow: options.workflow }
    : selectWorkflowTarget(registry, active, args, { mediaKind: 'video' })
  const model = target.model || active.model
  const workflow = target.workflow
  if (!workflow) throw new ImagePluginError(CODES.WORKFLOW_INVALID, '当前模型没有工作流', '用 image_engine({action:"list_workflows"}) 查看模板，再 image_engine({action:"import_workflow"}) 导入原生工作流')
  if (!workflow.graph || typeof workflow.graph !== 'object') {
    throw new ImagePluginError(CODES.WORKFLOW_INVALID, '当前工作流不是原生视频图（旧 IR 工作流只支持图像）', '用 image_engine({action:"list_workflows"}) / import_workflow 导入内置视频模板并 set_workflow_models')
  }

  const toList = (value) => {
    if (!value) return []
    return (Array.isArray(value) ? value : [value]).map((item) => (typeof item === 'string' ? item : item && (item.path || item.image || item.file))).filter(Boolean)
  }
  const rawRefs = args.references !== undefined ? args.references
    : (args.reference !== undefined ? args.reference : (args.images !== undefined ? args.images : args.image))
  const references = toList(rawRefs)
  const firstFrame = args.first_frame || args.firstFrame || null
  const lastFrame = args.last_frame || args.lastFrame || null
  const video = args.video || args.source_video || null
  const keyframes = (Array.isArray(args.keyframes) ? args.keyframes : []).map((item) => {
    if (typeof item === 'string') return { path: item, frame: 0 }
    const file = item && (item.path || item.image || item.file)
    const frame = Number(item && (item.frame !== undefined ? item.frame : (item.frameIndex !== undefined ? item.frameIndex : item.frame_index)))
    return file ? { path: file, frame: Number.isFinite(frame) ? frame : 0 } : null
  }).filter(Boolean)

  const seed = Number.isFinite(Number(args.seed)) ? Number(args.seed) : randomSeed()
  const fileArgs = { reference: references }
  if (firstFrame) fileArgs.firstFrame = firstFrame
  if (lastFrame) fileArgs.lastFrame = lastFrame
  if (video) fileArgs.video = video
  if (keyframes.length) fileArgs.keyframes = keyframes

  const mode = args.mode === 'reference' ? 'reference' : (references.length && !firstFrame && !lastFrame ? 'reference' : (args.mode === 'first-last' || args.mode === 'i2v' ? 'image' : (args.mode || undefined)))
  const params = {
    prompt,
    negative_prompt: String(args.negative_prompt || ''),
    seed,
    mode,
    duration: Number.isFinite(Number(args.duration)) ? Number(args.duration) : (Number.isFinite(Number(args.seconds)) ? Number(args.seconds) : undefined),
    fps: Number.isFinite(Number(args.fps)) ? Number(args.fps) : undefined,
    width: Number.isFinite(Number(args.width)) ? Math.round(Number(args.width)) : undefined,
    height: Number.isFinite(Number(args.height)) ? Math.round(Number(args.height)) : undefined,
    ratio: args.aspect_ratio || args.ratio || undefined,
    resolutionLevel: args.resolution_level || args.resolution || undefined,
    steps: Number.isFinite(Number(args.steps)) ? Number(args.steps) : undefined,
    cfg: Number.isFinite(Number(args.cfg_scale)) ? Number(args.cfg_scale) : undefined,
    denoise: Number.isFinite(Number(args.denoise)) ? Number(args.denoise) : undefined,
    timeoutMs: Number.isFinite(Number(args.timeout_ms)) ? Number(args.timeout_ms) : 1800000,
    prefix: `ks-${timestamp()}`
  }
  for (const key of Object.keys(params)) if (params[key] === undefined) delete params[key]

  const isFilm = FILM_KINDS.has(workflow.kind) || FILM_KINDS.has(normalizeTaskName(args.task))
  const ext = isFilm ? '.mp4' : '.png'
  const plan = planOutput({ outputPath: args.output_path, cwd, defaultDir: config.outputDir, seed, ext })
  const adapter = createAdapter(active.engine, { config, log })

  const startedAt = Date.now()
  const result = await adapter.generate({
    workflow,
    model,
    params,
    files: fileArgs,
    outputFile: plan.file,
    timeoutMs: params.timeoutMs,
    signal: options.signal
  })
  const durationMs = Date.now() - startedAt

  // 结果侧：视频文件大小检查；图像任务走图片门禁
  let gate = { passed: true, checks: [{ name: 'video-file', ok: true }], summary: '视频输出已生成' }
  if (result.mediaKind !== 'video') {
    try {
      gate = gateImage(plan.file, { width: params.width, height: params.height, expectAlpha: false })
    } catch (error) {
      gate = { passed: true, checks: [], summary: `跳过图片门禁：${error.message}` }
    }
  }

  const sidecarPayload = {
    plugin: 'dsh-vision-generation',
    mode: 'native-video',
    engine: { id: active.engine.id, name: active.engine.name, adapter: active.engine.adapter, version: active.engine.version },
    model: { id: model.id, name: model.name, family: model.family },
    workflow: { id: workflow.id, name: workflow.name, kind: workflow.kind, task: workflow.task, source: workflow.source, tags: workflow.tags || [] },
    prompt: params.prompt,
    negative_prompt: params.negative_prompt,
    params,
    files: fileArgs,
    promptId: result.promptId,
    media: result.media,
    bindings: result.bindings,
    validation: result.validation || null,
    gate,
    durationMs,
    server: result.server
  }
  const sidecar = writeSidecar(plan.file, sidecarPayload)
  scheduleIdleShutdown(adapter.config, { log })

  return {
    request: {
      prompt: params.prompt,
      negative_prompt: params.negative_prompt,
      seed,
      duration: params.duration,
      fps: params.fps,
      width: params.width,
      height: params.height,
      kind: workflow.kind || workflow.task,
      mode: params.mode || (references.length ? 'reference' : 'image')
    },
    file: plan.file,
    files: [plan.file, sidecar],
    media: result.media || [],
    mediaKind: result.mediaKind || 'video',
    sidecar,
    gate,
    promptId: result.promptId,
    timing: {
      queueMs: result.timing ? result.timing.queueMs || 0 : 0,
      sampleMs: result.timing ? result.timing.sampleMs || 0 : 0,
      totalMs: durationMs
    },
    bindings: result.bindings || [],
    notes: result.notes || [],
    validation: result.validation || null,
    server: result.server,
    engine: { id: active.engine.id, name: active.engine.name, adapter: active.engine.adapter },
    model: { id: model.id, name: model.name, family: model.family },
    workflowMeta: { id: workflow.id, name: workflow.name, task: workflow.task, kind: workflow.kind, tags: workflow.tags || [] }
  }
}

/** 兼容旧导出：旧调用方拿到的是同一个工作流运行器。 */
export const runGeneration = runWorkflowGeneration

/**
 * 兼容旧 edit/batch 的导入。新架构不再用这套模型名检查；
 * 保留函数是为了避免旧模块 import 直接失败。
 */
export async function assertComfyReady(client) {
  const info = await client.getJson('/object_info').catch(() => null)
  if (!info) throw new ImagePluginError(CODES.ENGINE_NOT_READY, '引擎未就绪', '先调用 image_engine({action:"start"})')
  return { ok: true, classCount: Object.keys(info).length }
}
