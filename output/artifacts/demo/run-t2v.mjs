import fs from 'node:fs'
import { createComposeVideoPromptsTool } from '../../../lib/prompt-tools.js'
import { createGenerateVideoTool } from '../../../lib/video-tool.js'
const cwd = process.cwd()
const brief = '清晨的海边，一只金色金毛犬沿着湿润的沙滩欢快地小跑，海浪轻轻拍打岸边，镜头跟着它缓缓推进，海浪声与风声，暖色朝阳。'
const promptR = await createComposeVideoPromptsTool({}).execute({ action: 'compose', mode: 't2v', dialect: 'frames', duration: 5, ratio: '16:9', audio: true, style: '写实电影质感', lighting: '清晨黄金时刻侧逆光', camera: { shot: '中景', move: '缓慢跟拍' }, brief })
fs.writeFileSync('output/artifacts/t2v/prompt.json', JSON.stringify({ brief, prompt: promptR.prompt, negative_prompt: promptR.negative_prompt, constraints: promptR.constraints, checks: promptR.checks, dialect: promptR.dialect, natural_prompt: promptR.natural_prompt }, null, 2))
const tool = createGenerateVideoTool({})
const r = await tool.execute({ prompt: promptR.prompt, negative_prompt: promptR.negative_prompt, task: 't2v', duration: 5, fps: 24, resolution: '480P', aspect_ratio: '16:9', seed: 20261223, output_path: cwd + '/output/test-t2v.mp4', timeout_ms: 1500000 }, { agent: { cwd } })
fs.writeFileSync('output/artifacts/t2v/result.json', JSON.stringify({ success: r.success, state: r.state, path: r.path, files: r.files, text: String(r.text), error: r.error, seed: r.seed, prompt_id: r.prompt_id, duration_ms: r.duration_ms, sidecar: r.sidecar, workflow: r.workflow, engine: r.engine, model: r.model }, null, 2))
console.log('RESULT', JSON.stringify({ success: r.success, path: r.path, duration_ms: r.duration_ms, text: String(r.text).slice(0, 600), error: r.error }, null, 2))
