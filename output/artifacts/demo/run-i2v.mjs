import fs from 'node:fs'
import { createComposeVideoPromptsTool } from '../../../lib/prompt-tools.js'
import { createGenerateVideoTool } from '../../../lib/video-tool.js'
const cwd = process.cwd()
const firstFrame = cwd + '/output/z-image-t2i.png'
const brief = '窗台上的橘猫缓缓抬起头望向窗外，镜头极缓慢推近。环境声：远处轻微的风声与窗玻璃轻响。'
const promptR = await createComposeVideoPromptsTool({}).execute({ action: 'compose', mode: 'i2v', dialect: 'frames', duration: 5, ratio: '1:1', audio: true, first_frame: '窗台上的橘猫', style: '写实电影质感', lighting: '午后暖阳透过玻璃', camera: { shot: '中近景', angle: '平视', lens: '50mm', move: '极缓慢推近' }, brief })
fs.writeFileSync('output/artifacts/i2v/prompt.json', JSON.stringify({ brief, first_frame: firstFrame, prompt: promptR.prompt, negative_prompt: promptR.negative_prompt, constraints: promptR.constraints, checks: promptR.checks, dialect: promptR.dialect, natural_prompt: promptR.natural_prompt }, null, 2))
const tool = createGenerateVideoTool({})
const r = await tool.execute({ prompt: promptR.prompt, negative_prompt: promptR.negative_prompt, task: 'i2v', first_frame: firstFrame, duration: 5, fps: 24, resolution: '480P', aspect_ratio: '1:1', seed: 20261224, output_path: cwd + '/output/test-i2v.mp4', timeout_ms: 1500000 }, { agent: { cwd } })
fs.writeFileSync('output/artifacts/i2v/result.json', JSON.stringify({ success: r.success, state: r.state, path: r.path, files: r.files, text: String(r.text), error: r.error, seed: r.seed, prompt_id: r.prompt_id, duration_ms: r.duration_ms, sidecar: r.sidecar, workflow: r.workflow, engine: r.engine, model: r.model }, null, 2))
console.log('RESULT', JSON.stringify({ success: r.success, path: r.path, duration_ms: r.duration_ms, text: String(r.text).slice(0, 600), error: r.error }, null, 2))
