/**
 * 提示词工具（视频/编辑/分镜/评估）：纯静态逻辑，不出图。
 *
 * 设计原则（对齐原 dsh-image-generation 的提示词 SKILL 工作流）：
 *   1. compose_video_prompts：一个视频需求 → 结构化提示词（主体/场景/时间轴/镜头/风格光线/声音/连续性/编号约束）+ 8 项指标评分 + 逐条核对清单
 *   2. plan_video_prompts：把一段剧情/动作拆成多镜头分镜，每镜头给出时间段、关键帧位置、景别/运镜建议与完整提示词
 *   3. compose_edit_prompts：局部编辑提示词（改什么/保持什么/蒙版说明）
 *   4. evaluate_prompts：对已有提示词打分（或补全缺失要素）
 *
 * 历史 compose_prompts（配图提示词生成SKILL，视觉百科风格）保持不变、互不替代。
 */

import {
  composeVideoPrompt,
  composeEditPrompt,
  evaluateExisting,
  buildRepairFragment,
  formatScores,
  composeImagePrompt
} from './prompt/index.js'
import { planStoryboard } from './prompt/index.js'
import { logDebug } from './log.js'

function strList(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean)
  if (typeof value === 'string' && value.trim()) return value.split(/[，,、;；\n]+/).map((item) => item.trim()).filter(Boolean)
  return []
}

/* ───────────────────────── compose_video_prompts ───────────────────────── */

export const VIDEO_PROMPT_TOOL_NAME = 'compose_video_prompts'

export const VIDEO_PROMPT_DESCRIPTION = [
  '把视频需求编成可直接交给 generate_video 的结构化提示词（纯静态，不出片）。',
  '按「张亮视频提示词」逻辑：主体/场景 + 带时间码的动作时间轴 + 景别/机位/运镜 + 风格光线 + 声音 + 连续性 + 编号约束（C1..Cn，每条带验收标准）。',
  '输出包含 8 项指标评分（主体保真/动作具体/镜头控制/视觉风格/连续性/音频/负面安全/长度预算）与逐条核对清单。',
  '',
  '三种动作：',
  '  action=compose（默认）：给出 brief → 生成提示词、约束、评分、核对清单。',
  '  action=repair：给 prompt（或 brief）+ failed 约束 id 数组 → 输出 CORRECTIONS 修复片段，追加到原提示词后重新生成。',
  '  action=evaluate：给已有 prompt → 返回 8 项评分与缺失要素，不重写。',
  '',
  '模式 mode（默认自动判断）：t2v 文生视频 / i2v 图生视频 / flf2v 首尾帧 / ref2v 参考生视频 / keyframes 关键帧引导 / v2v 视频转视频 / continuation 视频续写 / second-pass 二采 / video-upscale 视频放大 / video-interp 视频补帧。',
  '可选参数：duration 时长（秒，默认按模式 5s）；ratio 画幅（16:9/9:16/1:1/4:3/3:4/21:9）；references 参考图数组；first_frame/last_frame；keyframes；audio 是否要求声音；style/lighting；camera {shot,angle,move,lens}；must_keep；negative；language zh|en。',
  '写视频提示词时：一个镜头一句动作（"镜头跟随"类运镜句不算动作）；时间轴用「0–2秒…」或「先…然后…」；声音写成「对白：/音效：/环境声：」或「静音」。'
].join('\n')

export const VIDEO_PROMPT_PARAMETERS_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['compose', 'repair', 'evaluate'], description: 'compose 生成提示词；repair 按未通过约束生成修复片段；evaluate 只评估已有提示词' },
    brief: { type: 'string', description: '视频需求原话（compose 必填）' },
    prompt: { type: 'string', description: '已有提示词（repair/evaluate 用，可代替 brief）' },
    mode: { type: 'string', description: '生成模式 t2v/i2v/flf2v/ref2v/keyframes/v2v/continuation/second-pass/video-upscale/video-interp' },
    duration: { type: 'number', description: '时长（秒）' },
    ratio: { type: 'string', description: '画幅比例 16:9 / 9:16 / 1:1 / 4:3 / 3:4 / 21:9' },
    references: { type: 'array', items: { type: 'string' }, description: '参考图（路径或 <Picture 1> 式描述）' },
    reference_map: { type: 'object', additionalProperties: true, description: '参考图编号与用途映射，如 {"1":"人物","2":"场景"}' },
    keyframes: { type: 'array', items: { type: 'string' }, description: '关键帧描述数组（关键帧引导模式）' },
    first_frame: { type: ['string', 'boolean'], description: 'i2v/flf2v 首帧描述或路径' },
    last_frame: { type: ['string', 'boolean'], description: 'flf2v 尾帧描述或路径' },
    audio: { type: 'boolean', description: '是否要求声音（true 时必须有对白/音效/环境声或标明静音）' },
    style: { type: 'string', description: '风格（如 写实、国漫、赛博朋克）' },
    lighting: { type: 'string', description: '光线（如 逆光、霓虹、黄金时刻）' },
    camera: { type: 'object', additionalProperties: true, description: '镜头参数 {shot,angle,move,lens}' },
    must_keep: { type: 'array', items: { type: 'string' }, description: '硬约束（不能错的内容/顺序/数量/精确文字）' },
    negative: { type: 'string', description: '负面提示词/禁止项' },
    negative_prompt: { type: 'string', description: '负面提示词（evaluate/repair 用）' },
    language: { type: 'string', enum: ['zh', 'en'], description: '输出语言（默认 zh）' },
    variant: { type: 'string', description: '风格变体：实拍/动画/水墨/3D 等' },
    platform: { type: 'string', description: '平台提示（可选）' },
    failed: { type: 'array', items: { type: 'string' }, description: 'repair 时上一轮未通过的约束 id（如 ["C2"]）' },
    constraints: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'repair 时可直接传上一轮返回的 constraints' },
    dialect: { type: 'string', enum: ['natural', 'frames', 'reference'], description: '输出方言：natural 中文结构化（默认）；reference = MiniMax H3 全能参考（subject_definitions + detailed_description）；frames = MiniMax H3 首尾帧/base（对齐指令 + integrated_multimodal_description）' }
  },
  additionalProperties: false
}

export function createComposeVideoPromptsTool(pluginConfig) {
  const toolName = (pluginConfig && pluginConfig.videoPromptToolName) || VIDEO_PROMPT_TOOL_NAME
  return {
    name: toolName,
    description: VIDEO_PROMPT_DESCRIPTION,
    parameters: VIDEO_PROMPT_PARAMETERS_SCHEMA,
    output: { schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } }, required: ['text'] }, render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }] },
    async execute(args) {
      const input = args || {}
      const action = input.action || 'compose'
      logDebug('compose-video-prompts', { action, mode: input.mode })
      if (action === 'evaluate') {
        const result = evaluateExisting({
          prompt: String(input.prompt || input.brief || ''),
          negative_prompt: input.negative_prompt || input.negative || '',
          mode: input.mode || 't2v',
          duration: input.duration,
          ratio: input.ratio,
          references: input.references,
          audio: input.audio === true
        })
        return {
          action: 'evaluate',
          text: result.text,
          prompt: result.prompt,
          mode: result.mode,
          scores: result.scores,
          warnings: result.scores.weakest ? [`最弱指标：${result.scores.weakest}`] : []
        }
      }
      if (action === 'repair') {
        const sourcePrompt = String(input.prompt || input.brief || '')
        if (!sourcePrompt.trim()) throw new Error('repair 需要 prompt 或 brief')
        let constraints = Array.isArray(input.constraints) && input.constraints.length ? input.constraints : null
        if (!constraints) {
          const composed = composeVideoPrompt({
            brief: sourcePrompt,
            mode: input.mode || 't2v',
            duration: input.duration,
            ratio: input.ratio,
            references: input.references,
            keyframes: input.keyframes,
            audio: input.audio === true,
            style: input.style,
            lighting: input.lighting,
            camera: input.camera,
            must_keep: strList(input.must_keep),
            negative: strList(input.negative)
          })
          constraints = composed.constraints
        }
        const failed = Array.isArray(input.failed) ? input.failed.map(String) : []
        const fragment = buildRepairFragment(failed, constraints, [])
        if (!fragment) throw new Error('failed 里没有匹配的约束 id；可传上一轮返回的 constraints 数组，或先用 compose 取得约束 id')
        return {
          action: 'repair',
          text: ['已生成修复片段（追加到上一轮提示词末尾后重新生成；出片后逐条核对）：', '', fragment, '', '未列出的约束保持不变。'].join('\n'),
          fragment,
          failed: failed.map((id) => id.toUpperCase()),
          constraints
        }
      }
      const composed = composeVideoPrompt({
        brief: String(input.brief || input.prompt || ''),
        mode: input.mode || 't2v',
        duration: input.duration,
        ratio: input.ratio,
        references: input.references,
        reference_map: input.reference_map,
        keyframes: input.keyframes,
        first_frame: input.first_frame,
        last_frame: input.last_frame,
        audio: input.audio === true,
        style: input.style,
        lighting: input.lighting,
        camera: input.camera,
        must_keep: strList(input.must_keep),
        negative: input.negative || input.negative_prompt,
        language: input.language,
        variant: input.variant,
        platform: input.platform,
        dialect: input.dialect || 'natural'
      })
      const lines = []
      lines.push(`已生成视频提示词（mode=${composed.mode}，方言=${composed.dialect || 'natural'}，时长 ${composed.duration}s${composed.ratio ? `，比例 ${composed.ratio}` : ''}，时间轴 ${composed.timeline.length} 段）。`)
      if (composed.warnings.length) lines.push('提醒：' + composed.warnings.join('；'))
      lines.push('')
      lines.push('【提示词】')
      lines.push(composed.prompt)
      if (composed.negative_prompt) {
        lines.push('')
        lines.push('【负面提示词】')
        lines.push(composed.negative_prompt)
      }
      if (composed.checks && composed.checks.length) {
        lines.push('')
        lines.push('【出片后逐条核对】')
        for (const check of composed.checks) lines.push(`- [${check.id}] ${check.status === 'pass' ? '通过' : (check.status === 'fail' ? '未通过' : '提醒')}｜${check.verify || check.check || check.text || ''}${check.note ? `（${check.note}）` : ''}`)
      }
      lines.push('')
      lines.push('下一步：把 prompt（和 negative_prompt）交给 generate_video，按 mode 传素材（references/first_frame/last_frame/keyframes/video），duration/ratio 与上面一致。')
      return {
        action: 'compose',
        text: lines.join('\n'),
        prompt: composed.prompt,
        negative_prompt: composed.negative_prompt,
        mode: composed.mode,
        duration: composed.duration,
        ratio: composed.ratio,
        timeline: composed.timeline,
        constraints: composed.constraints,
        checks: composed.checks,
        scores: composed.scores,
        warnings: composed.warnings,
        sections: composed.sections,
        dialect: composed.dialect || 'natural',
        natural_prompt: composed.natural_prompt || composed.prompt,
        rendered: composed.rendered || null,
        dialect_checks: composed.dialect_checks || null
      }
    }
  }
}

/* ───────────────────────── plan_video_prompts ───────────────────────── */

export const PLAN_VIDEO_PROMPT_TOOL_NAME = 'plan_video_prompts'

export const PLAN_VIDEO_PROMPT_DESCRIPTION = [
  '把一段剧情/动作需求规划成多镜头分镜（纯静态，不出片）：每镜头给出 时间段、景别/机位/运镜、关键帧位置、完整视频提示词、约束与评分。',
  '用途：用户要"一个视频里有多段动作/多镜头"时，先生成分镜，再逐镜头用 generate_video（首尾帧/关键帧衔接）或选一个总提示词直接生成。',
  '镜头来源：传 shots（每项 {text, duration?, shot?, camera?, audio?}）则按传入内容；不传则按 brief 里的动作/句子自动拆分，或按 shot_count（默认 3）占位。',
  '时长：传 duration 为总时长；未给镜头时长的镜头均分剩余时长。'
].join('\n')

export const PLAN_VIDEO_PROMPT_PARAMETERS_SCHEMA = {
  type: 'object',
  properties: {
    brief: { type: 'string', description: '整体剧情/动作需求' },
    shots: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] }, description: '分镜数组；字符串或 {text, duration, shot, camera, audio, description}' },
    shot_count: { type: 'integer', description: '镜头数（未传 shots 时使用，默认 3，1–12）' },
    duration: { type: 'number', description: '总时长（秒）' },
    ratio: { type: 'string', description: '画幅比例' },
    mode: { type: 'string', description: '镜头1的模式（t2v/i2v/ref2v…）' },
    first_frame: { type: 'string', description: '镜头1 首帧（i2v 用）' },
    references: { type: 'array', items: { type: 'string' }, description: '参考图' },
    style: { type: 'string', description: '全局风格' },
    lighting: { type: 'string', description: '全局光线' },
    audio: { type: 'boolean', description: '是否要求声音' },
    must_keep: { type: 'array', items: { type: 'string' }, description: '全局硬约束' },
    negative: { type: 'string', description: '全局负面提示词' },
    language: { type: 'string', enum: ['zh', 'en'], description: '输出语言' },
    platform: { type: 'string', description: '平台提示' }
  },
  additionalProperties: false
}

export function createPlanVideoPromptsTool(pluginConfig) {
  const toolName = (pluginConfig && pluginConfig.planVideoPromptToolName) || PLAN_VIDEO_PROMPT_TOOL_NAME
  return {
    name: toolName,
    description: PLAN_VIDEO_PROMPT_DESCRIPTION,
    parameters: PLAN_VIDEO_PROMPT_PARAMETERS_SCHEMA,
    output: { schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } }, required: ['text'] }, render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }] },
    async execute(args) {
      const input = args || {}
      const result = planStoryboard({
        brief: input.brief,
        shots: input.shots,
        shot_count: input.shot_count,
        duration: input.duration,
        ratio: input.ratio,
        mode: input.mode,
        first_frame: input.first_frame,
        references: input.references,
        style: input.style,
        lighting: input.lighting,
        audio: input.audio === true,
        must_keep: strList(input.must_keep),
        negative: input.negative,
        language: input.language,
        platform: input.platform
      })
      return {
        text: result.text,
        title: result.title,
        totalDuration: result.totalDuration,
        shotCount: result.shotCount,
        ratio: result.ratio,
        style: result.style,
        characters: result.characters,
        shots: result.shots,
        overallScores: result.overallScores,
        warnings: result.warnings,
        notes: result.notes
      }
    }
  }
}

/* ───────────────────────── compose_edit_prompts ───────────────────────── */

export const EDIT_PROMPT_TOOL_NAME = 'compose_edit_prompts'

export const EDIT_PROMPT_DESCRIPTION = [
  '把"局部编辑/改图"需求编成结构化编辑提示词（纯静态，不出图）：只改什么 + 保持什么 + 蒙版/重绘强度说明。',
  '用于 img2img / inpaint / outpaint：把原图作为 references[0] 传给 generate_image（或 edit 类工作流），提示词用本工具输出。',
  '保持原图未提及区域不变是默认规则；改动越少越要写清"只改…其余保持原样"。'
].join('\n')

export const EDIT_PROMPT_PARAMETERS_SCHEMA = {
  type: 'object',
  properties: {
    brief: { type: 'string', description: '编辑需求，如"把红色裙子换成蓝色，人物脸和背景不要动"' },
    mode: { type: 'string', enum: ['edit', 'inpaint', 'outpaint'], description: '编辑模式（默认 edit）' },
    references: { type: 'array', items: { type: 'string' }, description: '原图/参考图（至少 1 张原图）' },
    mask: { type: 'string', description: '蒙版说明（有蒙版时传，如"只改蒙版区域"或蒙版路径）' },
    preserve: { type: 'array', items: { type: 'string' }, description: '额外要求保持不变的内容' },
    strength: { type: 'number', description: '重绘强度提示 0–1（写进提示词供参考）' },
    must_keep: { type: 'array', items: { type: 'string' }, description: '额外硬约束' },
    negative: { type: 'string', description: '负面提示词' },
    style: { type: 'string', description: '修改区域要匹配的风格（可选）' },
    language: { type: 'string', enum: ['zh', 'en'], description: '输出语言' }
  },
  required: ['brief'],
  additionalProperties: false
}

export function createComposeEditPromptsTool(pluginConfig) {
  const toolName = (pluginConfig && pluginConfig.editPromptToolName) || EDIT_PROMPT_TOOL_NAME
  return {
    name: toolName,
    description: EDIT_PROMPT_DESCRIPTION,
    parameters: EDIT_PROMPT_PARAMETERS_SCHEMA,
    output: { schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } }, required: ['text'] }, render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }] },
    async execute(args) {
      const input = args || {}
      const result = composeEditPrompt({
        brief: input.brief,
        mode: input.mode || 'edit',
        references: input.references,
        mask: input.mask,
        preserve: input.preserve,
        strength: input.strength,
        must_keep: strList(input.must_keep),
        negative: input.negative,
        style: input.style,
        language: input.language
      })
      return { ...result, text: result.text || result.prompt }
    }
  }
}

/* ───────────────────────── evaluate_prompts ───────────────────────── */

export const EVALUATE_PROMPT_TOOL_NAME = 'evaluate_prompts'

export const EVALUATE_PROMPT_DESCRIPTION = [
  '对已有图片/视频/编辑提示词做静态体检并打 8 项指标分：主体保真/动作具体/镜头控制/视觉风格/连续性/音频/负面安全/长度预算（不出图）。',
  '不重写提示词，只指出缺失要素、最弱项与改进建议；需要重写时改用 compose_video_prompts / compose_edit_prompts。',
  '不同模式的指标与必需项不同：视频看时间轴/镜头/连续性/声音；图片看主体/风格/光线；编辑看"改什么/保持什么"。'
].join('\n')

export const EVALUATE_PROMPT_PARAMETERS_SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: '要评估的提示词' },
    negative_prompt: { type: 'string', description: '负面提示词（可选）' },
    mode: { type: 'string', description: '模式：t2v/i2v/flf2v/ref2v/keyframes/t2i/i2i/edit/inpaint/outpaint（默认 t2v）' },
    duration: { type: 'number', description: '视频时长（秒，可选）' },
    ratio: { type: 'string', description: '画幅比例（可选）' },
    references: { type: 'array', items: { type: 'string' }, description: '参考图（可选）' },
    keyframes: { type: 'array', items: { type: 'string' }, description: '关键帧（可选）' },
    audio: { type: 'boolean', description: '工作流是否支持/要求声音' }
  },
  required: ['prompt'],
  additionalProperties: false
}

export function createEvaluatePromptsTool(pluginConfig) {
  const toolName = (pluginConfig && pluginConfig.evaluatePromptToolName) || EVALUATE_PROMPT_TOOL_NAME
  return {
    name: toolName,
    description: EVALUATE_PROMPT_DESCRIPTION,
    parameters: EVALUATE_PROMPT_PARAMETERS_SCHEMA,
    output: { schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' } }, required: ['text'] }, render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }] },
    async execute(args) {
      const input = args || {}
      const result = evaluateExisting({
        prompt: String(input.prompt || ''),
        negative_prompt: input.negative_prompt || '',
        mode: input.mode || 't2v',
        duration: input.duration,
        ratio: input.ratio,
        references: input.references,
        keyframes: input.keyframes,
        audio: input.audio === true
      })
      return { text: result.text, mode: result.mode, scores: result.scores, prompt: result.prompt }
    }
  }
}

/* ───── 兼容导出：单入口 createPromptTools + 图片提示词 compose_prompt（可选） ───── */

export { composeImagePrompt, composeVideoPrompt, evaluateExisting, planStoryboard, formatScores }
