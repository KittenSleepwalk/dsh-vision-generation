/**
 * 引擎适配器工厂。工具层只依赖这个接口，不直接 import ComfyUI。
 *
 * 适配器接口（最小集）：
 *   probe() -> {online, baseUrl, versions, models, error?}
 *   modelFiles() -> {unet, clip, vae, checkpoint, all}
 *   validate({ir, model, params}) -> {ok, errors, compiled}
 *   generate({ir, model, params, outputFile, signal}) -> {file, promptId, ...}
 *   shutdown() -> boolean
 */

import { ComfyUIAdapter } from './comfyui.js'
import { CODES, ImagePluginError } from '../errors.js'

export class UnsupportedAdapter {
  constructor(engine, ctx) {
    this.engine = engine || {}
    this.ctx = ctx || {}
    this.adapter = this.engine.adapter || 'unsupported'
  }

  async probe() {
    return {
      online: false,
      adapterReady: false,
      error: `引擎 ${this.engine.name || this.engine.id || ''} 的适配器（${this.adapter}）尚未实现`,
      hint: '当前版本只完整支持 ComfyUI；其他引擎可以先保留在注册表里，等适配器完成后再启用'
    }
  }

  async modelFiles() {
    return { unet: [], clip: [], vae: [], checkpoint: [], all: [] }
  }

  async validate() {
    return {
      ok: false,
      errors: [{
        code: 'ADAPTER_NOT_IMPLEMENTED',
        message: `引擎适配器 ${this.adapter} 尚未实现，无法校验工作流`,
        hint: '切换到 ComfyUI 引擎，或等待该引擎适配器'
      }],
      compiled: null
    }
  }

  async generate() {
    throw new ImagePluginError(
      CODES.ADAPTER_NOT_IMPLEMENTED,
      `引擎适配器 ${this.adapter} 尚未实现，无法生成`,
      '在设置里切换到 ComfyUI 引擎；其他引擎的适配器是后续工作'
    )
  }

  async shutdown() {
    return false
  }
}

export function createAdapter(engine, ctx) {
  if (!engine) return null
  if (engine.adapter === 'comfyui') return new ComfyUIAdapter(engine, ctx)
  return new UnsupportedAdapter(engine, ctx)
}

export function adapterReady(engine) {
  return Boolean(engine && engine.adapter === 'comfyui')
}

export function adapterCapabilities(engine) {
  const ready = adapterReady(engine)
  return {
    adapter: engine ? engine.adapter : null,
    ready,
    workflowIr: ready,
    text2image: ready,
    image2image: ready,
    inpaint: false,
    upscale: ready,
    nativeWorkflow: ready,
    text2video: ready,
    image2video: ready,
    videoUpscale: ready,
    videoInterpolation: ready
  }
}

export async function probeEngine(engine, ctx) {
  const adapter = createAdapter(engine, ctx)
  if (!adapter) return { online: false, error: '引擎不存在' }
  return adapter.probe()
}

export function engineSummary(engine) {
  const models = Array.isArray(engine && engine.models) ? engine.models : []
  return {
    id: engine ? engine.id : null,
    name: engine ? engine.name : null,
    adapter: engine ? engine.adapter : null,
    adapterReady: adapterReady(engine),
    root: engine ? engine.root : '',
    endpoint: engine ? engine.endpoint : '',
    version: engine ? engine.version : null,
    status: engine ? engine.status : 'unknown',
    models: models.length,
    workflows: models.reduce((sum, model) => sum + (model.workflows || []).length, 0),
    capabilities: adapterCapabilities(engine)
  }
}
