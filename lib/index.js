/**
 * 插件入口（宿主侧）。
 *
 * 注册两件事：
 *   1. 工具：generate_image（出图）+ image_models（模型管理，纯静态逻辑）
 *   2. Web 宿主的 HTTP 接口（设置页用；desktop 没有 webServer 时自动跳过）
 *
 * 注意：这里**不 import 任何 @deepseek-ai/* 宿主包**——link 安装时 Node 从物理路径
 * 往上找 node_modules 会 ERR_MODULE_NOT_FOUND。
 */

import { CONFIG_DIR, PLUGIN_NAME, describeConfig, ensureDir, resolveConfig } from './config.js'
import { createGenerateImageTool, TOOL_NAME_DEFAULT } from './tool.js'
import { createGenerateVideoTool, VIDEO_TOOL_NAME_DEFAULT } from './video-tool.js'
import { createEngineTool, ENGINE_TOOL_NAME } from './tools/engine.js'
import {
  createComposeVideoPromptsTool,
  createPlanVideoPromptsTool,
  createComposeEditPromptsTool,
  createEvaluatePromptsTool,
  VIDEO_PROMPT_TOOL_NAME,
  PLAN_VIDEO_PROMPT_TOOL_NAME,
  EDIT_PROMPT_TOOL_NAME,
  EVALUATE_PROMPT_TOOL_NAME
} from './prompt-tools.js'
import { createDirectorProjectTool, DIRECTOR_TOOL_NAME_DEFAULT } from './director-tool.js'
import { createWorkflowTool, WORKFLOW_TOOL_NAME } from './tools/workflow.js'
import { createEditImageTool, EDIT_TOOL_NAME_DEFAULT } from './edit-tool.js'
import { createImageModelsTool, MODELS_TOOL_NAME_DEFAULT } from './models-tool.js'
import { createGenerateVariantsTool, VARIANTS_TOOL_NAME_DEFAULT } from './variants-tool.js'
import { createComposePromptsTool, COMPOSE_TOOL_NAME_DEFAULT } from './compose-tool.js'
import { createGenerateFromBriefTool, BRIEF_TOOL_NAME_DEFAULT } from './brief-tool.js'
import { createAssembleCaptionsTool, CAPTIONS_TOOL_NAME_DEFAULT } from './captions-tool.js'
import { createExportPptTool, PPT_TOOL_NAME_DEFAULT } from './ppt-tool.js'
import { createReadPromptSkillTool, createPlanPromptsTool, SKILL_TOOL_NAME_DEFAULT, PLAN_TOOL_NAME_DEFAULT } from './skill-tool.js'
import { registerApi } from './api.js'
import { logInfo, logWarn } from './log.js'
import { wrapToolForStrictJson } from './json-safe.js'

export const name = PLUGIN_NAME

export const inject = ['tools']

function getToolRegistry(ctx) {
  const candidates = []
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    candidates.push(ctx.reflect.get('tools', false))
    candidates.push(ctx.reflect.get('tools'))
  }
  if (ctx && typeof ctx.get === 'function') candidates.push(ctx.get('tools'))
  for (const candidate of candidates) {
    if (candidate && typeof candidate.register === 'function') return candidate
  }
  return undefined
}

function registerWebApi(ctx, config) {
  if (!ctx || typeof ctx.inject !== 'function') return
  try {
    ctx.inject(['webServer'], (webCtx) => {
      try {
        webCtx.effect(() => registerApi(webCtx, config), 'image-generation: http api')
      } catch (error) {
        logWarn('注册 HTTP 接口失败（设置页按钮不可用，工具不受影响）：' + error.message)
      }
    })
  } catch (error) {
    logWarn('宿主没有 webServer 服务，跳过设置页接口：' + error.message)
  }
}

export function apply(ctx, config) {
  const tools = getToolRegistry(ctx)
  if (!tools) {
    logWarn('拿不到 tools 服务，generate_image / image_models 未注册（检查 profile 里插件依赖与 patch 是否生效）')
    return
  }

  const resolved = resolveConfig(config)
  ensureDir(CONFIG_DIR)

  // 先注册设置页/状态 HTTP 接口：即使某个工具 schema 校验失败，API 也不至于整片 404。
  registerWebApi(ctx, config)

  const registered = []
  const registerTool = (tool) => {
    try {
      tools.register(tool)
      registered.push(tool && tool.name)
      return true
    } catch (error) {
      logWarn(`工具 ${tool && tool.name ? tool.name : '(unknown)'} 注册失败（其余工具与设置页接口仍可用）：` + error.message)
      return false
    }
  }

  const imageTool = wrapToolForStrictJson(createGenerateImageTool(config))
  registerTool(imageTool)

  const videoTool = wrapToolForStrictJson(createGenerateVideoTool(config))
  registerTool(videoTool)

  const engineTool = wrapToolForStrictJson(createEngineTool(config))
  registerTool(engineTool)

  const workflowTool = wrapToolForStrictJson(createWorkflowTool(config))
  registerTool(workflowTool)

  // 旧 edit_image / image_models 暂不注册：它们绑定旧 ComfyUI 节点与 config.models。
  // 新入口是 image_engine（引擎/模型安装）与 workflow（工作流设计/保存）。
  void createEditImageTool
  void createImageModelsTool

  const variantsTool = wrapToolForStrictJson(createGenerateVariantsTool(config))
  registerTool(variantsTool)

  const composeTool = wrapToolForStrictJson(createComposePromptsTool(config))
  registerTool(composeTool)

  const briefTool = wrapToolForStrictJson(createGenerateFromBriefTool(config))
  registerTool(briefTool)

  const captionsTool = wrapToolForStrictJson(createAssembleCaptionsTool(config))
  registerTool(captionsTool)

  const pptTool = wrapToolForStrictJson(createExportPptTool(config))
  registerTool(pptTool)

  const skillTool = wrapToolForStrictJson(createReadPromptSkillTool())
  registerTool(skillTool)

  const planTool = wrapToolForStrictJson(createPlanPromptsTool(config))
  registerTool(planTool)

  // 视频/编辑/分镜/评估 提示词工具
  const composeVideoTool = wrapToolForStrictJson(createComposeVideoPromptsTool(config))
  registerTool(composeVideoTool)
  const planVideoTool = wrapToolForStrictJson(createPlanVideoPromptsTool(config))
  registerTool(planVideoTool)
  const composeEditTool = wrapToolForStrictJson(createComposeEditPromptsTool(config))
  registerTool(composeEditTool)
  const evaluatePromptTool = wrapToolForStrictJson(createEvaluatePromptsTool(config))
  registerTool(evaluatePromptTool)
  const directorTool = wrapToolForStrictJson(createDirectorProjectTool({ ...config }))
  registerTool(directorTool)

  // 加载阶段不发网络请求、不启动子进程：ComfyUI 只在第一次出图时懒启动
  logInfo(
    `v0.4.1 已就绪，注册工具 ${registered.length} 个（${registered.filter(Boolean).join(' + ') || '无'}）；${describeConfig(resolved)}`
  )
}

/* ─────────── 便于离线单测的再导出（不启动 DSH 也能 import） ─────────── */
export { buildText2Img, describeModels, NODE_IDS } from './workflow.js'
export { normalizeRequest, wrapTransparentPrompt } from './params.js'
export { PRESETS, PRESET_NAMES, ASPECTS_1MP, ASPECTS_4MP, sizeFor, align32 } from './presets.js'
export { ComfyClient, systemSummary } from './comfy.js'
export { ensureServer, healthAt, isPortFree, scheduleIdleShutdown, shutdownOwnedServer, ownedInfo } from './server.js'
export { DEFAULT_CONFIG, CONFIG_FILE, CONFIG_DIR, PLUGIN_NAME, resolveConfig, readRuntime, writeRuntime } from './config.js'
export { formatResult, renderFailureText } from './result.js'
export { gateImage, pngInfo } from './gate.js'
export { runGeneration, runWorkflowGeneration, runVideoGeneration, assertComfyReady } from './runner.js'
export { createGenerateVideoTool, formatVideoResult, VIDEO_TOOL_DESCRIPTION, VIDEO_PARAMETERS_SCHEMA } from './video-tool.js'
export { createEngineTool, ENGINE_TOOL_NAME } from './tools/engine.js'
export { createWorkflowTool, WORKFLOW_TOOL_NAME } from './tools/workflow.js'
export { evaluatePreflight, summarizePreflight } from './preflight.js'
export { ensureRegistry, registrySummary, getActive } from './registry.js'
export { createGenerateImageTool, PARAMETERS_SCHEMA, OUTPUT_SCHEMA, TOOL_DESCRIPTION, resolveCwd } from './tool.js'
export { createEditImageTool, EDIT_TOOL_DESCRIPTION, EDIT_PARAMETERS_SCHEMA, EDIT_OUTPUT_SCHEMA, EDIT_TOOL_NAME_DEFAULT } from './edit-tool.js'
export { runEdit, buildEditWorkflow, formatEditResult, normalizeEditRequest, maskOutsideDiff, fitEditSize, MASK_OUTSIDE_TOLERANCE } from './edit.js'
export { createImageModelsTool, runModelsAction, MODELS_TOOL_DESCRIPTION, MODELS_PARAMETERS_SCHEMA } from './models-tool.js'
export { createGenerateVariantsTool, formatVariantsResult, VARIANTS_TOOL_DESCRIPTION, VARIANTS_PARAMETERS_SCHEMA } from './variants-tool.js'
export { createComposePromptsTool, COMPOSE_TOOL_DESCRIPTION } from './compose-tool.js'
export { createGenerateFromBriefTool, BRIEF_TOOL_DESCRIPTION } from './brief-tool.js'
export { createAssembleCaptionsTool, CAPTIONS_TOOL_DESCRIPTION } from './captions-tool.js'
export { createExportPptTool, PPT_TOOL_DESCRIPTION } from './ppt-tool.js'
export { createReadPromptSkillTool, createPlanPromptsTool, SKILL_TOOL_DESCRIPTION, PLAN_TOOL_DESCRIPTION } from './skill-tool.js'
export { createDirectorProjectTool, DIRECTOR_TOOL_NAME_DEFAULT, DIRECTOR_TOOL_DESCRIPTION, DIRECTOR_PARAMETERS_SCHEMA } from './director-tool.js'
export { createComposeVideoPromptsTool, createPlanVideoPromptsTool, createComposeEditPromptsTool, createEvaluatePromptsTool, VIDEO_PROMPT_TOOL_NAME, PLAN_VIDEO_PROMPT_TOOL_NAME, EDIT_PROMPT_TOOL_NAME, EVALUATE_PROMPT_TOOL_NAME, VIDEO_PROMPT_DESCRIPTION, PLAN_VIDEO_PROMPT_DESCRIPTION, EDIT_PROMPT_DESCRIPTION, EVALUATE_PROMPT_DESCRIPTION } from './prompt-tools.js'
export { composeVideoPrompt, composeImagePrompt, composeEditPrompt, evaluateExisting, planStoryboard, parseBrief, evaluatePrompt, formatScores } from './prompt/index.js'
export { runExportPpt } from './ppt.js'
export { planCaptionBoxes, runCaptionAssembly } from './captions.js'
export { loadSkill, parseSkill, skillPromptBlock, skillSummary, skillDefaults, SKILL_CANDIDATES } from './skill.js'
export { composePrompts, analyzeBrief, listCatalog, STYLE_FAMILIES, FORMS, RATIOS } from './prompt-angles.js'
export { runVariants } from './batch.js'
export {
  listLocalModels,
  searchRemoteModels,
  listRepoFiles,
  downloadModel,
  deleteModel,
  selectModel,
  modelsRoot,
  ROLE_FOLDERS,
  ROLE_LABELS
} from './models.js'
export { registerApi, openInDefaultBrowser } from './api.js'
export { ImagePluginError, CODES, formatError } from './errors.js'
export { toLosslessJson, wrapToolForStrictJson } from './json-safe.js'
