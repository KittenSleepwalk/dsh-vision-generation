/**
 * IR → ComfyUI API 格式编译器（纯函数，不碰网络/文件系统）。
 *
 * 输出是确定性的：同一份 IR + 同一组参数，永远得到同一张原生图。
 * 这样工作流可以存进注册表复用，不需要每次让模型重新生成节点图。
 */

import { DEFAULT_PARAMS, OPS, parseRef, validateIrShape } from './ir.js'
import { profileForModel } from './profiles.js'
import path from 'node:path'

function modelFileName(model, key) {
  const raw = (model && model.files && model.files[key]) || ''
  return raw ? path.basename(String(raw).replace(/\\/g, '/')) : ''
}

export class WorkflowCompileError extends Error {
  constructor(code, message, hint = '', nodeId = '') {
    super(message)
    this.name = 'WorkflowCompileError'
    this.code = code
    this.hint = hint
    this.nodeId = nodeId
  }
}

function sanitizeId(raw, used) {
  let id = String(raw || 'node').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'node'
  if (!used.has(id)) {
    used.add(id)
    return id
  }
  let i = 2
  while (used.has(`${id}_${i}`)) i += 1
  const next = `${id}_${i}`
  used.add(next)
  return next
}

function cloneInputs(template, replacements) {
  const out = {}
  for (const [key, value] of Object.entries(template || {})) {
    out[key] = typeof value === 'string' && value.startsWith('$') && replacements[value] !== undefined
      ? replacements[value]
      : value
  }
  return out
}

function firstOutput(outputs) {
  const keys = Object.keys(outputs || {})
  return keys.length ? outputs[keys[0]] : undefined
}

/**
 * @param {object} ir
 * @param {object} options
 * @param {object} options.model    注册表 model（family/files）
 * @param {object} [options.profile] 覆盖 profile
 * @param {object} [options.params]  运行时参数（prompt/width/...）
 * @param {boolean} [options.keepComfyOutput]
 * @returns {{workflow: object, outputNodeId: string, outputClass: string, resolvedModels: object, profile: string, params: object, nativeIds: object}}
 */
export function compileWorkflow(ir, options = {}) {
  const shape = validateIrShape(ir)
  if (!shape.ok) {
    const first = shape.errors[0]
    throw new WorkflowCompileError(first.code || 'BAD_IR', first.message, '先修 IR 结构，再编译；可用 workflow.validate 看完整错误', first.nodeId || '')
  }

  const model = options.model || {}
  const profile = options.profile || profileForModel(model)
  const params = {
    ...DEFAULT_PARAMS,
    ...(profile.defaults || {}),
    ...(ir.params || {}),
    ...(options.params || {})
  }
  if (options.keepComfyOutput === true) params.keepComfyOutput = true

  const used = new Set()
  const nativeIds = new Map()
  for (const node of ir.nodes) nativeIds.set(String(node.id), sanitizeId(node.id, used))

  const outputs = new Map()
  for (const node of ir.nodes) {
    const id = String(node.id)
    const nativeId = nativeIds.get(id)
    switch (node.op) {
      case 'model.load': {
        const role = String(node.role || '')
        const outName = role === 'unet' ? 'model' : role === 'clip' ? 'clip' : role === 'vae' ? 'vae' : role
        outputs.set(id, { [outName]: [nativeId, 0] })
        break
      }
      case 'checkpoint.load':
        outputs.set(id, {
          model: [nativeId, 0],
          clip: [nativeId, 1],
          vae: [nativeId, 2]
        })
        break
      case 'text.encode': {
        const hasNegative = node.negative !== undefined && node.negative !== null && node.negative !== ''
        if (profile.text.single) {
          outputs.set(id, { positive: [nativeId, 0], negative: [nativeId, 1] })
        } else {
          outputs.set(id, {
            positive: [nativeId, 0],
            ...(hasNegative ? { negative: [`${nativeId}_neg`, 0] } : {})
          })
        }
        break
      }
      case 'conditioning.zero_out':
        outputs.set(id, { conditioning: [nativeId, 0] })
        break
      case 'model.sampling':
        outputs.set(id, { model: [nativeId, 0] })
        break
      case 'latent.empty':
        outputs.set(id, { latent: [nativeId, 0] })
        break
      case 'image.load':
        outputs.set(id, { image: [nativeId, 0], mask: [nativeId, 1] })
        break
      case 'vae.encode':
        outputs.set(id, { latent: [nativeId, 0] })
        break
      case 'vae.decode':
        outputs.set(id, { image: [nativeId, 0] })
        break
      case 'sample':
        outputs.set(id, { image: [nativeId, 0] })
        break
      case 'image.scale':
        outputs.set(id, { image: [nativeId, 0] })
        break
      case 'save':
        outputs.set(id, {})
        break
      default:
        outputs.set(id, {})
    }
  }

  const findNode = (id) => ir.nodes.find((node) => String(node.id) === String(id))

  function resolveRef(value, field, node) {
    const parsed = parseRef(value)
    if (!parsed) {
      throw new WorkflowCompileError(
        'BAD_REF',
        `节点 ${node.id} 的 ${field} 不是合法引用：${JSON.stringify(value)}`,
        '引用写成 "encode" 或 "encode.negative"',
        node.id
      )
    }
    const targetOutputs = outputs.get(parsed.node)
    if (!targetOutputs) {
      throw new WorkflowCompileError('REF_NOT_FOUND', `节点 ${node.id} 的 ${field} 指向不存在的节点 ${parsed.node}`, '检查 nodes[].id', node.id)
    }
    if (parsed.output && !targetOutputs[parsed.output]) {
      const available = Object.keys(targetOutputs).join(' / ') || '(无)'
      throw new WorkflowCompileError(
        'BAD_OUTPUT',
        `节点 ${node.id} 的 ${field} 指向 ${parsed.node}.${parsed.output}，但可用输出只有 ${available}`,
        '用 workflow.validate 查看每个节点的输出',
        node.id
      )
    }
    return parsed.output ? targetOutputs[parsed.output] : firstOutput(targetOutputs)
  }

  function bindingValue(binding) {
    const text = String(binding)
    if (text === '$prompt') return params.prompt
    if (text === '$negative_prompt') return params.negative_prompt
    if (text === '$width') return params.width
    if (text === '$height') return params.height
    if (text === '$steps') return params.steps
    if (text === '$cfg') return params.cfg
    if (text === '$sampler') return params.sampler
    if (text === '$scheduler') return params.scheduler
    if (text === '$seed') return params.seed
    if (text === '$denoise') return params.denoise
    if (text === '$batch') return params.batch
    if (text === '$prefix') return params.prefix
    if (text === '$model.name') return model.name || ''
    if (text === '$model.family') return model.family || profile.id
    if (text.startsWith('$model.files.')) {
      const key = text.slice('$model.files.'.length)
      return modelFileName(model, key)
    }
    if (text.startsWith('$model.')) {
      const key = text.slice('$model.'.length)
      return modelFileName(model, key)
    }
    if (text === '$image') {
      if (!params.image) {
        throw new WorkflowCompileError('MISSING_IMAGE', '工作流需要输入图片，但本次没有传 image', '图生图请把 image 设为 ComfyUI input 目录里的文件名')
      }
      return params.image
    }
    throw new WorkflowCompileError('BAD_BINDING', `不认识的绑定 ${text}`, '可用绑定见 workflow.guide')
  }

  function resolveValue(value, field, node, options = {}) {
    if (typeof value === 'string' && value.startsWith('$')) return bindingValue(value)
    if (options.refOnly) return resolveRef(value, field, node)
    if (options.mixed) {
      const parsed = parseRef(value)
      if (parsed && outputs.has(parsed.node)) return resolveRef(value, field, node)
      return value
    }
    return value
  }

  const workflow = {}
  let outputNodeId = ''
  let outputClass = ''
  const usedRoles = new Set()

  for (const node of ir.nodes) {
    const id = String(node.id)
    const nativeId = nativeIds.get(id)
    switch (node.op) {
      case 'model.load': {
        const role = String(node.role || '')
        const template = role === 'unet' ? profile.unet : role === 'clip' ? profile.clip : role === 'vae' ? profile.vae : null
        if (!template) {
          throw new WorkflowCompileError('BAD_ROLE', `节点 ${id} 的 role=${role} 不被 ${profile.id} 支持`, 'role 只能是 unet / clip / vae', id)
        }
        const file = resolveValue(node.file, 'file', node)
        workflow[nativeId] = {
          class_type: template.class,
          inputs: cloneInputs(template.inputs, { $file: file }),
          _meta: { title: `${profile.label} ${role}` }
        }
        usedRoles.add(role)
        break
      }
      case 'checkpoint.load': {
        const file = resolveValue(node.file, 'file', node)
        workflow[nativeId] = {
          class_type: profile.checkpoint.class,
          inputs: cloneInputs(profile.checkpoint.inputs, { $file: file }),
          _meta: { title: `${profile.label} checkpoint` }
        }
        usedRoles.add('checkpoint')
        break
      }
      case 'text.encode': {
        const clip = resolveRef(node.clip, 'clip', node)
        const positive = resolveValue(node.positive, 'positive', node, { mixed: true })
        const negative = resolveValue(node.negative, 'negative', node, { mixed: true })
        if (profile.text.single) {
          workflow[nativeId] = {
            class_type: profile.text.class,
            inputs: {
              ...cloneInputs(profile.text.inputs, {
                $clip: clip,
                $positive: positive,
                $negative: negative
              })
            },
            _meta: { title: '提示词编码' }
          }
        } else {
          workflow[nativeId] = {
            class_type: profile.text.class,
            inputs: { ...cloneInputs(profile.text.inputs, { $clip: clip, $text: positive }) },
            _meta: { title: '正向提示词' }
          }
          if (negative !== undefined && negative !== null && negative !== '') {
            workflow[`${nativeId}_neg`] = {
              class_type: profile.text.class,
              inputs: { ...cloneInputs(profile.text.inputs, { $clip: clip, $text: negative }) },
              _meta: { title: '负向提示词' }
            }
          }
        }
        break
      }
      case 'conditioning.zero_out': {
        workflow[nativeId] = {
          class_type: 'ConditioningZeroOut',
          inputs: { conditioning: resolveRef(node.conditioning, 'conditioning', node) },
          _meta: { title: '负向条件置零' }
        }
        break
      }
      case 'model.sampling': {
        const template = profile.sampling
        if (!template) {
          throw new WorkflowCompileError(
            'BAD_OP',
            `模型家族 ${profile.id} 没有配置 model.sampling 节点`,
            '这个 op 只用于 Z-Image 等需要 ModelSamplingAuraFlow 的家族',
            id
          )
        }
        workflow[nativeId] = {
          class_type: template.class || 'ModelSamplingAuraFlow',
          inputs: {
            model: resolveRef(node.model, 'model', node),
            shift: node.shift == null ? template.shift ?? 3 : node.shift
          },
          _meta: { title: '采样偏移' }
        }
        break
      }
      case 'latent.empty': {
        workflow[nativeId] = {
          class_type: (profile.latent && profile.latent.class) || 'EmptyLatentImage',
          inputs: {
            width: resolveValue(node.width, 'width', node),
            height: resolveValue(node.height, 'height', node),
            batch_size: resolveValue(node.batch == null ? 1 : node.batch, 'batch', node)
          },
          _meta: { title: '空潜空间' }
        }
        break
      }
      case 'sample': {
        const modelRef = resolveRef(node.model, 'model', node)
        const positive = resolveRef(node.positive, 'positive', node)
        const negative = node.negative == null || node.negative === '' ? null : resolveRef(node.negative, 'negative', node)
        if (!negative) {
          throw new WorkflowCompileError('MISSING_INPUT', `节点 ${id}（sample）缺少 negative`, 'KSampler 需要负向条件；用 "encode.negative"', id)
        }
        const latent = resolveRef(node.latent, 'latent', node)
        workflow[nativeId] = {
          class_type: 'KSampler',
          inputs: {
            seed: resolveValue(node.seed == null ? '$seed' : node.seed, 'seed', node),
            steps: resolveValue(node.steps == null ? '$steps' : node.steps, 'steps', node),
            cfg: resolveValue(node.cfg == null ? '$cfg' : node.cfg, 'cfg', node),
            sampler_name: resolveValue(node.sampler == null ? '$sampler' : node.sampler, 'sampler', node),
            scheduler: resolveValue(node.scheduler == null ? '$scheduler' : node.scheduler, 'scheduler', node),
            denoise: resolveValue(node.denoise == null ? 1 : node.denoise, 'denoise', node),
            model: modelRef,
            positive,
            negative,
            latent_image: latent
          },
          _meta: { title: '采样' }
        }
        break
      }
      case 'vae.decode': {
        workflow[nativeId] = {
          class_type: 'VAEDecode',
          inputs: {
            samples: resolveRef(node.samples, 'samples', node),
            vae: resolveRef(node.vae, 'vae', node)
          },
          _meta: { title: 'VAE 解码' }
        }
        break
      }
      case 'vae.encode': {
        workflow[nativeId] = {
          class_type: 'VAEEncode',
          inputs: {
            pixels: resolveRef(node.image, 'image', node),
            vae: resolveRef(node.vae, 'vae', node)
          },
          _meta: { title: 'VAE 编码' }
        }
        break
      }
      case 'image.load': {
        workflow[nativeId] = {
          class_type: 'LoadImage',
          inputs: { image: resolveValue(node.image, 'image', node) },
          _meta: { title: '读取输入图' }
        }
        break
      }
      case 'image.scale': {
        workflow[nativeId] = {
          class_type: 'ImageScale',
          inputs: {
            image: resolveRef(node.image, 'image', node),
            upscale_method: node.upscale_method || 'lanczos',
            width: resolveValue(node.width, 'width', node),
            height: resolveValue(node.height, 'height', node),
            crop: node.crop || 'disabled'
          },
          _meta: { title: '缩放' }
        }
        break
      }
      case 'save': {
        const prefix = resolveValue(node.prefix == null ? '$prefix' : node.prefix, 'prefix', node)
        if (params.keepComfyOutput === true) {
          workflow[nativeId] = {
            class_type: 'SaveImage',
            inputs: { filename_prefix: prefix, images: resolveRef(node.images, 'images', node) },
            _meta: { title: '保存到 ComfyUI/output' }
          }
          outputClass = 'SaveImage'
        } else {
          workflow[nativeId] = {
            class_type: 'PreviewImage',
            inputs: { images: resolveRef(node.images, 'images', node) },
            _meta: { title: '预览并取回' }
          }
          outputClass = 'PreviewImage'
        }
        outputNodeId = nativeId
        break
      }
      default:
        throw new WorkflowCompileError('BAD_OP', `节点 ${id} 的 op 没有编译器：${node.op}`, '用 workflow.guide 查看支持的 op', id)
    }
  }

  if (!outputNodeId) {
    throw new WorkflowCompileError('NO_SAVE', '没有生成 save 节点', '每个工作流必须有一个 save 节点')
  }

  const resolvedModels = {}
  for (const role of usedRoles) resolvedModels[role] = modelFileName(model, role)

  const classTypes = [...new Set(Object.values(workflow).map((node) => node.class_type))]

  return {
    workflow,
    outputNodeId,
    outputClass,
    resolvedModels,
    profile: profile.id,
    params,
    nativeIds: Object.fromEntries(nativeIds),
    classTypes,
    nodeCount: Object.keys(workflow).length
  }
}
