/**
 * v0.4 多模态能力离线自测（不联网、不启动 ComfyUI）：
 *   1. 提示词解析 / 8 项指标 / 约束
 *   2. 视频提示词 compose（含方言 reference/frames 与 dialect_checks）
 *   3. 编辑提示词 compose_edit_prompts
 *   4. 任务路由 selectWorkflow / normalizeTaskName
 *   5. 导演模式 director_project 全流程（init→资产→集/段→镜头→台账→校验→关键帧→提示词→导出）
 *   6. read_prompt_skill 专题指南
 * 运行：node scripts/test-vision-flow.mjs
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    console.log(`ok   ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`FAIL ${name}: ${error && error.stack ? error.stack.split('\n').slice(0, 3).join(' | ') : error}`)
  }
}

/* 1. 八项指标 + 约束 */
await test('indicators: parseBrief + evaluatePrompt + composeVideoPrompt', async () => {
  const m = await import('../lib/prompt/index.js')
  const parsed = m.parseBrief('雨夜，穿红裙的女孩站在巷口路灯下缓缓转身，镜头从中景慢慢推近，5秒，16:9，冷色调，她说“谁在那里？”')
  assert.ok(parsed.entities.length >= 1, '应解析出主体')
  assert.ok(parsed.duration === 5 || parsed.duration === undefined || Number(parsed.duration) === 5)
  const ev = m.evaluatePrompt({ prompt: parsed.prompt || '女孩缓缓转身', mode: 't2v', references: [], duration: 5 })
  assert.ok(ev.overall >= 0 && ev.overall <= 100, '总分应有界')
  assert.equal(Object.keys(ev.metrics).length, 8, '应有 8 项指标')
  const composed = m.composeVideoPrompt({ brief: '穿红裙的女孩站在路灯下缓缓转身，镜头从中景推近，5秒，16:9', mode: 't2v', duration: 5, ratio: '16:9' })
  assert.ok(composed.prompt.includes('【动作与时间轴】'))
  assert.ok(Array.isArray(composed.constraints) && composed.constraints.length > 0)
  assert.ok(Array.isArray(composed.checks))
})

/* 2. 方言 */
await test('dialects: frames/reference 协议块与时间码', async () => {
  const m = await import('../lib/prompt/index.js')
  const frames = m.composeVideoPrompt({ brief: '女孩站在路灯下缓缓转身，镜头推近，6秒，16:9', mode: 'i2v', references: ['first.png'], dialect: 'frames' })
  assert.ok(frames.prompt.startsWith('For the target video'))
  assert.ok(/integrated_multimodal_description:/.test(frames.prompt))
  assert.ok(!/detailed_description:/.test(frames.prompt))
  assert.ok(/overall_soundscape:/.test(frames.prompt) && /non_diegetic_music:/.test(frames.prompt))
  const ref = m.composeVideoPrompt({ brief: '女孩站在路灯下缓缓转身，镜头推近，6秒，16:9', mode: 'ref2v', references: ['a.png', 'b.png'], reference_map: { 1: '红裙女孩', 2: '雨夜巷口' }, dialect: 'reference' })
  assert.ok(/^subject_definitions:/m.test(ref.prompt))
  assert.ok(/<Subject 1> 为 <Picture 1>/.test(ref.prompt) && /<Subject 2> 为 <Picture 2>/.test(ref.prompt))
  assert.ok(/detailed_description:/.test(ref.prompt))
  assert.ok(!/integrated_multimodal_description:/.test(ref.prompt))
  const bad = m.validateDialect('For the target video\nintegrated_multimodal_description:\n[Shot 2] At 00:04.8, 硬切至', 'frames')
  assert.ok(!bad.ok, '应报时间码非三位小数/缺块')
})

/* 3. 编辑提示词 */
await test('edit prompts: compose_edit_prompts', async () => {
  const t = await import('../lib/prompt-tools.js')
  const tool = t.createComposeEditPromptsTool({})
  const r = await tool.execute({ brief: '把红裙换成雾蓝长裙，其他不变。', mode: 'edit', preserve: '脸、发型、站姿、背景', change: '红裙→雾蓝长裙' })
  assert.ok(r && r.prompt && r.prompt.length > 20)
  assert.ok(typeof r.text === 'string')
  const r2 = await tool.execute({ action: 'evaluate', prompt: r.prompt, mode: 'edit' })
  assert.ok(r2 && r2.scores)
})

/* 4. 任务路由 */
await test('routing: normalizeTaskName / selectWorkflow', async () => {
  const r = await import('../lib/runner.js')
  assert.equal(r.normalizeTaskName('img2img'), 'i2i')
  assert.equal(r.normalizeTaskName('image2video'), 'i2v')
  assert.equal(r.normalizeTaskName('first-last'), 'flf2v')
  const model = { id: 'm-all', workflows: [
    { id: 'wf-t2i', name: '文生图', kind: 't2i', tags: ['文生图'] },
    { id: 'wf-i2v', name: '图生视频', kind: 'i2v', tags: ['图生视频'] },
    { id: 'wf-i2i', name: '图生图', kind: 'i2i', tags: ['图生图'] }
  ] }
  const active = { engine: { id: 'e1', models: [model] }, model, workflow: model.workflows[0] }
  const registry = { capabilities: { e1: { t2i: { modelId: 'm-all' }, i2i: { modelId: 'm-all' }, i2v: { modelId: 'm-all' } } } }
  assert.equal(r.selectWorkflowTarget(registry, active, { task: 'i2v' }).workflow.id, 'wf-i2v')
  assert.equal(r.selectWorkflowTarget(registry, active, { task: 'edit' }).workflow.id, 'wf-i2i')
  assert.throws(
    () => r.selectWorkflowTarget(registry, active, { task: 't2v' }),
    /还没有为「文生视频」选择模型|没有可用于任务/,
    '四类能力必须显式选模型，不能回退到当前默认工作流'
  )
  assert.equal(r.selectWorkflowTarget(registry, active, { task: 'i2v' }).workflow.id, 'wf-i2v')
  assert.equal(r.selectWorkflowTarget(registry, active, { workflowId: 'wf-i2i' }).workflow.id, 'wf-i2i')
  assert.equal(r.selectWorkflowTarget(registry, active, {}).workflow.id, 'wf-t2i', '无法推断能力时仍可回退当前默认工作流')
})

/* 4b. 原生模板与跨模型路由（Z-Image 文生图/图生图 + MiniMax H3 文生视频/图生视频） */
await test('templates: native templates & cross-model routing', async () => {
  const { loadTemplateDefinitions } = await import('../lib/workflow/capability.js')
  const { buildNativeWorkflow } = await import('../lib/tools/engine.js')
  const { prepareNativeGraph } = await import('../lib/workflow/native.js')
  const defs = loadTemplateDefinitions()
  const names = defs.map((d) => d.name)
  for (const name of ['Z-Image Turbo 文生图', 'Z-Image Turbo 图生图', 'MiniMax H3 文生视频', 'MiniMax H3 图生视频']) {
    assert.ok(names.includes(name), `缺少模板 ${name}`)
  }
  const t2v = buildNativeWorkflow({ template: 'MiniMax H3 文生视频' })
  assert.equal(t2v.kind, 't2v')
  const readyT2v = prepareNativeGraph({ graph: t2v.graph, paramMap: t2v.paramMap, modelSlots: t2v.modelSlots, modelBindings: {}, mediaSlots: t2v.media, guides: t2v.guides, params: { prompt: '清晨海边，海浪轻拍沙滩', duration: 5, width: 1280, height: 736 }, uploaded: {} })
  assert.equal(readyT2v.graph['2'].inputs.mode, 'image')
  assert.equal(readyT2v.graph['2'].inputs.seconds, 5)
  assert.ok(!readyT2v.graph['2'].inputs.media_1, '文生视频不应挂媒体')
  assert.ok(!Object.values(readyT2v.graph).some((n) => n.class_type === 'LoadImage'), '占位 LoadImage 应被剪掉')
  const i2v = buildNativeWorkflow({ template: 'MiniMax H3 图生视频' })
  const readyI2v = prepareNativeGraph({ graph: i2v.graph, paramMap: i2v.paramMap, modelSlots: i2v.modelSlots, modelBindings: {}, mediaSlots: i2v.media, guides: i2v.guides, params: { prompt: '橘猫抬头望向窗外' }, uploaded: { firstFrame: 'first.png' } })
  assert.equal(readyI2v.graph['2'].inputs.mode, 'image')
  assert.ok(Array.isArray(readyI2v.graph['2'].inputs.media_1) && readyI2v.graph['2'].inputs.media_1.length === 2)
  assert.equal(readyI2v.graph[readyI2v.graph['2'].inputs.media_1[0]].inputs.image, 'first.png')
  const i2i = buildNativeWorkflow({ template: 'Z-Image Turbo 图生图' })
  const readyI2i = prepareNativeGraph({ graph: i2i.graph, paramMap: i2i.paramMap, modelSlots: i2i.modelSlots, modelBindings: {}, mediaSlots: i2i.media, guides: i2i.guides, params: { prompt: '加一条红围巾', denoise: 0.6 }, uploaded: { reference: ['orig.png'] } })
  assert.ok(Object.values(readyI2i.graph).some((n) => n.class_type === 'LoadImage' && n.inputs.image === 'orig.png'))
  const z = { id: 'z', workflows: [{ id: 'z-t2i', kind: 't2i', tags: ['文生图'] }, { id: 'z-i2i', kind: 'i2i', tags: ['图生图'] }] }
  const h3 = { id: 'h3', workflows: [{ id: 'h3-t2v', kind: 't2v', tags: ['文生视频'] }, { id: 'h3-i2v', kind: 'i2v', modes: ['frames'], tags: ['图生视频'] }] }
  const active = { engine: { id: 'e-mix', models: [z, h3] }, model: z, workflow: z.workflows[0] }
  const registry = { capabilities: { 'e-mix': {
    t2i: { modelId: 'z' }, i2i: { modelId: 'z' }, t2v: { modelId: 'h3' }, i2v: { modelId: 'h3' }
  } } }
  const r = await import('../lib/runner.js')
  assert.equal(r.selectWorkflowTarget(registry, active, { task: 't2v' }).workflow.id, 'h3-t2v')
  assert.equal(r.selectWorkflowTarget(registry, active, { task: 'i2v' }).workflow.id, 'h3-i2v')
  assert.equal(r.selectWorkflowTarget(registry, active, { task: 'flf2v' }).workflow.id, 'h3-i2v')
  assert.equal(r.selectWorkflowTarget(registry, active, { task: 'i2i' }).workflow.id, 'z-i2i')
  assert.equal(r.selectWorkflowTarget(registry, active, { task: 't2i' }).workflow.id, 'z-t2i')
})

/* 5. 导演模式全流程 */
await test('director: init→assets→episode/segment→shot→ledger→validate→render→export', async () => {
  const { createDirectorProjectTool } = await import('../lib/director-tool.js')
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vision-director-'))
  try {
    const tool = createDirectorProjectTool({ cwd })
    const ex = async (a) => {
      const r = await tool.execute(a)
      assert.notEqual(r.ok, false, `director ${a.action} 失败：${r.text}`)
      return r
    }
    await ex({ action: 'init', title: '雨夜重逢', style: { tier: '写实电影感', prompt: '写实电影质感，低饱和冷调，柔和路灯' } })
    await ex({ action: 'upsert', kind: 'character', item: { id: 'CH-01', name: '小满', voice: '清冷少女音', look: '红裙，长发', prompt: '三视图：穿红裙的少女，全身，正面侧面背面，白底' } })
    // 未锁定角色 → validate 报错
    let v = await ex({ action: 'upsert', kind: 'episode', item: { id: 'EP-01', title: '第一集' } })
    await ex({ action: 'upsert', kind: 'segment', episodeId: 'EP-01', item: { id: 'SG-01', title: '巷口', fn: '交代', ambient: '雨声、远处车流', mode: 'reference' } })
    await ex({ action: 'upsert', kind: 'shot', item: { id: 'SH-01', episodeId: 'EP-01', segmentId: 'SG-01', index: 1, start: 0, end: 5, scale: '中景', cam: '平视 固定', space: '路灯下', act: '缓缓转身', face: '眉头微皱，看向画外', light: '暖黄路灯侧光', props: '黑伞', characterIds: ['CH-01'], sceneId: 'SC-01', dialogue: { speaker: 'CH-01', text: '谁在那里？', delivery: '警惕地' } } })
    v = await tool.execute({ action: 'validate' })
    assert.ok(v.ok === false && v.errors.some((e) => e.includes('E-ASSET')), '未锁定资产应触发 E-ASSET')
    await ex({ action: 'lock_asset', kind: 'character', id: 'CH-01', refs: ['refs/char01.png'] })
    await ex({ action: 'upsert', kind: 'scene', item: { id: 'SC-01', name: '巷口', anchors: ['路灯下'], desc: '雨夜巷口路灯', prompt: '空镜：雨夜巷口，路灯，湿地面，无人物' } })
    await ex({ action: 'lock_asset', kind: 'scene', id: 'SC-01', refs: ['refs/scene01.png'] })
    await ex({ action: 'upsert', kind: 'ledger', item: { shotId: 'SH-01', episodeId: 'EP-01', worldPos: '路灯下', facing: 'R', cameraFocus: '中景·小满', actionPhase: '转身中', heldProps: '黑伞', residue: '雨滴', effectStage: '无', lightTemp: '暖黄路灯', notes: '起始' } })
    // 关键帧：纯画面
    const kf = await ex({ action: 'render_keyframe', shotId: 'SH-01' })
    assert.ok(!/At \d{2}:\d{2}\.\d{3}|<d>|\[Shot/.test(kf.prompt), '关键帧不应含视频层语言')
    // 三方言
    const natural = await ex({ action: 'render_shot', shotId: 'SH-01', dialect: 'natural' })
    assert.ok(natural.prompt.includes('【动作与时间轴】'))
    const reference = await ex({ action: 'render_shot', shotId: 'SH-01', dialect: 'reference' })
    assert.ok(reference.mode === 'ref2v' && reference.dialect === 'reference')
    assert.ok(reference.prompt.includes('subject_definitions:') && reference.prompt.includes('<Subject 2> 为 <Picture 2> 中的场景（巷口）'))
    assert.ok(/小满用清冷少女音，警惕地说：<d>\[中文\] 谁在那里？<\/d>/.test(reference.prompt), '台词必须带角色+音色+<d>')
    assert.ok(reference.prompt.includes('overall_soundscape:\n雨声、远处车流'))
    const frames = await ex({ action: 'render_shot', shotId: 'SH-01', dialect: 'frames' })
    assert.ok(frames.prompt.startsWith('For the target video'))
    assert.ok(frames.prompt.includes('integrated_multimodal_description:'))
    // 校验与导出
    v = await ex({ action: 'validate' })
    assert.ok(v.ok, `最终校验应通过：${v.errors.join('; ')}`)
    const status = await ex({ action: 'status' })
    assert.ok(status.counts.shots >= 1)
    const exp = await ex({ action: 'export_series' })
    const series = JSON.parse(fs.readFileSync(exp.output, 'utf8'))
    assert.equal(series.characters.length, 1)
    assert.equal(series.episodes[0].segments[0].clips[0].dialect, 'frames')
    assert.ok(series.episodes[0].segments[0].clips[0].prompt.startsWith('For the target video'))
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})

/* 5b. 台账冲突检测 */
await test('director: ledger conflicts (prop disappearance / axis flip)', async () => {
  const d = await import('../lib/director.js')
  const project = d.emptyProject({ title: 't' })
  project.shots.push({ id: 'SH-01', index: 1, start: 0, end: 3, characterIds: [], episodeId: 'EP-01' })
  project.shots.push({ id: 'SH-02', index: 2, start: 3, end: 6, characterIds: [], episodeId: 'EP-01' })
  project.ledger.push({ shotId: 'SH-01', episodeId: 'EP-01', worldPos: '木案后', facing: 'L', cameraFocus: '中景', actionPhase: '递物', heldProps: '玉佩', residue: '', effectStage: '无', lightTemp: '暖光', notes: '' })
  project.ledger.push({ shotId: 'SH-02', episodeId: 'EP-01', worldPos: '木案后', facing: 'R', cameraFocus: '中景', actionPhase: '转身', heldProps: '', residue: '', effectStage: '无', lightTemp: '暖光', notes: '' })
  const r = d.checkLedger(project)
  assert.ok(r.warnings.some((w) => w.startsWith('W-PROP')), '道具消失应告警')
  assert.ok(r.warnings.some((w) => w.startsWith('W-AXIS')), '左右翻转应告警')
})

/* 6. 专题指南 */
await test('read_prompt_skill topics', async () => {
  const t = await import('../lib/skill-tool.js')
  const tool = t.createReadPromptSkillTool()
  for (const topic of ['video', 'edit', 'director', 'dialects']) {
    const r = await tool.execute({ topic })
    assert.ok(r.text && r.text.length > 200, `${topic} 指南内容过短`)
  }
const all = await tool.execute({ topic: 'all' })
  assert.ok(all.text.length > 1000)
  const img = await tool.execute({ full: false })
  assert.ok(img.text && img.path.endsWith('配图提示词生成SKILL.md'))
})

/* 7. 命名：配置目录与 API 前缀去 -ks + 旧目录继承 */
await test('naming: config dir & api path without -ks + legacy inheritance', async () => {
  const c = await import('../lib/config.js')
  assert.equal(path.basename(c.CONFIG_DIR), '.dsh-vision-generation')
  assert.equal(c.DEFAULT_CONFIG.apiPath, '/dsh-vision-generation/api')
  assert.deepEqual(c.PREVIOUS_CONFIG_DIRS.map((d) => path.basename(d)), ['.dsh-vision-generation-ks', '.dsh-image-generation-ks'])

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-vg-home-'))
  try {
    fs.mkdirSync(path.join(tmp, '.dsh-vision-generation-ks'), { recursive: true })
    fs.writeFileSync(
      path.join(tmp, '.dsh-vision-generation-ks', 'config.json'),
      JSON.stringify({ apiPath: '/custom/api', defaults: { steps: 7 } })
    )
    const configUrl = pathToFileURL(path.resolve('lib/config.js')).href
    const script = `import { readUserConfig, resolveConfig, CONFIG_DIR } from ${JSON.stringify(configUrl)}; console.log(JSON.stringify({ dir: CONFIG_DIR, cfg: readUserConfig(), resolved: resolveConfig({}).apiPath }))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: tmp, USERPROFILE: tmp },
      encoding: 'utf8'
    })
    assert.equal(r.status, 0, r.stderr)
    const out = JSON.parse(r.stdout.trim().split('\n').pop())
    assert.equal(path.resolve(out.dir), path.resolve(tmp, '.dsh-vision-generation'))
    assert.equal(out.cfg.apiPath, '/custom/api')
    assert.equal(out.cfg.defaults.steps, 7)
    assert.equal(out.resolved, '/custom/api')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

/* 汇总 */
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) { console.error('FAILED:', failed.map((f) => f.name).join(', ')); process.exit(1) }
