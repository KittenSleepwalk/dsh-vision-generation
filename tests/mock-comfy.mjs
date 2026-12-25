/**
 * 最小 ComfyUI 模拟服务：只实现适配器/校验器/运行器需要的 HTTP 面。
 * 用于在没有 GPU、没有真实权重的机器上验证“工作流 IR → 原生图 → 提交 → 取回”。
 */

import http from 'node:http'
import zlib from 'node:zlib'

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBuf, data])
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  typeBuf.copy(out, 4)
  data.copy(out, 8)
  out.writeUInt32BE(crc32(body), 8 + data.length)
  return out
}

/** 生成一张 1024×1024 RGBA PNG，并塞入 tEXt 块让文件大于门禁的 8KB。 */
export function mockPng(width = 1024, height = 1024) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const idat = zlib.deflateSync(Buffer.alloc(width * height * 4, 180))
  const text = Buffer.concat([Buffer.from('Comment\0', 'ascii'), Buffer.alloc(12000, 65)])
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('tEXt', text),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const MODEL_FILES = {
  unet: 'qwen_image_2.1_int8_convrot.safetensors',
  clip: 'qwen3vl_8b_int8_convrot.safetensors',
  vae: 'qwen_image_2.1_vae_bf16.safetensors'
}

function nodeInfo(classType) {
  const required = {}
  const optional = {}
  const output = []
  switch (classType) {
    case 'UNETLoader':
      required.unet_name = [[MODEL_FILES.unet]]
      optional.weight_dtype = [['default', 'fp8_e4m3fn']]
      output.push('MODEL')
      break
    case 'CLIPLoader':
      required.clip_name = [[MODEL_FILES.clip]]
      required.type = [['qwen_image']]
      optional.device = [['default']]
      output.push('CLIP')
      break
    case 'VAELoader':
      required.vae_name = [[MODEL_FILES.vae]]
      output.push('VAE')
      break
    case 'TextEncodeQwenImage21':
      required.clip = ['CLIP']
      required.prompt = ['STRING']
      optional.negative_prompt = ['STRING']
      optional.resolution = ['INT', { default: 1024 }]
      output.push('CONDITIONING', 'CONDITIONING')
      break
    case 'EmptyLatentImage':
      required.width = ['INT', { default: 512, min: 16, max: 16384 }]
      required.height = ['INT', { default: 512, min: 16, max: 16384 }]
      required.batch_size = ['INT', { default: 1, min: 1, max: 64 }]
      output.push('LATENT')
      break
    case 'KSampler':
      required.seed = ['INT', { default: 0, min: 0, max: 0xffffffffffff }]
      required.steps = ['INT', { default: 20, min: 1, max: 150 }]
      required.cfg = ['FLOAT', { default: 7, min: 0, max: 30 }]
      required.sampler_name = [['euler', 'dpmpp_2m', 'dpmpp_2m_sde']]
      required.scheduler = [['simple', 'karras', 'normal']]
      required.denoise = ['FLOAT', { default: 1, min: 0, max: 1 }]
      required.model = ['MODEL']
      required.positive = ['CONDITIONING']
      required.negative = ['CONDITIONING']
      required.latent_image = ['LATENT']
      output.push('LATENT')
      break
    case 'VAEDecode':
      required.samples = ['LATENT']
      required.vae = ['VAE']
      output.push('IMAGE')
      break
    case 'PreviewImage':
      required.images = ['IMAGE']
      break
    default:
      required.images = ['IMAGE']
  }
  return { input: { required, optional }, output, name: classType }
}

const CLASSES = Object.keys({
  UNETLoader: 1,
  CLIPLoader: 1,
  VAELoader: 1,
  TextEncodeQwenImage21: 1,
  EmptyLatentImage: 1,
  KSampler: 1,
  VAEDecode: 1,
  PreviewImage: 1
})

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

/**
 * @param {object} [options]
 * @param {number} [options.port] 0 = 随机端口
 * @returns {Promise<{baseUrl:string, close:()=>Promise<void>, requests:object[]}>}
 */
export async function startMockComfy(options = {}) {
  const requests = []
  const png = mockPng()
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push({ method: req.method, path: url.pathname })
    if (url.pathname === '/system_stats') {
      json(res, 200, {
        system: {
          comfyui_version: '0.48.0-mock',
          python_version: '3.12.10',
          pytorch_version: '2.9.0',
          ram_total: 32 * 1024 ** 3,
          ram_free: 20 * 1024 ** 3
        },
        devices: [{ name: 'Mock GPU', vram_total: 16 * 1024 ** 3, vram_free: 15 * 1024 ** 3 }]
      })
      return
    }
    if (url.pathname === '/object_info') {
      json(res, 200, Object.fromEntries(CLASSES.map((name) => [name, nodeInfo(name)])))
      return
    }
    if (url.pathname.startsWith('/object_info/')) {
      const name = decodeURIComponent(url.pathname.slice('/object_info/'.length))
      if (!CLASSES.includes(name)) return json(res, 404, { error: `no node ${name}` })
      json(res, 200, { [name]: nodeInfo(name) })
      return
    }
    if (url.pathname === '/prompt' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        let parsed = null
        try { parsed = JSON.parse(body) } catch { /* ignore */ }
        if (!parsed || !parsed.prompt) return json(res, 400, { error: 'bad prompt' })
        json(res, 200, { prompt_id: 'mock-prompt-1' })
      })
      return
    }
    if (url.pathname === '/history/mock-prompt-1') {
      json(res, 200, {
        'mock-prompt-1': {
          status: { status_str: 'success', completed: true },
          outputs: { save: { images: [{ filename: 'mock.png', subfolder: '', type: 'output' }] } }
        }
      })
      return
    }
    if (url.pathname === '/view') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length })
      res.end(png)
      return
    }
    if (url.pathname === '/free' || url.pathname === '/interrupt') {
      json(res, 200, {})
      return
    }
    json(res, 404, { error: `unknown ${url.pathname}` })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port || 0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  }
}
