/**
 * 方言渲染：把结构化提示词（composeVideoPrompt 的结果）渲染成不同视频模型的协议文本。
 *
 * 方言：
 *  - natural   ：插件自有的中文结构化提示词（默认，模型无关）。
 *  - reference ：MiniMax H3 全能参考骨架（subject_definitions / detailed_description / overall_soundscape / non_diegetic_music）。
 *  - frames    ：MiniMax H3 首尾帧/base 骨架（首行对齐指令 + integrated_multimodal_description + 声景两行）。
 *
 * 规范来自 dream-studio-h3 skill 的 06_视频提示词.md / 09_协议分层与白描.md：
 *  - 时间码三位小数（At 00:04.800）；硬切至 / 同轴续接由渲染器按镜头序号生成。
 *  - frames 风格句写在 [Shot 1] 之后；reference 风格句在 [Shot 1] 之前单独一行。
 *  - 台词统一 {角色}用{音色}，{delivery}说：<d>[中文] …</d>。
 *  - N/A 占位不省略。
 */

export const DIALECTS = ['natural', 'frames', 'reference']

export const DIALECT_LABELS = {
  natural: '自然语言（中文结构化，模型无关）',
  reference: 'reference（MiniMax H3 全能参考：subject_definitions + detailed_description）',
  frames: 'frames（MiniMax H3 首尾帧/base：对齐指令 + integrated_multimodal_description）'
}

export function normalizeDialect(dialect) {
  const raw = String(dialect || 'auto').trim().toLowerCase()
  if (!raw || raw === 'auto') return 'natural'
  if (DIALECTS.includes(raw)) return raw
  if (raw === 'h3' || raw === 'minimax' || raw === 'reference-keyframe') return 'reference'
  if (raw === 'first-last' || raw === 'flf' || raw === 'i2va' || raw === 'fl2va') return 'frames'
  return 'natural'
}

/** 三位小数时间码：4.8 → "00:04.800" */
export function fmtTime3(sec) {
  const value = Math.max(0, Number(sec) || 0)
  const min = Math.floor(value / 60)
  const rest = value - min * 60
  const whole = Math.floor(rest)
  let ms = Math.round((rest - whole) * 1000)
  let secPart = whole
  if (ms >= 1000) { ms = 0; secPart += 1 }
  return `00:${String(secPart).padStart(2, '0')}.${String(ms).padStart(3, '0')}`
}

function clean(text) {
  return String(text || '').replace(/^[【\[].*?[】\]]\s*/, '').replace(/^[：:、，。\s]+/, '').replace(/\s+/g, ' ').trim()
}

function splitSentences(text) {
  return String(text || '').split(/[。；;\n]/).map((s) => s.trim()).filter(Boolean)
}

function styleSentence(composed, negative) {
  const styles = ((composed.style && composed.style.styles) || []).map((x) => String(x || '').trim()).filter(Boolean)
  const lights = ((composed.style && composed.style.lighting) || []).map((x) => String(x || '').trim()).filter(Boolean)
  const quality = String((composed.style && composed.style.quality) || '').trim()
  const parts = []
  if (styles.length) parts.push(`画风：${styles.join('、')}`)
  if (lights.length) parts.push(`光线：${lights.join('、')}`)
  if (quality) parts.push(quality)
  if (negative) parts.push(`负面：${String(negative).trim()}`)
  return parts.length ? `${parts.join('；')}。` : ''
}

/** 机位句：焦段 + 角度 + 景别 + 运动 + 原文。 */
function cameraSentence(composed) {
  const c = composed.camera || {}
  const parts = []
  if (c.lens) parts.push(String(c.lens))
  if (c.angle) parts.push(String(c.angle))
  if (c.shot) parts.push(String(c.shot))
  if (c.move) parts.push(String(c.move))
  const head = parts.join(' ').trim()
  const raw = (c.texts || []).map((x) => clean(x)).filter(Boolean)[0] || ''
  if (head && raw) return `${head}（${raw}）`
  return head || raw || '固定机位中景'
}

/** 主体 + 环境句：来自解析后的实体与环境。 */
function subjectSceneSentence(composed) {
  const p = composed.parsed || {}
  const ents = (p.entities || []).map((e) => clean(e.text)).filter(Boolean)
  const env = (p.environment || []).map((e) => clean(e)).filter(Boolean)
  const list = [...new Set([...ents, ...env])]
  return list.length ? `${list.join('，')}。` : ''
}

function dialogueLine(text, options = {}) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  if (/<d>/.test(raw)) return raw
  const speaker = options.speaker || ''
  const voice = options.voice || '自然音色'
  const delivery = options.delivery || '平静地'
  return `${speaker ? `${speaker}用` : '旁白用'}${voice}，${delivery}说：<d>[中文] ${raw}</d>`
}

/** 镜头行：每拍一行，第一拍无时间码，后续拍带 "At HH:MM.mmm, {衔接词}" */
function shotLines(composed, options = {}) {
  const beats = Array.isArray(composed.timeline) ? composed.timeline : []
  const actions = (composed.parsed && composed.parsed.actions) || []
  const lines = []
  for (let i = 0; i < beats.length; i += 1) {
    const beat = beats[i]
    const full = actions[i] && actions[i].full ? clean(actions[i].full) : ''
    const sentences = splitSentences(beat.text)
    const lead = full || clean(sentences[0] || `镜头 ${i + 1}`)
    const rest = sentences.slice(1).map(clean).filter(Boolean).join('，')
    // 每拍一句台词（从后往前分，保证对白尽量落在对应动作之后）
    const dialogue = (options.dialogues || [])[i] || ''
    let line
    if (i === 0) {
      line = `[Shot 1] ${options.includeCamera === false ? '' : `${cameraSentence(composed)}。`}${subjectSceneSentence(composed)}${lead}${rest ? `，${rest}` : ''}`
    } else {
      const transition = options.transitions && options.transitions[i] ? options.transitions[i] : '硬切至'
      const tl = `At ${fmtTime3(beat.start)}, ${transition}`
      line = `[Shot ${i + 1}] ${tl}${lead}${rest ? `，${rest}` : ''}`
    }
    if (dialogue) line += ` ${dialogue}`
    lines.push(line)
  }
  return lines
}

function distributeDialogues(composed, options = {}) {
  // 简单策略：把已提取的对白按顺序分别附加到最后几拍
  const list = (composed.audio && Array.isArray(composed.audio.dialogue)) ? composed.audio.dialogue.filter(Boolean) : []
  const beats = Array.isArray(composed.timeline) ? composed.timeline : []
  const result = new Array(beats.length).fill('')
  if (!list.length || !beats.length) return result
  const explicit = options.dialogueLines
  if (Array.isArray(explicit)) {
    explicit.forEach((item, i) => {
      const idx = Math.max(0, beats.length - explicit.length + i)
      result[idx] = dialogueLine(item, options.dialogue || {})
    })
    return result
  }
  list.forEach((text, i) => {
    const idx = Math.max(0, beats.length - list.length + i)
    result[idx] = dialogueLine(text, options.dialogue || {})
  })
  return result
}

function audioBlocks(composed, options = {}) {
  const ambient = options.ambient
    || ((composed.audio && composed.audio.ambient && composed.audio.ambient.length) ? composed.audio.ambient.join('；') : '')
    || ((composed.audio && composed.audio.sfx && composed.audio.sfx.length) ? composed.audio.sfx.join('；') : '')
    || 'N/A'
  const music = options.music || (composed.audio && composed.audio.silent ? 'N/A' : 'N/A')
  return { ambient: clean(ambient) || 'N/A', music: clean(music) || 'N/A' }
}

/** frames 方言：对齐指令 + integrated_multimodal_description（风格句在 [Shot 1] 之后）。 */
export function renderFramesPrompt(composed, options = {}) {
  const mode = composed.mode || options.mode || 't2v'
  const alignment = options.alignment || defaultAlignment(mode)
  const style = styleSentence(composed, options.negative)
  const shots = shotLines(composed, { ...options, dialogues: distributeDialogues(composed, options) })
  if (style && shots.length) shots[0] = `${shots[0]}。${style}`
  const { ambient, music } = audioBlocks(composed, options)
  const blocks = [alignment, '', 'integrated_multimodal_description:', ...shots, '', 'overall_soundscape:', ambient, '', 'non_diegetic_music:', music]
  return blocks.join('\n')
}

/** reference 方言：subject_definitions + detailed_description（风格句在 [Shot 1] 之前单独一行）。 */
export function renderReferencePrompt(composed, options = {}) {
  const style = styleSentence(composed, options.negative)
  const refs = Array.isArray(composed.references) ? composed.references : []
  const subjectLines = []
  refs.forEach((ref, i) => {
    const n = i + 1
    const desc = clean(ref.description || '主体')
    const isScene = i === refs.length - 1 && refs.length > 1
    if (isScene) {
      subjectLines.push(`<Subject ${n}> 为 <Picture ${n}> 中的场景（${desc.replace(/^场景[：:]?/, '')}），保留其关键结构与布局。`)
    } else {
      subjectLines.push(`<Subject ${n}> 为 <Picture ${n}> 中的${desc.slice(0, 40)}，保留其关键外观特征。`)
    }
  })
  if (!subjectLines.length) subjectLines.push('<Subject 1> 为 <Picture 1> 中的主体，保留其关键外观特征。')
  const shots = shotLines(composed, { ...options, dialogues: distributeDialogues(composed, options) })
  const { ambient, music } = audioBlocks(composed, options)
  const blocks = ['subject_definitions:', ...subjectLines, '', 'detailed_description:']
  if (style) blocks.push(style)
  blocks.push(...shots, '', 'overall_soundscape:', ambient, '', 'non_diegetic_music:', music)
  return blocks.join('\n')
}

/** 第一行对齐指令（T2VA / I2VA / FL2VA / L2VA）。 */
export function defaultAlignment(mode) {
  const m = String(mode || 't2v')
  if (m === 'i2v') {
    return 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.'
  }
  if (m === 'flf2v') {
    return 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced; at the end of the target video, <Picture 2> (from [Shot N]) is fully referenced.'
  }
  if (m === 'continuation') {
    return 'For the target video, the continuation follows the last frame of the previous video at 0.00 seconds.'
  }
  if (m === 'ref2v') {
    return 'For the target video, at 0.00 seconds into the target video, the referenced subjects and scene are fully referenced.'
  }
  return 'For the target video, at 0.00 seconds into the target video, the provided text prompt is fully referenced.'
}

/** 按方言渲染；natural 直接返回 composed.prompt，其余方言返回协议文本。 */
export function renderDialect(composed, dialect, options = {}) {
  const d = normalizeDialect(dialect)
  if (d === 'frames') return renderFramesPrompt(composed, options)
  if (d === 'reference') return renderReferencePrompt(composed, options)
  return String(composed.prompt || '')
}

/** 方言选择建议：按模式与参考图给默认值（用于 generate_video 自动选方言）。 */
export function recommendDialect({ mode, references, firstFrame, lastFrame } = {}) {
  const m = String(mode || '')
  if (m === 'ref2v' || (Array.isArray(references) && references.length >= 2)) return 'reference'
  if (m === 'flf2v' || firstFrame || lastFrame) return 'frames'
  return 'natural'
}

/** 方言的静态检查：块名是否齐全、编号是否对得上、时间码格式是否正确。 */
export function validateDialect(text, dialect) {
  const d = normalizeDialect(dialect)
  const errors = []
  const warnings = []
  const value = String(text || '')
  if (d === 'natural') return { ok: true, errors, warnings }
  if (d === 'frames') {
    if (!/^For the target video/m.test(value)) errors.push('frames 方言缺少首行对齐指令')
    if (!/integrated_multimodal_description:/.test(value)) errors.push('frames 方言缺少 integrated_multimodal_description: 块')
    if (/detailed_description:/.test(value) || /subject_definitions:/.test(value)) errors.push('frames 方言不应出现 reference 家族的块名')
    if (!/overall_soundscape:/.test(value)) warnings.push('缺少 overall_soundscape:（可写 N/A）')
    if (!/non_diegetic_music:/.test(value)) warnings.push('缺少 non_diegetic_music:（可写 N/A）')
  } else if (d === 'reference') {
    if (!/^subject_definitions:/m.test(value)) errors.push('reference 方言缺少 subject_definitions: 块')
    if (!/detailed_description:/.test(value)) errors.push('reference 方言缺少 detailed_description: 块')
    if (/integrated_multimodal_description:/.test(value)) errors.push('reference 方言不应出现 frames 家族的块名')
    if (/For the target video/.test(value.split('\n')[0] || '')) errors.push('reference 方言首行不应是对齐指令')
  }
  const shots = [...value.matchAll(/\[Shot (\d+)\]/g)].map((m) => m[1])
  if (shots.length) {
    if (shots[0] !== '1') warnings.push('第一个镜头编号不是 [Shot 1]')
    const times = [...value.matchAll(/At (\d{2}:\d{2}\.\d{3})/g)].map((m) => m[1])
    const timeCount = (value.match(/At \d{2}:\d{2}\.\d{3}/g) || []).length
    const badTimes = [...value.matchAll(/At \d{2}:\d{2}\.\d{1,2}(?!\d)/g)].length
    if (badTimes) errors.push('时间码不是三位小数')
    if (shots.length > 1 && timeCount < shots.length - 1) warnings.push('部分镜头缺少 At 时间码')
  }
  return { ok: errors.length === 0, errors, warnings }
}
