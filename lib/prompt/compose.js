/** 提示词组装：按模式把 parseBrief 结果组装成带结构的提示词 + 约束 + 多指标自检。 */

import { parseBrief } from './parse.js'
import { evaluatePrompt, formatScores, familyOfMode } from './indicators.js'
import { normalizeDialect, renderDialect, validateDialect } from './render.js'
import { NEGATIVE_DEFAULTS, STYLE_PRESETS } from './lexicon.js'

export const VIDEO_MODES = ['t2v', 'i2v', 'flf2v', 'ref2v', 'v2v', 'continuation', 'keyframes', 'second-pass', 'video-upscale', 'video-interp']
export const IMAGE_MODES = ['t2i', 'i2i', 'edit', 'inpaint', 'outpaint', 'upscale', 'ref2i']

const MODE_ALIASES = {
  'text-to-video': 't2v', 'image-to-video': 'i2v', 'first-last-frame': 'flf2v', 'first-last': 'flf2v', flf: 'flf2v',
  'reference-to-video': 'ref2v', r2v: 'ref2v', 'video-to-video': 'v2v', extend: 'continuation',
  extend_video: 'continuation', 'context-ir': 'continuation', keyframe: 'keyframes', 'keyframe-guide': 'keyframes',
  second_pass: 'second-pass', refine: 'second-pass', upscale_video: 'video-upscale', interpolation: 'video-interp',
  'text-to-image': 't2i', 'image-to-image': 'i2i', 'image-edit': 'edit', refimg: 'ref2i'
}

const MODE_LABELS = {
  t2v: '文生视频', i2v: '图生视频（首帧）', flf2v: '首尾帧生视频', ref2v: '参考生视频', v2v: '视频转视频',
  continuation: '视频续写', keyframes: '关键帧引导', 'second-pass': '视频二采/精修', 'video-upscale': '视频放大',
  'video-interp': '视频补帧', t2i: '文生图', i2i: '图生图', edit: '图像编辑', inpaint: '局部重绘', outpaint: '扩图',
  upscale: '图像放大', ref2i: '参考生图'
}

const REF_REQUIRED = new Set(['i2v', 'flf2v', 'ref2v', 'v2v', 'continuation', 'keyframes', 'second-pass', 'video-upscale', 'video-interp', 'i2i', 'edit', 'inpaint', 'outpaint', 'upscale', 'ref2i'])

export function normalizeMode(mode) {
  const raw = String(mode || 't2i').trim().toLowerCase()
  const mapped = MODE_ALIASES[raw] || raw
  return MODE_LABELS[mapped] ? mapped : 't2i'
}

export function defaultDurationFor(mode) {
  const m = normalizeMode(mode)
  return 5
}

function fmtTime(value) {
  const n = Number(value)
  return Number.isFinite(n) ? (Math.round(n * 10) / 10).toFixed(1) : '0.0'
}

function splitList(value) {
  if (!value) return []
  if (Array.isArray(value)) return value.flatMap((item) => splitList(item))
  return String(value).split(/[，,。；;\n]+/).map((item) => item.trim()).filter(Boolean)
}

function round1(n) { return Math.round(Number(n) * 10) / 10 }

/** 建议动作节拍：无动作时给 3 段骨架，有动作时用动作时间。 */
export function buildBeats(parsed, mode, duration) {
  const m = normalizeMode(mode)
  const family = familyOfMode(m)
  const d = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : (parsed.duration || defaultDurationFor(m))
  const warnings = []
  const subject = parsed.entities[0] ? parsed.entities[0].text : '主体'
  const env = parsed.environment[0] || '场景'
  if (family !== 'video') return { duration: d, beats: [], warnings }
  let actions = (parsed.actions || []).filter((a) => a.text)
  if (!actions.length) {
    warnings.push('没有分析到明确动作，已用"起始状态 → 动作过程 → 结束状态"骨架占位；请把动作替换为具体内容。')
    const third = d / 3
    const beats = [
      { start: 0, end: third, text: `起始画面：${subject}在${env}中，保持动作开始前的姿态与环境状态`, placeholder: true },
      { start: third, end: (d * 2) / 3, text: '动作过程：主体做出明确动作（请替换为具体动作与表情变化）', placeholder: true },
      { start: (d * 2) / 3, end: d, text: '结束状态：动作完成后的停顿与画面收束', placeholder: true }
    ].map((beat) => ({ ...beat, start: round1(beat.start), end: round1(beat.end) }))
    return { duration: d, beats, warnings }
  }
  const maxEnd = Math.max(...actions.map((a) => (a.time && a.time.end !== undefined ? Number(a.time.end) : 0)))
  if (maxEnd > d + 0.05) {
    warnings.push(`动作时间轴到 ${maxEnd}s，超过时长 ${d}s，已按比例压缩。`)
    const scale = d / maxEnd
    actions = actions.map((a) => ({ ...a, time: { start: round1(a.time.start * scale), end: round1(a.time.end * scale) } }))
  }
  const beats = actions.map((action, i) => {
    const start = action.time && Number.isFinite(action.time.start) ? action.time.start : (d * i) / actions.length
    let end = action.time && Number.isFinite(action.time.end) ? action.time.end : (d * (i + 1)) / actions.length
    if (end <= start) end = Math.min(d, start + Math.max(0.5, d / (actions.length * 2)))
    return { start: round1(start), end: round1(end), text: action.text, placeholder: false }
  })
  for (let i = 1; i < beats.length; i += 1) {
    if (beats[i].start < beats[i - 1].end) beats[i].start = beats[i - 1].end
    if (beats[i].end <= beats[i].start) beats[i].end = Math.min(d, beats[i].start + 0.5)
  }
  return { duration: d, beats, warnings }
}

const LABELS = {
  zh: { ref: '【参考】', subject: '【主体与场景】', action: '【动作与时间轴】', camera: '【镜头】', style: '【风格与光线】', audio: '【声音】', continuity: '【连续性】', must: '【必须遵循】', never: '【禁止/负面】' },
  en: { ref: '[Reference]', subject: '[Subject & Scene]', action: '[Action & Timeline]', camera: '[Camera]', style: '[Style & Light]', audio: '[Audio]', continuity: '[Continuity]', must: '[Must Follow]', never: '[Never]' }
}

function referenceMapping(parsed, refCount, input) {
  const list = []
  for (let i = 1; i <= refCount; i += 1) {
    const found = (parsed.references || []).find((item) => item.index === i)
    let desc = found && found.description ? found.description : ''
    if (!desc && input.reference_map && input.reference_map[i]) desc = String(input.reference_map[i])
    if (!desc && input.reference_map && input.reference_map[String(i)]) desc = String(input.reference_map[String(i)])
    if (!desc && parsed.entities[i - 1]) desc = parsed.entities[i - 1].text
    list.push({ index: i, token: `<Picture ${i}>`, description: desc || '输入参考图' })
  }
  return list
}

/** 编译编号约束。 */
export function buildConstraints(parsed, ctx) {
  const constraints = []
  let seq = 0
  const add = (type, text, verify, required = true) => {
    seq += 1
    constraints.push({ id: `C${seq}`, type, text, verify, required })
  }
  const mustItems = []
  const forbidItems = []
  for (const item of parsed.constraints.must || []) {
    mustItems.push(item.text)
    add('must', `必须：${item.text}`, `提示词【必须遵循】/正文包含「${item.text}」`)
  }
  for (const item of parsed.constraints.forbid || []) {
    forbidItems.push(item.text)
    add('forbid', `禁止：${item.text}`, `negative_prompt 包含「${item.text}」且正面描述未号召出现`)
  }
  if (ctx.refs > 0) {
    for (const ref of ctx.referenceList) {
      const role = ctx.mode === 'i2v' ? '作为首帧/起始画面' : ctx.mode === 'flf2v' ? (ref.index === 1 ? '作为首帧' : (ref.index === 2 ? '作为尾帧' : '作为参考')) : ctx.mode === 'keyframes' ? `作为关键帧（第 ${ref.index} 张）` : '作为外观/主体参考'
      add('reference', `<Picture ${ref.index}> 对应：${ref.description}（${role}）`, `提示词中出现 <Picture ${ref.index}>`)
    }
  }
  for (const beat of ctx.beats || []) {
    add('timeline', `${fmtTime(beat.start)}–${fmtTime(beat.end)}秒：${beat.text}`, `提示词包含该时间段与该动作描述（前 4 字：${beat.text.slice(0, 4)}）`, false)
  }
  if (ctx.mode === 'flf2v') add('continuity', '画面从首帧平滑过渡到尾帧，主体、服装、场景光色在首尾帧之间保持连续', '提示词包含首帧/尾帧与连续性描述')
  if (ctx.mode === 'keyframes' && Array.isArray(ctx.keyframes) && ctx.keyframes.length) {
    ctx.keyframes.forEach((kf, i) => {
      add('keyframe', `关键帧 ${i + 1} 位于帧 ${kf.frame !== undefined ? kf.frame : 0}：${kf.description || '见参考图'}`, '提示词包含关键帧及对应帧/时间')
    })
  }
  if (ctx.audioRequired) {
    if (parsed.audio && parsed.audio.silent) add('audio', '静音输出／无对白', '提示词包含静音/无声')
    else if (parsed.audio && parsed.audio.has) add('audio', '声音：对白/旁白/音效/环境声按描述生成', '提示词【声音】段包含对应描述')
    else add('audio', '需要声音：按场景补充环境声；无对白时明确"无对白"', '提示词包含环境声/静音描述')
  }
  for (const cont of parsed.continuity || []) {
    if (mustItems.some((item) => item.includes(cont) || cont.includes(item))) continue
    add('continuity', `连续性：${cont}`, `提示词【连续性】段包含「${cont}」`)
  }
  add('negative', `避免常见瑕疵：${(NEGATIVE_DEFAULTS[familyOfMode(ctx.mode)] || NEGATIVE_DEFAULTS.image).slice(0, 5).join('、')}`, 'negative_prompt 至少 3 项，覆盖畸形/闪烁/水印等')
  add('timeline', `总时长 ${fmtTime(ctx.duration)} 秒${ctx.ratio ? `；画幅 ${ctx.ratio}` : ''}`, `参数 duration=${ctx.duration}${ctx.ratio ? `, aspect_ratio=${ctx.ratio}` : ''}`)
  return { constraints, mustItems, forbidItems }
}

function escapeRegex(text) { return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

/** 校验约束是否被满足（静态检查，基于文本包含与数量）。 */
export function checkConstraints(prompt, negative, constraints) {
  const pos = String(prompt || '')
  const neg = String(negative || '')
  const results = []
  for (const c of constraints) {
    let status = 'pass'
    let note = ''
    if (c.type === 'must') {
      let item = c.text.replace(/^必须[：:]/, '')
      item = item.replace(/^保持不变[：:]/, '')
      if (!pos.includes(item)) { status = 'fail'; note = `正文未包含「${item}」` }
    } else if (c.type === 'forbid') {
      const item = c.text.replace(/^禁止[：:]/, '')
      const key = item.replace(/^(?:出现|生成|包含|带有)/, '').slice(0, 8)
      if (!neg.includes(key)) { status = 'fail'; note = `negative 未包含「${key}」` }
      else if (new RegExp(`(?:^|[。；;])\\s*${escapeRegex(item)}`, 'i').test(pos)) { status = 'warn'; note = '正面提示词里出现了禁止项的完整表述，请确认未被写成要求' }
    } else if (c.type === 'reference') {
      const m = c.text.match(/<Picture\s*(\d+)>/i)
      if (m && !new RegExp(`<Picture\\s*${m[1]}>`, 'i').test(pos)) { status = 'fail'; note = `缺少 <Picture ${m[1]}>` }
    } else if (c.type === 'timeline') {
      const m = c.text.match(/^([\d.]+)–([\d.]+)秒[：:](.+)$/)
      if (m) {
        const hasRange = new RegExp(`${escapeRegex(Number(m[1]).toFixed(1))}\\s*[-–~至]\\s*${escapeRegex(Number(m[2]).toFixed(1))}`).test(pos)
        const snippet = m[3].slice(0, 4)
        const hasBeat = pos.includes(snippet)
        if (!hasRange && !hasBeat) { status = 'warn'; note = `未找到时间段 ${m[1]}–${m[2]} 秒与「${snippet}」` }
        else if (!hasRange) { status = 'warn'; note = `动作「${snippet}」缺少对应时间段` }
      } else {
        const durationMatch = c.text.match(/总时长\s*([\d.]+)\s*秒/)
        if (durationMatch) {
          const d = Number(durationMatch[1])
          if (!new RegExp(`${d}(?:\\.0)?\\s*(?:秒|s)`).test(pos)) { status = 'warn'; note = `正文未写总时长 ${d} 秒` }
        }
      }
    } else if (c.type === 'keyframe') {
      if (!/关键帧|帧\s*\d+|t\s*=/i.test(pos)) { status = 'warn'; note = '正文未提到关键帧位置' }
    } else if (c.type === 'continuity') {
      const item = c.text.replace(/^连续性[：:]/, '').trim()
      if (item && !pos.includes(item) && !pos.includes(item.slice(0, 6))) { status = 'warn'; note = `正文未体现「${item.slice(0, 12)}」` }
    } else if (c.type === 'audio') {
      if (!/声音|音效|环境声|对白|旁白|配乐|静音|无声|sound|audio/i.test(pos)) { status = 'warn'; note = '正文未描述声音' }
    } else if (c.type === 'negative') {
      const items = neg.split(/[，,、；;]+/).map((s) => s.trim()).filter(Boolean)
      if (items.length < 3) { status = 'warn'; note = `negative 仅 ${items.length} 项` }
    } else if (c.type === 'edit') {
      const item = c.text.replace(/^修改[：:]/, '')
      if (!pos.includes(item)) { status = 'warn'; note = '提示词未逐字出现该修改项' }
    }
    results.push({ id: c.id, type: c.type, text: c.text, verify: c.verify, status, note })
  }
  return results
}

/** 构造修复片段。 */
export function buildRepairFragment(failedIds, constraints, checks) {
  const ids = Array.isArray(failedIds) ? failedIds.map((id) => String(id).trim().toUpperCase()) : []
  const list = constraints.filter((c) => ids.includes(c.id))
  if (!list.length) return ''
  const lines = ['CORRECTIONS（上一轮未通过的约束，必须逐条修正后重新生成）：']
  for (const c of list) {
    const check = (checks || []).find((item) => item.id === c.id)
    lines.push(`- [${c.id}] ${c.text} —— 验收：${c.verify}${check && check.note ? `（上轮问题：${check.note}）` : ''}`)
  }
  return lines.join('\n')
}

/**
 * 组装视频提示词。
 */
export function composeVideoPrompt(input = {}) {
  const mode = normalizeMode(input.mode || 't2v')
  const language = input.language === 'en' ? 'en' : 'zh'
  const L = LABELS[language]
  const parsed = parseBrief(input.brief !== undefined ? input.brief : input, { duration: input.duration, ratio: input.ratio, references: input.references })
  const refCount = Array.isArray(input.references) ? input.references.length : (input.references && typeof input.references === 'object' ? Object.keys(input.references).length : 0)
  const totalRefs = Math.max(refCount, ...(parsed.references || []).map((r) => r.index), 0)
  const referenceList = referenceMapping(parsed, totalRefs, input)
  const duration = Number.isFinite(Number(input.duration)) && Number(input.duration) > 0 ? Number(input.duration) : (parsed.duration || defaultDurationFor(mode))
  const ratio = input.ratio || parsed.ratio || null
  const warnings = []

  for (const item of splitList(input.must_keep)) {
    if (!parsed.constraints.must.some((c) => c.text === item)) parsed.constraints.must.push({ text: item, raw: item })
  }
  for (const item of splitList(input.negative)) {
    if (!parsed.negative.includes(item)) parsed.negative.push(item)
    if (!parsed.constraints.forbid.some((c) => c.text === item)) parsed.constraints.forbid.push({ text: item, raw: item })
  }
  const audioRequired = input.audio === true
  const audioSupported = input.audioSupported !== false

  const { beats, warnings: beatWarnings } = buildBeats(parsed, mode, duration)
  warnings.push(...beatWarnings)

  const subject = parsed.entities[0] ? parsed.entities[0].text : ''
  const env = parsed.environment[0] || ''
  const styleTexts = parsed.style.texts || []
  const stylesList = [...new Set([...(parsed.style.styles || []), ...(Array.isArray(input.style) ? input.style : (input.style ? [String(input.style)] : []))])].filter(Boolean)
  const lights = [...new Set([...(parsed.style.lighting || []), ...(Array.isArray(input.lighting) ? input.lighting : (input.lighting ? [String(input.lighting)] : []))])].filter(Boolean)
  const quality = parsed.style.quality || []
  const camera = { ...parsed.camera }
  for (const key of ['shot', 'angle', 'move', 'lens']) if (input.camera && input.camera[key]) camera[key] = input.camera[key]

  if (!subject && (mode === 't2v' || mode === 'keyframes')) warnings.push('没有识别到主体；请补充"谁/什么"（可写在 brief 里）')
  if (!stylesList.length) {
    stylesList.push('写实电影感')
    warnings.push('未指定风格，已默认「写实电影感」；如需其他风格请传 style（如 动画/水墨/胶片）')
  }
  if (!lights.length) {
    lights.push('自然光')
    warnings.push('未指定光线，已默认「自然光」')
  }
  if (mode !== 'second-pass' && mode !== 'video-upscale' && mode !== 'video-interp') {
    const autoFilled = []
    if (!camera.shot) { camera.shot = '中景'; autoFilled.push('景别=中景') }
    if (!camera.angle) { camera.angle = '平视'; autoFilled.push('机位=平视') }
    if (!camera.move) { camera.move = '固定镜头'; autoFilled.push('运镜=固定镜头') }
    if (autoFilled.length) warnings.push(`未提供的镜头项已默认补全：${autoFilled.join('、')}；需要调整请传 camera 或写进 brief`)
  }
  if (mode === 'i2v' && !input.first_frame && totalRefs === 0) warnings.push('i2v 需要首帧图片：请传 first_frame 或 references[0]')
  if (mode === 'flf2v' && totalRefs < 2 && !(input.first_frame && input.last_frame)) warnings.push('flf2v 需要首帧+尾帧两张图：请传 first_frame 与 last_frame（或 references 两张）')
  if (REF_REQUIRED.has(mode) && totalRefs === 0 && !input.first_frame && !input.video) warnings.push(`${MODE_LABELS[mode]} 需要参考素材（references / first_frame / video），当前没有提供`)

  const refLines = []
  if (mode === 'i2v') refLines.push(`首帧：<Picture 1>${referenceList[0] && referenceList[0].description ? `（${referenceList[0].description}）` : ''}；后续画面从首帧自然延续，主体外观、服装与环境保持一致。`)
  else if (mode === 'flf2v') refLines.push(`首帧：<Picture 1>${referenceList[0] && referenceList[0].description ? `（${referenceList[0].description}）` : ''}；尾帧：<Picture 2>${referenceList[1] && referenceList[1].description ? `（${referenceList[1].description}）` : ''}；画面从首帧平滑过渡到尾帧。`)
  else if (mode === 'ref2v' || mode === 'ref2i') { for (const ref of referenceList) refLines.push(`<Picture ${ref.index}>：${ref.description}；用于保持对应主体/场景的外观与身份一致。`) }
  else if (mode === 'keyframes') {
    const kfs = Array.isArray(input.keyframes) ? input.keyframes : []
    for (const ref of referenceList) {
      const kf = kfs[ref.index - 1] || {}
      const timeText = kf.frame !== undefined ? `第 ${kf.frame} 帧` : `关键帧 ${ref.index}`
      refLines.push(`<Picture ${ref.index}>：${ref.description}（作为关键帧，位于${timeText}${kf.description ? `：${kf.description}` : ''}）。`)
    }
    if (!referenceList.length) refLines.push('关键帧引导：请提供关键帧图片（references 或 keyframes）。')
  } else if (mode === 'i2i' || mode === 'edit' || mode === 'inpaint' || mode === 'outpaint' || mode === 'upscale') {
    for (const ref of referenceList.slice(0, 1)) refLines.push(`原图：<Picture ${ref.index}>（${ref.description}）；只按指令修改，其余保持原样。`)
    for (const ref of referenceList.slice(1)) refLines.push(`<Picture ${ref.index}>：${ref.description}；作为修改参考。`)
  } else if (mode === 'v2v' || mode === 'continuation' || mode === 'second-pass' || mode === 'video-upscale' || mode === 'video-interp') {
    for (const ref of referenceList) refLines.push(`<Picture ${ref.index}>：${ref.description}；作为视频外观/关键帧参考。`)
  } else {
    for (const ref of referenceList) refLines.push(`<Picture ${ref.index}>：${ref.description}；参考其外观与特征，保持人物/物体身份一致。`)
  }

  const subjectParts = []
  if (subject) subjectParts.push(subject)
  if (env) subjectParts.push(`场景：${env}`)
  for (const phrase of parsed.environment.slice(1)) subjectParts.push(`补充场景：${phrase}`)
  if (subjectParts.length === 0) subjectParts.push('（请补充主体与场景）')

  const actionLines = []
  const introByMode = {
    i2v: '从首帧开始，画面中的运动与变化如下：',
    flf2v: '首帧到尾帧之间的过渡与中间动作如下：',
    continuation: '承接源视频最后一帧的状态继续发展：',
    v2v: '保留源视频的构图、动作节奏与主体身份，只改变风格/质感/细节：',
    keyframes: '按关键帧推进画面：',
    'second-pass': '对源视频做细节精修与画质提升，不改变构图、动作与主体：',
    'video-upscale': '对源视频做分辨率放大与细节增强，不改变内容：',
    'video-interp': '对源视频做帧率提升与运动补间，不改变内容：',
    ref2v: '参考图中主体在场景中的运动如下：'
  }
  if (introByMode[mode]) actionLines.push(introByMode[mode])
  for (const beat of beats) actionLines.push(`[${fmtTime(beat.start)}–${fmtTime(beat.end)}秒] ${beat.text}`)

  const camLines = []
  if (camera.shot) camLines.push(`景别：${camera.shot}`)
  if (camera.angle) camLines.push(`机位/角度：${camera.angle}`)
  if (camera.move) camLines.push(`运镜：${camera.move}`)
  if (camera.lens) camLines.push(`焦段/景深：${camera.lens}`)
  if (parsed.camera.texts.length) camLines.push(`镜头描述：${parsed.camera.texts.join('；')}`)
  if (!camLines.length) camLines.push('（固定机位，平视中景）')

  const styleLines = []
  styleLines.push(`风格：${stylesList.join('、')}`)
  styleLines.push(`光线与色调：${lights.join('、')}`)
  if (quality.length) styleLines.push(`质感：${quality.join('、')}`)
  if (styleTexts.length) styleLines.push(styleTexts.slice(0, 2).join('；'))
  if (input.variant && STYLE_PRESETS[input.variant]) styleLines.push(STYLE_PRESETS[input.variant])
  if (input.platform) styleLines.push(`适配平台：${input.platform}`)

  const audioLines = []
  if (audioSupported && (audioRequired || parsed.audio.has)) {
    if (parsed.audio.silent) audioLines.push('静音：无对白、无配乐、无人声，仅保留动作与环境声')
    else {
      const dial = parsed.audio.dialogue.filter(Boolean)
      if (dial.length) audioLines.push(`对白/旁白：${dial.join('；')}`)
      else if (audioRequired) audioLines.push('对白：无对白')
      const sfx = parsed.audio.sfx.filter(Boolean)
      if (sfx.length) audioLines.push(`音效：${sfx.join('；')}`)
      const amb = parsed.audio.ambient.filter(Boolean)
      if (amb.length) audioLines.push(`环境声：${amb.join('；')}`)
      if (audioRequired && !amb.length && !sfx.length) { audioLines.push('环境声：与场景相符的自然环境声'); warnings.push('未描述声音，已补默认环境声；建议补充对白/音效或标注静音') }
    }
  } else if (!audioSupported) {
    warnings.push('当前工作流不支持音频，提示词中的声音描述会被忽略')
  }

  const contLines = []
  for (const c of parsed.continuity) contLines.push(c)
  if (mode === 'i2v') contLines.push('保持首帧中主体外观、服装、场景与光线连续，不发生突变')
  else if (mode === 'flf2v') contLines.push('首帧与尾帧之间主体身份、服装、场景光色连续过渡，无跳变')
  else if (mode === 'keyframes') contLines.push('相邻关键帧之间动作与场景连续，关键帧位置与对应画面一致')
  else if (mode === 'continuation' || mode === 'v2v' || mode === 'second-pass' || mode === 'video-upscale' || mode === 'video-interp') contLines.push('保持源视频主体身份、构图与动作节奏连续')
  else if (totalRefs > 0) contLines.push('保持参考图中主体外观与身份一致，同一场景连续')
  else contLines.push('同一主体在整段视频中外观、服装保持连续，动作符合物理规律')
  for (const item of (Array.isArray(input.continuity) ? input.continuity : (input.continuity ? [input.continuity] : []))) {
    const text = String(item || '').trim()
    if (text && !contLines.includes(text)) contLines.push(text)
  }
  if (ratio) contLines.push(`画幅比例：${ratio}`)
  if (mode !== 'video-interp' && mode !== 'video-upscale') contLines.push(`总时长：${fmtTime(duration)} 秒`)

  const mustItems = parsed.constraints.must.map((m) => m.text)
  const forbidItems = parsed.constraints.forbid.map((f) => f.text)
  const negativeDefaults = NEGATIVE_DEFAULTS.video
  const negativeRaw = [...forbidItems.map((item) => item.replace(/^(?:出现|生成|包含|带有)/, '')), ...parsed.negative.map((item) => item.replace(/^(?:出现|生成|包含|带有)/, '')), ...negativeDefaults].map((item) => item.trim()).filter(Boolean)
  const negativeList = negativeRaw.filter((item, i) => negativeRaw.findIndex((other) => other === item) === i && !negativeRaw.some((other, j) => j !== i && other !== item && other.includes(item) && other.length > item.length && j < i))
  const negativePrompt = negativeList.join('，')

  const { constraints } = buildConstraints(parsed, { mode, refs: totalRefs, referenceList, beats, duration, ratio, audioRequired, keyframes: input.keyframes || [] })

  const sections = []
  if (refLines.length) sections.push({ key: 'ref', text: `${L.ref}\n${refLines.join('\n')}` })
  sections.push({ key: 'subject', text: `${L.subject}\n${subjectParts.join('；')}` })
  sections.push({ key: 'action', text: `${L.action}\n${actionLines.join('\n')}` })
  sections.push({ key: 'camera', text: `${L.camera}\n${camLines.join('\n')}` })
  sections.push({ key: 'style', text: `${L.style}\n${styleLines.join('\n')}` })
  if (audioLines.length) sections.push({ key: 'audio', text: `${L.audio}\n${audioLines.join('\n')}` })
  sections.push({ key: 'continuity', text: `${L.continuity}\n${contLines.join('\n')}` })
  if (mustItems.length) sections.push({ key: 'must', text: `${L.must}\n${mustItems.map((item) => `- ${item}`).join('\n')}` })
  const prompt = sections.map((s) => s.text).join('\n\n')

  const checks = checkConstraints(prompt, negativePrompt, constraints)
  const scores = evaluatePrompt({ prompt, negative: negativePrompt, parsed, mode, context: { refs: totalRefs, keyframes: Array.isArray(input.keyframes) ? input.keyframes.length : 0, firstLast: mode === 'flf2v', audioRequired, audioSupported } })
  const dialect = normalizeDialect(input.dialect)
  const composed = {
    mode, modeLabel: MODE_LABELS[mode] || mode, family: 'video', language,
    prompt, negative_prompt: negativePrompt,
    sections: Object.fromEntries(sections.map((s) => [s.key, s.text])),
    timeline: beats,
    references: referenceList,
    camera, style: { styles: stylesList, lighting: lights, quality },
    duration, ratio, audio: { required: audioRequired, supported: audioSupported, ...parsed.audio },
    title: `${subject || '未命名'} · ${MODE_LABELS[mode] || mode}`,
    constraints,
    checks,
    scores,
    warnings: [...new Set(warnings)],
    notes: [
      '约束校验为文本级静态检查；真正的语义/画面一致性需要在出片后按 checks 逐条核对。',
      audioSupported ? '' : '音频描述可能被当前模型忽略。'
    ].filter(Boolean),
    dialect,
    natural_prompt: prompt,
    parsed
  }
  // 方言渲染：frames / reference 协议文本；checks/scores 仍基于自然语言版本（同一组语义数据）
  if (dialect !== 'natural') {
    const rendered = renderDialect(composed, dialect, { negative: negativePrompt })
    composed.rendered = rendered
    composed.prompt = rendered
    composed.dialect_checks = validateDialect(rendered, dialect)
    if (!composed.dialect_checks.ok) {
      composed.warnings = [...composed.warnings, ...composed.dialect_checks.errors.map((e) => `方言检查：${e}`)]
    }
  }
  return composed
}

/** 图片提示词（多指标 + 约束版）：t2i / i2i / ref2i。 */
export function composeImagePrompt(input = {}) {
  const mode = normalizeMode(input.mode || 't2i')
  const parsed = parseBrief(input.brief !== undefined ? input.brief : input, { references: input.references, ratio: input.ratio })
  const refCount = Array.isArray(input.references) ? input.references.length : 0
  const totalRefs = Math.max(refCount, ...(parsed.references || []).map((r) => r.index), 0)
  const referenceList = referenceMapping(parsed, totalRefs, input)
  const warnings = []
  for (const item of splitList(input.must_keep)) if (!parsed.constraints.must.some((c) => c.text === item)) parsed.constraints.must.push({ text: item, raw: item })
  for (const item of splitList(input.negative)) {
    if (!parsed.negative.includes(item)) parsed.negative.push(item)
    if (!parsed.constraints.forbid.some((c) => c.text === item)) parsed.constraints.forbid.push({ text: item, raw: item })
  }
  const stylesList = [...new Set([...(parsed.style.styles || []), ...(input.style ? [input.style] : [])])].filter(Boolean)
  const lights = [...new Set([...(parsed.style.lighting || []), ...(input.lighting ? [input.lighting] : [])])].filter(Boolean)
  const quality = parsed.style.quality || []
  const subject = parsed.entities[0] ? parsed.entities[0].text : ''
  if (!subject && mode === 't2i') warnings.push('没有识别到主体；请补充"谁/什么"')
  if (!stylesList.length) { stylesList.push('写实摄影'); warnings.push('未指定风格，默认「写实摄影」') }
  if (!lights.length) { lights.push('自然光'); warnings.push('未指定光线，默认「自然光」') }
  const camera = { ...parsed.camera }
  if (input.camera) Object.assign(camera, input.camera)
  const refLines = []
  if (mode === 'i2i' || mode === 'ref2i') for (const ref of referenceList) refLines.push(`<Picture ${ref.index}>：${ref.description}；保持主体身份与外观一致，按下面的描述重新生成画面。`)
  else for (const ref of referenceList) refLines.push(`<Picture ${ref.index}>：${ref.description}；作为外观/风格参考。`)
  const actionText = parsed.actions.map((a) => a.text).join('，')
  const envText = parsed.environment.join('，')
  const subjectLine = [subject, actionText ? `动作/姿态：${actionText}` : '', envText ? `场景：${envText}` : ''].filter(Boolean).join('；') || '（请补充主体与场景）'
  const camLines = []
  if (camera.shot) camLines.push(`景别：${camera.shot}`)
  if (camera.angle) camLines.push(`视角：${camera.angle}`)
  if (camera.move) camLines.push(`镜头：${camera.move}`)
  if (camera.lens) camLines.push(`焦段/景深：${camera.lens}`)
  if (input.composition) camLines.push(`构图：${input.composition}`)
  if (!camLines.length) { camLines.push('构图：主体清晰居中/三分法构图'); warnings.push('未指定构图/视角，默认「主体清晰居中/三分法构图」') }
  for (const item of parsed.constraints.must) if (/保持|一致|保留|不变/.test(item.text) && !parsed.continuity.includes(item.text)) parsed.continuity.push(item.text)
  const styleLines = [`风格：${stylesList.join('、')}`, `光线与色调：${lights.join('、')}`]
  if (quality.length) styleLines.push(`质感：${quality.join('、')}`)
  if (input.variant && STYLE_PRESETS[input.variant]) styleLines.push(STYLE_PRESETS[input.variant])
  if (input.text_policy && input.text_policy !== 'none') styleLines.push(`画面文字：${input.text_policy === 'exact' ? '画面中包含指定文字，拼写准确、字体清晰' : '可含少量标签文字'}`)
  else if (!/文字|标题|标签/.test(parsed.raw || '')) styleLines.push('画面文字：无文字')
  const contLines = [...parsed.continuity, ...(totalRefs ? ['保持参考图中主体外观一致'] : [])]
  const mustItems = parsed.constraints.must.map((m) => m.text)
  const forbidItems = parsed.constraints.forbid.map((f) => f.text)
  const negativeList = [...new Set([...forbidItems.map((item) => item.replace(/^(?:出现|生成|包含|带有)/, '')), ...parsed.negative, ...(NEGATIVE_DEFAULTS.image || [])])].filter(Boolean)
  const negativePrompt = negativeList.join('，')
  const L = LABELS[input.language === 'en' ? 'en' : 'zh']
  const sections = []
  if (refLines.length) sections.push(`${L.ref}\n${refLines.join('\n')}`)
  sections.push(`${L.subject}\n${subjectLine}`)
  if (camLines.length) sections.push(`${L.camera}\n${camLines.join('\n')}`)
  sections.push(`${L.style}\n${styleLines.join('\n')}`)
  if (contLines.length) sections.push(`${L.continuity}\n${contLines.join('\n')}`)
  if (mustItems.length) sections.push(`${L.must}\n${mustItems.map((item) => `- ${item}`).join('\n')}`)
  const prompt = sections.join('\n\n')
  const { constraints } = buildConstraints(parsed, { mode, refs: totalRefs, referenceList, beats: [], duration: parsed.duration, ratio: parsed.ratio || input.ratio || null, audioRequired: false, keyframes: [] })
  const scores = evaluatePrompt({ prompt, negative: negativePrompt, parsed, mode, context: { refs: totalRefs, keyframes: 0, firstLast: false, audioRequired: false, audioSupported: false } })
  const checks = checkConstraints(prompt, negativePrompt, constraints)
  return {
    mode, modeLabel: MODE_LABELS[mode] || mode, family: 'image', language: input.language === 'en' ? 'en' : 'zh',
    prompt, negative_prompt: negativePrompt, sections: Object.fromEntries(sections.map((s, i) => [`s${i}`, s])),
    references: referenceList, ratio: parsed.ratio || input.ratio || null, title: `${subject || '未命名'} · ${MODE_LABELS[mode] || mode}`,
    constraints, checks, scores, warnings: [...new Set(warnings)], notes: ['约束校验为文本级静态检查；出图后按 checks 逐条核对。']
  }
}

/** 编辑提示词（图像编辑/局部重绘/扩图）：只改指定内容，明确保留项。 */
export function composeEditPrompt(input = {}) {
  const mode = normalizeMode(input.mode || 'edit')
  const parsed = parseBrief(input.brief !== undefined ? input.brief : input, { references: input.references })
  const instruction = String(input.instruction || input.brief || '')
  const clauses = String(instruction).split(/[，,。；;\n]+/).map((s) => s.trim()).filter(Boolean)
  const change = []
  const preserve = new Set(Array.isArray(input.preserve) ? input.preserve.map(String) : [])
  for (const clause of clauses) {
    if (/保持|不变|保留|维持|不要动|别动|原样/.test(clause)) {
      const clean = clause.replace(/^(?:保持|保留|维持|要保留|必须保持|需要保持|原样保留)/, '').replace(/(?:不变|保持原样|原样保留|不要动|别动)$/, '').trim()
      if (clean) preserve.add(clean)
      else if (clause.length <= 8) preserve.add(clause)
      continue
    }
    if (/改|换|加|增加|添加|删|移除|去掉|替换|变成|变为|调整|调成|修|重绘|扩/.test(clause)) change.push(clause)
  }
  if (!change.length) change.push(instruction)
  const refs = Array.isArray(input.references) ? input.references : []
  const refCount = refs.length
  const refNote = refCount ? '基于 <Picture 1>（原图，必须作为编辑底图，保持主体身份与构图）。' : '基于原图进行编辑。'
  const preserveItems = [...preserve].filter(Boolean)
  const changeLines = change.map((item, i) => `${i + 1}. ${item}`).join('\n')
  const preserveLines = preserveItems.length ? preserveItems.map((item) => `- ${item}`).join('\n') : '- 未提及的区域、主体身份、构图、光线与风格保持不变'
  const maskNote = input.mask ? '只在蒙版/选区区域内修改，蒙版外像素保持完全不变。' : ''
  const prompt = [
    refNote,
    `【修改】\n只做以下修改：\n${changeLines}`,
    `【保持】\n${preserveLines}`,
    maskNote,
    input.style ? `【风格】\n修改区域的风格与保留区域统一：${input.style}` : ''
  ].filter(Boolean).join('\n\n')
  const forbid = parsed.constraints.forbid.map((f) => f.text)
  const negativeList = [...new Set([...forbid.map((item) => item.replace(/^(?:出现|生成|包含|带有)/, '')), ...parsed.negative, '改变未提及的区域', '改变人物身份', '改变构图与视角', '风格漂移', '多余物体', '变形', '多余肢体', '水印', '文字', '模糊'])].filter(Boolean)
  const negativePrompt = negativeList.join('，')
  const must = [
    ...preserveItems.map((item) => ({ text: `保持不变：${item}`, raw: item })),
    ...(maskNote ? [{ text: '只在指定区域修改，其余保持原样', raw: 'mask' }] : []),
    ...parsed.constraints.must
  ]
  const editParsed = { ...parsed, constraints: { ...parsed.constraints, must }, actions: [] }
  const constraints = []
  let cid = 0
  for (const item of preserveItems) { cid += 1; constraints.push({ id: `C${cid}`, type: 'must', text: `保持不变：${item}`, verify: `提示词【保持】包含「${item}」` }) }
  if (refCount) { cid += 1; constraints.push({ id: `C${cid}`, type: 'reference', text: '<Picture 1> 作为原图', verify: '提示词出现 <Picture 1>' }) }
  for (const item of change) { cid += 1; constraints.push({ id: `C${cid}`, type: 'edit', text: `修改：${item}`, verify: `提示词【修改】包含「${item}」`, required: true }) }
  cid += 1
  constraints.push({ id: `C${cid}`, type: 'negative', text: '不改变未提及区域/主体身份/构图', verify: 'negative_prompt 含未提及区域与身份保持项' })
  const checks = checkConstraints(prompt, negativePrompt, constraints)
  const targetMode = mode === 'inpaint' || mode === 'outpaint' ? 'edit' : (mode === 'i2i' ? 'i2i' : 'edit')
  const scores = evaluatePrompt({ prompt: `${prompt}\n场景：${parsed.environment.join('，')}`, negative: negativePrompt, parsed: { ...editParsed, actions: [{ text: '编辑', verbs: [], marker: null, time: null }] }, mode: targetMode, context: { refs: refCount, keyframes: 0, firstLast: false, audioRequired: false, audioSupported: false, cameraRequired: false, refRequired: refCount > 0 } })
  return {
    mode: mode === 'inpaint' || mode === 'outpaint' || mode === 'i2i' ? mode : 'edit',
    modeLabel: MODE_LABELS[mode === 'inpaint' ? 'inpaint' : (mode === 'outpaint' ? 'outpaint' : (mode === 'i2i' ? 'i2i' : 'edit'))] || MODE_LABELS.edit,
    family: 'image', prompt, negative_prompt: negativePrompt,
    change, preserve: preserveItems, sections: { change, preserve: preserveItems, mask: maskNote || null },
    constraints, checks, scores, warnings: refCount ? [] : ['未传 references/原图路径：编辑类任务需要原图 <Picture 1>'],
    notes: ['编辑类提示词刻意保持简短；重点是"只改什么 + 保持什么"，未提及区域保持原样。']
  }
}

/** 对已有提示词打分（评估/复检用）。 */
export function evaluateExisting(input = {}) {
  const mode = normalizeMode(input.mode || 't2v')
  const prompt = String(input.prompt || '')
  const negative = String(input.negative_prompt || input.negative || '')
  const parsed = parseBrief(prompt, { duration: input.duration, ratio: input.ratio, references: input.references })
  const refs = Array.isArray(input.references) ? input.references.length : (Number(input.references_count) || parsed.references.length)
  const scores = evaluatePrompt({ prompt, negative, parsed, mode, context: { refs, keyframes: Array.isArray(input.keyframes) ? input.keyframes.length : (Number(input.keyframes_count) || 0), firstLast: mode === 'flf2v', audioRequired: input.audio === true, audioSupported: input.audioSupported !== false } })
  return { mode, parsed, scores, text: formatScores(scores), prompt }
}

export { formatScores }
