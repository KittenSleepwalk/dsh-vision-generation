/**
 * 工作流校验：先静态编译，再用 ComfyUI 的 /object_info 做运行时校验。
 *
 * 设计原则：
 * - 编译错误（IR 结构/引用/绑定）直接返回，不需要引擎在线。
 * - 引擎在线时检查节点是否存在、必填输入是否齐全、枚举值是否合法、连线槽位是否存在。
 * - 模型文件是否存在由调用方通过 runtimeModels 传入（来自引擎的模型目录扫描）。
 * - 校验失败不抛异常，返回结构化 errors，方便工具把错误原样交给模型修复。
 */

import { compileWorkflow, WorkflowCompileError } from './compiler.js'

export class WorkflowValidationError extends Error {
  constructor(code, message, hint = '', nodeId = '') {
    super(message)
    this.name = 'WorkflowValidationError'
    this.code = code
    this.hint = hint
    this.nodeId = nodeId
  }
}

function inputSpec(info, key) {
  const required = info && info.input && info.input.required
  const optional = info && info.input && info.input.optional
  if (required && Object.prototype.hasOwnProperty.call(required, key)) {
    return { spec: required[key], required: true }
  }
  if (optional && Object.prototype.hasOwnProperty.call(optional, key)) {
    return { spec: optional[key], required: false }
  }
  return null
}

function specType(spec) {
  if (!spec) return null
  // ComfyUI 的 COMBO 是 [[...选项...], {...}]；首元素是字符串时才是类型名。
  if (Array.isArray(spec) && spec.length && typeof spec[0] === 'string') return spec[0]
  if (typeof spec === 'string') return spec
  return null
}

function isComboSpec(spec) {
  return Array.isArray(spec) && spec.length > 0 && Array.isArray(spec[0])
}

function comboOptions(spec) {
  if (!isComboSpec(spec)) return []
  return spec[0].filter((item) => typeof item === 'string')
}

function checkScalar(value, spec) {
  const type = specType(spec)
  if (!type) return null
  if (type === 'INT') {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      return { code: 'BAD_TYPE', message: `期望整数，实际是 ${JSON.stringify(value)}` }
    }
    const opts = Array.isArray(spec) && spec[1] && typeof spec[1] === 'object' ? spec[1] : {}
    if (opts.min != null && value < opts.min) return { code: 'OUT_OF_RANGE', message: `小于最小值 ${opts.min}` }
    if (opts.max != null && value > opts.max) return { code: 'OUT_OF_RANGE', message: `大于最大值 ${opts.max}` }
    return null
  }
  if (type === 'FLOAT') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { code: 'BAD_TYPE', message: `期望数字，实际是 ${JSON.stringify(value)}` }
    }
    const opts = Array.isArray(spec) && spec[1] && typeof spec[1] === 'object' ? spec[1] : {}
    if (opts.min != null && value < opts.min) return { code: 'OUT_OF_RANGE', message: `小于最小值 ${opts.min}` }
    if (opts.max != null && value > opts.max) return { code: 'OUT_OF_RANGE', message: `大于最大值 ${opts.max}` }
    return null
  }
  if (type === 'STRING') {
    if (typeof value !== 'string') {
      return { code: 'BAD_TYPE', message: `期望字符串，实际是 ${JSON.stringify(value)}` }
    }
    return null
  }
  if (type === 'BOOLEAN') {
    if (typeof value !== 'boolean') {
      return { code: 'BAD_TYPE', message: `期望布尔值，实际是 ${JSON.stringify(value)}` }
    }
    return null
  }
  if (Array.isArray(spec)) {
    const options = spec.filter((item) => typeof item === 'string')
    if (options.length && !options.includes(value)) {
      return { code: 'BAD_ENUM', message: `不在可选值里（${options.slice(0, 12).join(', ')}${options.length > 12 ? '…' : ''}）` }
    }
    return null
  }
  return null
}

function checkInputValue(value, spec) {
  if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'number') {
    return null // 连线，交给 checkLink
  }
  if (isComboSpec(spec)) {
    const options = comboOptions(spec)
    if (options.length && !options.includes(value)) {
      return { code: 'BAD_ENUM', message: `不在可选值里（${options.slice(0, 12).join(', ')}${options.length > 12 ? '…' : ''}）` }
    }
    return null
  }
  return checkScalar(value, spec)
}

function checkLink(targetId, slot, inputSpecValue, workflow, infos) {
  const target = workflow[targetId]
  if (!target) {
    return { code: 'LINK_TARGET_MISSING', message: `连线指向不存在的节点 ${targetId}` }
  }
  const info = infos.get(target.class_type)
  if (!info) return null
  const outputs = Array.isArray(info.output) ? info.output : []
  if (!Number.isInteger(slot) || slot < 0 || slot >= outputs.length) {
    return {
      code: 'LINK_SLOT_MISSING',
      message: `${target.class_type} 只有 ${outputs.length} 个输出，连线用了槽位 ${slot}`
    }
  }
  const outputType = typeof outputs[slot] === 'string' ? outputs[slot] : null
  const inputType = specType(inputSpecValue)
  if (outputType && inputType && outputType !== '*' && inputType !== '*' && outputType !== inputType) {
    return {
      code: 'TYPE_MISMATCH',
      message: `输出类型 ${outputType} 接到输入类型 ${inputType}`
    }
  }
  return null
}

function basename(value) {
  return String(value || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || ''
}

/**
 * @param {object} params
 * @param {object} params.ir
 * @param {object} params.model
 * @param {object} [params.profile]
 * @param {boolean} [params.keepComfyOutput]
 * @param {import('../comfy.js').ComfyClient|null} [params.comfy]
 * @param {object} [params.parentCtx]
 * @param {Record<string,string[]>} [params.runtimeModels]
 * @returns {Promise<{ok:boolean, errors:Array, warnings:Array, compiled:object|null, stats:object}>}
 */
export async function validateWorkflow(params) {
  const errors = []
  const warnings = []
  let compiled = null

  try {
    compiled = compileWorkflow(params.ir, {
      model: params.model,
      profile: params.profile,
      params: params.params,
      keepComfyOutput: params.keepComfyOutput
    })
  } catch (err) {
    if (err instanceof WorkflowCompileError) {
      errors.push({ code: err.code, message: err.message, hint: err.hint, nodeId: err.nodeId })
      return { ok: false, errors, warnings, compiled: null, stats: { nodeCount: 0 } }
    }
    errors.push({ code: 'COMPILE_FAILED', message: err && err.message ? err.message : String(err) })
    return { ok: false, errors, warnings, compiled: null, stats: { nodeCount: 0 } }
  }

  if (!compiled.resolvedModels || Object.keys(compiled.resolvedModels).length === 0) {
    errors.push({
      code: 'MISSING_MODEL_FILE',
      message: '工作流没有解析出任何模型文件',
      hint: 'model.load/checkpoint.load 的 file 必须绑定到 $model.files.*'
    })
  }

  // 模型文件是否真的在本地
  const runtimeModels = params.runtimeModels
  if (runtimeModels && typeof runtimeModels === 'object') {
    for (const [role, file] of Object.entries(compiled.resolvedModels)) {
      const list = runtimeModels[role]
      if (!Array.isArray(list) || list.length === 0) continue
      const want = basename(file)
      const names = new Set(list.map((item) => basename(item)))
      if (want && !names.has(want)) {
        errors.push({
          code: 'MODEL_FILE_MISSING',
          message: `${role} 模型文件不在引擎目录里：${file}`,
          hint: `可用：${list.slice(0, 8).join(', ')}${list.length > 8 ? '…' : ''}`
        })
      }
    }
  }

  const comfy = params.comfy || (params.parentCtx && params.parentCtx.comfy) || null
  if (!comfy) {
    warnings.push({ code: 'SKIPPED_RUNTIME_CHECK', message: '引擎不在线，只做了静态编译；启动引擎后可再校验一次' })
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      compiled,
      stats: { nodeCount: compiled.nodeCount, classTypes: compiled.classTypes }
    }
  }

  const infos = new Map()
  for (const classType of compiled.classTypes) {
    try {
      const raw = await comfy.objectInfo(classType)
      const info = raw && raw[classType] ? raw[classType] : raw
      infos.set(classType, info)
    } catch (err) {
      errors.push({
        code: 'NODE_NOT_INSTALLED',
        message: `引擎没有节点 ${classType}`,
        hint: err && err.message ? err.message : '检查自定义节点/模型目录'
      })
    }
  }

  for (const [nativeId, node] of Object.entries(compiled.workflow)) {
    const info = infos.get(node.class_type)
    if (!info) continue
    const inputs = node.inputs || {}
    for (const [key, value] of Object.entries(inputs)) {
      if (key.startsWith('_')) continue
      const found = inputSpec(info, key)
      if (!found) {
        errors.push({
          code: 'UNKNOWN_INPUT',
          message: `节点 ${nativeId}（${node.class_type}）没有输入 ${key}`,
          hint: '检查工作流字段名，或换一个兼容的节点类'
        })
        continue
      }
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string') {
        const linkError = checkLink(value[0], value[1], found.spec, compiled.workflow, infos)
        if (linkError) {
          errors.push({
            code: linkError.code,
            message: `节点 ${nativeId}（${node.class_type}）的 ${key}：${linkError.message}`,
            nodeId: nativeId
          })
        }
      } else {
        const valueError = checkInputValue(value, found.spec)
        if (valueError) {
          errors.push({
            code: valueError.code,
            message: `节点 ${nativeId}（${node.class_type}）的 ${key}：${valueError.message}`,
            nodeId: nativeId
          })
        }
      }
    }
    const required = info.input && info.input.required
    if (required && typeof required === 'object') {
      for (const key of Object.keys(required)) {
        if (Object.prototype.hasOwnProperty.call(inputs, key)) continue
        errors.push({
          code: 'MISSING_INPUT',
          message: `节点 ${nativeId}（${node.class_type}）缺少必填输入 ${key}`,
          hint: '在 IR 节点里补上这个字段',
          nodeId: nativeId
        })
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    compiled,
    stats: { nodeCount: compiled.nodeCount, classTypes: compiled.classTypes }
  }
}
