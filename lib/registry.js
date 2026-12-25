/**
 * 注册表 v2：引擎 → 模型 → 工作流。
 *
 * 文件：~/.dsh-vision-generation/registry.json
 * 旧版 config.json 只保存模型文件名，没有引擎概念；这里做一次性迁移。
 *
 * 约定：
 * - 不把状态写死在代码里；所有“装了什么”都来自注册表。
 * - active 只是索引，不是真相；解析时找不到就回退到第一个可用项。
 * - clearedAt 防止“用户清空后，下次启动又被旧 config 迁移回来”。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { CONFIG_DIR, PREVIOUS_CONFIG_DIRS, resolveConfig } from './config.js'
import { decorateWorkflow } from './workflow/capability.js'
import { CAPABILITIES_VERSION, migrateCapabilities, normalizeCapabilities } from './capability-routing.js'

export const REGISTRY_SCHEMA_VERSION = 2
export const REGISTRY_FILE = path.join(CONFIG_DIR, 'registry.json')
export const ENGINE_ADAPTERS = ['comfyui', 'invokeai', 'swarmui', 'forge', 'generic']

function nowIso() {
  return new Date().toISOString()
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export function emptyRegistry(extra = {}) {
  return {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    engines: [],
    active: { engineId: null, modelId: null, workflowId: null },
    capabilities: {},
    capabilitiesVersion: 0,
    migratedAt: null,
    clearedAt: null,
    clearedReason: null,
    updatedAt: nowIso(),
    ...extra
  }
}

export function normalizeWorkflow(raw = {}) {
  const base = {
    ...raw,
    id: asString(raw.id) || `workflow-${Date.now().toString(36)}`,
    name: asString(raw.name) || '未命名工作流',
    task: asString(raw.task, 't2i'),
    family: asString(raw.family, 'generic'),
    ir: raw.ir && typeof raw.ir === 'object' ? raw.ir : null,
    native: raw.native && typeof raw.native === 'object' ? raw.native : null,
    graph: raw.graph && typeof raw.graph === 'object' ? raw.graph : null,
    paramMap: raw.paramMap && typeof raw.paramMap === 'object' ? raw.paramMap : null,
    source: asString(raw.source, 'session'),
    status: asString(raw.status, 'unvalidated'),
    createdAt: asString(raw.createdAt) || nowIso(),
    updatedAt: asString(raw.updatedAt) || nowIso(),
    errors: Array.isArray(raw.errors) ? raw.errors : []
  }
  if (!base.graph && base.native && base.native.graph && typeof base.native.graph === 'object') base.graph = base.native.graph
  const decorated = decorateWorkflow(base)
  return {
    ...base,
    kind: decorated.kind || base.task || null,
    // task 保留原有枚举（IR 路径）并在缺省时跟随 kind；新能力看 kind/tags/modes
    task: base.graph ? (decorated.kind || base.task) : base.task,
    family: decorated.family || base.family,
    modes: Array.isArray(decorated.modes) ? decorated.modes : [],
    limits: decorated.limits && typeof decorated.limits === 'object' ? decorated.limits : {},
    tags: Array.isArray(decorated.tags) ? decorated.tags : [],
    capabilities: decorated.capabilities || null
  }
}

export function normalizeModel(raw = {}) {
  return {
    ...raw,
    id: asString(raw.id) || `model-${Date.now().toString(36)}`,
    name: asString(raw.name) || '未命名模型',
    family: asString(raw.family, 'generic'),
    files: raw.files && typeof raw.files === 'object' ? raw.files : {},
    minVramGb: asNumber(raw.minVramGb),
    minRamGb: asNumber(raw.minRamGb),
    minDiskGb: asNumber(raw.minDiskGb),
    requireNvidia: raw.requireNvidia === true,
    source: asString(raw.source, 'manual'),
    status: asString(raw.status, 'unverified'),
    sizeBytes: asNumber(raw.sizeBytes),
    installedAt: asString(raw.installedAt) || null,
    workflows: Array.isArray(raw.workflows) ? raw.workflows.map(normalizeWorkflow) : []
  }
}

export function normalizeEngine(raw = {}) {
  const adapter = ENGINE_ADAPTERS.includes(raw.adapter) ? raw.adapter : 'generic'
  return {
    ...raw,
    id: asString(raw.id) || `engine-${Date.now().toString(36)}`,
    name: asString(raw.name) || '未命名引擎',
    adapter,
    root: asString(raw.root),
    endpoint: asString(raw.endpoint),
    version: asString(raw.version) || null,
    status: asString(raw.status, 'unverified'),
    source: asString(raw.source, 'manual'),
    createdAt: asString(raw.createdAt) || nowIso(),
    updatedAt: asString(raw.updatedAt) || nowIso(),
    lastCheckedAt: asString(raw.lastCheckedAt) || null,
    error: asString(raw.error) || null,
    models: Array.isArray(raw.models) ? raw.models.map(normalizeModel) : []
  }
}

export function normalizeRegistry(raw = {}) {
  const base = emptyRegistry()
  return {
    ...base,
    ...raw,
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    engines: Array.isArray(raw.engines) ? raw.engines.map(normalizeEngine) : [],
    active: raw.active && typeof raw.active === 'object'
      ? {
          engineId: asString(raw.active.engineId) || null,
          modelId: asString(raw.active.modelId) || null,
          workflowId: asString(raw.active.workflowId) || null
        }
      : base.active,
    capabilities: normalizeCapabilities(raw.capabilities),
    capabilitiesVersion: Number.isFinite(Number(raw.capabilitiesVersion))
      ? Number(raw.capabilitiesVersion)
      : 0,
    migratedAt: asString(raw.migratedAt) || null,
    clearedAt: asString(raw.clearedAt) || null,
    clearedReason: asString(raw.clearedReason) || null,
    updatedAt: asString(raw.updatedAt) || base.updatedAt
  }
}

export function registryExists() {
  return existsSync(REGISTRY_FILE)
}

/** 新目录没有注册表时，按优先级从旧目录（vision-generation-ks / image-generation-ks）复制一份过来。 */
function inheritPreviousRegistry() {
  try {
    if (existsSync(REGISTRY_FILE)) return false
    for (const dir of PREVIOUS_CONFIG_DIRS) {
      const previous = path.join(dir, 'registry.json')
      if (!existsSync(previous)) continue
      if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
      copyFileSync(previous, REGISTRY_FILE)
      return true
    }
  } catch {
    /* 继承失败不阻断：按空表处理 */
  }
  return false
}

export function readRegistry() {
  if (!existsSync(REGISTRY_FILE)) return emptyRegistry()
  try {
    const raw = JSON.parse(readFileSync(REGISTRY_FILE, 'utf8'))
    return normalizeRegistry(raw)
  } catch (err) {
    // 损坏备份，不覆盖原文件，交给上层决定是否重建
    try {
      const backup = `${REGISTRY_FILE}.corrupt-${Date.now()}`
      copyFileSync(REGISTRY_FILE, backup)
    } catch {
      // 忽略
    }
    return emptyRegistry({ corrupt: true, corruptMessage: err && err.message ? err.message : String(err) })
  }
}

export function writeRegistry(registry) {
  const normalized = normalizeRegistry(registry)
  normalized.updatedAt = nowIso()
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
  const temp = `${REGISTRY_FILE}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  try {
    renameSync(temp, REGISTRY_FILE)
  } catch {
    writeFileSync(REGISTRY_FILE, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  }
  return normalized
}

/**
 * 读-改-写。回调返回 false/undefined 时不写盘。
 */
export function mutateRegistry(fn) {
  const registry = readRegistry()
  const result = fn(registry)
  if (result === false) return registry
  return writeRegistry(registry)
}

export function findEngine(registry, engineId) {
  if (!registry || !Array.isArray(registry.engines)) return null
  return registry.engines.find((engine) => engine.id === engineId) || null
}

export function findModel(engine, modelId) {
  if (!engine || !Array.isArray(engine.models)) return null
  return engine.models.find((model) => model.id === modelId) || null
}

export function findWorkflow(model, workflowId) {
  if (!model || !Array.isArray(model.workflows)) return null
  return model.workflows.find((workflow) => workflow.id === workflowId) || null
}

/**
 * 解析 active 索引；找不到时回退到第一个可用项。
 */
export function getActive(registry) {
  const active = (registry && registry.active) || {}
  const engines = (registry && registry.engines) || []
  let engine = findEngine(registry, active.engineId)
  if (!engine) engine = engines[0] || null
  let model = engine ? findModel(engine, active.modelId) : null
  if (!model && engine) model = (engine.models || [])[0] || null
  let workflow = model ? findWorkflow(model, active.workflowId) : null
  if (!workflow && model) workflow = (model.workflows || [])[0] || null
  return { engine, model, workflow }
}

export function setActive(registry, { engineId, modelId, workflowId } = {}) {
  const engine = findEngine(registry, engineId)
  if (!engine) throw new Error(`引擎不存在：${engineId}`)
  const model = findModel(engine, modelId)
  if (!model) throw new Error(`模型不存在：${modelId}`)
  if (workflowId) {
    const workflow = findWorkflow(model, workflowId)
    if (!workflow) throw new Error(`工作流不存在：${workflowId}`)
  }
  const fallbackWorkflow = model.workflows && model.workflows[0] ? model.workflows[0].id : null
  registry.active = {
    engineId: engine.id,
    modelId: model.id,
    workflowId: workflowId || fallbackWorkflow
  }
  return registry
}

export function upsertEngine(registry, engine) {
  const normalized = normalizeEngine(engine)
  const existing = findEngine(registry, normalized.id)
  if (existing) {
    Object.assign(existing, normalized, { createdAt: existing.createdAt, updatedAt: nowIso() })
    return existing
  }
  registry.engines.push(normalized)
  return normalized
}

export function upsertModel(engine, model) {
  const normalized = normalizeModel(model)
  const existing = findModel(engine, normalized.id)
  if (existing) {
    Object.assign(existing, normalized, { installedAt: existing.installedAt || normalized.installedAt })
    return existing
  }
  engine.models.push(normalized)
  return normalized
}

export function upsertWorkflow(model, workflow) {
  const normalized = normalizeWorkflow(workflow)
  const existing = findWorkflow(model, normalized.id)
  if (existing) {
    Object.assign(existing, normalized, { createdAt: existing.createdAt, updatedAt: nowIso() })
    return existing
  }
  model.workflows.push(normalized)
  return normalized
}

/**
 * 把旧 config.json 的 ComfyUI 模型选择迁移成注册表。
 * 只迁移一次；如果注册表已有引擎，或用户明确清空过，则不迁移。
 */
export function migrateFromLegacy(legacyConfig) {
  const registry = readRegistry()
  if (registry.corrupt) return { registry, migrated: false, reason: 'registry-corrupt' }
  if (registry.engines.length > 0) return { registry, migrated: false, reason: 'registry-not-empty' }
  if (registry.clearedAt) return { registry, migrated: false, reason: 'cleared-by-user' }

  const config = legacyConfig || resolveConfig()
  const comfy = config.comfy || {}
  const models = config.models || {}
  const root = asString(comfy.cwd) || asString(comfy.root)
  const endpoint = asString(config.baseUrl)
  if (!root && !endpoint) return { registry, migrated: false, reason: 'no-legacy-engine' }

  const family = /qwen/i.test(asString(models.unet)) ? 'qwen-image' : 'generic'
  const files = {}
  if (models.unet) files.unet = models.unet
  if (models.clip) files.clip = models.clip
  if (models.vae) files.vae = models.vae

  const engineId = 'comfyui-local'
  const modelId = `${family}-default`
  const model = normalizeModel({
    id: modelId,
    name: family === 'qwen-image' ? 'Qwen-Image 2.1（旧配置）' : '旧配置模型',
    family,
    files,
    source: 'migrated',
    status: 'unverified',
    minVramGb: family === 'qwen-image' ? 12 : null,
    installedAt: nowIso()
  })

  const engine = normalizeEngine({
    id: engineId,
    name: 'ComfyUI（本地）',
    adapter: 'comfyui',
    root,
    endpoint,
    version: null,
    status: 'unverified',
    source: 'migrated',
    models: [model]
  })

  registry.engines.push(engine)
  registry.migratedAt = nowIso()
  registry.active = {
    engineId: engine.id,
    modelId: model.id,
    workflowId: model.workflows[0] ? model.workflows[0].id : null
  }
  writeRegistry(registry)
  return { registry, migrated: true, reason: 'legacy-config', engineId, modelId }
}

/**
 * 供第一次调用/安装使用：确保注册表被读出来，并尝试旧配置迁移。
 */
export function ensureRegistry(options = {}) {
  inheritPreviousRegistry()
  let registry = readRegistry()
  if (registry.corrupt) return { registry, migrated: false, reason: 'registry-corrupt' }
  let migrated = false
  let reason = 'already-has-engines'
  if (registry.engines.length === 0 && !registry.clearedAt) {
    const result = migrateFromLegacy(options.legacyConfig)
    registry = result.registry
    migrated = result.migrated
    reason = result.reason
  } else if (registry.clearedAt) {
    reason = 'cleared-by-user'
  }
  if (migrateCapabilities(registry)) registry = writeRegistry(registry)
  return { registry, migrated, reason }
}

export function clearRegistry(reason = 'hardware-unsupported') {
  const registry = emptyRegistry({
    clearedAt: nowIso(),
    clearedReason: reason
  })
  return writeRegistry(registry)
}

export function addOrReplaceEngine(engine, options = {}) {
  const registry = readRegistry()
  const existing = findEngine(registry, engine.id)
  if (existing && options.replace !== true) {
    throw new Error(`引擎已存在：${engine.id}`)
  }
  if (existing) {
    const index = registry.engines.findIndex((item) => item.id === engine.id)
    registry.engines[index] = normalizeEngine(engine)
  } else {
    registry.engines.push(normalizeEngine(engine))
  }
  if (options.activate !== false) {
    const model = registry.engines.find((item) => item.id === engine.id).models[0]
    registry.active = {
      engineId: engine.id,
      modelId: model ? model.id : null,
      workflowId: model && model.workflows[0] ? model.workflows[0].id : null
    }
  }
  return writeRegistry(registry)
}

export function removeEngine(engineId) {
  const registry = readRegistry()
  registry.engines = registry.engines.filter((engine) => engine.id !== engineId)
  if (registry.capabilities && typeof registry.capabilities === 'object') {
    delete registry.capabilities[engineId]
  }
  if (registry.active.engineId === engineId) {
    const first = registry.engines[0]
    registry.active = {
      engineId: first ? first.id : null,
      modelId: first && first.models[0] ? first.models[0].id : null,
      workflowId: first && first.models[0] && first.models[0].workflows[0] ? first.models[0].workflows[0].id : null
    }
  }
  return writeRegistry(registry)
}

export function registrySummary(registry) {
  const list = (registry && registry.engines) || []
  return {
    engines: list.length,
    models: list.reduce((sum, engine) => sum + (engine.models || []).length, 0),
    workflows: list.reduce((sum, engine) => sum + (engine.models || []).reduce((inner, model) => inner + (model.workflows || []).length, 0), 0),
    active: registry ? registry.active : null,
    clearedAt: registry ? registry.clearedAt : null
  }
}
