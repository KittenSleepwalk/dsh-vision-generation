/**
 * ComfyUI 适配器：把“引擎”抽象落到 ComfyUI 的 HTTP API。
 *
 * 这是新架构的第一个适配器；其他引擎实现同样的方法即可接入，不需要改工具层。
 */

import fs from 'node:fs'
import path from 'node:path'

import { ComfyClient, systemSummary } from '../comfy.js'
import { resolveConfig } from '../config.js'
import { ensureServer, findRunningServer, shutdownOwnedServer } from '../server.js'
import { CODES, ImagePluginError } from '../errors.js'
import { compileWorkflow } from '../workflow/compiler.js'
import { validateWorkflow } from '../workflow/validator.js'
import { profileForModel } from '../workflow/profiles.js'
import { formatComfySubmitError, prepareNativeGraph, validateNativeGraph } from '../workflow/native.js'

const MODEL_DIRS = {
  unet: 'diffusion_models',
  clip: 'text_encoders',
  vae: 'vae',
  checkpoint: 'checkpoints'
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      // 忽略
    }
  }
  return null
}

/**
 * 兼容两种目录：
 * - 便携包根目录（含 python_embeded/ 和 ComfyUI/main.py）
 * - 直接指向 ComfyUI/（含 main.py）
 */
export function resolveComfyLayout(root) {
  const raw = String(root || '').trim()
  if (!raw) {
    return { root: '', appRoot: '', main: '', python: 'python', modelsRoot: '' }
  }
  const candidates = [
    raw,
    path.join(raw, 'ComfyUI'),
    path.join(raw, 'ComfyUI_windows_portable'),
    path.join(raw, 'ComfyUI_windows_portable', 'ComfyUI')
  ]
  for (const appRoot of candidates) {
    const main = path.join(appRoot, 'main.py')
    if (!fs.existsSync(main)) continue
    const python = firstExisting([
      path.join(raw, 'python_embeded', 'python.exe'),
      path.join(raw, 'python_embeded', 'python'),
      path.join(raw, 'ComfyUI_windows_portable', 'python_embeded', 'python.exe'),
      path.join(raw, 'ComfyUI_windows_portable', 'python_embeded', 'python'),
      path.join(appRoot, 'python_embeded', 'python.exe'),
      path.join(appRoot, '..', 'python_embeded', 'python.exe'),
      path.join(appRoot, '.venv', 'Scripts', 'python.exe'),
      path.join(appRoot, 'venv', 'Scripts', 'python.exe')
    ]) || 'python'
    return {
      root: raw,
      appRoot,
      main,
      python,
      modelsRoot: path.join(appRoot, 'models')
    }
  }
  return {
    root: raw,
    appRoot: raw,
    main: path.join(raw, 'main.py'),
    python: firstExisting([
      path.join(raw, 'python_embeded', 'python.exe'),
      path.join(raw, '.venv', 'Scripts', 'python.exe')
    ]) || 'python',
    modelsRoot: path.join(raw, 'models')
  }
}

/**
 * 把注册表里的引擎翻译成旧 server.js 认识的 config。
 * 旧代码只认 config.comfy.*，这里不改 server.js，先适配。
 */
export function configForEngine(engine, baseConfig) {
  const config = baseConfig || resolveConfig()
  const layout = resolveComfyLayout(engine && engine.root)
  const comfy = {
    ...config.comfy,
    cwd: layout.appRoot || config.comfy.cwd,
    root: (engine && engine.root) || config.comfy.root,
    main: layout.main || config.comfy.main,
    python: layout.python || config.comfy.python
  }
  const endpoint = engine && engine.endpoint ? String(engine.endpoint).replace(/\/+$/, '') : ''
  return {
    ...config,
    baseUrl: endpoint || (layout.main ? '' : config.baseUrl || ''),
    comfy: {
      ...comfy,
      mode: layout.main ? (config.comfy.mode === 'off' ? 'off' : 'auto') : 'external'
    }
  }
}

/**
 * 释放某个引擎当前占用的显存：只对“正在运行”的 ComfyUI 调 /free，
 * 不会启动引擎；正在生成（queue_running 非空）时跳过，避免打断任务。
 * 返回 { engineId, name, status: 'released'|'skipped'|'failed', reason?, error?, baseUrl? }。
 */
export async function releaseEngineVram(engine, baseConfig, options = {}) {
  const engineId = (engine && engine.id) || ''
  const name = (engine && engine.name) || engineId
  if (!engine || engine.adapter !== 'comfyui') {
    return { engineId, name, status: 'skipped', reason: 'unsupported' }
  }
  const config = configForEngine(engine, baseConfig)
  const server = await findRunningServer(config, options.healthTimeoutMs || 1200)
  if (!server) return { engineId, name, status: 'skipped', reason: 'offline' }
  const client = new ComfyClient(server.baseUrl, { timeoutMs: options.timeoutMs || 8000 })
  try {
    const queue = await client.getJson('/queue', options.queueTimeoutMs || 1200)
    const running = queue && Array.isArray(queue.queue_running) ? queue.queue_running : []
    if (running.length) {
      return { engineId, name, status: 'skipped', reason: 'busy', baseUrl: server.baseUrl }
    }
  } catch {
    // 旧版 ComfyUI / 第三方实现可能没有 /queue：按空闲处理，直接尝试释放
  }
  try {
    await client.free({ unloadModels: true, freeMemory: true }, options.freeTimeoutMs || 6000)
    return { engineId, name, status: 'released', baseUrl: server.baseUrl }
  } catch (error) {
    return {
      engineId,
      name,
      status: 'failed',
      baseUrl: server.baseUrl,
      error: error && error.message ? error.message : String(error)
    }
  }
}

function readModelDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => /\.(safetensors|ckpt|pt|pth|bin)$/i.test(name))
      .sort()
  } catch {
    return []
  }
}

export class ComfyUIAdapter {
  constructor(engine, ctx) {
    this.engine = engine
    this.ctx = ctx || {}
    this.adapter = 'comfyui'
    this.lastServer = null
  }

  get layout() {
    return resolveComfyLayout(this.engine && this.engine.root)
  }

  get config() {
    return configForEngine(this.engine, this.ctx.config)
  }

  async ensureOnline() {
    const config = this.config
    const server = await ensureServer(config, { log: this.ctx.log || (() => {}) })
    this.lastServer = server
    return server
  }

  client() {
    const baseUrl = this.lastServer ? this.lastServer.baseUrl : (this.engine && this.engine.endpoint) || ''
    return new ComfyClient(baseUrl)
  }

  async probe() {
    const startedAt = Date.now()
    try {
      const server = await this.ensureOnline()
      const client = new ComfyClient(server.baseUrl)
      const stats = await client.health(5000)
      if (!stats) {
        return { online: false, baseUrl: server.baseUrl, error: '引擎端口无响应' }
      }
      const objectInfo = await client.getJson('/object_info', 30000).catch(() => null)
      const classes = objectInfo && typeof objectInfo === 'object' ? Object.keys(objectInfo) : []
      return {
        online: true,
        baseUrl: server.baseUrl,
        startedByUs: server.startedByUs === true,
        stats,
        versions: systemSummary(stats),
        classes,
        classCount: classes.length,
        models: await this.modelFiles(),
        latencyMs: Date.now() - startedAt
      }
    } catch (err) {
      return {
        online: false,
        baseUrl: (this.engine && this.engine.endpoint) || '',
        error: err && err.message ? err.message : String(err),
        hint: err && err.hint ? err.hint : ''
      }
    }
  }

  async modelFiles() {
    const layout = this.layout
    const root = layout.modelsRoot
    const result = {
      unet: readModelDir(path.join(root, MODEL_DIRS.unet)),
      clip: readModelDir(path.join(root, MODEL_DIRS.clip)),
      vae: readModelDir(path.join(root, MODEL_DIRS.vae)),
      checkpoint: readModelDir(path.join(root, MODEL_DIRS.checkpoint)),
      lora: readModelDir(path.join(root, 'loras')),
      latentUpscale: readModelDir(path.join(root, 'latent_upscale_models'))
    }
    result.all = [...new Set([...result.unet, ...result.clip, ...result.vae, ...result.checkpoint, ...result.lora, ...result.latentUpscale])]
    result.modelsRoot = root
    return result
  }

  async objectInfo(nodeClass) {
    await this.ensureOnline()
    const client = this.client()
    const raw = await client.objectInfo(nodeClass)
    return raw && raw[nodeClass] ? raw[nodeClass] : raw
  }

  async validate({ ir, model, params, keepComfyOutput }) {
    await this.ensureOnline()
    const comfy = this.client()
    const runtimeModels = await this.modelFiles()
    return validateWorkflow({
      ir,
      model,
      params,
      keepComfyOutput,
      comfy,
      runtimeModels
    })
  }

  /**
   * @param {object} options
   * @param {object} options.ir
   * @param {object} options.model
   * @param {object} [options.params]
   * @param {string} options.outputFile
   * @param {boolean} [options.keepComfyOutput]
   * @param {AbortSignal} [options.signal]
   */
  async generate(options) {
    if (options && ((options.graph && typeof options.graph === 'object') || (options.workflow && options.workflow.graph))) {
      return this.generateNative(options)
    }
    const startedAt = Date.now()
    const server = await this.ensureOnline()
    const client = new ComfyClient(server.baseUrl)
    const profile = profileForModel(options.model)

    const compiled = compileWorkflow(options.ir, {
      model: options.model,
      profile,
      params: options.params,
      keepComfyOutput: options.keepComfyOutput
    })

    const runtimeModels = await this.modelFiles()
    const validation = await validateWorkflow({
      ir: options.ir,
      model: options.model,
      profile,
      params: options.params,
      keepComfyOutput: options.keepComfyOutput,
      comfy: client,
      runtimeModels
    })
    if (!validation.ok) {
      const error = new ImagePluginError(
        CODES.WORKFLOW_INVALID,
        `工作流校验失败：${validation.errors.map((item) => item.message).join('；')}`,
        '用 workflow.validate 查看完整错误，按错误修 IR 后重试'
      )
      error.validation = validation
      throw error
    }

    const submitAt = Date.now()
    const promptId = await client.submit(compiled.workflow)
    const { images } = await client.waitFor(promptId, {
      timeoutMs: (options.params && options.params.timeoutMs) || 900000,
      signal: options.signal
    })
    const sampledAt = Date.now()
    if (!images || !images.length) {
      throw new ImagePluginError(CODES.NO_IMAGE, '引擎没有返回图片', '检查 save 节点是否接到了 VAEDecode 的输出')
    }
    const image = images.find((item) => item.type === 'output') || images[0]
    const saved = await client.download(image, options.outputFile)
    const downloadedAt = Date.now()

    return {
      adapter: this.adapter,
      file: options.outputFile,
      bytes: saved.bytes,
      images,
      promptId,
      server: { baseUrl: server.baseUrl, startedByUs: server.startedByUs },
      workflow: compiled.workflow,
      outputNodeId: compiled.outputNodeId,
      outputClass: compiled.outputClass,
      models: compiled.resolvedModels,
      profile: compiled.profile,
      validation,
      timing: {
        queueMs: submitAt - startedAt,
        sampleMs: sampledAt - submitAt,
        downloadMs: downloadedAt - sampledAt,
        totalMs: downloadedAt - startedAt
      }
    }
  }

  /**
   * 原生 API 图（dream-studio 内置模板或导入的 ComfyUI API JSON）校验。
   * 查 class 是否存在、必填输入是否齐全、连线是否有效。
   */
  async validateNative({ workflow, graph }) {
    const target = graph || (workflow && workflow.graph)
    if (!target || typeof target !== 'object') {
      return { ok: false, errors: [{ message: '工作流没有原生 graph' }], warnings: [], missingClasses: [] }
    }
    let objectInfo = null
    let note = ''
    try {
      await this.ensureOnline()
      objectInfo = await this.client().objectInfo()
    } catch (error) {
      note = `无法读取 ComfyUI object_info，跳过节点存在性检查：${error.message}`
    }
    const result = validateNativeGraph(target, objectInfo)
    if (note) result.warnings = [...(result.warnings || []), note]
    return result
  }

  /**
   * 执行原生图工作流。
   *
   * @param {object} options
   * @param {object} options.workflow 含 graph/paramMap/modelSlots/modelMedia/guides 的工作流
   * @param {object} [options.params]
   * @param {object} [options.files] { reference:[path], firstFrame, lastFrame, video, keyframes:[{path, frame}] }
   * @param {object} [options.modelBindings]
   * @param {string} options.outputFile
   * @param {AbortSignal} [options.signal]
   */
  async generateNative(options) {
    const startedAt = Date.now()
    const workflow = options.workflow || {}
    const graphInput = options.graph || workflow.graph
    if (!graphInput || typeof graphInput !== 'object') {
      throw new ImagePluginError(CODES.BAD_ARGS, '原生工作流缺少 graph（ComfyUI API JSON）', '用 workflow 工具导入或选择内置模板')
    }
    const server = await this.ensureOnline()
    const client = new ComfyClient(server.baseUrl)

    // 1) 上传媒体文件（ComfyUI input 目录）
    const files = options.files || {}
    const stamp = Date.now().toString(36)
    const uploadOne = async (filePath) => {
      if (!filePath) return null
      if (!fs.existsSync(filePath)) {
        throw new ImagePluginError(CODES.BAD_ARGS, `媒体文件不存在：${filePath}`, '检查图片/视频路径')
      }
      const staged = await client.upload(filePath, { name: `${stamp}_${path.basename(filePath)}` })
      return staged.ref || staged.name
    }
    const uploaded = { reference: [], keyframes: [] }
    for (const file of files.reference || []) {
      const ref = await uploadOne(file)
      if (ref) uploaded.reference.push(ref)
    }
    uploaded.firstFrame = await uploadOne(files.firstFrame)
    uploaded.lastFrame = await uploadOne(files.lastFrame)
    uploaded.video = await uploadOne(files.video)
    for (const frame of files.keyframes || []) {
      const ref = await uploadOne(frame.path || frame.image)
      if (ref) uploaded.keyframes.push({ file: ref, frame: Number(frame.frame) || 0 })
    }

    // 2) 绑定参数/模型/媒体/关键帧
    const params = { ...(options.params || {}) }
    const fromModel = {}
    for (const [role, file] of Object.entries((options.model && options.model.files) || {})) {
      if (typeof file === 'string' && file) fromModel[role] = path.basename(file.replace(/\\/g, '/'))
    }
    const modelBindings = { ...fromModel, ...(workflow.modelBindings || {}), ...(options.modelBindings || {}) }
    const prepared = prepareNativeGraph({
      graph: graphInput,
      paramMap: workflow.paramMap || {},
      modelSlots: workflow.modelSlots || {},
      modelBindings,
      mediaSlots: workflow.media || workflow.mediaSlots || [],
      guides: workflow.guides || [],
      guide: workflow.guide || null,
      params,
      uploaded
    })
    if (prepared.unbound.length) {
      const error = new ImagePluginError(
        CODES.BAD_ARGS,
        `以下参数/媒体无法绑定到这个工作流：${prepared.unbound.join('；')}`,
        '换一个支持该能力的工作流（image_engine.list_workflows 查看），或补齐对应参数映射'
      )
      error.unbound = prepared.unbound
      throw error
    }

    // 3) 节点存在性与结构校验（object_info 不可得时只做结构校验）
    let validation = { ok: true, errors: [], warnings: [] }
    try {
      const objectInfo = await client.objectInfo()
      validation = validateNativeGraph(prepared.graph, objectInfo)
    } catch (error) {
      validation = { ok: true, errors: [], warnings: [`跳过 object_info 节点检查：${error.message}`] }
    }
    if (!validation.ok) {
      const error = new ImagePluginError(
        CODES.WORKFLOW_INVALID,
        `工作流校验失败：${validation.errors.map((item) => item.message).join('；')}`,
        '按错误补齐自定义节点/模型或换模板；用 image_engine.validate_workflow 查看完整结果'
      )
      error.validation = validation
      throw error
    }

    // 4) 提交并等待
    const submitAt = Date.now()
    let promptId
    try {
      promptId = await client.submit(prepared.graph)
    } catch (error) {
      throw error
    }
    const timeoutMs = options.timeoutMs || params.timeoutMs || 1800000
    const { media, images } = await client.waitFor(promptId, { timeoutMs, signal: options.signal })
    const sampledAt = Date.now()
    const allMedia = Array.isArray(media) && media.length ? media : (images || []).map((item) => ({ ...item, mediaKind: 'image' }))
    if (!allMedia.length) {
      throw new ImagePluginError(CODES.NO_IMAGE, '引擎没有返回任何媒体输出', '检查 SaveImage / SaveVideo 等输出节点是否连通')
    }
    const kind = workflow.kind || workflow.task || 't2i'
    const wantsVideo = ['t2v', 'i2v', 'v2v', 'flf2v', 'ref2v', 'continuation', 'second-pass', 'video-upscale', 'video-interp'].includes(kind)
    const primary = allMedia.find((item) => wantsVideo && item.mediaKind === 'video' && item.type === 'output')
      || allMedia.find((item) => wantsVideo && item.mediaKind === 'video')
      || allMedia.find((item) => !wantsVideo && item.mediaKind === 'image' && item.type === 'output')
      || allMedia[0]
    const saved = await client.download(primary, options.outputFile)
    const downloadedAt = Date.now()

    return {
      adapter: this.adapter,
      native: true,
      file: options.outputFile,
      bytes: saved.bytes,
      media: allMedia,
      mediaKind: primary.mediaKind || 'image',
      promptId,
      server: { baseUrl: server.baseUrl, startedByUs: server.startedByUs },
      workflow: prepared.graph,
      bindings: prepared.bindings,
      notes: prepared.notes,
      validation,
      uploaded,
      timing: {
        queueMs: submitAt - startedAt,
        sampleMs: sampledAt - submitAt,
        downloadMs: downloadedAt - sampledAt,
        totalMs: downloadedAt - startedAt
      }
    }
  }

  async shutdown(options = {}) {
    return shutdownOwnedServer(this.config, options)
  }
}
