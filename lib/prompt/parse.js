/**
 * 需求解析：把自然语言 brief（或结构化对象）拆成主体 / 动作 / 环境 / 镜头 / 风格 / 声音 / 约束 / 参考映射 / 时间轴。
 * 纯规则实现，不做语义理解；无法确定的内容保留在 unclear 里交给 Agent/LLM 或让用户补充。
 */

import {
  SHOTS, ANGLES, MOVES, STYLES, LIGHTING, QUALITY_WORDS, ATTRIBUTE_WORDS, ACTION_VERBS,
  ENGLISH_VERBS, AUDIO_WORDS, AMBIENT_WORDS, SFX_WORDS, DIALOGUE_WORDS, CONTINUITY_WORDS,
  TIME_MARKERS, FORBID_WORDS, MUST_WORDS, CN_NUM
} from './lexicon.js'

const CN_DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }

export function chineseNumber(text) {
  const raw = String(text || '').trim()
  if (/^\d+(\.\d+)?$/.test(raw)) return Number(raw)
  if (raw === '十') return 10
  if (raw.startsWith('十')) return 10 + (CN_DIGITS[raw[1]] || 0)
  if (raw.endsWith('十')) return (CN_DIGITS[raw[0]] || 0) * 10
  if (raw.includes('十')) {
    const [a, b] = raw.split('十')
    return (CN_DIGITS[a] || 0) * 10 + (CN_DIGITS[b] || 0)
  }
  return CN_DIGITS[raw] || null
}

function matchKeywords(text, list) {
  const found = []
  for (const word of list) if (text.includes(word)) found.push(word)
  return found
}

function matchEnglishWords(text, list) {
  const found = []
  const lower = ` ${text.toLowerCase()} `
  for (const word of list) {
    if (lower.includes(` ${word.toLowerCase()} `)) found.push(word)
  }
  return found
}

/** 拆句：按标点与连接词拆成短句，保留连接标记在句首。 */
export function splitClauses(brief) {
  const text = String(brief || '').replace(/\r\n/g, '\n').trim()
  if (!text) return []
  const markerPattern = new RegExp(`(?=(?:${TIME_MARKERS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))`)
  const rough = text.split(/[。；;！!？?\n]+/).flatMap((part) => part.split(/[，,]/)).map((part) => part.trim()).filter(Boolean)
  const out = []
  for (const part of rough) {
    const pieces = part.split(markerPattern).map((piece) => piece.trim()).filter(Boolean)
    for (const piece of pieces) out.push(piece)
  }
  return out
}

function guessLanguage(text) {
  const zh = (String(text).match(/[\u4e00-\u9fff]/g) || []).length
  const en = (String(text).match(/[a-zA-Z]/g) || []).length
  if (zh && en > zh) return 'mixed'
  if (zh) return 'zh'
  return 'en'
}

const REF_PATTERNS = [
  /<Picture\s*(\d+)>/gi,
  /(?:参考图|图片|图|picture|image|ref)\s*([0-9]+|[A-Za-z]|[一二三四五六七八九十])/gi,
  /第\s*([0-9]+|[一二三四五六七八九十])\s*张(?:图|照片|图片)?/gi,
  /@(?:图|图片)?\s*([0-9]+)/g
]

function refToIndex(token) {
  const num = chineseNumber(token)
  if (num) return num
  const upper = String(token).toUpperCase()
  if (/^[A-Z]$/.test(upper)) return upper.charCodeAt(0) - 64
  return null
}

export function extractReferenceTokens(text) {
  const found = []
  for (const pattern of REF_PATTERNS) {
    pattern.lastIndex = 0
    let m
    while ((m = pattern.exec(text))) {
      const index = refToIndex(m[1])
      if (index && index >= 1 && index <= 20) found.push({ token: m[0], index })
    }
  }
  // 去重保留首次出现
  const seen = new Set()
  return found.filter((item) => {
    const key = `${item.index}:${item.token.toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function parseTimeSpec(clause) {
  const range = clause.match(/^\s*(?:从)?\s*(\d+(?:\.\d+)?)\s*(?:秒|s)?\s*[-~～—–到至]\s*(\d+(?:\.\d+)?)\s*(?:秒|s)?\s*(?:[：:，,]?\s*)?/)
  if (range) return { start: Number(range[1]), end: Number(range[2]), matched: range[0].length }
  const at = clause.match(/^\s*(?:在)?\s*(?:第)?\s*(\d+(?:\.\d+)?)\s*(?:秒|s)\s*(?:时|处|左右)?\s*[：:，,]?\s*/)
  if (at) return { start: Number(at[1]), end: null, matched: at[0].length }
  return null
}

function extractDuration(text) {
  let m = text.match(/(\d+(?:\.\d+)?)\s*(?:秒|s\b|sec(?:ond)?s?\b)/i)
  if (m) return Number(m[1])
  m = text.match(/([一二两三四五六七八九十]+)\s*秒/)
  if (m) return chineseNumber(m[1])
  m = text.match(/时长\s*(\d+(?:\.\d+)?)/)
  if (m) return Number(m[1])
  return null
}

function extractRatio(text) {
  const m = text.match(/(\d{1,2}:\d{1,2})/)
  if (m) return m[1]
  if (/竖屏|竖版|vertical|portrait/i.test(text)) return '9:16'
  if (/横屏|横版|landscape/i.test(text)) return '16:9'
  if (/方形|正方|square/i.test(text)) return '1:1'
  if (/宽银幕|宽屏|cinemascope/i.test(text)) return '21:9'
  return null
}

function extractDurationFromText(text) {
  const d = extractDuration(text)
  return Number.isFinite(d) ? d : null
}

function isAudioClause(clause) {
  return AUDIO_WORDS.some((word) => clause.includes(word)) || /^【?(?:声音|音频|音效|对白|旁白)/.test(clause) || /\b(?:sound|audio|sfx|dialogue|music|silence|silent|voiceover)\b/i.test(clause)
}

function cleanConstraint(text, type) {
  const words = type === 'forbid' ? FORBID_WORDS : MUST_WORDS
  let out = text
  for (const word of words) {
    if (out.startsWith(word)) { out = out.slice(word.length).replace(/^[：:，,\s]+/, ''); break }
    if (out.includes(word)) {
      // 保留整句，只在前面去掉标记词
      out = out.replace(word, '').replace(/^[：:，,\s]+/, '')
      break
    }
  }
  return out.trim() || text
}

/**
 * @param {string|object} brief
 * @param {object} [options] { duration, ratio, references }
 */
export function parseBrief(brief, options = {}) {
  const raw = typeof brief === 'string' ? brief : String(brief && (brief.brief || brief.prompt || brief.text) || '')
  const structured = typeof brief === 'object' && brief !== null ? brief : {}
  const clauses = splitClauses(raw)
  const parsed = {
    raw,
    language: guessLanguage(raw),
    clauses: [],
    entities: [],
    attributes: [],
    actions: [],
    environment: [],
    camera: { shot: null, angle: null, move: null, lens: null, texts: [] },
    style: { styles: [], lighting: [], quality: [], texts: [] },
    audio: { dialogue: [], sfx: [], ambient: [], silent: false, has: false, texts: [] },
    continuity: [],
    references: [],
    constraints: { must: [], forbid: [] },
    negative: [],
    duration: extractDurationFromText(raw),
    ratio: extractRatio(raw),
    unclear: []
  }
  if (options.duration !== undefined && options.duration !== null && Number.isFinite(Number(options.duration))) parsed.duration = Number(options.duration)
  if (options.ratio) parsed.ratio = String(options.ratio)
  if (structured.duration !== undefined && parsed.duration === null && Number.isFinite(Number(structured.duration))) parsed.duration = Number(structured.duration)
  if (structured.ratio) parsed.ratio = String(structured.ratio)

  const styleSource = Array.isArray(structured.style) ? structured.style.join('，') : String(structured.style || '')
  const extraText = [structured.style, structured.lighting, structured.subject, structured.action, structured.environment, structured.camera, structured.audio].filter((item) => typeof item === 'string').join('。')
  const fullText = [raw, styleSource, extraText].filter(Boolean).join('。')

  // 参考图提取（全文）
  const refTokens = extractReferenceTokens(raw)
  for (const item of refTokens) {
    if (!parsed.references.some((ref) => ref.index === item.index)) {
      parsed.references.push({ index: item.index, token: item.token, description: '', clause: '' })
    }
  }
  const givenRefs = Array.isArray(options.references) ? options.references : (Array.isArray(structured.references) ? structured.references : [])
  for (let i = 0; i < givenRefs.length; i += 1) {
    if (!parsed.references.some((ref) => ref.index === i + 1)) {
      const desc = typeof givenRefs[i] === 'string' ? '' : String(givenRefs[i] && (givenRefs[i].description || givenRefs[i].label || givenRefs[i].note) || '')
      parsed.references.push({ index: i + 1, token: `<Picture ${i + 1}>`, description: desc, clause: '' })
    }
  }
  parsed.references.sort((a, b) => a.index - b.index)

  // 样式/光影/质量
  parsed.style.styles = [...new Set([...matchKeywords(fullText, STYLES), ...(Array.isArray(structured.style) ? structured.style : (structured.style ? [String(structured.style)] : []))])].filter(Boolean)
  parsed.style.lighting = [...new Set([...matchKeywords(fullText, LIGHTING), ...(Array.isArray(structured.lighting) ? structured.lighting : (structured.lighting ? [String(structured.lighting)] : []))])].filter(Boolean)
  parsed.style.quality = matchKeywords(fullText, QUALITY_WORDS)
  parsed.attributes = matchKeywords(fullText, ATTRIBUTE_WORDS)

  // 逐句分类
  clauses.forEach((clauseText, index) => {
    let text = clauseText
    let marker = null
    for (const word of TIME_MARKERS) {
      if (text.startsWith(word) && text.length > word.length) { marker = word; text = text.slice(word.length).replace(/^[：:，,\s]+/, ''); break }
    }
    const clause = {
      index,
      raw: clauseText,
      text,
      marker,
      kind: 'action',
      time: null,
      refs: extractReferenceTokens(text).map((item) => item.index),
      verbs: []
    }
    const forbid = FORBID_WORDS.find((word) => text.includes(word))
    const must = MUST_WORDS.find((word) => text.includes(word))
    const timeSpec = parseTimeSpec(text)
    if (timeSpec) {
      clause.time = { start: timeSpec.start, end: timeSpec.end }
      text = text.slice(timeSpec.matched).trim() || text
      clause.text = text
    }
    clause.marker = marker || (timeSpec ? 'time' : null)

    if (forbid) {
      clause.kind = 'forbid'
      const item = cleanConstraint(text, 'forbid')
      if (item) { parsed.constraints.forbid.push({ text: item, raw: clauseText }); if (!parsed.negative.includes(item)) parsed.negative.push(item) }
    } else if (must) {
      clause.kind = 'must'
      const item = cleanConstraint(text, 'must')
      if (item) parsed.constraints.must.push({ text: item, raw: clauseText })
      if (CONTINUITY_WORDS.some((word) => text.includes(word))) parsed.continuity.push(text)
    } else if (isAudioClause(text) && !/^【?画面/.test(text)) {
      clause.kind = 'audio'
      classifyAudio(text, parsed)
    } else if (/^总?时长\s*\d|^\d+(?:\.\d+)?\s*(?:秒|s)|^\d{1,2}:\d{1,2}$|^(?:竖屏|横屏|竖版|横版|方形|宽银幕)$/.test(text)) {
      clause.kind = 'meta'
    } else if (CONTINUITY_WORDS.some((word) => text.includes(word)) || /与上一镜头|为下一镜头|结尾为|状态保持|外观、服装保持/.test(text)) {
      // 连续性/衔接描述不进入动作时间轴
      parsed.continuity.push(text)
      clause.kind = 'continuity'
    } else {
      const verb = matchKeywords(text, ACTION_VERBS).concat(matchEnglishWords(text, ENGLISH_VERBS))
      const styleHits = matchKeywords(text, STYLES)
      const lightHits = matchKeywords(text, LIGHTING)
      const shotHits = matchKeywords(text, SHOTS)
      const angleHits = matchKeywords(text, ANGLES)
      const moveHits = matchKeywords(text, MOVES)
      const hasRef = clause.refs.length > 0
      const isStyle = styleHits.length > 0 || lightHits.length > 0
      const cameraWord = /镜头|机位|运镜|视角|景别|特写|焦段|景深|远景|全景|中景|近景|航拍|鸟瞰/.test(text)
      const continuityLike = CONTINUITY_WORDS.some((word) => text.includes(word)) || /与上一镜头|为下一镜头|结尾为|状态保持|外观、服装保持/.test(text)
      // 镜头句优先：如"镜头缓慢推近" / "中景，低角度，跟拍"；连续性描述不算镜头句
      const isCameraClause = !hasRef && !continuityLike && (shotHits.length > 0 || angleHits.length > 0 || moveHits.length > 0 || cameraWord) && (cameraWord || (styleHits.length === 0 && lightHits.length === 0))
      if (hasRef) {
        for (const item of parsed.references) {
          if (clause.refs.includes(item.index)) {
            const stripped = text.replace(new RegExp(item.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '').replace(/^[（(]?[的]?/, '').replace(/[）)]?$/, '').trim()
            if (!item.description) item.description = stripped.replace(/^[，,。\s]+|[，,。\s]+$/g, '')
            if (!item.clause) item.clause = clauseText
          }
        }
      }
      if (shotHits.length) parsed.camera.shot = parsed.camera.shot || shotHits[0]
      if (angleHits.length) parsed.camera.angle = parsed.camera.angle || angleHits[0]
      if (moveHits.length) parsed.camera.move = parsed.camera.move || moveHits[0]
      if (/焦段|景深|广角|长焦|微距|浅景深|f\/\d/i.test(text)) parsed.camera.lens = parsed.camera.lens || text.match(/[^，。；]*?(?:焦段|景深|广角|长焦|微距|浅景深|f\/\d)[^，。；]*/i)?.[0]?.trim() || null
      if (isCameraClause) {
        parsed.camera.texts.push(text)
        clause.kind = 'camera'
      } else if (verb.length) {
        // 动作句里拆出主体/环境：例如"一个红衣少女在雨夜的霓虹街头回头微笑"
        let subjectText = null
        let envText = null
        let actionText = text
        const loc = text.match(/^(.*?)(?:在|于)(.+)$/)
        if (loc && loc[1] && !/^(镜头|画面|远处|近处|背景|前景)/.test(loc[1])) {
          const pre = loc[1].replace(/^[，,。\s]+|[，,。\s]+$/g, '')
          const rest = loc[2]
          const preIsVerbOrPronoun = pre.length <= 3 && (ACTION_VERBS.includes(pre) || /^(?:她|他|它|我|你|我们|他们)$/.test(pre) || findFirstVerbIndex(pre) === 0)
          if (!preIsVerbOrPronoun) {
            subjectText = pre
            const verbPos = findFirstVerbIndex(rest)
            if (verbPos > 0) {
              envText = rest.slice(0, verbPos).replace(/[，,。\s]+$/, '')
              actionText = rest.slice(verbPos)
            } else {
              actionText = rest
            }
          } else {
            // "坐在月球表面" / "她在月球上奔跑"：前半是动词或代词，后半整体作为环境/动作
            const verbPos = findFirstVerbIndex(rest)
            if (verbPos > 0) {
              envText = rest.slice(0, verbPos).replace(/[，,。\s]+$/, '')
              actionText = pre + rest.slice(verbPos)
            } else {
              envText = rest
              actionText = text
            }
          }
        }
        // 无"在/于"地点介词时，从首个动词前拆出主体（"穿红色连衣裙的少女回头微笑"）
        if (!subjectText && !envText) {
          const firstVerbPos = findFirstVerbIndex(text)
          if (firstVerbPos >= 2) {
            const pre = text.slice(0, firstVerbPos).replace(/^[，,。\s]+|[，,。\s]+$/g, '')
            const subjectLike = /的|猫|狗|鸟|龙|女孩|男孩|少女|少年|女人|男人|孩子|老人|机器人|角色|主体|人物|车|船|飞机|动物|人$/.test(pre)
            if (subjectLike && pre.length <= 16 && !parsed.entities.some((entity) => entity.text === pre)) {
              subjectText = pre
              actionText = text.slice(firstVerbPos)
              if (!parsed.entities.length) parsed.entities.push({ text: subjectText, refs: clause.refs.slice(), attributes: matchKeywords(subjectText, ATTRIBUTE_WORDS) })
            }
          }
        }
        if (subjectText && !parsed.entities.some((entity) => entity.text === subjectText)) {
          parsed.entities.push({ text: subjectText, refs: clause.refs.slice(), attributes: matchKeywords(subjectText, ATTRIBUTE_WORDS) })
        }
        envText = envText ? envText.replace(/^(?:场景|环境)[：:]\s*/, '') : ''
        if (envText && !parsed.environment.includes(envText)) parsed.environment.push(envText)
        clause.verbs = verb
        clause.kind = 'action'
        parsed.actions.push({ text: actionText, full: text, verbs: verb, marker: clause.marker, time: clause.time || null })
      } else if (isStyle) {
        parsed.style.texts.push(text)
        clause.kind = 'style'
      } else if (isCameraClause) {
        parsed.camera.texts.push(text)
        clause.kind = 'camera'
      } else if (CONTINUITY_WORDS.some((word) => text.includes(word))) {
        parsed.continuity.push(text)
        clause.kind = 'continuity'
      } else if (hasRef) {
        clause.kind = 'ref'
        const desc = parsed.references.find((item) => clause.refs.includes(item.index))
        if (desc && desc.description && !parsed.entities.some((entity) => entity.text === desc.description)) {
          parsed.entities.push({ text: desc.description, refs: clause.refs.slice(), attributes: matchKeywords(desc.description, ATTRIBUTE_WORDS) })
        }
      } else if (isStyle) {
        parsed.style.texts.push(text)
        clause.kind = 'style'
      } else {
        // 无法归类：没有动词的短句。首个此类短句视为主体，其余视为环境/场景描述
        const envLike = /^(?:背景|前景|环境|场景|远处|近处|周围|旁边|地面|天空|室内|室外)/.test(text) || /=/.test(text)
        if (!parsed.entities.length && !envLike) {
          parsed.entities.push({ text, refs: clause.refs.slice(), attributes: matchKeywords(text, ATTRIBUTE_WORDS) })
          clause.kind = 'subject'
        } else {
          const envText = text.replace(/^(?:场景|环境)[：:]\s*/, '')
          if (envText && !parsed.environment.some((item) => item === envText)) parsed.environment.push(envText)
          clause.kind = 'scene'
        }
      }
    }
    if (clause.time) {
      const sameAction = parsed.actions.find((action) => action.text === clause.text && !action.time)
      if (sameAction) sameAction.time = clause.time
    }
    parsed.clauses.push(clause)
  })

  // 主体/环境从结构化字段补充
  if (typeof structured.subject === 'string' && structured.subject.trim() && !parsed.entities.some((item) => item.text === structured.subject.trim())) {
    parsed.entities.unshift({ text: structured.subject.trim(), refs: extractReferenceTokens(structured.subject).map((item) => item.index), attributes: matchKeywords(structured.subject, ATTRIBUTE_WORDS) })
  }
  if (typeof structured.environment === 'string' && structured.environment.trim() && !parsed.environment.includes(structured.environment.trim())) parsed.environment.unshift(structured.environment.trim())
  if (typeof structured.action === 'string' && structured.action.trim()) {
    const text = structured.action.trim()
    if (!parsed.actions.some((action) => action.text === text)) parsed.actions.push({ text, verbs: matchKeywords(text, ACTION_VERBS), marker: null, time: null })
  }
  if (typeof structured.camera === 'string' && structured.camera.trim()) {
    parsed.camera.texts.push(structured.camera.trim())
    parsed.camera.shot = parsed.camera.shot || matchKeywords(structured.camera, SHOTS)[0] || null
    parsed.camera.move = parsed.camera.move || matchKeywords(structured.camera, MOVES)[0] || null
    parsed.camera.angle = parsed.camera.angle || matchKeywords(structured.camera, ANGLES)[0] || null
  }
  if (typeof structured.audio === 'string' && structured.audio.trim()) classifyAudio(structured.audio, parsed)
  if (structured.audio === false) parsed.audio.silent = true

  // 合并实体：参考条目无主体时用描述
  for (const ref of parsed.references) {
    if (ref.description && !parsed.entities.some((entity) => entity.text.includes(ref.description) || (ref.description && entity.refs.includes(ref.index)))) {
      parsed.entities.push({ text: ref.description, refs: [ref.index], attributes: matchKeywords(ref.description, ATTRIBUTE_WORDS) })
    }
  }
  // 去掉被禁止的内容出现在正向动作里的情况
  parsed.actions = parsed.actions.filter((action) => {
    const banned = parsed.constraints.forbid.some((item) => action.text.includes(item.text) || item.text.includes(action.text))
    return !banned
  })

  // 时间轴分配
  assignTimeline(parsed)

  // 主体/动作缺失标志
  parsed.flags = {
    hasSubject: parsed.entities.length > 0,
    hasAction: parsed.actions.length > 0,
    hasCamera: Boolean(parsed.camera.shot || parsed.camera.angle || parsed.camera.move),
    hasStyle: parsed.style.styles.length > 0 || parsed.style.lighting.length > 0 || parsed.style.texts.length > 0,
    hasAudio: parsed.audio.has,
    hasContinuity: parsed.continuity.length > 0,
    hasNegative: parsed.negative.length > 0,
    hasReference: parsed.references.length > 0
  }
  return parsed
}

function classifyAudio(text, parsed) {
  parsed.audio.has = true
  parsed.audio.texts.push(text)
  if (/静音|无声|没有声音|不配乐|不要声音|无对白/.test(text)) parsed.audio.silent = true
  const quotes = [...text.matchAll(/["“「『]([^"”」』]+)["”」』]/g)].map((m) => m[1].trim()).filter(Boolean)
  for (const quote of quotes) if (!parsed.audio.dialogue.includes(quote)) parsed.audio.dialogue.push(quote)
  if (DIALOGUE_WORDS.some((word) => text.includes(word)) && !quotes.length) parsed.audio.dialogue.push(text)
  if (SFX_WORDS.some((word) => text.includes(word))) parsed.audio.sfx.push(text)
  if (AMBIENT_WORDS.some((word) => text.includes(word)) || /环境声|背景音/.test(text)) parsed.audio.ambient.push(text)
}

function assignTimeline(parsed) {
  const actions = parsed.actions
  const explicitAll = actions.length > 0 && actions.every((action) => action.time && action.time.start !== null)
  const duration = parsed.duration || null
  if (!actions.length) return
  if (explicitAll) {
    for (const action of actions) {
      if (action.time.end === null || action.time.end === undefined) action.time.end = action.time.start + 1
    }
    return
  }
  // 给未定时间的动作分配：按顺序 + marker
  const total = duration || Math.max(actions.length, 3)
  const n = actions.length
  for (let i = 0; i < n; i += 1) {
    const action = actions[i]
    if (action.time && action.time.start !== null) {
      if (action.time.end === null || action.time.end === undefined) {
        const nextStart = actions.slice(i + 1).find((item) => item.time && item.time.start > action.time.start)
        action.time.end = nextStart ? nextStart.time.start : total
      }
      continue
    }
    let start
    let end
    if (action.marker === '同时') {
      const prev = actions.slice(0, i).reverse().find((item) => item.time)
      if (prev) { start = prev.time.start; end = prev.time.end } else { start = 0; end = total }
    } else if (action.marker === '最后' || action.marker === '最终' || action.marker === '结尾' || action.marker === '结束时') {
      start = Math.max(0, total - Math.max(total / (n + 1), 0.5)); end = total
    } else if (action.marker === '然后' || action.marker === '接着' || action.marker === '随后' || action.marker === '之后' || action.marker === '紧接着' || action.marker === '片刻后' || action.marker === '不久后') {
      start = i === 0 ? 0 : Math.min(total * 0.9, (total * i) / n); end = Math.min(total, start + total / n)
    } else if (i === 0) {
      start = 0; end = total / n
    } else {
      start = (total * i) / n; end = (total * (i + 1)) / n
    }
    action.time = { start: round1(start), end: round1(end) }
  }
  // 修复重叠/顺序
  let cursor = 0
  for (const action of actions) {
    if (action.time.start < cursor) action.time.start = cursor
    if (action.time.end <= action.time.start) action.time.end = action.time.start + 0.5
    cursor = action.time.end
  }
}

function findFirstVerbIndex(text) {
  let best = -1
  for (const word of ACTION_VERBS) {
    const idx = text.indexOf(word)
    if (idx > 0 && (best === -1 || idx < best)) best = idx
  }
  return best
}

function round1(value) {
  return Math.round(Number(value) * 10) / 10
}

export { extractDurationFromText }
