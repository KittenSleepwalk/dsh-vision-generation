/**
 * 工具 director_project：导演模式的项目状态机（project.json）。
 * 只提供智能体工具，不加 GUI 按钮；不调用宿主 LLM。
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  projectPath, readProject, writeProject, initProject, statusProject, upsertEntity, lockAsset,
  validateProject, renderKeyframe, renderShot, exportSeries, LEDGER_COLUMNS
} from './director.js'

export const DIRECTOR_TOOL_NAME_DEFAULT = 'director_project'

export const DIRECTOR_TOOL_DESCRIPTION = [
  '导演模式项目工具（纯确定性，不调用模型）：把粗剧情推进为「人物底案 → 故事/段格 → 关键帧 → 分镜视频提示词 → 出片 → 连贯性台账」，状态存在 workspace 的 director/project.json。',
  '',
  '流程：',
  '  1. init：title/style/ratio/seconds 建项目。',
  '  2. upsert kind=character：写角色档案（name/desire/flaw/secret/speech/look/voice/prompt）；出三视图后用 lock_asset 锁定（未锁定资产不能进镜头；角色必须有 voice）。scene/prop 同理。',
  '  3. upsert kind=episode（goal/obstacle/turn/cost/hook）与 kind=segment（episodeId/title/fn/summary/hook/change/business/mode: reference|frames）。',
  '  4. upsert kind=shot：episodeId/segmentId/index/start/end/scale/cam/space/act/face/light/props/transition/characterIds/sceneId/dialogue{speaker,voice,text,delivery}。space 用场景 anchors 锚点词（如"木案后"），不只写画面左右。',
  '  5. upsert kind=ledger：九列台账（shotId + ' + LEDGER_COLUMNS.map((c) => c[0]).join('/') + '），每格填该镜末态；validate 检查位置/道具/轴线冲突。',
  '  6. render_keyframe：生成纯画面关键帧提示词（自动剥离运镜/时间码/台词）→ generate_image 出图。',
  '  7. render_shot：把分镜 + 段故事 + 台账渲染成视频提示词（natural/reference/frames 方言）→ generate_video 出片 → upsert kind=clip 回写。',
  '  8. export_series：导出 dream-studio 风格 series.json（适配文件）。',
  '',
  'actions：init / status / upsert / lock_asset / validate / render_keyframe / render_shot / export_series。',
  '注意：所有创作文本由你写；工具只做结构、校验、锁定、渲染与导出。不要跳过 validate；资产未 locked 属于硬错误。'
].join('\n')

const STR = { type: 'string' }

export const DIRECTOR_PARAMETERS_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['init', 'status', 'upsert', 'lock_asset', 'validate', 'render_keyframe', 'render_shot', 'export_series'], description: '动作' },
    path: { type: 'string', description: 'project.json 路径（默认 director/project.json，相对工作目录）' },
    title: STR,
    style: { type: 'object', additionalProperties: true, description: '风格档：{tier, prompt, ratio, seconds}' },
    ratio: STR,
    seconds: { type: 'number' },
    kind: { type: 'string', enum: ['character', 'scene', 'prop', 'episode', 'segment', 'shot', 'ledger', 'clip'], description: 'upsert/lock_asset 的对象类型' },
    id: STR,
    item: { type: 'object', additionalProperties: true, description: 'upsert 写入的字段（见说明）' },
    refs: { type: 'array', items: { type: 'string' }, description: 'lock_asset 参考图路径/文件名数组' },
    image: STR,
    refName: STR,
    shotId: STR,
    duration: { type: 'number' },
    mode: STR,
    dialect: { type: 'string', enum: ['auto', 'natural', 'frames', 'reference'] },
    output: { type: 'string', description: 'export_series 输出文件路径（默认 director/series.json）' }
  },
  required: ['action'],
  additionalProperties: false
}

function itemFor(input) {
  const raw = input.item && typeof input.item === 'object' ? { ...input.item } : {}
  // 允许常用字段直接挂在顶层（character/scene/...）
  for (const key of ['name', 'voice', 'look', 'desc', 'prompt', 'negative', 'anchors', 'episodeId', 'segmentId', 'index', 'start', 'end', 'scale', 'cam', 'space', 'act', 'face', 'light', 'props', 'transition', 'characterIds', 'sceneId', 'dialogue', 'fn', 'summary', 'hook', 'change', 'business', 'shotId']) {
    if (input[key] !== undefined && raw[key] === undefined) raw[key] = input[key]
  }
  if (input.id !== undefined && raw.id === undefined) raw.id = input.id
  return raw
}

export function createDirectorProjectTool(pluginConfig) {
  const toolName = (pluginConfig && pluginConfig.directorToolName) || DIRECTOR_TOOL_NAME_DEFAULT
  return {
    name: toolName,
    description: DIRECTOR_TOOL_DESCRIPTION,
    parameters: DIRECTOR_PARAMETERS_SCHEMA,
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { text: { type: 'string' }, ok: { type: 'boolean' } }, required: ['text', 'ok'] },
      render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }]
    },
    async execute(args) {
      const input = args || {}
      const cwd = (pluginConfig && pluginConfig.cwd) || process.cwd()
      const action = input.action || 'status'
      const file = projectPath(cwd, input.path)
      try {
        if (action === 'init') {
          if (fs.existsSync(file) && input.force !== true) {
            const project = readProject(file)
            return { ok: true, file, text: `项目已存在（未覆盖）：${file}\n${statusProject(project, file).text}` }
          }
          return initProject(input, cwd)
        }
        const project = readProject(file)
        if (action === 'status') return statusProject(project, file)
        if (action === 'upsert') {
          if (!input.kind) throw new Error('upsert 需要 kind（character/scene/prop/episode/segment/shot/ledger/clip）')
          const record = upsertEntity(project, input.kind, itemFor(input))
          writeProject(file, project)
          const label = input.kind === 'ledger' ? `台账 ${record.shotId}` : `${input.kind} ${record.id}`
          const missing = Array.isArray(record.missing) && record.missing.length ? `；尚缺：${record.missing.join(', ')}` : ''
          return { ok: true, file, kind: input.kind, id: record.id || record.shotId || '', record, text: `已写入 ${label}（${file}）${missing}` }
        }
        if (action === 'lock_asset') {
          if (!input.kind || !input.id) throw new Error('lock_asset 需要 kind 与 id')
          const asset = lockAsset(project, { kind: input.kind, id: input.id, refs: input.refs, image: input.image, refName: input.refName })
          writeProject(file, project)
          return { ok: true, file, asset, text: `已锁定资产 ${input.kind}/${asset.id}（v${asset.version}，参考图：${(asset.refs || []).join('、') || asset.refName || '—'}）` }
        }
        if (action === 'validate') {
          const result = validateProject(project)
          const lines = [`项目校验：${result.ok ? '通过' : '未通过'}（错误 ${result.errors.length} / 提醒 ${result.warnings.length}）`]
          if (result.errors.length) { lines.push('', '【错误】'); result.errors.forEach((e) => lines.push(`- ${e}`)) }
          if (result.warnings.length) { lines.push('', '【提醒】'); result.warnings.forEach((w) => lines.push(`- ${w}`)) }
          return { ...result, file, text: lines.join('\n') }
        }
        if (action === 'render_keyframe') {
          const result = renderKeyframe(project, { shotId: input.shotId || input.id, ...itemFor(input) })
          writeProject(file, project)
          return { ...result, file }
        }
        if (action === 'render_shot') {
          const result = renderShot(project, { shotId: input.shotId || input.id, duration: input.duration, mode: input.mode, dialect: input.dialect })
          writeProject(file, project)
          return { ...result, file }
        }
        if (action === 'export_series') {
          const series = exportSeries(project)
          const out = input.output ? (path.isAbsolute(input.output) ? input.output : path.resolve(cwd, input.output)) : path.resolve(path.dirname(file), 'series.json')
          fs.mkdirSync(path.dirname(out), { recursive: true })
          fs.writeFileSync(out, JSON.stringify(series, null, 2), 'utf8')
          const validation = validateProject(project)
          return {
            ok: true, file, output: out, series,
            text: `已导出 dream-studio 风格 series.json：${out}\n角色 ${series.characters.length} / 场景 ${series.scenes.length} / 道具 ${series.props.length} / 集 ${series.episodes.length} / 片段 ${series.artifacts.clips}\n导出前校验：${validation.ok ? '通过' : `有 ${validation.errors.length} 个错误（建议先修复再导入）`}`
          }
        }
        throw new Error(`未知 action：${action}`)
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : String(error), text: `director_project 失败：${error && error.message ? error.message : String(error)}` }
      }
    }
  }
}
