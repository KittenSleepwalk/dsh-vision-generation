/**
 * ComfyUI 原生 API 图（graph）的绑定与校验。
 *
 * 图来自 dream-studio 内置模板或用户导入的 API JSON（形如 { "1": { class_type, inputs } }）。
 * 这里只做纯函数处理：参数打补丁、模型文件替换、媒体/关键帧挂载、可达剪枝、缺节点校验。
 * 上传与提交由 ComfyUI 适配器负责。
 */

export const MEDIA_OUTPUT_TYPES = new Set([
  'SaveImage', 'PreviewImage', 'SaveVideo', 'SaveAnimatedWEBP', 'SaveAnimatedPNG',
  'SaveAudio', 'PreviewAudio', 'SaveWEBM', 'VHS_VideoCombine', 'SaveLatent'
])

export function cloneGraph(graph) {
  return JSON.parse(JSON.stringify(graph || {}))
}

export function graphEntries(graph) {
  return Object.entries(graph || {}).filter(([, node]) => node && typeof node === 'object' && typeof node.class_type === 'string')
}

export function parsePath(path) {
  const raw = String(path || '')
  const dot = raw.indexOf('.')
  if (dot <= 0) return null
  return { nodeId: raw.slice(0, dot), input: raw.slice(dot + 1) }
}

export function getNode(graph, id) {
  const node = graph && graph[id]
  return node && typeof node === 'object' ? node : null
}

export function readBinding(graph, path) {
  const parsed = parsePath(path)
  if (!parsed) return undefined
  const node = getNode(graph, parsed.nodeId)
  return node && node.inputs ? node.inputs[parsed.input] : undefined
}

/** 写入一个 paramMap 路径（"节点id.输入名"）。节点或 inputs 不存在时返回 false。 */
export function writeBinding(graph, path, value) {
  const parsed = parsePath(path)
  if (!parsed) return false
  const node = getNode(graph, parsed.nodeId)
  if (!node || !node.inputs) return false
  node.inputs[parsed.input] = value
  return true
}

/** 循环引用安全版 JSON stringify（ComfyUI 图不会循环，但输出节点信息可能）。 */
export function safeStringify(value) {
  try { return JSON.stringify(value) } catch { return String(value) }
}

export function setEasyMode(graph, mode) {
  for (const [, node] of graphEntries(graph)) {
    if (node.class_type === 'MiniMaxH3Easy' && node.inputs && 'mode' in node.inputs) node.inputs.mode = mode === 'reference' ? 'reference' : 'image'
  }
}

function outputNodes(entries) {
  return entries.filter(([, node]) => MEDIA_OUTPUT_TYPES.has(node.class_type)).map(([id]) => id)
}

/** 删除从任何输出节点不可达的节点（模板里的示例 LoadImage 不会迫使服务端校验示例文件）。 */
export function pruneUnreachable(graph) {
  const entries = graphEntries(graph)
  const outputs = outputNodes(entries)
  const roots = outputs.length ? outputs : entries.map(([id]) => id)
  const reachable = new Set()
  const walk = (id) => {
    if (reachable.has(id)) return
    const node = getNode(graph, id)
    if (!node || !node.inputs) return
    reachable.add(id)
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && value.length === 2 && (typeof value[0] === 'string' || typeof value[0] === 'number')) walk(String(value[0]))
    }
  }
  for (const id of roots) walk(String(id))
  for (const id of Object.keys(graph)) if (!reachable.has(id)) delete graph[id]
  return graph
}

/**
 * 摘掉一个直通节点：把下游对它的引用改接到它的 forwardInput 输入，然后删除节点。
 * 用于未使用的关键帧引导节点（MiniMaxH3AddGuide 的 positive 链）。
 */
export function bypassNode(graph, id, forwardInput = 'positive') {
  const node = getNode(graph, id)
  if (!node || !node.inputs) return false
  const replacement = node.inputs[forwardInput]
  for (const target of Object.values(graph)) {
    if (!target || !target.inputs) continue
    for (const [key, value] of Object.entries(target.inputs)) {
      if (Array.isArray(value) && value.length >= 1 && String(value[0]) === String(id)) {
        if (replacement === undefined) delete target.inputs[key]
        else target.inputs[key] = replacement
      }
    }
  }
  delete graph[id]
  return true
}

/** 删除节点，并把指向它的可选参考输入一并去掉（如 images.image_2）。 */
function removeNodeAndLinks(graph, id) {
  for (const target of Object.values(graph)) {
    if (!target || !target.inputs) continue
    for (const [key, value] of Object.entries(target.inputs)) {
      if (Array.isArray(value) && value.length === 2 && String(value[0]) === String(id)) delete target.inputs[key]
    }
  }
  delete graph[id]
}

function nextNodeId(graph) {
  let max = 0
  for (const id of Object.keys(graph)) {
    const n = Number(String(id).split(':')[0])
    if (Number.isFinite(n) && n > max) max = Math.round(n)
  }
  return String(max + 1)
}

function fileInputKey(node) {
  if (!node || !node.inputs) return 'image'
  for (const key of ['image', 'file', 'video', 'filename']) {
    if (typeof node.inputs[key] === 'string' || key in node.inputs) return key
  }
  return 'image'
}

/**
 * 绑定 Easy 节点（MiniMaxH3Easy 一体化节点）的媒体槽。
 * 有参考模式：media_1..10 接参考图；帧模式：media_1=首帧、media_2=尾帧；其余槽删除。
 */
function bindEasyMedia(graph, easyNode, easyId, wanted) {
  const inputs = easyNode.inputs
  const existing = []
  for (let slot = 1; slot <= 10; slot += 1) {
    const link = inputs[`media_${slot}`]
    if (Array.isArray(link) && link.length >= 1) existing.push({ slot, loader: String(link[0]) })
  }
  const seedEntry = graphEntries(graph).find(([, node]) => node.class_type === 'LoadImage')
  const seed = seedEntry ? seedEntry[1] : null
  const seedKey = seed ? fileInputKey(seed) : 'image'
  const mounted = []
  for (let i = 0; i < wanted.length; i += 1) {
    const slot = i + 1
    const file = wanted[i]
    const found = existing.find((entry) => entry.slot === slot)
    if (found) {
      const loader = getNode(graph, found.loader)
      if (loader && loader.inputs) loader.inputs[fileInputKey(loader)] = file
      else {
        const cloned = seed ? { ...JSON.parse(JSON.stringify(seed)), inputs: { ...seed.inputs, [seedKey]: file } } : null
        if (!cloned) { mounted.push({ slot, file, error: 'no LoadImage seed' }); continue }
        const newId = nextNodeId(graph)
        graph[newId] = cloned
        inputs[`media_${slot}`] = [newId, 0]
      }
      inputs[`media_type_${slot}`] = 'image'
    } else if (seed) {
      const newId = nextNodeId(graph)
      graph[newId] = { ...JSON.parse(JSON.stringify(seed)), inputs: { ...seed.inputs, [fileInputKey(seed)]: file } }
      inputs[`media_${slot}`] = [newId, 0]
      inputs[`media_type_${slot}`] = 'image'
    }
    mounted.push({ slot, file })
  }
  for (const entry of existing) {
    if (entry.slot <= wanted.length) continue
    if (graph[entry.loader]) delete graph[entry.loader]
    delete inputs[`media_${entry.slot}`]
    delete inputs[`media_type_${entry.slot}`]
  }
  if (wanted.length) {
    inputs.prompt_optimizer_resources = safeStringify(wanted.map((file, index) => ({
      type: 'image',
      tag: `<Picture ${index + 1}>`,
      name: file,
      asset: { filename: file, subfolder: '', storage: 'input' }
    })))
  }
  return mounted
}

function bindGuides(graph, guideIds, guide, keyframes) {
  const ids = Array.isArray(guideIds) ? guideIds.map(String) : []
  const notes = []
  if (keyframes.length && !ids.length) return { used: 0, notes: ['工作流没有关键帧引导节点，keyframes 未绑定'] }
  const used = Math.min(ids.length, keyframes.length)
  for (let i = 0; i < used; i += 1) {
    const node = getNode(graph, ids[i])
    if (!node || !node.inputs) continue
    const imgKey = (guide && guide.imageInput) || 'image'
    const frameKey = (guide && guide.frameIdx) || 'frame_idx'
    const current = node.inputs[imgKey]
    const frame = keyframes[i]
    if (Array.isArray(current) && current.length >= 1) {
      const loader = getNode(graph, String(current[0]))
      if (loader && loader.inputs) loader.inputs[fileInputKey(loader)] = frame.file
      else notes.push(`引导节点 ${ids[i]} 的图片输入不是可识别的 LoadImage`)
    } else {
      node.inputs[imgKey] = frame.file
    }
    node.inputs[frameKey] = frame.frame
  }
  for (let i = used; i < ids.length; i += 1) bypassNode(graph, ids[i], 'positive')
  return { used, notes }
}

/**
 * 准备一份可直接提交的原生图。
 *
 * @param {object} options
 * @param {object} options.graph 模板/工作流原生图（不会被修改）
 * @param {object} [options.paramMap] { 参数名: "节点id.输入名" }
 * @param {object} [options.modelSlots] { 角色: "节点id.输入名" }
 * @param {object} [options.modelBindings] { 角色或路径: 文件名 }
 * @param {Array<{role:string,node:string,input:string}>} [options.mediaSlots]
 * @param {Array<string>} [options.guides]
 * @param {object} [options.guide] { imageInput, frameIdx }
 * @param {object} [options.params] 参数值（prompt/negative_prompt/seed/steps/cfg/width/height/duration/fps/ratio/resolution/denoise/mode/...）
 * @param {object} [options.uploaded] { reference: [], firstFrame, lastFrame, video, keyframes: [{file, frame}] }
 * @returns {{graph:object, bindings:Array, notes:Array, unbound:Array}}
 */
export function prepareNativeGraph(options) {
  const graph = cloneGraph(options.graph)
  const paramMap = options.paramMap || {}
  const params = options.params || {}
  const uploaded = options.uploaded || {}
  const bindings = []
  const notes = []
  const unbound = []

  // 1) 参数映射
  for (const [key, path] of Object.entries(paramMap)) {
    if (params[key] === undefined || params[key] === null || params[key] === '') continue
    if (!writeBinding(graph, path, params[key])) unbound.push(`参数 ${key} 的映射路径不存在：${path}`)
    else bindings.push({ parameter: key, path, value: params[key] })
  }

  // 2) 模型文件替换
  const modelBindings = options.modelBindings || {}
  for (const [key, value] of Object.entries(modelBindings)) {
    if (value === undefined || value === null || value === '') continue
    const path = String(key).includes('.') && getNode(graph, parsePath(key)?.nodeId) ? String(key) : (options.modelSlots && options.modelSlots[key])
    if (!path) { notes.push(`模型槽 ${key} 不在映射里，已忽略`); continue }
    if (writeBinding(graph, path, value)) bindings.push({ parameter: `model:${key}`, path, value })
    else unbound.push(`模型槽 ${key} 的路径不存在：${path}`)
  }

  // 3) Easy 节点（MiniMax H3）媒体与时长/画幅
  const easyEntry = graphEntries(graph).find(([, node]) => node.class_type === 'MiniMaxH3Easy')
  const referenceMode = params.mode === 'reference' || (!uploaded.firstFrame && !uploaded.lastFrame && Array.isArray(uploaded.reference) && uploaded.reference.length > 0)
  if (easyEntry) {
    const [easyId, easyNode] = easyEntry
    const inputs = easyNode.inputs
    if ('seconds' in inputs) {
      const seconds = params.duration !== undefined ? Number(params.duration) : Number(inputs.seconds) || 5
      inputs.seconds = Math.min(30, Math.max(0.2, seconds))
    }
    if ('fps' in inputs && params.fps !== undefined) inputs.fps = Number(params.fps)
    if ('width' in inputs && params.width !== undefined) inputs.width = Number(params.width)
    if ('height' in inputs && params.height !== undefined) inputs.height = Number(params.height)
    if ('resolution' in inputs) {
      if (params.resolutionLevel) inputs.resolution = String(params.resolutionLevel)
      else if (params.width !== undefined && params.height !== undefined && !params.resolutionLevel) inputs.resolution = 'custom'
    }
    if ('mode' in inputs) inputs.mode = referenceMode ? 'reference' : 'image'
    const wanted = referenceMode
      ? (uploaded.reference || []).slice(0, 10)
      : [uploaded.firstFrame, uploaded.lastFrame].filter(Boolean)
    const mounted = bindEasyMedia(graph, easyNode, easyId, wanted)
    bindings.push({ parameter: 'media', value: mounted })
    if (!referenceMode && wanted.length === 0 && (uploaded.reference || []).length === 0) {
      // 帧模式没给图：保留/清空即可，由调用方决定是否允许文生视频
    }
    const guideResult = bindGuides(graph, options.guides || [], options.guide || {}, uploaded.keyframes || [])
    notes.push(...guideResult.notes)
    if (guideResult.used) bindings.push({ parameter: 'keyframes', value: guideResult.used })
    // 引导阶段里没有被关键帧用到的参考 LoadImage 会在剪枝时掉掉；把剩余引用槽的输入清掉
    for (let i = guideResult.used; i < (options.guides || []).length; i += 1) {
      const gid = String(options.guides[i])
      if (!graph[gid]) continue
      const gnode = getNode(graph, gid)
      if (gnode && gnode.inputs && gnode.inputs.image !== undefined) {
        // bypass 已处理 positive 链；这里保险清理
      }
    }
  } else {
    // 4) 普通 LoadImage/LoadVideo 媒体槽
    const slots = Array.isArray(options.mediaSlots) ? options.mediaSlots : []
    const refs = Array.isArray(uploaded.reference) ? uploaded.reference : []
    let refIndex = 0
    for (const slot of slots) {
      if (!slot || !slot.node) continue
      const node = getNode(graph, String(slot.node))
      if (!node || !node.inputs) { notes.push(`媒体槽节点不存在：${slot.node}`); continue }
      let file
      if (slot.role === 'reference') { file = refs[refIndex]; refIndex += 1 }
      else if (slot.role === 'video') file = uploaded.video
      else if (slot.role === 'firstFrame') file = uploaded.firstFrame
      else if (slot.role === 'lastFrame') file = uploaded.lastFrame
      if (file) {
        const key = fileInputKey(node)
        node.inputs[slot.input && key === slot.input ? key : (slot.input || key)] = file
        bindings.push({ parameter: `media:${slot.role}`, nodeId: slot.node, input: slot.input || key, value: file })
      } else {
        removeNodeAndLinks(graph, String(slot.node))
      }
    }
    if (uploaded.video && !slots.some((slot) => slot && slot.role === 'video')) unbound.push('该工作流没有视频输入槽')
    if ((uploaded.keyframes || []).length) unbound.push('该工作流没有关键帧引导节点')
  }

  // 5) 清理不可达节点
  pruneUnreachable(graph)
  return { graph, bindings, notes, unbound }
}

/** 从原生图猜一组常用参数映射（导入外部工作流时作为建议）。 */
export function inferParamMap(graph) {
  const entries = graphEntries(graph)
  const map = {}
  const find = (pred) => entries.find(([, node]) => pred(node))
  const easy = find((node) => node.class_type === 'MiniMaxH3Easy')
  if (easy) {
    const eid = easy[0]
    for (const key of ['prompt', 'seconds', 'fps', 'width', 'height', 'aspect_ratio', 'resolution']) {
      if (key in easy[1].inputs) map[key === 'seconds' ? 'duration' : key === 'aspect_ratio' ? 'ratio' : key] = `${eid}.${key}`
    }
    map.mode = `${eid}.mode`
  } else {
    const promptNode = find((node) => /TextEncode|CLIPTextEncode/i.test(node.class_type) && node.inputs && 'prompt' in node.inputs) || find((node) => node.inputs && typeof node.inputs.prompt === 'string')
    if (promptNode) map.prompt = `${promptNode[0]}.prompt`
    const negNode = find((node) => node.inputs && 'negative_prompt' in node.inputs)
    if (negNode) map.negative_prompt = `${negNode[0]}.negative_prompt`
    const seedNode = find((node) => node.inputs && ('seed' in node.inputs || 'noise_seed' in node.inputs) && /Sampler/i.test(node.class_type))
    if (seedNode) map.seed = `${seedNode[0]}.${'seed' in seedNode[1].inputs ? 'seed' : 'noise_seed'}`
    const stepsNode = find((node) => node.inputs && 'steps' in node.inputs && /Sampler/i.test(node.class_type))
    if (stepsNode) map.steps = `${stepsNode[0]}.steps`
    const cfgNode = find((node) => node.inputs && 'cfg' in node.inputs && /Sampler/i.test(node.class_type))
    if (cfgNode) map.cfg = `${cfgNode[0]}.cfg`
    const latent = find((node) => node.class_type === 'EmptyLatentImage' && node.inputs && 'width' in node.inputs)
    if (latent) { map.width = `${latent[0]}.width`; map.height = `${latent[0]}.height` }
  }
  return map
}

/** 从原生图猜媒体槽（LoadImage/LoadVideo 输入），用于导入外部工作流。 */
export function inferMediaSlots(graph) {
  const slots = []
  for (const [id, node] of graphEntries(graph)) {
    if (node.class_type === 'LoadImage') {
      const input = 'image'
      if (typeof node.inputs?.image === 'string') slots.push({ role: 'reference', node: id, input })
    } else if (/LoadVideo/i.test(node.class_type)) {
      const input = node.inputs && 'file' in node.inputs ? 'file' : 'video'
      slots.push({ role: 'video', node: id, input })
    }
  }
  return slots
}

/** 从原生图猜模型槽：{unet, clip, vae, lora1, ...}。 */
export function inferModelSlots(graph) {
  const slots = {}
  let loraIndex = 0
  for (const [id, node] of graphEntries(graph)) {
    const inputs = node.inputs || {}
    const type = node.class_type
    if (/^UNETLoader|^UnetLoader/i.test(type) && 'unet_name' in inputs) slots.unet = `${id}.unet_name`
    else if (/^CLIPLoader/i.test(type) && 'clip_name' in inputs) slots.clip = `${id}.clip_name`
    else if (/^VAELoader/i.test(type) && 'vae_name' in inputs) slots.vae = `${id}.vae_name`
    else if (/^CheckpointLoader/i.test(type) && 'ckpt_name' in inputs) slots.checkpoint = `${id}.ckpt_name`
    else if (/^LoraLoader/i.test(type) && 'lora_name' in inputs) { loraIndex += 1; slots[`lora${loraIndex}`] = `${id}.lora_name` }
    else if (/InterpolationModelLoader/i.test(type) && 'model_name' in inputs) slots.interp = `${id}.model_name`
  }
  return slots
}

/**
 * 静态校验原生图：节点 class 是否被 object_info 收录、必填输入是否齐、连线是否指向存在的节点。
 * @returns {{ok:boolean, errors:Array<{nodeId?:string, message:string}>, warnings:string[], missingClasses:string[]}}
 */
export function validateNativeGraph(graph, objectInfo) {
  const errors = []
  const warnings = []
  const missingClasses = new Set()
  const entries = graphEntries(graph)
  if (!entries.length) return { ok: false, errors: [{ message: '工作流为空（没有任何节点）' }], warnings, missingClasses: [] }
  const info = objectInfo && typeof objectInfo === 'object' ? objectInfo : null
  // 只拿到单个节点详情时也兜底
  const lookup = (cls) => {
    if (!info) return undefined
    if (info[cls]) return info[cls]
    return undefined
  }
  for (const [id, node] of entries) {
    if (info) {
      const schema = lookup(node.class_type)
      if (!schema) {
        missingClasses.add(node.class_type)
        errors.push({ nodeId: id, message: `ComfyUI 缺少节点类型 ${node.class_type}（可能未安装对应自定义节点包）` })
      } else if (schema.input) {
        const required = schema.input.required || {}
        const optional = schema.input.optional || {}
        const known = new Set([...Object.keys(required), ...Object.keys(optional), ...Object.keys(schema.input.hidden || {})])
        for (const key of Object.keys(required)) {
          if (!(key in node.inputs)) errors.push({ nodeId: id, message: `节点 ${id} (${node.class_type}) 缺少必填输入 ${key}` })
        }
        for (const key of Object.keys(node.inputs)) {
          if (!known.has(key)) warnings.push(`节点 ${id} (${node.class_type}) 的输入 ${key} 不在 object_info 里（可能仅用于前端或版本差异）`)
        }
      }
    }
    for (const [key, value] of Object.entries(node.inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && !getNode(graph, value[0]) && typeof value[1] === 'number') {
        errors.push({ nodeId: id, message: `节点 ${id}.${key} 连向不存在的节点 ${value[0]}` })
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings, missingClasses: [...missingClasses] }
}

/** 从 ComfyUI 提交失败响应里提取人类可读的节点错误。 */
export function formatComfySubmitError(result) {
  if (!result) return ''
  const parts = []
  if (result.error && result.error.message) parts.push(String(result.error.message))
  if (result.node_errors && typeof result.node_errors === 'object') {
    for (const [nodeId, detail] of Object.entries(result.node_errors)) {
      const messages = Array.isArray(detail?.errors) ? detail.errors.map((item) => item.message || item.details || '').filter(Boolean) : []
      if (messages.length) parts.push(`节点 ${nodeId}(${detail.class_type || '?'}): ${messages.join('；')}`)
    }
  }
  return parts.join(' | ')
}
