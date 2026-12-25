/**
 * 多方案批量出图：每个方案走同一条 generate 工作流（注册表当前引擎/模型/工作流），
 * 串行排队，逐张落盘。方案的理解/细化由 Agent 完成，这里只保证可靠。
 */

import { runWorkflowGeneration } from './runner.js'
import { ImagePluginError, CODES } from './errors.js'

/**
 * @param {object} options
 * @param {Array<string|object>} options.variants
 * @param {string} options.cwd
 * @param {object} options.config
 * @param {AbortSignal} [options.signal]
 * @param {(msg:string)=>void} [options.log]
 * @param {(done:number,total:number,current:object)=>void} [options.onProgress]
 */
export async function runVariants(options) {
  const log = options.log || (() => {})
  const list = Array.isArray(options.variants) ? options.variants : []
  if (!list.length) {
    throw new ImagePluginError(CODES.BAD_ARGS, '缺少 variants（至少一个方案）', '每个方案是一条已经细化好的提示词')
  }
  if (list.length > 8) {
    throw new ImagePluginError(CODES.BAD_ARGS, `方案太多（${list.length}），最多 8 个`, '先挑最可能的 2–4 个方案，再按需追加')
  }

  const startedAt = Date.now()
  const results = []
  for (let index = 0; index < list.length; index += 1) {
    const raw = typeof list[index] === 'string' ? { prompt: list[index] } : list[index]
    if (options.signal && options.signal.aborted) {
      throw new ImagePluginError(CODES.ABORTED, '已取消', '')
    }
    const itemStarted = Date.now()
    const run = await runWorkflowGeneration({
      args: { ...raw, prompt: raw.prompt },
      cwd: options.cwd,
      config: options.config,
      signal: options.signal,
      log
    })
    const item = {
      index: index + 1,
      label: raw.label || `方案 ${index + 1}`,
      file: run.file,
      sidecar: run.sidecar,
      width: run.request.width,
      height: run.request.height,
      preset: run.request.preset.name,
      steps: run.request.steps,
      seed: run.request.seed,
      durationMs: Date.now() - itemStarted,
      gate: run.gate && run.gate.passed !== false,
      promptId: run.promptId
    }
    results.push(item)
    if (typeof options.onProgress === 'function') options.onProgress(index + 1, list.length, item)
  }

  return {
    results,
    totalMs: Date.now() - startedAt
  }
}
