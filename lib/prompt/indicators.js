/**
 * 多指标提示词评估：8 个可度量维度，输出分数、证据与缺口。
 * 度量是确定性的（词面/结构/数量），用于在出片前发现明显缺口；不是语义真值判定。
 */

import { SHOTS, ANGLES, MOVES, STYLES, LIGHTING, QUALITY_WORDS, ACTION_VERBS, ENGLISH_VERBS, CONTINUITY_WORDS, ATTRIBUTE_WORDS } from './lexicon.js'

export const METRIC_LABELS = {
  subjectFidelity: '主体保真',
  actionSpecificity: '动作具体度',
  cameraControl: '镜头控制',
  visualStyle: '视觉风格',
  continuity: '连续性',
  audio: '声音设计',
  negativeSafety: '负面规避',
  lengthBudget: '长度适配'
}

const IMAGE_FAMILY = new Set(['t2i', 'i2i', 'inpaint', 'outpaint', 'upscale', 'edit', 'ref2i', 'image'])
const REF_MODES = new Set(['i2i', 'inpaint', 'outpaint', 'edit', 'ref2i', 'i2v', 'flf2v', 'ref2v', 'v2v', 'continuation', 'keyframes', 'second-pass', 'video-upscale', 'video-interp', 'edit'])
const VIDEO_MODES = new Set(['t2v', 'i2v', 'flf2v', 'ref2v', 'v2v', 'continuation', 'keyframes', 'second-pass', 'video-upscale', 'video-interp', 'video'])

export function familyOfMode(mode) {
  const m = String(mode || '').toLowerCase()
  if (IMAGE_FAMILY.has(m)) return 'image'
  if (VIDEO_MODES.has(m)) return 'video'
  return 'image'
}

function clamp(value) {
  return Math.max(0, Math.min(100, Math.round(value)))
}

function evidenceOf(parsed, list) {
  const text = parsed.raw || ''
  return list.filter((word) => text.includes(word))
}

/**
 * @param {object} input
 * @param {string} input.prompt 最终正向提示词
 * @param {string} [input.negative] 最终负面提示词
 * @param {object} input.parsed parseBrief 结果
 * @param {string} [input.mode]
 * @param {object} [input.context] { refs:number, keyframes:number, firstLast:boolean, audioRequired:boolean, audioSupported:boolean, targets:{refs...} }
 */
export function evaluatePrompt(input) {
  const prompt = String(input.prompt || '')
  const negative = String(input.negative || '')
  const parsed = input.parsed || { raw: '', actions: [], entities: [], constraints: { must: [], forbid: [] }, negative: [], references: [], camera: {}, style: {}, audio: {}, continuity: [] }
  const mode = String(input.mode || 't2i').toLowerCase()
  const family = familyOfMode(mode)
  const ctx = input.context || {}
  const refs = Number(ctx.refs ?? (parsed.references ? parsed.references.length : 0)) || 0
  const keyframes = Number(ctx.keyframes ?? 0) || 0
  const firstLast = ctx.firstLast === true
  const refRequired = REF_MODES.has(mode) || ctx.refRequired === true || refs > 0
  const audioRequired = ctx.audioRequired === true
  const metrics = {}

  // 1) 主体保真
  {
    const evidences = []
    const gaps = []
    let score = 20
    const entities = parsed.entities || []
    if (entities.length) { score += 25; evidences.push(`主体：${entities.map((e) => e.text).join(' / ')}`) } else gaps.push('没有识别到明确主体；补充"谁/什么"')
    const attrs = (parsed.attributes || []).slice(0, 4)
    if (attrs.length) { score += 15; evidences.push(`属性：${attrs.join('、')}`) } else gaps.push('主体缺少外观属性（颜色/服饰/年龄/材质等）')
    if (refs > 0) {
      const bound = []
      for (let i = 1; i <= refs; i += 1) {
        if (new RegExp(`<Picture\\s*${i}>`, 'i').test(prompt)) bound.push(i)
      }
      if (bound.length >= refs) { score += 40; evidences.push(`参考图绑定：<Picture ${bound.join('>、<Picture ')}>`) } else { score += 10; gaps.push(`参考图 ${refs} 张，但提示词只绑定了 ${bound.length} 张（用 <Picture N>）`) }
    } else if (!refRequired) {
      score += 25
      if (prompt.length >= 30) evidences.push('无参考图，主体由文字独立描述')
    } else if (refs === 0) {
      gaps.push('该模式需要参考图/首帧，但没有传入')
    }
    metrics.subjectFidelity = { label: METRIC_LABELS.subjectFidelity, score: clamp(score), evidence: evidences, gaps, weighted: true }
  }

  // 2) 动作具体度
  {
    const evidences = []
    const gaps = []
    let score = 15
    const actions = parsed.actions || []
    const verbs = actions.flatMap((a) => a.verbs || [])
    if (actions.length >= 1) { score += 30; evidences.push(`动作：${actions.map((a) => a.text).join(' → ')}`) } else gaps.push(family === 'video' ? '没有明确动作；视频至少需要一个按时间展开的动作' : '没有明确动作/姿态')
    if (actions.length >= 2 && family === 'video') { score += 20; evidences.push(`${actions.length} 个连续动作节点`) }
    if (family === 'video') {
      const timed = actions.filter((a) => a.time && a.time.start !== null && a.time.end !== null)
      if (timed.length >= actions.length && actions.length > 0) { score += 25; evidences.push(`时间轴：${timed.map((a) => `${a.time.start}-${a.time.end}s`).join('、')}`) } else gaps.push('动作没有完整时间轴（用 0-2秒 / 然后 / 最后 组织）')
      const vague = /一些|某个|东西|之类|各种|等等/.test(parsed.raw || '')
      if (vague) gaps.push('需求里有模糊词（一些/某个/之类），建议具体化')
      else score += 10
      if (verbs.length) evidences.push(`动词：${[...new Set(verbs)].slice(0, 6).join('、')}`)
    } else {
      if ((parsed.environment || []).length) { score += 15; evidences.push(`场景：${parsed.environment.join('；')}`) } else gaps.push('缺少环境/场景')
      if (attrCount(parsed) >= 2) score += 20
      else gaps.push('细节不足：补充材质/光线/构图细节')
      if ((parsed.camera || {}).shot || /构图|视角|俯视|仰视|特写|全景/.test(prompt)) { score += 20; evidences.push('构图/视角已描述') } else gaps.push('缺少构图或视角')
    }
    metrics.actionSpecificity = { label: METRIC_LABELS.actionSpecificity, score: clamp(score), evidence: evidences, gaps, weighted: true }
  }

  // 3) 镜头控制
  {
    const evidences = []
    const gaps = []
    let score = 10
    const cam = parsed.camera || {}
    if (cam.shot || SHOTS.some((word) => prompt.includes(word))) { score += 35; evidences.push(`景别：${cam.shot || SHOTS.find((word) => prompt.includes(word))}`) } else gaps.push('缺少景别（特写/中景/全景/远景）')
    if (cam.move || MOVES.some((word) => prompt.includes(word))) { score += 30; evidences.push(`运镜：${cam.move || MOVES.find((word) => prompt.includes(word))}`) } else gaps.push('缺少运镜（推/拉/摇/移/跟/固定）')
    if (cam.angle || ANGLES.some((word) => prompt.includes(word))) { score += 15; evidences.push(`机位：${cam.angle || ANGLES.find((word) => prompt.includes(word))}`) } else gaps.push('可补充机位角度（平视/俯视/仰视）')
    if (cam.lens || /焦段|景深|广角|长焦|微距|浅景深/.test(prompt)) { score += 10; evidences.push('焦段/景深已描述') }
    metrics.cameraControl = { label: METRIC_LABELS.cameraControl, score: clamp(score), evidence: evidences, gaps, weighted: family === 'video' || ctx.cameraRequired === true }
  }

  // 4) 视觉风格
  {
    const evidences = []
    const gaps = []
    let score = 20
    const style = parsed.style || {}
    const styles = style.styles && style.styles.length ? style.styles : STYLES.filter((w) => prompt.includes(w))
    const lights = style.lighting && style.lighting.length ? style.lighting : LIGHTING.filter((w) => prompt.includes(w))
    const quality = style.quality && style.quality.length ? style.quality : QUALITY_WORDS.filter((w) => prompt.includes(w))
    if (styles.length) { score += 35; evidences.push(`风格：${styles.slice(0, 4).join('、')}`) } else gaps.push('缺少风格/媒介（写实电影感/动画/水墨…）')
    if (lights.length) { score += 30; evidences.push(`光影：${lights.slice(0, 4).join('、')}`) } else gaps.push('缺少光线/色调（自然光/逆光/霓虹/黄金时刻…）')
    if (quality.length || (parsed.attributes || []).length) { score += 15; evidences.push(quality.length ? `质感：${quality.slice(0, 3).join('、')}` : '材质/颜色细节已描述') }
    metrics.visualStyle = { label: METRIC_LABELS.visualStyle, score: clamp(score), evidence: evidences, gaps, weighted: true }
  }

  // 5) 连续性
  {
    const evidences = []
    const gaps = []
    let score = family === 'video' ? 30 : 35
    const cont = (parsed.continuity || []).filter(Boolean)
    if (cont.length) { score += 25; evidences.push(`连续性描述：${cont.slice(0, 2).join('；')}`) }
    const mentionsFrame = firstLast || keyframes > 0 || /首帧|尾帧|关键帧|首尾/.test(prompt) || /首帧|尾帧|关键帧/.test(parsed.raw || '')
    if (mentionsFrame) { score += 20; evidences.push(firstLast ? '首尾帧衔接' : keyframes > 0 ? `关键帧 ${keyframes} 个` : '帧衔接已描述') }
    if (CONTINUITY_WORDS.some((w) => prompt.includes(w))) { score += 15; evidences.push('含一致性要求') } else gaps.push('缺少一致性要求（保持人物/服装/场景一致、首尾衔接）')
    if (refs > 0 && /<Picture\s*\d+>/i.test(prompt)) { score += 15; evidences.push('参考图锚定角色/场景') }
    else if (refRequired) gaps.push(refs > 0 ? '参考图未在提示词中绑定' : '需要参考图/关键帧但没有')
    else if (family === 'video' && !cont.length) gaps.push('建议补充连续性描述（同一角色、同一场景）')
    if (family !== 'video' && !refRequired && !cont.length) score = 60
    metrics.continuity = { label: METRIC_LABELS.continuity, score: clamp(score), evidence: evidences, gaps: gaps.map((g) => g), weighted: family === 'video' || refRequired }
  }

  // 6) 声音
  {
    const evidences = []
    const gaps = []
    let score = 50
    const audio = parsed.audio || {}
    const hasAudioMention = audio.has || /声音|音效|对白|旁白|配乐|环境声|静音|无声|sound|audio/i.test(prompt)
    if (audioRequired) {
      if (audio.silent) { score = 100; evidences.push('明确静音') }
      else if (hasAudioMention) {
        score = 30
        if ((audio.dialogue || []).length) { score += 30; evidences.push(`对白/旁白：${audio.dialogue.slice(0, 2).join('；')}`) }
        if ((audio.sfx || []).length) { score += 20; evidences.push(`音效：${audio.sfx.slice(0, 2).join('；')}`) }
        if ((audio.ambient || []).length) { score += 20; evidences.push(`环境声：${audio.ambient.slice(0, 2).join('；')}`) }
        if (!(audio.sfx || []).length && !(audio.ambient || []).length) gaps.push('缺少环境声/音效描述')
      } else { score = 15; gaps.push('该工作流支持音频，但需求未描述声音（对白/环境声/音效，或标注静音）') }
    } else if (hasAudioMention) {
      score = 80; evidences.push('已描述声音（若工作流忽略音频则无效）')
    } else {
      score = 100; gaps.push('')
    }
    metrics.audio = { label: METRIC_LABELS.audio, score: clamp(score), evidence: evidences, gaps: gaps.filter(Boolean), weighted: audioRequired }
  }

  // 7) 负面规避
  {
    const evidences = []
    const gaps = []
    let score = 40
    if (negative.trim().length >= 10) { score += 30; evidences.push('已有负面提示词') } else gaps.push('缺少负面提示词（闪烁/畸形/水印/多余肢体…）')
    const items = negative.split(/[，,、；;]+/).map((item) => item.trim()).filter(Boolean)
    if (items.length >= 3) { score += 15 } else gaps.push('负面项偏少（建议至少 3 项）')
    const safety = ['畸形', '多余', '水印', '文字', '闪烁', '抖动', '变形', '崩坏', '模糊', '肢体', '手指', '低清']
    if (safety.filter((word) => negative.includes(word)).length >= 2) { score += 15; evidences.push('覆盖常见瑕疵（畸形/闪烁/水印等）') }
    if ((parsed.constraints && parsed.constraints.forbid || []).length && negative) evidences.push(`硬性禁止 ${parsed.constraints.forbid.length} 项已进入负面`)
    metrics.negativeSafety = { label: METRIC_LABELS.negativeSafety, score: clamp(score), evidence: evidences, gaps, weighted: true }
  }

  // 8) 长度适配
  {
    const evidences = []
    const gaps = []
    const len = prompt.length
    const ideal = family === 'video' ? [120, 900] : [40, 400]
    let score
    if (len >= ideal[0]) score = 100
    else score = clamp(30 + (70 * len) / ideal[0])
    if (len > ideal[1]) { gaps.push(`提示词 ${len} 字，超过建议上限 ${ideal[1]}；建议按镜头拆分为多个片段分别生成`); score = clamp(100 - ((len - ideal[1]) / ideal[1]) * 100) } else if (len < ideal[0]) gaps.push(`提示词 ${len} 字，信息偏少（建议 ≥ ${ideal[0]} 字）`)
    evidences.push(`${len} 字（建议 ${ideal[0]}–${ideal[1]}）`)
    metrics.lengthBudget = { label: METRIC_LABELS.lengthBudget, score: clamp(score), evidence: evidences, gaps, weighted: true }
  }

  // 综合加权
  let sum = 0
  let weightSum = 0
  for (const metric of Object.values(metrics)) {
    if (!metric.weighted) continue
    const weight = metricWeight(metric.label, family)
    metric.weight = weight
    sum += metric.score * weight
    weightSum += weight
  }
  const overall = weightSum ? Math.round(sum / weightSum) : 0
  const required = new Set(['subjectFidelity', 'actionSpecificity', 'visualStyle'])
  if (family === 'video') { required.add('cameraControl'); if (audioRequired) required.add('audio') }
  if (refRequired) required.add('continuity')
  const fails = Object.entries(metrics).filter(([key, m]) => required.has(key) && m.score < 60).map(([key]) => key)
  const weakest = Object.entries(metrics)
    .filter(([, m]) => m.weighted)
    .sort((a, b) => a[1].score - b[1].score)
    .slice(0, 3)
    .map(([key, m]) => ({ metric: key, label: m.label, score: m.score, firstGap: (m.gaps || [])[0] || '' }))
  return {
    family,
    overall,
    metrics,
    weakest,
    required: [...required],
    failedRequired: fails,
    passed: overall >= (family === 'video' ? 70 : 65) && fails.length === 0,
    basis: '确定性词面/结构度量（不是语义真值判定）'
  }
}

function attrCount(parsed) {
  return Array.isArray(parsed.attributes) ? parsed.attributes.length : 0
}

function metricWeight(label, family) {
  const image = { 主体保真: 0.24, 动作具体度: 0.16, 镜头控制: 0.1, 视觉风格: 0.22, 连续性: 0.04, 声音设计: 0, 负面规避: 0.14, 长度适配: 0.1 }
  const video = { 主体保真: 0.2, 动作具体度: 0.24, 镜头控制: 0.14, 视觉风格: 0.15, 连续性: 0.1, 声音设计: 0.05, 负面规避: 0.07, 长度适配: 0.05 }
  const table = family === 'video' ? video : image
  return table[label] ?? 0.1
}

/** 把评估压成可读文本行。 */
export function formatScores(scores) {
  const lines = [`综合分：${scores.overall}/100（${scores.passed ? '通过' : '有缺口'}）—— ${scores.basis}`]
  for (const [key, metric] of Object.entries(scores.metrics)) {
    const mark = metric.weighted ? '' : '（不计权）'
    lines.push(`  ${metric.label}${mark}: ${metric.score}${metric.gaps && metric.gaps.length ? ` — 缺口：${metric.gaps.join('；')}` : ''}`)
  }
  if (scores.weakest.length) lines.push(`短板：${scores.weakest.map((item) => `${item.label}(${item.score})`).join(' / ')}`)
  return lines.join('\n')
}
