/**
 * 生图预检：按注册表/硬件/工作流决定“现在能不能画”。
 *
 * 这是工具层唯一的入口判断。generate_image 不再自己猜模型路径；
 * 所有分支都在这里返回结构化状态与选项，由 Agent 向用户提问。
 */

import fs from 'node:fs'
import path from 'node:path'

import { ensureRegistry, getActive, clearRegistry, registrySummary } from './registry.js'
import { selectWorkflowTarget } from './runner.js'
import { probeHardware, fitsRequirement, requirementForModel, describeHardware } from './hardware.js'
import { searchCatalog } from './catalog.js'
import { resolveComfyLayout } from './engines/comfyui.js'
import { healthAt } from './server.js'
import { compileWorkflow } from './workflow/compiler.js'
import { buildScaffold } from './workflow/templates.js'

const ROLE_FOLDER = {
  unet: 'diffusion_models',
  clip: 'text_encoders',
  text_encoder: 'text_encoders',
  vae: 'vae',
  video_vae: 'vae',
  audio_vae: 'vae',
  lora1: 'loras',
  lora2: 'loras',
  lora: 'loras',
  checkpoint: 'checkpoints'
}

function readFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => /\.(safetensors|ckpt|pt|pth|bin)$/i.test(name))
  } catch {
    return []
  }
}

function scanModelFiles(engine, model) {
  const layout = resolveComfyLayout(engine && engine.root)
  if (!layout.modelsRoot) return { checked: false, present: [], missing: [], modelsRoot: '' }
  const present = []
  const missing = []
  for (const [role, file] of Object.entries((model && model.files) || {})) {
    const folder = ROLE_FOLDER[role]
    if (!folder) {
      missing.push({ role, file, reason: `未知角色 ${role}` })
      continue
    }
    const want = path.basename(String(file).replace(/\\/g, '/'))
    const list = readFiles(path.join(layout.modelsRoot, folder))
    if (list.includes(want)) present.push({ role, file: want, folder })
    else missing.push({ role, file: want, folder })
  }
  return { checked: true, present, missing, modelsRoot: layout.modelsRoot }
}

function option(id, label, description, extra = {}) {
  return { id, label, description, ...extra }
}

function pickRecommendation(catalog, hardware) {
  const frameworks = (catalog && catalog.frameworks) || []
  const models = (catalog && catalog.models) || []
  const framework = frameworks.find((item) => item.adapterReady && item.installable) || frameworks.find((item) => item.adapterReady) || null
  const fitting = models.filter((model) => model.fits !== false)
  const model = fitting[0] || models[0] || null
  return {
    frameworkId: framework ? framework.id : null,
    frameworkName: framework ? framework.name : null,
    modelId: model ? model.id : null,
    modelName: model ? model.name : null,
    fits: model ? model.fits : null
  }
}

async function safeCatalog(options) {
  try {
    return { catalog: await searchCatalog(options), error: null }
  } catch (err) {
    return { catalog: null, error: err && err.message ? err.message : String(err) }
  }
}

/**
 * @param {object} options
 * @param {object} [options.parentCtx]
 * @param {object} [options.config]
 * @param {object} [options.registry]
 * @param {object} [options.hardware]
 * @param {object} [options.catalog]
 * @param {boolean} [options.online]
 * @param {boolean} [options.refreshCatalog]
 * @returns {Promise<object>}
 */
export async function evaluatePreflight(options = {}) {
  const config = options.config || (options.parentCtx && options.parentCtx.config) || {}
  const registry = options.registry || ensureRegistry({ legacyConfig: config }).registry

  if (registry.corrupt) {
    return {
      state: 'registry_corrupt',
      message: `注册表损坏，已备份原文件：${registry.corruptMessage || 'JSON 无法解析'}`,
      hint: '重建注册表会丢失已登记的工作流，但模型文件仍在磁盘上，可以重新登记。',
      options: [
        option('rebuild_registry', '重建注册表（推荐）', '清空损坏记录，重新检索并安装/登记引擎与模型'),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表，直接使用别的绘图方式')
      ],
      registrySummary: registrySummary(registry)
    }
  }

  const active = getActive(registry)
  const engine = active.engine
  const mediaKind = options.mediaKind || 'image'
  let target
  try {
    target = selectWorkflowTarget(registry, active, options.args || {}, { mediaKind })
  } catch (error) {
    if (error && error.name === 'ImagePluginError') {
      return {
        state: 'capability_unavailable',
        message: error.message,
        hint: error.hint || '',
        registrySummary: registrySummary(registry),
        engine: engine ? { id: engine.id, name: engine.name, adapter: engine.adapter, root: engine.root, endpoint: engine.endpoint } : null,
        options: [option('configure_capability', '去设置页选择模型', '打开 DSH 设置 → 图像与视频生成 → 能力簿，为四类能力分别选择模型')]
      }
    }
    throw error
  }
  const model = target.model || active.model
  const workflow = target.workflow
  const hardware = options.hardware || await probeHardware({ registry })
  const hardwareText = describeHardware(hardware)
  const base = {
    hardware,
    hardwareText,
    registrySummary: registrySummary(registry),
    engine: engine ? { id: engine.id, name: engine.name, adapter: engine.adapter, root: engine.root, endpoint: engine.endpoint } : null,
    model: model ? { id: model.id, name: model.name, family: model.family, files: model.files, minVramGb: model.minVramGb } : null,
    workflow: workflow ? { id: workflow.id, name: workflow.name, status: workflow.status, task: workflow.task, kind: workflow.kind, tags: workflow.tags || [], native: Boolean(workflow.graph) } : null
  }

  if (!engine) {
    const { catalog, error } = options.catalog
      ? { catalog: options.catalog, error: null }
      : await safeCatalog({ online: options.online, hardware, limit: 8 })
    const recommendation = catalog ? pickRecommendation(catalog, hardware) : null
    return {
      ...base,
      state: 'empty',
      message: '注册表是空的：还没有登记任何绘图引擎和模型。',
      hint: '不安装模型的话，本插件无法绘图；Agent 应询问用户是否安装。',
      catalog,
      catalogError: error,
      recommendation,
      options: [
        option('install', `安装 ${recommendation && recommendation.frameworkName ? recommendation.frameworkName : '绘图引擎'} + ${recommendation && recommendation.modelName ? recommendation.modelName : '模型'}（推荐）`, '下载并安装到插件目录，耗时取决于网速', { recommended: true }),
        option('search', '重新联网检索最新框架/模型', '会消耗更多 token 与时间'),
        option('reject', '跳过本插件，换其他途径绘图', '不安装、不修改注册表')
      ]
    }
  }

  const adapterReady = engine.adapter === 'comfyui'
  if (!adapterReady) {
    const { catalog, error } = options.catalog
      ? { catalog: options.catalog, error: null }
      : await safeCatalog({ online: options.online, hardware, limit: 8 })
    const recommendation = catalog ? pickRecommendation(catalog, hardware) : null
    return {
      ...base,
      state: 'unsupported_adapter',
      message: `注册表里的引擎 ${engine.name || engine.id} 使用适配器 ${engine.adapter}，当前版本只完整支持 ComfyUI。`,
      hint: '可以保留这个引擎记录，但生成会失败；建议选择 ComfyUI，或等该适配器实现。',
      catalog,
      catalogError: error,
      recommendation,
      options: [
        option('install_comfyui', '安装/切换到 ComfyUI（推荐）', '保留现有记录，新增一个可用引擎', { recommended: true }),
        option('search', '重新联网检索', '寻找当前可用的引擎/模型组合'),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表')
      ]
    }
  }

  const layout = resolveComfyLayout(engine.root)
  const rootExists = Boolean(layout.main && fs.existsSync(layout.main))
  const endpointReachable = engine.endpoint ? Boolean(await healthAt(engine.endpoint, 2500)) : null
  const engineConfigured = Boolean(engine.root || engine.endpoint)

  if (!engineConfigured || (!rootExists && endpointReachable !== true)) {
    const files = scanModelFiles(engine, model)
    const { catalog, error } = options.catalog
      ? { catalog: options.catalog, error: null }
      : await safeCatalog({ online: options.online, hardware, limit: 8 })
    const recommendation = catalog ? pickRecommendation(catalog, hardware) : null
    return {
      ...base,
      state: 'missing',
      message: `注册表记录了引擎和模型，但按地址找不到：${engine.root || engine.endpoint || '(空)'}`,
      hint: rootExists ? '引擎目录在，但端口没起来；可以先启动，或重装。' : '目录/端口都不在，需要重装或改地址。',
      engineInfo: { configured: engineConfigured, rootExists, endpointReachable, modelFiles: files },
      catalog,
      catalogError: error,
      recommendation,
      options: [
        option('reinstall_current', `重新安装 ${engine.name || '当前引擎'} + ${model ? model.name : '当前模型'}（推荐）`, '按注册表里的框架/模型重新下载安装', { recommended: true }),
        option('search_latest', '重新联网检索最新框架/模型并安装', '预计消耗更多 token 与时间'),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表')
      ]
    }
  }

  if (!model) {
    const { catalog, error } = options.catalog
      ? { catalog: options.catalog, error: null }
      : await safeCatalog({ online: options.online, hardware, limit: 8 })
    return {
      ...base,
      state: 'missing',
      message: '引擎在，但注册表里没有模型记录。',
      hint: '需要为这个引擎登记/安装一个模型。',
      catalog,
      catalogError: error,
      options: [
        option('search_latest', '检索并安装一个模型（推荐）', '优先选能装进当前显存的模型', { recommended: true }),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表')
      ]
    }
  }

  const requirement = requirementForModel(model)
  const fits = fitsRequirement(requirement, hardware)
  const files = scanModelFiles(engine, model)
  const hardwareKnown = Number.isFinite(Number(hardware.totalVramMb)) && Number(hardware.totalVramMb) > 0

  if (!fits.ok && hardwareKnown) {
    clearRegistry('hardware-unsupported')
    const { catalog, error } = options.catalog
      ? { catalog: options.catalog, error: null }
      : await safeCatalog({ online: options.online, hardware, limit: 8 })
    const recommendation = catalog ? pickRecommendation(catalog, hardware) : null
    return {
      ...base,
      state: 'hardware_unsupported',
      cleared: true,
      message: `硬件不支持已登记的模型：${fits.reasons.join('；')}`,
      hint: '已按约定清空注册表；现在需要检索并询问用户是否安装一个能跑的模型。',
      engineInfo: { rootExists, endpointReachable, modelFiles: files },
      catalog,
      catalogError: error,
      recommendation,
      options: [
        option('install', `安装 ${recommendation && recommendation.modelName ? recommendation.modelName : '适配当前硬件的模型'}（推荐）`, '优先选能装进显存的组合', { recommended: true }),
        option('search_latest', '重新联网检索最新框架/模型', '预计消耗更多 token'),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表')
      ]
    }
  }

  if (!fits.ok && !hardwareKnown) {
    return {
      ...base,
      state: 'hardware_unknown',
      message: `无法确认硬件是否够用：${fits.reasons.join('；') || '没有读到显存'}`,
      hint: '可以先尝试启动引擎；启动失败/显存不足时再换更小的模型。',
      engineInfo: { rootExists, endpointReachable, modelFiles: files },
      options: [
        option('try_anyway', '仍然尝试（推荐）', '先启动引擎，用实际运行结果判断', { recommended: true }),
        option('search_latest', '检索更小的模型', '按显存筛选'),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表')
      ]
    }
  }

  if (files.checked && files.missing.length > 0) {
    const { catalog, error } = options.catalog
      ? { catalog: options.catalog, error: null }
      : await safeCatalog({ online: options.online, hardware, limit: 8 })
    return {
      ...base,
      state: 'missing',
      message: `模型文件不在引擎目录里：${files.missing.map((item) => `${item.role}/${item.file}`).join('、')}`,
      hint: '模型目录只在引擎启动时扫描；下载后需要重启引擎。',
      engineInfo: { rootExists, endpointReachable, modelFiles: files },
      catalog,
      catalogError: error,
      options: [
        option('reinstall_current', `重新下载 ${model.name} 的缺失文件（推荐）`, '只补缺失的角色文件', { recommended: true }),
        option('search_latest', '换一个模型并安装', '预计消耗更多 token'),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表')
      ]
    }
  }

  if (!workflow) {
    let scaffold = null
    try {
      scaffold = buildScaffold({ model, task: 't2i', source: 'session' })
    } catch {
      scaffold = null
    }
    return {
      ...base,
      state: 'workflow_required',
      message: '引擎和模型都在，但这个模型还没有保存工作流。',
      hint: '让本机模型根据 scaffold 设计一份 IR，调用 workflow.validate 校验后保存；不要写死节点图。',
      engineInfo: { rootExists, endpointReachable, modelFiles: files },
      scaffold,
      options: [
        option('design_workflow', '让本机模型设计工作流（推荐）', '用 workflow.guide/scaffold 生成 IR，再 validate/save', { recommended: true }),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表')
      ]
    }
  }

  // 原生 graph 工作流（视频/图生图模板）：不做 IR 编译，只确认图存在；运行时再做节点校验
  if (workflow.graph && typeof workflow.graph === 'object') {
    return {
      ...base,
      state: 'ready',
      message: `就绪：${engine.name} / ${model.name} / ${workflow.name}（原生图，${workflow.kind || workflow.task || 'native'}）`,
      hint: '运行时会上传素材、校验节点并执行；缺自定义节点会在执行时报出缺哪些 class_type。',
      engineInfo: { rootExists, endpointReachable, modelFiles: files },
      compiled: { native: true, nodeCount: Object.keys(workflow.graph).length, kind: workflow.kind || workflow.task || null },
      options: []
    }
  }
  try {
    const compiled = compileWorkflow(workflow.ir, {
      model,
      keepComfyOutput: config.keepComfyOutput === true
    })
    return {
      ...base,
      state: 'ready',
      message: `就绪：${engine.name} / ${model.name} / ${workflow.name}`,
      hint: '可以生成；运行时还会做一次引擎侧校验。',
      engineInfo: { rootExists, endpointReachable, modelFiles: files },
      compiled: {
        nodeCount: compiled.nodeCount,
        classTypes: compiled.classTypes,
        outputClass: compiled.outputClass,
        profile: compiled.profile
      },
      options: []
    }
  } catch (err) {
    return {
      ...base,
      state: 'invalid_workflow',
      message: `工作流编译失败：${err && err.message ? err.message : String(err)}`,
      hint: '让本机模型修 IR，或重新生成 scaffold。',
      errors: err && err.errors ? err.errors : [{ code: err.code || 'COMPILE_FAILED', message: err.message, hint: err.hint || '' }],
      options: [
        option('redesign_workflow', '重新设计/修复工作流（推荐）', '用 workflow.validate 定位错误', { recommended: true }),
        option('reject', '跳过本插件，换其他途径绘图', '不修改注册表')
      ]
    }
  }
}

/**
 * 把预检结果压成一句给用户的文本（工具返回 text 用）。
 */
export function summarizePreflight(preflight) {
  const lines = [preflight.message]
  if (preflight.hardwareText) lines.push(`硬件：${preflight.hardwareText}`)
  if (preflight.catalog && preflight.catalog.models && preflight.catalog.models.length) {
    const top = preflight.catalog.models.slice(0, 3).map((model) => `${model.name}（${model.minVramGb ? `${model.minVramGb}GB+` : '显存未知'}）`)
    lines.push(`候选模型：${top.join('；')}`)
  }
  if (preflight.options && preflight.options.length) {
    lines.push('选项：')
    for (const item of preflight.options) lines.push(`- ${item.label}：${item.description}`)
  }
  return lines.join('\n')
}
