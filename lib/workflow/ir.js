/**
 * 工作流 IR（中间表示）v1。
 *
 * 设计目标：让本机模型只写十几行 JSON，就能描述一张图怎么生成；
 * 具体引擎（ComfyUI / InvokeAI / …）的原生图由编译器确定性生成。
 *
 * 约定：
 *   - 节点用数组表示，每个节点必须有唯一 id 和 op。
 *   - 引用写成 "节点id" 或 "节点id.输出名"，例如 "encode.negative"。
 *   - 以 $ 开头的字符串是运行时绑定，例如 "$prompt"、"$model.files.unet"。
 *   - 其余字符串/数字/布尔值原样传给引擎。
 *
 * 这个文件只做结构和 op 目录校验，不碰文件系统/网络，方便离线单测。
 */

export const IR_SCHEMA = 'dsh-workflow-ir/1'

export const TASKS = ['t2i', 'img2img', 'inpaint', 'upscale']

/** op 目录：inputs 是必填字段，outputs 是输出名（编译成 ComfyUI 的槽位）。 */
export const OPS = {
  'model.load': {
    label: '加载单文件模型（UNET / CLIP / VAE）',
    inputs: ['role', 'file'],
    outputs: ['model', 'clip', 'vae'],
    note: 'role 取 unet / clip / vae；具体节点由模型 family 决定'
  },
  'checkpoint.load': {
    label: '加载整合包模型（SDXL / SD1.5）',
    inputs: ['file'],
    outputs: ['model', 'clip', 'vae'],
    note: '一个节点同时给出 model/clip/vae 三个输出'
  },
  'text.encode': {
    label: '编码正向/负向提示词',
    inputs: ['clip', 'positive'],
    outputs: ['positive', 'negative'],
    note: 'negative 可空；Qwen 系编码器会合并成一个节点'
  },
  'conditioning.zero_out': {
    label: '把条件置零（负向提示词的替代）',
    inputs: ['conditioning'],
    outputs: ['conditioning'],
    note: 'Z-Image / 部分蒸馏模型用 ConditioningZeroOut 当负向，cfg=1 时更贴近官方模板'
  },
  'model.sampling': {
    label: '采样偏移（ModelSamplingAuraFlow）',
    inputs: ['model'],
    outputs: ['model'],
    note: 'Z-Image 官方模板使用 shift=3；不同家族由 profile 决定是否插入'
  },
  'latent.empty': {
    label: '创建空潜空间',
    inputs: ['width', 'height'],
    outputs: ['latent'],
    note: 'width/height 建议 8 的倍数，1024×1024 起步'
  },
  'image.load': {
    label: '读取输入图片',
    inputs: ['image'],
    outputs: ['image', 'mask'],
    note: 'image 是 ComfyUI input 目录里的文件名'
  },
  'vae.encode': {
    label: '图片编码进潜空间（图生图/重绘）',
    inputs: ['image', 'vae'],
    outputs: ['latent'],
    note: '配 sample.denoise < 1 使用'
  },
  'vae.decode': {
    label: '潜空间解码成图片',
    inputs: ['samples', 'vae'],
    outputs: ['image'],
    note: ''
  },
  sample: {
    label: '采样',
    inputs: ['model', 'positive', 'latent'],
    outputs: ['image'],
    note: '可选 negative / steps / cfg / sampler / scheduler / seed / denoise'
  },
  'image.scale': {
    label: '缩放/放大图片',
    inputs: ['image', 'width', 'height'],
    outputs: ['image'],
    note: 'upscale_method 默认 lanczos'
  },
  save: {
    label: '输出图片',
    inputs: ['images'],
    outputs: [],
    note: '每个工作流必须恰好有一个 save 节点'
  }
}

/** 这些字段必须是节点引用，不能是普通字符串。 */
export const REF_FIELDS = {
  'model.load': [],
  'checkpoint.load': [],
  'text.encode': ['clip'],
  'conditioning.zero_out': ['conditioning'],
  'model.sampling': ['model'],
  'latent.empty': [],
  'image.load': [],
  'vae.encode': ['image', 'vae'],
  'vae.decode': ['samples', 'vae'],
  sample: ['model', 'positive', 'latent'],
  'image.scale': ['image'],
  save: ['images']
}

/** 这些字段允许引用，也允许字面量（模型文件名、提示词等）。 */
export const MIXED_FIELDS = {
  'text.encode': ['positive', 'negative'],
  sample: ['negative'],
  save: ['prefix']
}

export const DEFAULT_PARAMS = {
  prompt: '',
  negative_prompt: '',
  width: 1024,
  height: 1024,
  steps: 40,
  cfg: 1,
  sampler: 'euler',
  scheduler: 'simple',
  seed: 0,
  denoise: 1,
  batch: 1,
  prefix: 'dsh-image'
}

export const BINDINGS = [
  '$prompt',
  '$negative_prompt',
  '$width',
  '$height',
  '$steps',
  '$cfg',
  '$sampler',
  '$scheduler',
  '$seed',
  '$denoise',
  '$batch',
  '$prefix',
  '$model.files.unet',
  '$model.files.clip',
  '$model.files.vae',
  '$model.files.checkpoint',
  '$model.name',
  '$model.family'
]

export function emptyIr(overrides = {}) {
  return {
    schema: IR_SCHEMA,
    task: 't2i',
    family: 'qwen-image',
    name: '未命名工作流',
    params: { ...DEFAULT_PARAMS },
    nodes: [],
    ...overrides
  }
}

export function isIr(value) {
  return Boolean(value && typeof value === 'object' && Array.isArray(value.nodes))
}

/** "encode.negative" → { node: "encode", output: "negative" }；纯节点 id → output 空。 */
export function parseRef(value) {
  if (value && typeof value === 'object' && typeof value.node === 'string') {
    return { node: value.node, output: typeof value.output === 'string' ? value.output : '' }
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.startsWith('$')) return null
  const dot = text.indexOf('.')
  if (dot === -1) return { node: text, output: '' }
  return { node: text.slice(0, dot), output: text.slice(dot + 1) }
}

export function bindingOf(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.startsWith('$') ? text : ''
}

/**
 * 只做结构校验：schema / task / 节点唯一 / op 存在 / 必填字段 / 引用指向已存在节点。
 * 模型文件、节点是否被引擎支持，由 validator.js 结合 profile + 引擎做。
 */
export function validateIrShape(ir) {
  const errors = []
  const push = (code, message, nodeId = '') => errors.push({ code, message, nodeId })

  if (!ir || typeof ir !== 'object') {
    return { ok: false, errors: [{ code: 'BAD_IR', message: '工作流必须是对象' }] }
  }
  if (ir.schema && ir.schema !== IR_SCHEMA) {
    push('BAD_SCHEMA', `schema 必须是 ${IR_SCHEMA}（当前 ${ir.schema}）`)
  }
  if (!TASKS.includes(ir.task)) push('BAD_TASK', `task 必须是 ${TASKS.join(' / ')}（当前 ${ir.task || '空'}）`)
  if (!ir.family || typeof ir.family !== 'string') push('BAD_FAMILY', 'family 必须是非空字符串，例如 qwen-image / sdxl')
  if (!Array.isArray(ir.nodes) || ir.nodes.length === 0) {
    push('NO_NODES', 'nodes 不能为空')
    return { ok: false, errors }
  }

  const ids = new Set()
  for (const [index, node] of ir.nodes.entries()) {
    if (!node || typeof node !== 'object') {
      push('BAD_NODE', `第 ${index + 1} 个节点不是对象`)
      continue
    }
    const id = String(node.id || '')
    if (!id) {
      push('BAD_NODE_ID', `第 ${index + 1} 个节点缺少 id`)
      continue
    }
    if (ids.has(id)) push('DUP_NODE_ID', `节点 id 重复：${id}`, id)
    ids.add(id)
    const spec = OPS[node.op]
    if (!spec) {
      push('BAD_OP', `节点 ${id} 的 op 不认识：${node.op || '空'}`, id)
      continue
    }
    for (const field of spec.inputs) {
      if (node[field] === undefined || node[field] === null || node[field] === '') {
        push('MISSING_INPUT', `节点 ${id}（${node.op}）缺少 ${field}`, id)
      }
    }
    for (const field of REF_FIELDS[node.op] || []) {
      const value = node[field]
      if (value === undefined || value === null || value === '') continue
      const ref = parseRef(value)
      if (!ref) push('BAD_REF', `节点 ${id} 的 ${field} 必须是节点引用，例如 "encode" 或 "encode.negative"`, id)
    }
  }

  // 引用必须指向已存在的节点；输出名必须在 op 的 outputs 里。
  for (const node of ir.nodes) {
    if (!node || typeof node !== 'object') continue
    const spec = OPS[node.op]
    if (!spec) continue
    for (const field of [...(REF_FIELDS[node.op] || []), ...(MIXED_FIELDS[node.op] || [])]) {
      const value = node[field]
      if (value === undefined || value === null || value === '') continue
      const ref = parseRef(value)
      if (!ref) continue
      const target = ir.nodes.find((item) => String(item.id) === ref.node)
      if (!target) {
        push('REF_NOT_FOUND', `节点 ${node.id} 的 ${field} 指向不存在的节点 ${ref.node}`, node.id)
        continue
      }
      if (ref.output && OPS[target.op] && !OPS[target.op].outputs.includes(ref.output)) {
        push(
          'BAD_OUTPUT',
          `节点 ${node.id} 的 ${field} 指向 ${ref.node}.${ref.output}，但 ${target.op} 只有输出 ${OPS[target.op].outputs.join('/') || '(无)'}`,
          node.id
        )
      }
    }
  }

  const saves = ir.nodes.filter((node) => node && node.op === 'save')
  if (saves.length !== 1) push('SAVE_COUNT', `必须恰好有一个 save 节点（当前 ${saves.length} 个）`)

  return { ok: errors.length === 0, errors }
}

/** 给工具/提示词用的紧凑 op 说明（不返回整份 schema，省 token）。 */
export function opGuide() {
  return Object.entries(OPS).map(([op, spec]) => {
    const inputs = spec.inputs.join(', ')
    const outputs = spec.outputs.length ? spec.outputs.join('/') : '无'
    return `${op}(${inputs}) → ${outputs}${spec.note ? `；${spec.note}` : ''}`
  })
}
