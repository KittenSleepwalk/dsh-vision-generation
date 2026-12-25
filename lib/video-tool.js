/**
 * 视频生成工具：generate_video。
 *
 * 职责与 generate_image 对齐：先预检（引擎/模型/工作流），再走原生图视频通道。
 * 提示词侧建议先 compose_video_prompts / plan_video_prompts 生成结构化提示词与分镜。
 */

import { resolveConfig } from './config.js'
import { runVideoGeneration } from './runner.js'
import { evaluatePreflight, summarizePreflight } from './preflight.js'
import { toFileUrl } from './files.js'
import { logDebug } from './log.js'
import { CODES, ImagePluginError } from './errors.js'

export const VIDEO_TOOL_NAME_DEFAULT = 'generate_video'

export const VIDEO_TOOL_DESCRIPTION = [
  '用本地 ComfyUI 生成视频（含图生视频 / 文生视频 / 首尾帧 / 关键帧引导 / 参考生视频 / 视频续写 / 二采 / 视频放大 / 视频补帧）。',
  '插件会自动拉起/复用引擎；预检未通过时返回选项，不直接出片。',
  '',
  '素材参数：references（参考图数组，用于参考生视频/多图参考）、first_frame、last_frame、keyframes（[{ image, frame }]，frame 为关键帧序号）、video（源视频）。',
  '提示词：先调用 compose_video_prompts 把需求编成带时间轴与镜头/声音/连续性的提示词，再传入本工具；分镜/多镜头用 plan_video_prompts。',
  '能力由当前工作流决定：先用 image_engine({action:"list_workflows"}) 查看可用模板并导入（import_workflow），再用 set_workflow_models 绑定本机模型。',
  '输出：文本里的「视频：<绝对路径>」即成品；每次产出都有 .json sidecar。'
].join('\n')

export const VIDEO_PARAMETERS_SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: '视频提示词：主体/动作按时间推进/场景/镜头运动/光线风格/声音/连续性' },
    negative_prompt: { type: 'string', description: '不想要的内容（抖动/闪烁/畸形/水印等）' },
    references: { type: 'array', items: { type: 'string' }, description: '参考图路径数组（参考生视频/多图参考）' },
    first_frame: { type: 'string', description: '首帧图片路径' },
    last_frame: { type: 'string', description: '尾帧图片路径' },
    keyframes: {
      type: 'array',
      description: '关键帧引导 [{ image: 图片路径, frame: 关键帧序号(0-based) }]；用于关键帧引导模板',
      items: { type: 'object', properties: { image: { type: 'string' }, frame: { type: 'integer' } }, required: ['image', 'frame'], additionalProperties: false }
    },
    video: { type: 'string', description: '源视频路径（视频转视频/续写/放大/补帧）' },
    mode: { type: 'string', enum: ['reference', 'first-last', 'i2v', 'auto'], description: '模式：参考生视频/首尾帧/图生视频；不传按素材自动判断' },
    duration: { type: 'number', description: '时长（秒）' },
    seconds: { type: 'number', description: 'duration 的别名' },
    fps: { type: 'number', description: '帧率' },
    aspect_ratio: { type: 'string', description: '画幅比例，如 16:9 / 9:16 / 1:1' },
    resolution: { type: 'string', description: '分辨率档位（如 480P/720P/1080P）或 custom' },
    width: { type: 'integer', description: '输出宽度' },
    height: { type: 'integer', description: '输出高度' },
    seed: { type: 'integer', description: '随机种子；不传随机' },
    steps: { type: 'integer', description: '采样步数' },
    cfg_scale: { type: 'number', description: '提示词贴合度' },
    denoise: { type: 'number', description: '重绘强度（二采/放大等阶段）' },
    output_path: { type: 'string', description: '输出目录或 .mp4 文件路径；默认 <会话工作目录>/gen/' },
    timeout_ms: { type: 'integer', description: '超时（毫秒），默认 1800000' },
    workflow_id: { type: 'string', description: '临时指定某个已保存工作流' },
    task: { type: 'string', description: '可选任务标记（t2v/i2v/flf2v/ref2v/v2v/continuation/second-pass/video-upscale/video-interp）' }
  },
  required: ['prompt'],
  additionalProperties: false
}

export const VIDEO_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    success: { type: 'boolean' },
    state: { type: 'string' },
    path: { type: 'string', description: '成品文件绝对路径' },
    files: { type: 'array', items: { type: 'string' } },
    media_kind: { type: 'string' },
    prompt_id: { type: 'string' },
    seed: { type: 'integer' },
    duration_ms: { type: 'integer' },
    sidecar: { type: 'string' },
    workflow: { type: 'object' },
    media: { type: 'array' },
    options: { type: 'array' },
    hardware: { type: 'object' },
    engine: { type: 'object' },
    model: { type: 'object' }
  },
  required: ['text', 'success'],
  additionalProperties: false
}

function resolveCwd(exec) {
  const agent = exec && exec.agent
  if (agent) {
    const candidates = [
      agent.cwd,
      agent.meta && agent.meta.cwd,
      agent.session && agent.session.cwd,
      agent.session && agent.session.header && agent.session.header.cwd
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
    }
  }
  return process.cwd()
}

export function formatVideoResult(run) {
  const lines = []
  const kind = run.workflowMeta && (run.workflowMeta.kind || run.workflowMeta.task)
  const isVideo = run.mediaKind === 'video' || /\.(mp4|webm|mov|mkv|gif)$/i.test(String(run.file || ''))
  const durationText = run.request.duration !== undefined ? ` / ${run.request.duration}s` : ''
  const sizeText = run.request.width && run.request.height ? ` / ${run.request.width}×${run.request.height}` : ''
  lines.push(`已生成 ${isVideo ? '视频' : '图像'}（${kind || 'native'}${durationText}${sizeText} / seed ${run.request.seed}）`)
  lines.push(`${isVideo ? '视频' : '图片'}：${run.file}`)
  lines.push(isVideo ? `[点击播放视频](${toFileUrl(run.file)})` : `![生成结果](${toFileUrl(run.file)})`)
  lines.push(`用时 ${(run.timing.totalMs / 1000).toFixed(1)}s（排队 ${(run.timing.queueMs / 1000).toFixed(1)}s + 采样 ${(run.timing.sampleMs / 1000).toFixed(1)}s）`)
  if (run.notes && run.notes.length) lines.push(`说明：${run.notes.join('；')}`)
  if (run.media && run.media.length > 1) {
    lines.push(`全部输出：${run.media.map((item) => `${item.mediaKind || 'image'}:${item.filename || ''}`).join('，')}`)
  }
  if (run.validation && run.validation.warnings && run.validation.warnings.length) {
    lines.push(`校验警告：${run.validation.warnings.slice(0, 5).join('；')}`)
  }
  lines.push(`复现：generate_video({ prompt: ${JSON.stringify(String(run.request.prompt || '').slice(0, 60))}, seed: ${run.request.seed}${run.request.duration !== undefined ? `, duration: ${run.request.duration}` : ''} })`)
  return {
    text: lines.join('\n'),
    success: true,
    state: 'ready',
    path: run.file,
    files: run.files,
    media_kind: run.mediaKind || 'video',
    prompt_id: run.promptId || '',
    seed: run.request.seed,
    duration_ms: run.timing.totalMs,
    sidecar: run.sidecar,
    workflow: run.workflowMeta || null,
    media: run.media || [],
    engine: run.engine || null,
    model: run.model || null
  }
}

export function createGenerateVideoTool(pluginConfig) {
  const bootConfig = resolveConfig(pluginConfig)
  const toolName = bootConfig.videoToolName || VIDEO_TOOL_NAME_DEFAULT
  return {
    name: toolName,
    description: VIDEO_TOOL_DESCRIPTION,
    parameters: VIDEO_PARAMETERS_SCHEMA,
    output: {
      schema: VIDEO_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
      presentationMeta: (_args, value) => ({
        kind: 'video-generation',
        path: (value && value.path) || '',
        state: (value && value.state) || '',
        seed: (value && value.seed) || 0
      })
    },
    async execute(args, exec) {
      const rawArgs = args || {}
      const promptText = String(rawArgs.prompt || '')
      if (!promptText.trim()) throw new Error('缺少 prompt：写清楚主体、动作（按时间推进）、场景/镜头与声音')
      if (promptText.length >= 120 && !/[。；;]/.test(promptText) && rawArgs.single !== true) {
        // 不拦截，只提示：视频提示词允许长描述
      }
      const config = resolveConfig(pluginConfig)
      const cwd = resolveCwd(exec)
      logDebug('video execute', { cwd, tool: toolName })
      try {
        const preflight = await evaluatePreflight({ config, args: rawArgs, mediaKind: 'video' })
        if (preflight.state !== 'ready') {
          return {
            text: summarizePreflight(preflight),
            success: false,
            state: preflight.state,
            path: '',
            files: [],
            options: preflight.options || [],
            hardware: preflight.hardware || null,
            engine: preflight.engine || null,
            model: preflight.model || null,
            workflow: preflight.workflow || null
          }
        }
        const run = await runVideoGeneration({
          args: rawArgs,
          cwd,
          config,
          signal: exec && exec.signal ? exec.signal : undefined,
          log: (msg) => logDebug('runner', msg)
        })
        return formatVideoResult(run)
      } catch (error) {
        if (error instanceof ImagePluginError) throw error
        throw new Error(error && error.message ? error.message : String(error))
      }
    }
  }
}
