/**
 * 对外工具契约：generate_image。
 *
 * 职责：
 * 1. 先跑 preflight：注册表/引擎/模型/硬件/工作流都过了才出图；
 * 2. 没过时返回结构化状态与选项，让 Agent 去问用户（安装/换新/拒绝）；
 * 3. 过了才取当前引擎/模型/工作流 → adapter → 门禁 → sidecar。
 */

import { resolveConfig } from './config.js'
import { PRESET_NAMES, ASPECTS_1MP } from './presets.js'
import { runWorkflowGeneration } from './runner.js'
import { evaluatePreflight, summarizePreflight } from './preflight.js'
import { formatResult, renderFailureText } from './result.js'
import { formatVideoResult } from './video-tool.js'
import { logDebug } from './log.js'
import { CODES, ImagePluginError } from './errors.js'

export const TOOL_NAME_DEFAULT = 'generate_image'

export const TOOL_DESCRIPTION = [
  '用本地绘图引擎（默认 ComfyUI）生成图片。插件会自动拉起/复用引擎，不需要用户手动开服务。',
  '',
  '调用前插件会先做预检：',
  '  - 注册表为空 / 模型缺失 / 硬件不支持 → 工具返回选项，不会直接画；',
  '  - 没有工作流 → 返回 scaffold，先让本机模型用 workflow 工具设计并保存；',
  '  - 都就绪 → 用当前引擎/模型/工作流出图。',
  '遇到 state 不是 ready 时，把 options 用自然语言问用户；用户选“安装”后再调用 image_engine({action:"install", confirm:true})。',
  '',
  '参数：prompt 必填；尺寸/步数/seed 可选。不要假设模型是 Qwen：具体能力由当前工作流决定。',
  '',
  '多任务（v0.4 新增）：',
  '  - task：t2i 文生图 / i2i(或 img2img/edit) 图生图编辑 / inpaint / outpaint / upscale / ref2i / t2v / i2v / flf2v / ref2v / v2v / continuation / keyframes / second-pass / video-upscale / video-interp；不传按当前工作流，传了会按能力自动选工作流。',
  '  - 图生图/编辑：images（第一张为原图）+ instruction（改什么）或 prompt；参考生图用 references。',
  '  - 视频：也建议直接用 generate_video；本工具传 video 素材（first_frame/last_frame/references/keyframes/video）同样可走原生视频通道。',
  '  - 提示词：视频/编辑先用 compose_video_prompts / compose_edit_prompts / plan_video_prompts 生成结构化提示词再传进来。',
  '',
  '提示词：中英文都可以；写清楚主体、风格、构图、光线。',
  '返回：文本里「图片：<绝对路径>」就是成品，同时给 markdown 引用；每次产出都有 .json sidecar。',
  '',
  'SKILL 合规（重要）：',
  '  - 本工具**只出一张图**，仅用于：用户明确只要一张、或对已有图做单次微调。',
  '  - 用户提出「画配图 / 示意图 / 科普图 / PPT 配图」等**需求级**出图时，必须按内置 SKILL 执行：',
  '      read_prompt_skill（读 SKILL）',
  '      → plan_prompts（语义维 2–3 解读 × 风格维 4 个不同分类，返回 groups 给子智能体）',
  '      → 每个子智能体 generate_variants 出图（或主智能体直接 generate_from_brief）',
  '      → assemble_captions / export_ppt 组装文字版',
  '  - 若检测到需求级长提示词且未传 single_image_ok=true，本工具会拒绝执行并提示正确流程。'
].join('\n')

export const PARAMETERS_SCHEMA = {
  type: 'object',
  properties: {
    prompt: {
      type: 'string',
      description: '要画什么。中英文都行，写清楚主体/风格/构图/光线。'
    },
    single_image_ok: { type: 'boolean', description: '确认只要单张图时传 true（否则需求级长提示词会被 SKILL 合规拦截）' },
    preset: {
      type: 'string',
      enum: [...PRESET_NAMES],
      description: '可选档位提示：fast/standard/turbo/quality/transparent；只影响步数/尺寸，不改变工作流'
    },
    aspect_ratio: {
      type: 'string',
      description: '画面比例，如 1:1 / 16:9 / 9:16 / 3:4 / 4:3；不传默认 1:1（视频模板另有默认比例）'
    },
    width: { type: 'integer', description: '输出宽度，自动对齐到 32 的倍数' },
    height: { type: 'integer', description: '输出高度' },
    steps: { type: 'integer', description: '采样步数 1~150；不传用工作流默认/档位默认' },
    seed: { type: 'integer', description: '随机种子；不传随机。传上次返回的 seed 可复现同一张图' },
    transparent: { type: 'boolean', description: '尝试透明背景（工作流/模型支持时才有效）' },
    negative_prompt: { type: 'string', description: '不想要的东西；部分模型/工作流忽略' },
    cfg_scale: { type: 'number', description: '提示词贴合度；不传用工作流默认' },
    denoise: { type: 'number', description: '图生图/重绘强度，默认 1' },
    output_path: {
      type: 'string',
      description: '输出目录或带扩展名的文件路径；默认 <会话工作目录>/gen/，同名会自动加 -1/-2 后缀，绝不覆盖'
    },
    timeout_ms: { type: 'integer', description: '单次超时（毫秒），默认 900000' },
    workflow_id: { type: 'string', description: '临时指定某个已保存工作流；默认当前工作流（也可按 task 自动选具备该能力的工作流）' },
    task: { type: 'string', description: '任务类型：t2i 文生图 / i2i(img2img/edit) 图生图编辑 / inpaint / outpaint / upscale / ref2i / t2v / i2v / flf2v / ref2v / v2v / continuation / keyframes / second-pass / video-upscale / video-interp；不传按当前工作流' },
    images: { type: 'array', items: { type: 'string' }, description: '输入图片路径数组（图生图/编辑/参考生图）；第一张作为原图，其余为参考' },
    image: { type: 'string', description: '输入图片路径（单张，等价 images[0]）' },
    instruction: { type: 'string', description: '图生图/编辑指令（如"把红裙换成蓝色，其余不动"）；与 prompt 可并用' },
    mask: { type: 'string', description: '蒙版图片路径（局部重绘 inpaint 用；需工作流有对应 mask 槽）' },
    references: { type: 'array', items: { type: 'string' }, description: '参考图路径数组（ref2i/ref2v 参考生图/参考生视频）' },
    first_frame: { type: 'string', description: '首帧图片路径（i2v / flf2v）' },
    last_frame: { type: 'string', description: '尾帧图片路径（flf2v）' },
    keyframes: { type: 'array', items: { type: 'object', properties: { image: { type: 'string' }, frame: { type: 'integer' } }, required: ['image', 'frame'], additionalProperties: false }, description: '关键帧引导 [{image, frame}]（keyframes 模式）' },
    video: { type: 'string', description: '源视频路径（v2v/续写/放大/补帧）' },
    continuationFrom: { type: 'string', description: '视频续写：上一段视频或末帧图片路径' },
    duration: { type: 'number', description: '时长（秒，视频/部分图生视频工作流）' },
    fps: { type: 'number', description: '帧率（视频）' },
    mode: { type: 'string', description: '视频/参考模式：reference / first-last / i2v / auto' },
    resolution: { type: 'string', description: '分辨率档位（如 480P/720P/1080P/custom）' }
  },
  required: ['prompt'],
  additionalProperties: false
}

export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: '给模型看的完整结果说明（含图片路径与 markdown 引用，或预检选项）' },
    success: { type: 'boolean', description: '是否成功；预检未通过时为 false' },
    state: { type: 'string', description: '预检/失败状态：empty/missing/hardware_unsupported/workflow_required/...' },
    path: { type: 'string', description: '产出图片的绝对路径（预检未通过时为空）' },
    files: { type: 'array', items: { type: 'string' }, description: '本次产出的全部文件（图片 + sidecar）' },
    preset: { type: 'string', description: '实际使用的档位' },
    seed: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    steps: { type: 'integer' },
    transparent: { type: 'boolean', description: '是否透明背景' },
    prompt_id: { type: 'string', description: '引擎的 prompt_id，便于排查' },
    comfy_url: { type: 'string', description: '本次使用的引擎地址' },
    duration_ms: { type: 'integer', description: '总耗时（含启动/排队/采样/取回）' },
    gate: {
      type: 'object',
      properties: {
        passed: { type: 'boolean' },
        summary: { type: 'string' },
        checks: { type: 'array', items: { type: 'string' } }
      },
      required: ['passed', 'summary'],
      additionalProperties: false
    },
    models: { type: 'object', additionalProperties: true },
    options: { type: 'array', description: '预检失败时给用户的选项' },
    scaffold: { type: 'object', description: '缺少工作流时给本机模型的起点' },
    catalog: { type: 'object', description: '联网检索的候选框架/模型' },
    hardware: { type: 'object', description: '硬件探测结果' },
    engine: { type: 'object' },
    model: { type: 'object' },
    workflow: { type: 'object' },
    sidecar: { type: 'string', description: 'sidecar JSON 的绝对路径' },
    validation: {
      type: 'object',
      description: '适配器侧工作流校验结果（运行时）',
      properties: {
        ok: { type: 'boolean' },
        warnings: { type: 'array', items: { type: 'string' } }
      },
      additionalProperties: true
    }
  },
  required: ['text', 'success'],
  additionalProperties: false
}

/** 从执行上下文里挖会话工作目录，挖不到退回进程 cwd（防御式，绝不因此报错）。 */
export function resolveCwd(exec) {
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

/**
 * 造出工具定义。配置是每次调用重新解析的，所以改 config.json 立即生效。
 */
export function createGenerateImageTool(pluginConfig) {
  const bootConfig = resolveConfig(pluginConfig)
  const toolName = bootConfig.toolName || TOOL_NAME_DEFAULT

  return {
    name: toolName,
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS_SCHEMA,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
      presentationMeta: (_args, value) => ({
        kind: 'image-generation',
        path: (value && value.path) || '',
        state: (value && value.state) || '',
        preset: (value && value.preset) || '',
        seed: (value && value.seed) || 0,
        width: (value && value.width) || 0,
        height: (value && value.height) || 0
      })
    },
    async execute(args, exec) {
      const rawArgs = args || {}
      const promptText = String(rawArgs.prompt || '')
      const hasMediaArgs = rawArgs.task !== undefined || rawArgs.images !== undefined || rawArgs.image !== undefined || rawArgs.references !== undefined
        || rawArgs.first_frame !== undefined || rawArgs.last_frame !== undefined || rawArgs.keyframes !== undefined || rawArgs.video !== undefined
        || rawArgs.instruction !== undefined || rawArgs.mask !== undefined || rawArgs.continuationFrom !== undefined
      const demandLike = !hasMediaArgs && promptText.length >= 40 && /[。；;]/.test(promptText) && !/单张|一张|微调|only one/.test(promptText)
      if (rawArgs.single_image_ok !== true && demandLike) {
        throw new Error(
          'SKILL 合规拦截：这是需求级提示词（' + promptText.length + ' 字），不能直接出单张图。\n' +
          '必须按内置 SKILL 执行：read_prompt_skill → plan_prompts（2–3 种释义 × 4 个风格分类）→ 子智能体分别 generate_variants（或直接 generate_from_brief）。\n' +
          '如果你确实只要一张图（例如单次微调），请传 single_image_ok: true。'
        )
      }
      const config = resolveConfig(pluginConfig)
      const cwd = resolveCwd(exec)
      logDebug('execute', { cwd, tool: toolName })
      try {
        const preflight = await evaluatePreflight({ config, args: rawArgs, mediaKind: 'image' })
        if (preflight.state !== 'ready') {
          return {
            text: summarizePreflight(preflight),
            success: false,
            state: preflight.state,
            path: '',
            files: [],
            options: preflight.options || [],
            scaffold: preflight.scaffold || null,
            catalog: preflight.catalog || null,
            hardware: preflight.hardware || null,
            engine: preflight.engine || null,
            model: preflight.model || null,
            workflow: preflight.workflow || null
          }
        }
        const run = await runWorkflowGeneration({
          args: rawArgs,
          cwd,
          config,
          signal: exec && exec.signal ? exec.signal : undefined,
          log: (msg) => logDebug('runner', msg)
        })
        // 原生图/视频任务（多任务路由）返回结构与旧 IR 结果不同：统一用原生结果整形
        const isNative = run.mediaKind === 'video' || run.mediaKind === 'image' || Boolean(run.workflowMeta && run.workflowMeta.kind && !['t2i', 't2i-basic'].includes(run.workflowMeta.kind))
        if (isNative) {
          const formatted = formatVideoResult(run)
          return {
            text: formatted.text,
            success: true,
            state: 'ready',
            path: formatted.path,
            files: formatted.files,
            seed: formatted.seed,
            prompt_id: formatted.prompt_id,
            duration_ms: formatted.duration_ms,
            sidecar: formatted.sidecar,
            workflow: formatted.workflow,
            engine: formatted.engine,
            model: formatted.model,
            validation: run.validation ? { ok: run.validation.ok === true, warnings: run.validation.warnings || [] } : null
          }
        }
        return formatResult(run)
      } catch (error) {
        if (error instanceof ImagePluginError) throw error
        throw new Error(renderFailureText(error))
      }
    }
  }
}
