/**
 * 导演模式（director mode）：粗剧情 → 人物底案 → 故事/段格 → 关键帧 → 分镜视频提示词 → 出片 → 台账。
 *
 * 全部创作文本由调用方（Agent）写；本模块只做确定性的事：
 *  - 读写 project.json（项目 / 资产 / 集 / 段 / 镜头 / 台账 / 提示词版本）
 *  - 资产锁定门槛（characters / scenes / props 的 status='locked'）
 *  - 连贯性台账校验（九列：世界位置/朝向/机位焦内/动作相位/持物接触/残留物/特效阶段/光色温/备注）
 *  - 分镜视频提示词渲染（复用 lib/prompt 的 composeVideoPrompt / render.js）
 *  - 关键帧纯画面提示词（剥离运镜/时间码/台词等视频层语言）
 *  - 导出 dream-studio 风格的 series.json 适配文件
 */

import fs from 'node:fs'
import path from 'node:path'
import { renderDialect, validateDialect } from './prompt/render.js'

export const PROJECT_VERSION = 1
export const DEFAULT_PROJECT_REL = path.join('director', 'project.json')

export const LEDGER_COLUMNS = [
  ['worldPos', '世界位置锚点'],
  ['facing', '朝向'],
  ['cameraFocus', '机位与焦内'],
  ['actionPhase', '动作相位'],
  ['heldProps', '持物与接触'],
  ['residue', '残留物'],
  ['effectStage', '特效阶段'],
  ['lightTemp', '光源与色温'],
  ['notes', '备注']
]

const CAMERA_WORDS = /(推近|推远|拉开|拉远|摇镜|横移|纵移|跟拍|跟随|升降|环绕|俯冲|仰冲|硬切|同轴续接|越轴|\[Shot|At\s+\d{2}:\d{2})/
const VIDEO_ONLY_WORDS = /(\[Shot\s*\d+\]|At\s+\d{2}:\d{2}\.\d+|时间码|台词|口型|<d>|对白)/

export function projectPath(cwd, inputPath) {
  if (inputPath) return path.isAbsolute(inputPath) ? inputPath : path.resolve(cwd, inputPath)
  return path.resolve(cwd, DEFAULT_PROJECT_REL)
}

export function emptyProject({ title = '未命名项目', style = {}, ratio = '16:9', seconds = 8 } = {}) {
  return {
    version: PROJECT_VERSION,
    title,
    style: {
      tier: style.tier || '写实电影感',
      prompt: style.prompt || '',
      ratio: style.ratio || ratio,
      seconds: Number(style.seconds) || Number(seconds) || 8
    },
    characters: [],
    scenes: [],
    props: [],
    episodes: [],
    shots: [],
    ledger: [],
    prompts: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
}

export function readProject(file) {
  if (!fs.existsSync(file)) throw new Error(`项目不存在：${file}（先运行 director_project({action:"init", title:"…"})）`)
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!data || typeof data !== 'object') throw new Error('project.json 内容无效')
  data.characters = Array.isArray(data.characters) ? data.characters : []
  data.scenes = Array.isArray(data.scenes) ? data.scenes : []
  data.props = Array.isArray(data.props) ? data.props : []
  data.episodes = Array.isArray(data.episodes) ? data.episodes : []
  data.shots = Array.isArray(data.shots) ? data.shots : []
  data.ledger = Array.isArray(data.ledger) ? data.ledger : []
  data.prompts = Array.isArray(data.prompts) ? data.prompts : []
  data.style = data.style || {}
  return data
}

export function writeProject(file, data) {
  data.updatedAt = new Date().toISOString()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
  return data
}

function normId(prefix, raw, list) {
  const id = String(raw || '').trim()
  if (id) return id
  let n = list.length + 1
  let candidate = `${prefix}${String(n).padStart(2, '0')}`
  while (list.some((item) => item.id === candidate)) { n += 1; candidate = `${prefix}${String(n).padStart(2, '0')}` }
  return candidate
}

function strList(value) {
  if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean)
  if (value === undefined || value === null || value === '') return []
  return [String(value).trim()].filter(Boolean)
}

/* ───────────────────────── actions ───────────────────────── */

export function initProject(input, cwd) {
  const file = projectPath(cwd, input.path)
  const project = emptyProject({ title: input.title || '未命名项目', style: input.style || {}, ratio: input.ratio, seconds: input.seconds })
  writeProject(file, project)
  return {
    ok: true,
    file,
    text: [
      `已创建导演项目：${file}`,
      `标题：${project.title}；风格档：${project.style.tier}；比例：${project.style.ratio}；默认段长：${project.style.seconds}s`,
      '',
      '下一步（按顺序，每一步内容由你写，工具只做结构与校验）：',
      '1) upsert character/scene/prop 写入人物底案（欲望/缺陷/秘密/说话方式 + 外貌提示词 + voice）',
      '2) 用 compose_prompts / generate_image 出角色三视图/场景空镜，再用 lock_asset 锁定（未锁定资产不能进镜头）',
      '3) upsert episode / segment 写集卡与段表（功能/阻碍/转折/代价/钩子/变化）',
      '4) upsert shot 写分镜（景别/机位/站位锚点/动作/表情/持物/光/过渡/台词）',
      '5) upsert ledger 填连贯性台账，validate 检查位置/道具/轴线冲突',
      '6) render_keyframe 出纯画面关键帧提示词 → generate_image 出图',
      '7) render_shot 用分镜+台账生成视频提示词（natural/reference/frames 方言）→ generate_video 出片 → 记录 clip',
      '8) export_series 导出 dream-studio 风格 series.json'
    ].join('\n')
  }
}

export function statusProject(project, file) {
  const count = (list) => list.length
  const unlocked = (list, kind) => list.filter((item) => item.status !== 'locked').map((item) => `${kind}:${item.id}(${item.name || ''})`)
  const openShots = project.shots.filter((shot) => !shot.clip || !shot.clip.path)
  return {
    ok: true,
    file,
    counts: {
      characters: count(project.characters), scenes: count(project.scenes), props: count(project.props),
      episodes: count(project.episodes), shots: count(project.shots), ledger: count(project.ledger), prompts: count(project.prompts),
      shotsWithoutClip: openShots.length
    },
    unlocked: [...unlocked(project.characters, 'character'), ...unlocked(project.scenes, 'scene'), ...unlocked(project.props, 'prop')],
    text: [
      `项目：${project.title}（${file}）`,
      `角色 ${project.characters.length} / 场景 ${project.scenes.length} / 道具 ${project.props.length} / 集 ${project.episodes.length} / 镜头 ${project.shots.length} / 台账 ${project.ledger.length}`,
      `未出片镜头：${openShots.length}${openShots.length ? `（${openShots.slice(0, 8).map((s) => s.id).join(', ')}${openShots.length > 8 ? '…' : ''}）` : ''}`,
      `未锁定资产：${[...unlocked(project.characters, 'character'), ...unlocked(project.scenes, 'scene'), ...unlocked(project.props, 'prop')].join('、') || '无'}`
    ].join('\n')
  }
}

/** upsert：按 kind 写入一条记录（有 id 则覆盖并保留版本，无 id 则新建）。 */
export function upsertEntity(project, kind, item) {
  const now = new Date().toISOString()
  const data = { ...(item || {}) }
  if (kind === 'character') {
    data.id = normId('CH-', data.id, project.characters)
    data.name = data.name || data.id
    data.voice = data.voice || ''
    data.look = data.look || data.desc || ''
    data.prompt = data.prompt || ''
    data.negative = data.negative || ''
    data.refs = strList(data.refs)
    data.status = data.status === 'locked' ? 'locked' : 'draft'
    data.version = Number(data.version) || 0
    upsertInList(project.characters, data, 'CH-', ['voice', 'look', 'desire', 'flaw', 'secret', 'speech'])
  } else if (kind === 'scene') {
    data.id = normId('SC-', data.id, project.scenes)
    data.name = data.name || data.id
    data.anchors = strList(data.anchors)
    data.desc = data.desc || ''
    data.prompt = data.prompt || ''
    data.refs = strList(data.refs)
    data.status = data.status === 'locked' ? 'locked' : 'draft'
    data.version = Number(data.version) || 0
    upsertInList(project.scenes, data, 'SC-', ['desc', 'anchors', 'light'])
  } else if (kind === 'prop') {
    data.id = normId('PR-', data.id, project.props)
    data.name = data.name || data.id
    data.desc = data.desc || ''
    data.prompt = data.prompt || ''
    data.refs = strList(data.refs)
    data.status = data.status === 'locked' ? 'locked' : 'draft'
    data.version = Number(data.version) || 0
    upsertInList(project.props, data, 'PR-', ['desc'])
  } else if (kind === 'episode') {
    data.id = normId('EP-', data.id, project.episodes)
    data.index = data.index ? Number(data.index) : project.episodes.length + 1
    data.segments = Array.isArray(data.segments) ? data.segments : []
    upsertInList(project.episodes, data, 'EP-', ['title', 'goal', 'obstacle', 'turn', 'cost', 'hook'])
  } else if (kind === 'segment') {
    const episode = project.episodes.find((e) => e.id === (data.episodeId || data.episode))
    if (!episode) throw new Error(`段所属的集不存在：${data.episodeId || data.episode || '(空)'}（先 upsert episode）`)
    episode.segments = Array.isArray(episode.segments) ? episode.segments : []
    data.id = normId('SG-', data.id, episode.segments)
    data.title = data.title || data.id
    data.mode = data.mode || 'reference'
    data.cont = data.cont === true
    upsertInList(episode.segments, data, 'SG-', ['title', 'fn', 'summary', 'hook', 'change', 'business', 'mode'])
    data.episodeId = episode.id
  } else if (kind === 'shot') {
    data.id = normId('SH-', data.id, project.shots)
    data.index = data.index !== undefined ? Number(data.index) : project.shots.length + 1
    data.characterIds = strList(data.characterIds || data.characters)
    data.propIds = strList(data.propIds || data.props)
    data.dialogue = data.dialogue && typeof data.dialogue === 'object' ? data.dialogue : (data.line ? { speaker: data.speaker || '', text: String(data.line), voice: data.voice || '', delivery: data.delivery || '' } : null)
    data.start = Number(data.start) || 0
    const dur = Number(data.duration) || (data.end !== undefined ? Number(data.end) - data.start : 0)
    data.end = data.end !== undefined ? Number(data.end) : data.start + (dur || 0)
    data.version = Number(data.version) || 0
    upsertInList(project.shots, data, 'SH-', ['scale', 'cam', 'space', 'act', 'face', 'light', 'transition', 'prompt'])
  } else if (kind === 'ledger') {
    const entry = { ...data }
    entry.shotId = entry.shotId || ''
    entry.episodeId = entry.episodeId || ''
    const i = project.ledger.findIndex((e) => e.shotId === entry.shotId && entry.shotId)
    if (i >= 0) project.ledger[i] = { ...project.ledger[i], ...entry }
    else project.ledger.push(entry)
  } else if (kind === 'clip') {
    const shot = project.shots.find((s) => s.id === data.shotId)
    if (!shot) throw new Error(`镜头不存在：${data.shotId || ''}`)
    shot.clip = { ...(shot.clip || {}), ...data }
    delete shot.clip.shotId
    data.shotId = shot.id
  } else {
    throw new Error(`未知 kind：${kind}（支持 character/scene/prop/episode/segment/shot/ledger/clip）`)
  }
  return data
}

function upsertInList(list, data, prefix, filledFields) {
  const idx = list.findIndex((item) => item.id === data.id)
  const prev = idx >= 0 ? list[idx] : null
  const record = prev ? { ...prev, ...data, updatedAt: new Date().toISOString() } : { ...data, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  if (!prev) record.version = Number(data.version) || 1
  else if (data.version === undefined) record.version = Number(prev.version) || 1
  record.missing = filledFields.filter((f) => !record[f] || (Array.isArray(record[f]) && !record[f].length))
  if (idx >= 0) list[idx] = record
  else list.push(record)
  return record
}

export function lockAsset(project, input) {
  const kind = input.kind || 'character'
  const list = kind === 'scene' ? project.scenes : (kind === 'prop' ? project.props : project.characters)
  const id = input.id
  const item = list.find((x) => x.id === id || x.name === id)
  if (!item) throw new Error(`资产不存在：${kind}/${id}（先 upsert）`)
  if (!item.prompt || String(item.prompt).trim().length < 10) throw new Error(`资产 ${item.id} 的 prompt 过短/为空；请先写清外貌特征提示词再锁定`)
  const refs = strList(input.refs || input.refName || item.refs)
  if (!refs.length && !input.image) throw new Error(`锁定资产 ${item.id} 需要参考图（refs 或 image）——先出三视图/空镜并把它作为 refName/refs 传进来`)
  if (kind === 'character' && !item.voice) {
    throw new Error(`角色 ${item.id} 缺少 voice（音色）——台词协议要求「{角色名}用{音色}说：<d>…</d>」；请先补 voice 再锁定`)
  }
  item.refs = refs
  if (input.image) item.refName = String(input.image)
  if (input.refName) item.refName = String(input.refName)
  if (!item.refName && refs.length) item.refName = String(refs[0])
  item.status = 'locked'
  item.version = (Number(item.version) || 1) + 1
  item.lockedAt = new Date().toISOString()
  item.updatedAt = item.lockedAt
  return item
}

/** 九列台账校验：位置/道具/轴线/动作相位连续性（保守启发式）。 */
export function checkLedger(project) {
  const errors = []
  const warnings = []
  const shotsById = new Map(project.shots.map((s) => [s.id, s]))
  const byEpisode = new Map()
  for (const entry of project.ledger) {
    const shot = shotsById.get(entry.shotId)
    if (!shot) { errors.push(`E-LEDGER：台账条目 ${entry.shotId || '(空)'} 没有对应镜头`); continue }
    for (const [key, label] of LEDGER_COLUMNS) {
      if (entry[key] === undefined || entry[key] === null || entry[key] === '') warnings.push(`L-LEDGER：镜头 ${entry.shotId} 台账缺「${label}」（${key}）`)
    }
    const epId = entry.episodeId || shot.episodeId || ''
    if (!byEpisode.has(epId)) byEpisode.set(epId, [])
    byEpisode.get(epId).push({ entry, shot })
  }
  for (const [epId, list] of byEpisode) {
    list.sort((a, b) => (a.shot.index || 0) - (b.shot.index || 0))
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1]
      const cur = list[i]
      const p = prev.entry
      const c = cur.entry
      // 1) 道具：上一镜持有、这一镜既没持有也没出现在残留物/备注里 → 可能瞬移/消失
      const prevHeld = strList(p.heldProps)
      const curHeld = strList(c.heldProps)
      const curExplain = `${strList(c.residue).join(',')}${c.notes || ''}`
      for (const prop of prevHeld) {
        if (!curHeld.includes(prop) && !curExplain.includes(prop)) {
          warnings.push(`W-PROP：镜头 ${cur.shot.id} 不再持有「${prop}」（上一镜 ${prev.shot.id} 持有），且残留物/备注未交代去向`)
        }
      }
      // 2) 朝向左右镜像：同一机位下朝向从 L→R 或 R→L（需备注切镜）
      const flip = (a, b) => (/(^|[\s，,])L([\s，,]|$)/.test(a) && /(^|[\s，,])R([\s，,]|$)/.test(b)) || (/(^|[\s，,])R([\s，,]|$)/.test(a) && /(^|[\s，,])L([\s，,]|$)/.test(b))
      if (flip(String(p.facing || ''), String(c.facing || '')) && !/越轴|换边|反打|切镜|镜像/.test(`${c.notes || ''}${cur.shot.transition || ''}`)) {
        warnings.push(`W-AXIS：镜头 ${cur.shot.id} 朝向相对 ${prev.shot.id} 左右反转（${p.facing} → ${c.facing}），像是越轴/镜像；如为反打请在备注说明`)
      }
      // 3) 同一位置但机位/景别注明切镜却写"同轴续接"
      if (String(p.worldPos || '') !== String(c.worldPos || '') && /同轴续接/.test(String(cur.shot.transition || ''))) {
        warnings.push(`W-POS：镜头 ${cur.shot.id} 位置从「${p.worldPos}」变为「${c.worldPos}」却标了同轴续接`)
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings }
}

/** 项目整体校验（资产锁定 / 镜头字段 / 台词音色 / 关键帧纯净 / 台账）。 */
export function validateProject(project) {
  const errors = []
  const warnings = []
  const dup = (list, label) => {
    const seen = new Set()
    for (const item of list) {
      if (!item.id) errors.push(`E-ID：${label} 有空 id`)
      else if (seen.has(item.id)) errors.push(`E-ID：${label} 重复 id：${item.id}`)
      seen.add(item.id)
    }
  }
  dup(project.characters, 'character'); dup(project.scenes, 'scene'); dup(project.props, 'prop'); dup(project.shots, 'shot'); dup(project.episodes, 'episode')
  const charById = new Map(project.characters.map((c) => [c.id, c]))
  const sceneById = new Map(project.scenes.map((c) => [c.id, c]))
  for (const ch of project.characters) {
    if (ch.status !== 'locked') warnings.push(`A-ASSET：角色 ${ch.id} 尚未 locked（未锁定资产不应进入镜头）`)
    if (!ch.voice) warnings.push(`A-VOICE：角色 ${ch.id} 缺少 voice`)
  }
  for (const sc of project.scenes) {
    if (sc.status !== 'locked') warnings.push(`A-ASSET：场景 ${sc.id} 尚未 locked`)
    if (!Array.isArray(sc.anchors) || !sc.anchors.length) warnings.push(`A-ANCHOR：场景 ${sc.id} 缺少 anchors（站位锚点词）`)
  }
  for (const shot of project.shots) {
    if (!Number.isFinite(shot.start) || !Number.isFinite(shot.end) || shot.end <= shot.start) errors.push(`E-TIME：镜头 ${shot.id} 时间无效（${shot.start}–${shot.end}）`)
    for (const cid of shot.characterIds || []) {
      const ch = charById.get(cid)
      if (!ch) errors.push(`E-ASSET：镜头 ${shot.id} 引用了不存在的角色 ${cid}`)
      else if (ch.status !== 'locked') errors.push(`E-ASSET：镜头 ${shot.id} 引用了未锁定角色 ${cid}（先 lock_asset）`)
    }
    if (!shot.sceneId) warnings.push(`A-SCENE：镜头 ${shot.id} 未指定 sceneId`)
    else if (!sceneById.has(shot.sceneId)) errors.push(`E-ASSET：镜头 ${shot.id} 引用了不存在的场景 ${shot.sceneId}`)
    if (shot.dialogue && shot.dialogue.text) {
      const sp = shot.dialogue.speaker || ''
      const ch = charById.get(sp)
      if (!sp) warnings.push(`A-VOICE：镜头 ${shot.id} 台词缺 speaker（说话角色 id）`)
      else if (!ch) errors.push(`E-VOICE：镜头 ${shot.id} 台词说话人 ${sp} 不存在`)
      else if (!ch.voice) errors.push(`E-VOICE：镜头 ${shot.id} 台词说话人 ${sp} 缺 voice`)
    }
    if (shot.keyframePrompt) {
      if (VIDEO_ONLY_WORDS.test(shot.keyframePrompt)) errors.push(`E-KF：关键帧提示词 ${shot.id} 混入了视频层语言（时间码/台词/[Shot]/口型）`)
      if (CAMERA_WORDS.test(shot.keyframePrompt)) warnings.push(`W-KF：关键帧提示词 ${shot.id} 含运镜/机位词，关键帧应是纯画面定格`)
    }
    if (!shot.prompt) warnings.push(`A-PROMPT：镜头 ${shot.id} 还没有视频提示词（用 render_shot 生成）`)
  }
  const ledger = checkLedger(project)
  errors.push(...ledger.errors)
  warnings.push(...ledger.warnings)
  return {
    ok: errors.length === 0,
    errors,
    warnings: [...new Set(warnings)],
    ledger: { entries: project.ledger.length, ok: ledger.ok }
  }
}

/** 关键帧：纯画面提示词（无运镜/时间码/台词；单瞬间单主动作）。 */
export function renderKeyframe(project, input = {}) {
  const shot = project.shots.find((s) => s.id === input.shotId || s.id === input.id)
  if (!shot) throw new Error(`镜头不存在：${input.shotId || input.id || '(空)'}`)
  const styleLine = project.style.prompt || project.style.tier || '写实电影感'
  const parts = []
  parts.push(styleLine)
  for (const cid of shot.characterIds || []) {
    const ch = project.characters.find((c) => c.id === cid)
    if (ch) parts.push(`${ch.name || ch.id}：${ch.look || ch.desc || ''}`)
  }
  if (shot.space) parts.push(`画面站位：${shot.space}`)
  if (shot.act) parts.push(`动作：${shot.act}`)
  if (shot.face) parts.push(`表情视线：${shot.face}`)
  if (shot.props) parts.push(`持物：${shot.props}`)
  if (shot.light) parts.push(`光线：${shot.light}`)
  parts.push('单一瞬间定格，一个主动作一个朝向，静止画面，无时间流逝')
  let prompt = parts.filter(Boolean).join('\n')
  // 剥离视频层语言，避免污染生图模型
  prompt = prompt.replace(/\[Shot\s*\d+\]/g, '').replace(/At\s+\d{2}:\d{2}\.\d{3}/g, '').replace(/<d>.*?<\/d>/g, '').trim()
  const negative = [shot.negative || '', '文字，水印，字幕，分镜格线，多格拼图，时间码，视角运动，画面模糊', '六指，多余肢体，脸部变形'].filter(Boolean).join('，')
  const refs = []
  for (const cid of shot.characterIds || []) {
    const ch = project.characters.find((c) => c.id === cid)
    if (ch && ch.refName) refs.push(ch.refName)
  }
  const sc = project.scenes.find((s) => s.id === shot.sceneId)
  if (sc && sc.refName) refs.push(sc.refName)
  shot.keyframePrompt = prompt
  shot.keyframeRefs = refs
  shot.version = (Number(shot.version) || 0) + 1
  project.prompts.push({ id: `P-${project.prompts.length + 1}`, kind: 'keyframe', shotId: shot.id, version: shot.version, prompt, createdAt: new Date().toISOString() })
  return { ok: true, shotId: shot.id, prompt, negative, refs, text: [`已生成镜头 ${shot.id} 关键帧提示词（纯画面）:`, prompt, '', `负面：${negative}`, `参考图（已锁定资产）：${refs.join('、') || '（无）'}`, '用 generate_image({prompt, references: 参考图, ...}) 出图；出图后人工评审并传入 clip 或更新 shot.image。'].join('\n') }
}

/** 分镜视频提示词：把分镜字段 + 段故事 + 台账 → composeVideoPrompt（可选方言）。 */
export function renderShot(project, input = {}) {
  const shot = project.shots.find((s) => s.id === input.shotId || s.id === input.id)
  if (!shot) throw new Error(`镜头不存在：${input.shotId || input.id || '(空)'}`)
  const episode = project.episodes.find((e) => e.id === shot.episodeId)
  const segment = episode ? (episode.segments || []).find((sg) => sg.id === shot.segmentId) : null
  const duration = Math.max(0.5, Number(input.duration) || (shot.end - shot.start) || project.style.seconds || 8)
  const ledger = project.ledger.find((e) => e.shotId === shot.id) || {}
  const style = { tier: project.style.tier, prompt: project.style.prompt }
  // 组装自然语言 brief（一段连贯描述，不用「字段：值」标签，避免解析器误判）
  const lines = []
  const speakerChar = shot.dialogue ? project.characters.find((c) => c.id === shot.dialogue.speaker) : null
  const subjectName = speakerChar ? (speakerChar.name || speakerChar.id) : ((project.characters.find((c) => c.id === (shot.characterIds || [])[0]) || {}).name || '')
  const sceneObj = project.scenes.find((st) => st.id === shot.sceneId)
  const lead = []
  if (shot.space && !String(shot.act || '').includes(String(shot.space))) lead.push(shot.space)
  if (subjectName && !String(shot.act || '').includes(subjectName)) lead.push(subjectName)
  const actText = [lead.join(''), shot.act || ''].join('')
  lines.push([actText || '主体在场景中做出动作', shot.face || '', shot.props ? `手持${shot.props}` : ''].filter(Boolean).join('，'))
  if (shot.dialogue && shot.dialogue.text) {
    const name = speakerChar ? (speakerChar.name || speakerChar.id) : (shot.dialogue.speaker || '旁白')
    const voice = shot.dialogue.voice || (speakerChar && speakerChar.voice) || '自然音色'
    const delivery = shot.dialogue.delivery || '平静地'
    lines.push(`${name}用${voice}，${delivery}说：“${shot.dialogue.text}”`)
  } else if (shot.line) {
    lines.push(`旁白说：“${shot.line}”`)
  }
  const brief = input.brief || (lines.join('。') + '。')

  // 参考图：已锁定角色 + 场景（放在最后，符合 reference 约定：最后一张是场景）
  const references = []
  const referenceMap = {}
  for (const cid of shot.characterIds || []) {
    const ch = project.characters.find((c) => c.id === cid)
    if (ch && ch.refName) { references.push(ch.refName); referenceMap[references.length] = ch.name || ch.id }
  }
  const sc = project.scenes.find((s) => s.id === shot.sceneId)
  if (sc && sc.refName) { references.push(sc.refName); referenceMap[references.length] = `场景（${sc.name || sc.id}）` }
  const segmentMode = segment ? segment.mode : null
  let mode = input.mode
  if (!mode) {
    if (input.references === false) mode = 't2v'
    else if (segmentMode === 'frames' || shot.transition === '硬切至' || (shot.firstFrame || shot.lastFrame)) mode = input.firstFrame || shot.firstFrame || shot.lastFrame ? 'flf2v' : (references.length ? 'ref2v' : 't2v')
    else mode = references.length ? 'ref2v' : 't2v'
  }
  // 方言：input.dialect 优先；reference 有参考图时默认 reference，frames 模式用 frames；否则 natural
  let dialect = input.dialect
  if (!dialect || dialect === 'auto') {
    if (mode === 'flf2v' || mode === 'i2v') dialect = 'frames'
    else if (mode === 'ref2v' && references.length >= 2) dialect = 'reference'
    else dialect = 'natural'
  }
  // 确定性组装：不依赖规则解析器（避免把字段标签/对白引号拆碎）
  const speakerChar2 = shot.dialogue ? project.characters.find((c) => c.id === shot.dialogue.speaker) : null
  const charNames = (shot.characterIds || []).map((cid) => (project.characters.find((c) => c.id === cid) || {}).name || cid).filter(Boolean)
  const subjectLabel = charNames.join('、') || '主体'
  const actLine = [subjectLabel, shot.space ? `在${shot.space}` : '', shot.act || ''].filter(Boolean).join('') || '主体做出动作'
  const faceLine = shot.face ? `，${shot.face}` : ''
  const propLine = shot.props ? `，手持${shot.props}` : ''
  // 镜头拆解
  const cam = { shot: shot.scale || '', angle: (String(shot.cam || '').match(/平视|俯视|仰视|俯拍|仰拍|顶拍/) || [''])[0], move: (String(shot.cam || '').match(/推近|推远|拉远|跟拍|固定|环绕|升降|横移|摇|缓推/) || [''])[0], lens: (String(shot.cam || '').match(/\d+mm/) || [''])[0] }
  const dialogueText = (() => {
    if (shot.dialogue && shot.dialogue.text) {
      const name = speakerChar2 ? (speakerChar2.name || speakerChar2.id) : (shot.dialogue.speaker || '旁白')
      const voice = shot.dialogue.voice || (speakerChar2 && speakerChar2.voice) || '自然音色'
      const delivery = shot.dialogue.delivery || '平静地说'
      const verb = /[地说说道]$/.test(delivery) ? '：' : '说：'
      return `${name}用${voice}，${delivery}${verb}${shot.dialogue.text}`
    }
    if (shot.line) return `旁白说：${shot.line}`
    return ''
  })()
  const styleObj = { styles: [project.style.tier, project.style.prompt].filter(Boolean), lighting: shot.light ? [shot.light] : [], quality: '' }
  const ledgerLine = [ledger.worldPos ? `位置 ${ledger.worldPos}` : '', ledger.facing ? `朝向 ${ledger.facing}` : '', ledger.heldProps ? `持物 ${ledger.heldProps}` : '', ledger.residue ? `残留 ${ledger.residue}` : '', ledger.notes ? `备注 ${ledger.notes}` : ''].filter(Boolean).join('；')
  const sceneObj2 = project.scenes.find((st) => st.id === shot.sceneId)
  const envText = [sceneObj2 ? `${sceneObj2.name || sceneObj2.id}（${(sceneObj2.anchors || []).join('、')}）` : '', sceneObj2 && sceneObj2.desc ? sceneObj2.desc : ''].filter(Boolean).join('，')
  const beat = { start: 0, end: Number(duration), text: `${actLine}${faceLine}${propLine}` }
  const composed = {
    mode,
    prompt: '',
    timeline: [beat],
    references: references.map((ref, i) => ({ index: i + 1, token: `<Picture ${i + 1}>`, description: (referenceMap[i + 1] || String(ref)).replace(/^场景（|）$/g, '') })),
    style: styleObj,
    camera: { shot: cam.shot, angle: cam.angle, move: cam.move, lens: cam.lens, texts: [shot.cam || ''] },
    audio: { dialogue: dialogueText ? [dialogueText] : [], ambient: segment && segment.ambient ? [segment.ambient] : [], sfx: segment && segment.sfx ? [segment.sfx] : [] },
    parsed: { entities: [{ text: subjectLabel }], environment: envText ? [envText] : [], actions: [{ full: beat.text }] }
  }
  // 自然语言版本（结构化、干净）
  const naturalLines = []
  naturalLines.push('【主体与场景】')
  naturalLines.push(`${subjectLabel}${envText ? `在${envText}` : ''}${shot.look ? `；外观：${shot.look}` : ''}`.trim())
  naturalLines.push('', '【动作与时间轴】')
  naturalLines.push(`0.0–${Number(duration).toFixed(1)}秒：${actLine}${faceLine}${propLine}`)
  naturalLines.push('', '【镜头】')
  naturalLines.push(`景别：${cam.shot || '中景'}；机位：${cam.angle || '平视'}；运镜：${cam.move || '固定'}${shot.transition ? `；衔接：${shot.transition}` : ''}${shot.cam ? `；说明：${shot.cam}` : ''}`)
  naturalLines.push('', '【风格与光线】')
  naturalLines.push(`画风：${project.style.tier}${project.style.prompt ? `；${project.style.prompt}` : ''}${shot.light ? `；光线：${shot.light}` : ''}`)
  naturalLines.push('', '【声音】')
  naturalLines.push(dialogueText ? `对白：${dialogueText}` : '对白：无对白')
  naturalLines.push(`环境声：${(segment && segment.ambient) || '与场景相符的自然环境声'}`)
  naturalLines.push('', '【连续性】')
  naturalLines.push(ledgerLine || '单一场景单一动作，外观与服装全程一致')
  naturalLines.push(`画幅：${project.style.ratio || '16:9'}；时长：${Number(duration).toFixed(1)}秒`)
  composed.prompt = naturalLines.join('\n')
  const negative = composed.negative_prompt = '画面闪烁，抖动，主体变形，多余肢体，五官崩坏，水印，文字，卡顿，鬼影，低清晰度'

  const normalized = String(dialect || 'natural')
  let finalDialect = normalized
  if (normalized === 'frames' || normalized === 'reference') {
    // 方言协议要求台词行：{角色名}用{音色}，{delivery}说：<d>[中文] 台词</d>
    let dialectDialogue = ''
    if (shot.dialogue && shot.dialogue.text) {
      const name = speakerChar2 ? (speakerChar2.name || speakerChar2.id) : (shot.dialogue.speaker || '旁白')
      const voice = shot.dialogue.voice || (speakerChar2 && speakerChar2.voice) || '自然音色'
      const delivery = shot.dialogue.delivery || '平静地'
      dialectDialogue = `${name}用${voice}，${delivery}说：<d>[中文] ${shot.dialogue.text}</d>`
    }
    const rendered = renderDialect(composed, finalDialect, {
      negative,
      dialogueLines: dialectDialogue ? [dialectDialogue] : [],
      ambient: (segment && segment.ambient) || '',
      music: (segment && segment.sfx) || ''
    })
    composed.prompt = rendered
    composed.dialect_checks = validateDialect(rendered, finalDialect)
  }
  const warnings = []
  if (finalDialect === 'natural') warnings.push('自然语言提示词为插件自有格式；需要 MiniMax H3 协议请传 dialect:"reference" 或 "frames"')
  if (composed.dialect_checks && !composed.dialect_checks.ok) warnings.push(...composed.dialect_checks.errors.map((e) => `方言检查：${e}`))

  shot.prompt = composed.prompt
  shot.dialect = finalDialect
  shot.mode = mode
  shot.version = (Number(shot.version) || 0) + 1
  project.prompts.push({ id: `P-${project.prompts.length + 1}`, kind: 'clip', shotId: shot.id, version: shot.version, dialect: shot.dialect, mode: shot.mode, prompt: composed.prompt, createdAt: new Date().toISOString() })
  return {
    ok: true,
    shotId: shot.id,
    mode,
    dialect: finalDialect,
    prompt: composed.prompt,
    negative_prompt: negative,
    references,
    duration,
    warnings,
    text: [
      `已生成镜头 ${shot.id} 的视频提示词（mode=${mode}，方言=${finalDialect}，${duration}s，版本 v${shot.version}）。`,
      warnings.length ? `提醒：${warnings.join('；')}` : '',
      '',
      '【提示词】',
      composed.prompt,
      '',
      finalDialect === 'natural' ? `【负面】\n${negative}\n` : '',
      `出片：generate_video({ prompt: <上面的提示词>, mode: "${mode}", duration: ${duration}, ${references.length ? `references: ${JSON.stringify(references)}, ` : ''}ratio: "${project.style.ratio || '16:9'}" })`,
      `出片后：director_project({action:"upsert", kind:"clip", item:{shotId:"${shot.id}", path, seed, workflowId, promptVersion: ${shot.version}}})`
    ].filter(Boolean).join('\n')
  }
}

/** 导出 dream-studio 风格 series.json（适配器格式，便于后续导入 dream-studio 或对照 lint）。 */
export function exportSeries(project) {
  const mapChar = (c) => ({ id: c.id, name: c.name || c.id, voice: c.voice || '', desc: c.look || c.desc || '', anchors: strList(c.anchors), prompt: c.prompt || '', status: c.status || 'draft', refName: c.refName || (c.refs && c.refs[0]) || '', refs: strList(c.refs) })
  const mapScene = (s) => ({ id: s.id, name: s.name || s.id, desc: s.desc || '', anchors: strList(s.anchors), prompt: s.prompt || '', status: s.status || 'draft', refName: s.refName || (s.refs && s.refs[0]) || '', refs: strList(s.refs) })
  const mapProp = (p) => ({ id: p.id, name: p.name || p.id, desc: p.desc || '', prompt: p.prompt || '', status: p.status || 'draft', refName: p.refName || (p.refs && p.refs[0]) || '', refs: strList(p.refs) })
  const episodes = project.episodes.map((ep) => ({
    id: ep.id,
    index: ep.index,
    title: ep.title || ep.id,
    card: { goal: ep.goal || '', obstacle: ep.obstacle || '', turn: ep.turn || '', cost: ep.cost || '', hook: ep.hook || '' },
    segments: (ep.segments || []).map((sg) => {
      const shots = project.shots.filter((s) => s.segmentId === sg.id).sort((a, b) => (a.index || 0) - (b.index || 0))
      return {
        id: sg.id,
        title: sg.title || sg.id,
        mode: sg.mode || 'reference',
        cont: sg.cont === true,
        story: { plan: { func: sg.fn || '', hook: sg.hook || '', change: sg.change || '', business: sg.business || '' }, lookLine: sg.lookLine || project.style.prompt || '', ambient: sg.ambient || '', sfx: sg.sfx || '' },
        clips: shots.map((shot) => {
          const ledger = project.ledger.find((e) => e.shotId === shot.id) || {}
          return {
            id: shot.id,
            index: shot.index || 0,
            start: shot.start,
            end: shot.end,
            duration: Math.max(0, shot.end - shot.start),
            mode: shot.mode || sg.mode || 'reference',
            prompt: shot.prompt || '',
            dialect: shot.dialect || 'natural',
            refImages: (shot.characterIds || []).map((cid) => (project.characters.find((c) => c.id === cid) || {}).refName).filter(Boolean)
              .concat((project.scenes.find((s) => s.id === shot.sceneId) || {}).refName ? [project.scenes.find((s) => s.id === shot.sceneId).refName] : []),
            cells: [{
              scale: shot.scale || '', cam: shot.cam || '', space: shot.space || '', act: shot.act || '', face: shot.face || '', prop: shot.props || '', light: shot.light || '', cut: shot.transition || '', speaker: shot.dialogue ? shot.dialogue.speaker : '', line: shot.dialogue ? shot.dialogue.text : '', voiceover: false,
              ledger
            }],
            keyframe: shot.keyframePrompt ? { prompt: shot.keyframePrompt, refs: shot.keyframeRefs || [], image: shot.image || '' } : null,
            video: shot.clip || null
          }
        })
      }
    })
  }))
  return {
    format: 'dsh-vision-director-series-adapter',
    version: 1,
    exportedAt: new Date().toISOString(),
    title: project.title,
    style: project.style,
    characters: project.characters.map(mapChar),
    scenes: project.scenes.map(mapScene),
    props: project.props.map(mapProp),
    episodes,
    artifacts: { characters: project.characters.length, scenes: project.scenes.length, props: project.props.length, episodes: episodes.length, clips: project.shots.length }
  }
}
