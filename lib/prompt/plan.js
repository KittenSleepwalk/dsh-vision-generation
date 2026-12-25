/** 分镜规划：把一个视频需求拆成多镜头，每个镜头给出时间段、景别/运镜建议与完整提示词。 */

import { parseBrief } from './parse.js'
import { composeVideoPrompt, normalizeMode } from './compose.js'
import { evaluatePrompt } from './indicators.js'

const SHOT_DEFAULT = { first: ['全景', '推近'], middle: ['中景', '跟拍'], last: ['近景', '固定镜头'] }

function round1(n) { return Math.round(Number(n) * 10) / 10 }
function fmt(n) { return round1(n).toFixed(1) }

function suggestShot(size, index, total) {
  if (size) return size
  if (total === 1) return '中景'
  if (index === 0) return '全景'
  if (index === total - 1) return '近景'
  return '中景'
}

function suggestMove(index, total) {
  if (total === 1) return '固定镜头'
  if (index === 0) return '推近'
  if (index === total - 1) return '固定镜头'
  return '跟拍'
}

function pickShotDescription(clause) {
  return String(clause || '').replace(/[。；;]+$/, '').trim()
}

/** 把全局信息（主体/场景/风格/声音/约束）编成可合并进单镜头 brief 的片段。 */
function globalFragments(globalParsed, input, audioRequired) {
  const subject = globalParsed.entities[0] ? globalParsed.entities[0].text : ''
  const env = globalParsed.environment.join('，')
  const styles = [...new Set(globalParsed.style.styles || [])]
  const lights = [...new Set(globalParsed.style.lighting || [])]
  const must = globalParsed.constraints.must.map((item) => item.text)
  const forbid = globalParsed.constraints.forbid.map((item) => item.text)
  const audio = globalParsed.audio || {}
  const audioBits = []
  if (audioRequired || audio.has) {
    if (audio.silent) audioBits.push('静音，无对白')
    else {
      if ((audio.dialogue || []).length) audioBits.push(`对白：${audio.dialogue.join('；')}`)
      if ((audio.sfx || []).length) audioBits.push(`音效：${audio.sfx.join('；')}`)
      if ((audio.ambient || []).length) audioBits.push(`环境声：${audio.ambient.join('；')}`)
      if (audioRequired && !(audio.dialogue || []).length && !(audio.sfx || []).length && !(audio.ambient || []).length) audioBits.push('环境声：与场景相符的自然环境声')
    }
  }
  return { subject, env, styles, lights, must, forbid, audioBits, audio }
}

/**
 * 规划分镜。
 * @param {object} input { brief, shots?:Array<string|{text,duration,shot,camera,audio,description}>, shot_count, duration, ratio, style, lighting, references, audio, language, must_keep, negative, platform }
 */
export function planStoryboard(input = {}) {
  const globalParsed = parseBrief(input.brief !== undefined ? input.brief : input, { duration: input.duration, ratio: input.ratio, references: input.references })
  const mode = normalizeMode(input.mode || 't2v')
  const language = input.language === 'en' ? 'en' : 'zh'
  const warnings = []
  const totalDuration = Number.isFinite(Number(input.duration)) && Number(input.duration) > 0 ? Number(input.duration) : (globalParsed.duration || 0)
  const ratio = input.ratio || globalParsed.ratio || null
  const audioRequired = input.audio === true

  // 镜头来源
  let rawShots = Array.isArray(input.shots) && input.shots.length ? input.shots.map((shot) => (typeof shot === 'string' ? { text: shot } : { ...shot })) : null
  if (!rawShots) {
    const actions = (globalParsed.actions || []).filter((a) => a.text)
    if (actions.length >= 2) {
      rawShots = actions.map((action) => ({ text: action.text, start: action.time ? action.time.start : undefined, end: action.time ? action.time.end : undefined, fromAction: true }))
    } else {
      const clauses = String(input.brief || '').split(/[。；;！!？?\n]+/).map((s) => s.trim()).filter(Boolean)
      const count = Math.max(1, Math.min(Number(input.shot_count) || 3, 12))
      if (clauses.length >= 2) {
        const per = Math.ceil(clauses.length / count)
        rawShots = []
        for (let i = 0; i < clauses.length; i += per) rawShots.push({ text: clauses.slice(i, i + per).join('，') })
        if (rawShots.length > count && rawShots.length > 1) {
          const head = rawShots.slice(0, count - 1)
          head.push({ text: rawShots.slice(count - 1).map((shot) => shot.text).join('，') })
          rawShots = head
        }
      } else {
        const count2 = Math.max(1, Math.min(Number(input.shot_count) || 3, 12))
        const text = String(input.brief || '').trim()
        rawShots = Array.from({ length: count2 }, (_, i) => ({ text: i === 0 ? `${text}（开篇镜头）` : (i === count2 - 1 ? `${text}（收束镜头）` : `${text}（过渡镜头）`) }))
        warnings.push('需求只分析出一条动作/一句话，已按 shot_count 拆成多个镜头占位；建议为每个镜头补充具体动作/机位。')
      }
    }
  }
  const shotCount = rawShots.length

  // 时间分配
  const total = totalDuration > 0 ? totalDuration : shotCount * 4
  let cursor = 0
  const shots = rawShots.map((shot, i) => {
    let start = shot.start !== undefined && Number.isFinite(Number(shot.start)) ? Number(shot.start) : null
    let end = shot.end !== undefined && Number.isFinite(Number(shot.end)) ? Number(shot.end) : null
    let duration = shot.duration !== undefined && Number.isFinite(Number(shot.duration)) ? Number(shot.duration) : null
    if (start === null) start = cursor
    if (duration === null) duration = end !== null ? Math.max(0.5, end - start) : null
    if (duration === null) duration = null
    return { shot, i, start, end, duration }
  })
  // 未指定时长的镜头：把 (total - 已指定时长) 均分
  const explicit = shots.filter((s) => s.duration !== null)
  const rest = Math.max(0.5 * (shotCount - explicit.length), total - explicit.reduce((sum, s) => sum + s.duration, 0))
  const autoDur = rest / Math.max(1, shotCount - explicit.length)
  cursor = 0
  for (const item of shots) {
    if (item.start === null || item.start < cursor) item.start = cursor
    if (item.duration === null) item.duration = autoDur
    if (item.end === null || item.end <= item.start) item.end = item.start + item.duration
    item.duration = item.end - item.start
    cursor = item.end
  }
  const actualTotal = cursor || total
  if (totalDuration > 0 && Math.abs(actualTotal - totalDuration) > 0.2) {
    warnings.push(`分镜时长合计 ${fmt(actualTotal)}s 与总时长 ${fmt(totalDuration)}s 不一致；可调整 shots 的 duration 或总 duration。`)
  }

  const g = globalFragments(globalParsed, input, audioRequired)
  const styleArg = [...new Set([...g.styles, ...(Array.isArray(input.style) ? input.style : (input.style ? [input.style] : []))])]
  const lightArg = [...new Set([...g.lights, ...(Array.isArray(input.lighting) ? input.lighting : (input.lighting ? [input.lighting] : []))])]
  const cameraDefaults = input.camera || {}

  const outShots = shots.map((item, i) => {
    const shot = item.shot || {}
    const shotText = pickShotDescription(shot.text || shot.description || shot.action || '')
    const shotParsed = parseBrief(shotText, { duration: item.duration })
    const size = shot.shot || (shot.camera && shot.camera.shot) || shotParsed.camera.shot || suggestShot(null, i, shotCount)
    const move = (shot.camera && shot.camera.move) || shotParsed.camera.move || suggestMove(i, shotCount)
    const angle = (shot.camera && shot.camera.angle) || shotParsed.camera.angle || cameraDefaults.angle || '平视'
    // 该镜头是否自带声音；否则用全局声音
    const shotAudioText = shot.audio ? String(shot.audio) : (g.audioBits.length ? g.audioBits.join('；') : '')
    const parts = []
    if (g.subject && !shotText.includes(g.subject)) parts.push(g.subject)
    if (g.env && !shotText.includes(g.env)) parts.push(`场景：${g.env}`)
    parts.push(shotText)
    parts.push(`景别：${size}`, `机位：${angle}`, `运镜：${move}`)
    if (styleArg.length) parts.push(`风格：${styleArg.join('、')}`)
    if (lightArg.length) parts.push(`光线：${lightArg.join('、')}`)
    if (shotAudioText) parts.push(shotAudioText)
    const continuity = []
    if (i > 0) continuity.push('与上一镜头结尾状态保持连续（同一主体、同一场景、光线与色调一致）')
    else continuity.push('开场建立主体与场景')
    if (i < shotCount - 1) continuity.push('结尾为主体与下一镜头的动作留出衔接')
    else continuity.push('收束镜头，画面稳定停留')
    // 连续性通过结构化参数传给 compose，避免被当动作/镜头解析
    const shotMode = (i === 0 && (input.mode === 'i2v' || input.first_frame)) ? 'i2v' : (input.mode || 't2v')
    const composed = composeVideoPrompt({
      brief: parts.join('，'),
      mode: shotMode === 'i2v' && i > 0 ? 't2v' : shotMode,
      duration: item.duration,
      ratio,
      references: shot.references || input.references,
      keyframes: shot.keyframes || [],
      audio: audioRequired || shotAudioText.length > 0 || g.audio.has,
      style: styleArg.length ? styleArg.join('，') : undefined,
      lighting: lightArg.length ? lightArg.join('，') : undefined,
      camera: { shot: size, move, angle },
      continuity,
      must_keep: [...g.must, ...(Array.isArray(input.must_keep) ? input.must_keep : [])],
      negative: [...g.forbid, ...(Array.isArray(input.negative) ? input.negative : [])],
      language,
      platform: input.platform,
      variant: input.variant
    })
    const warnings2 = [...composed.warnings]
    if (i === 0) warnings2.push('镜头1 作为开场；若使用图生视频可把首帧图传给 i2v 模式复用该提示词。')
    return {
      index: i + 1,
      start: round1(item.start),
      end: round1(item.end),
      duration: round1(item.duration),
      shotSize: size,
      cameraMove: move,
      cameraAngle: angle,
      description: shotText,
      audio: shotAudioText || '（无特别声音描述）',
      keyframe: { frame: `镜${i + 1}首帧`, time: round1(item.start), note: `建议在 ${fmt(item.start)}s 处截取/生成关键帧作为该镜头的首帧（i2v 或 关键帧引导）` },
      mode: composed.mode,
      prompt: composed.prompt,
      negative_prompt: composed.negative_prompt,
      sections: composed.sections,
      constraints: composed.constraints,
      checks: composed.checks,
      scores: composed.scores,
      warnings: [...new Set(warnings2)],
      placeholders: composed.timeline.filter((beat) => beat.placeholder).length
    }
  })

  // 整体评估
  const metricsAvg = {}
  for (const key of Object.keys(outShots[0] ? outShots[0].scores.metrics : {})) {
    const values = outShots.map((shot) => shot.scores.metrics[key] && shot.scores.metrics[key].score).filter((v) => typeof v === 'number')
    metricsAvg[key] = values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : 0
  }
  const overall = outShots.length ? Math.round(outShots.reduce((sum, shot) => sum + shot.scores.overall, 0) / outShots.length) : 0
  const subject = globalParsed.entities[0] ? globalParsed.entities[0].text : ''
  const title = `${subject || '未命名'} · 分镜（${shotCount} 镜 / ${fmt(actualTotal)}s）`
  const lines = [
    `分镜方案：${title}${ratio ? ` · ${ratio}` : ''}`,
    `风格：${styleArg.length ? styleArg.join('、') : '默认写实电影感'}；平均评分：${overall}/100`,
    ''
  ]
  outShots.forEach((shot) => {
    lines.push(`【镜头 ${shot.index}】${fmt(shot.start)}–${fmt(shot.end)}s（${shot.duration}s）｜${shot.shotSize} / ${shot.cameraAngle} / ${shot.cameraMove}`)
    lines.push(`内容：${shot.description}`)
    lines.push(`关键帧：${shot.keyframe.frame} @ ${fmt(shot.keyframe.time)}s`)
    lines.push(`评分：${shot.scores.overall}/100${shot.warnings.length ? `；提醒：${shot.warnings.slice(0, 2).join('；')}` : ''}`)
    lines.push('提示词：')
    lines.push(shot.prompt)
    lines.push('')
  })
  lines.push('使用建议：')
  lines.push('- 镜头之间用首帧/尾帧衔接：上一镜头的最后一帧可作为下一镜头的首帧（i2v），或统一用参考生视频保持角色一致。')
  lines.push('- 出片后按各镜头的 checks 逐条核对动作、镜头、连续性；未通过的约束 id 用 repair / 重写该镜头提示词。')
  if (warnings.length) lines.push(`提醒：${warnings.join('；')}`)

  return {
    title, totalDuration: round1(actualTotal), shotCount, ratio,
    style: styleArg, characters: globalParsed.entities.map((entity) => entity.text),
    shots: outShots,
    overallScores: { overall, metrics: metricsAvg },
    warnings: [...new Set(warnings)],
    notes: [
      `镜头按 ${input.shots ? '传入的 shots' : 'brief 的动作/句子'} 生成；每个镜头的时间轴是该镜头内的相对时间。`,
      '分镜提示词包含全局主体/场景/风格/约束；若主体在镜头间变化，请在单个镜头 text 中明确写出新主体。'
    ],
    text: lines.join('\n')
  }
}

export { evaluatePrompt }
