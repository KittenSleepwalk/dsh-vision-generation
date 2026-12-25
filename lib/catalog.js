/**
 * 候选目录：框架 + 模型。
 *
 * 目标不是“内置一份永远正确的清单”，而是：
 * - 常见选择有稳定条目（离线也能用）；
 * - 在线时用 GitHub/HuggingFace 刷新版本与文件列表；
 * - 找不到时明确标记 needsMapping，让模型/用户决定，而不是编造文件名。
 */

const HF_MIRROR = 'https://hf-mirror.com'
const GITHUB_API = 'https://api.github.com'

const CATALOG_TTL_MS = 10 * 60 * 1000
const cache = new Map()

function cached(key, fn) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return hit.value
  const value = fn()
  cache.set(key, { at: Date.now(), value })
  return value
}

async function fetchJson(url, timeoutMs = 12000) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'dsh-vision-generation' },
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`)
  return response.json()
}

function familyFromText(text) {
  const value = String(text || '').toLowerCase()
  if (value.includes('z-image') || value.includes('z_image') || value.includes('zimage')) return 'z-image'
  if (value.includes('qwen')) return 'qwen-image'
  if (value.includes('flux')) return 'flux'
  if (value.includes('sdxl') || value.includes('stable-diffusion-xl')) return 'sdxl'
  if (value.includes('sd15') || value.includes('stable-diffusion-v1') || value.includes('sd-v1')) return 'sd15'
  return 'generic'
}

/**
 * 已知框架。install 只对 ComfyUI 做自动化；其他先保留为“可安装但需适配器”。
 */
export const FRAMEWORKS = [
  {
    id: 'comfyui',
    name: 'ComfyUI',
    adapter: 'comfyui',
    adapterReady: true,
    repo: 'Comfy-Org/ComfyUI',
    homepage: 'https://github.com/Comfy-Org/ComfyUI',
    latest: 'v0.48.0',
    minVramGb: 4,
    mode: 'local',
    license: 'GPL-3.0',
    strengths: ['节点图 HTTP API 最成熟', '模型/工作流生态最大', '本插件一等适配'],
    weaknesses: ['需要自己管 Python/显卡驱动', '原生界面偏工程化'],
    install: {
      type: 'portable-7z',
      platform: 'win32-x64',
      url: 'https://github.com/Comfy-Org/ComfyUI/releases/download/v0.48.0/ComfyUI_windows_portable_nvidia.7z',
      mirrors: ['https://gh-proxy.com/https://github.com/Comfy-Org/ComfyUI/releases/download/v0.48.0/ComfyUI_windows_portable_nvidia.7z'],
      filename: 'ComfyUI_windows_portable_nvidia.7z',
      sizeBytes: 2049102226,
      sha256: null
    }
  },
  {
    id: 'invokeai',
    name: 'InvokeAI',
    adapter: 'invokeai',
    adapterReady: false,
    repo: 'invoke-ai/InvokeAI',
    homepage: 'https://github.com/invoke-ai/InvokeAI',
    latest: null,
    minVramGb: 8,
    mode: 'service',
    license: 'Apache-2.0',
    strengths: ['面向画师的统一画布', '模型管理/队列完善'],
    weaknesses: ['REST API 与 ComfyUI 不兼容', '需要单独写适配器'],
    install: null
  },
  {
    id: 'swarmui',
    name: 'SwarmUI',
    adapter: 'swarmui',
    adapterReady: false,
    repo: 'mcmonkeyprojects/SwarmUI',
    homepage: 'https://github.com/mcmonkeyprojects/SwarmUI',
    latest: null,
    minVramGb: 8,
    mode: 'service',
    license: 'MIT',
    strengths: ['多用户/队列/前端友好', '底层可接 ComfyUI 后端'],
    weaknesses: ['自带工作流语言', 'API 与 ComfyUI 不同'],
    install: null
  },
  {
    id: 'forge',
    name: 'Stable Diffusion WebUI Forge',
    adapter: 'forge',
    adapterReady: false,
    repo: 'lllyasviel/stable-diffusion-webui-forge',
    homepage: 'https://github.com/lllyasviel/stable-diffusion-webui-forge',
    latest: null,
    minVramGb: 6,
    mode: 'service',
    license: 'AGPL-3.0',
    strengths: ['低显存优化好', '上手简单'],
    weaknesses: ['API 面窄，工作流能力弱', '不是节点图引擎'],
    install: null
  }
]

/**
 * 已知模型条目。files 的路径是仓库内相对路径；安装时按角色落到引擎目录。
 */
export const MODELS = [
  {
    id: 'z-image-turbo-int8',
    name: 'Z-Image Turbo INT8',
    family: 'z-image',
    repo: 'Comfy-Org/z_image_turbo',
    minVramGb: 12,
    minRamGb: 24,
    minDiskGb: 20,
    quality: 'high',
    notes: '6B 蒸馏模型，8 步出图，官方称可在 16GB 显存内运行；INT8 权重 + FP8 文本编码器，约 12GB 下载，是当前 16GB 卡上速度/质量最平衡的选择。',
    files: {
      unet: 'split_files/diffusion_models/z_image_turbo_int8_convrot.safetensors',
      clip: 'split_files/text_encoders/qwen_3_4b_fp8_mixed.safetensors',
      vae: 'split_files/vae/ae.safetensors'
    }
  },
  {
    id: 'qwen-image-2.1-int8',
    name: 'Qwen-Image 2.1 INT8',
    family: 'qwen-image',
    repo: 'Comfy-Org/Qwen-Image-2.1',
    minVramGb: 12,
    minRamGb: 24,
    minDiskGb: 30,
    quality: 'balanced',
    notes: '16GB 显存的稳妥选择；权重约 20GB 级，首次下载较久。',
    files: {
      unet: 'diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
      clip: 'text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      vae: 'vae/qwen_image_2.1_vae_bf16.safetensors'
    }
  },
  {
    id: 'qwen-image-2.1-turbo',
    name: 'Qwen-Image 2.1 Turbo INT8',
    family: 'qwen-image',
    repo: 'Comfy-Org/Qwen-Image-2.1',
    minVramGb: 10,
    minRamGb: 24,
    minDiskGb: 30,
    quality: 'fast',
    notes: 'Turbo 变体，适合先跑通；质量略低于标准版。',
    files: {
      unet: 'diffusion_models/qwen_image_2.1_turbo_int8_convrot.safetensors',
      clip: 'text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      vae: 'vae/qwen_image_2.1_vae_bf16.safetensors'
    }
  },
  {
    id: 'qwen-image-2512-fp8',
    name: 'Qwen-Image 2512 FP8',
    family: 'qwen-image',
    repo: 'Comfy-Org/Qwen-Image',
    minVramGb: 24,
    minRamGb: 32,
    minDiskGb: 35,
    quality: 'high',
    notes: '2512 版 split_files 结构；ComfyUI 直接加载 fp8 单文件。',
    files: {
      unet: 'split_files/diffusion_models/qwen_image_2512_fp8_e4m3fn.safetensors',
      clip: 'split_files/text_encoders/qwen_2.5_vl_7b_fp8_scaled.safetensors',
      vae: 'split_files/vae/qwen_image_vae.safetensors'
    }
  },
  {
    id: 'sdxl-base-1.0',
    name: 'SDXL Base 1.0',
    family: 'sdxl',
    repo: 'stabilityai/stable-diffusion-xl-base-1.0',
    minVramGb: 8,
    minRamGb: 16,
    minDiskGb: 10,
    quality: 'balanced',
    notes: '单 checkpoint，生态成熟；作为非 Qwen 家族的验证项。',
    files: { checkpoint: 'sd_xl_base_1.0.safetensors' }
  },
  {
    id: 'sd15-v1-5',
    name: 'Stable Diffusion 1.5',
    family: 'sd15',
    repo: 'stable-diffusion-v1-5/stable-diffusion-v1-5',
    minVramGb: 4,
    minRamGb: 8,
    minDiskGb: 5,
    quality: 'legacy',
    notes: '低显存兜底；质量与提示词遵循已落后。',
    files: { checkpoint: 'v1-5-pruned-emaonly.safetensors' }
  },
  {
    id: 'minimax-h3-fl2va-int8',
    name: 'MiniMax H3 FL2VA INT8（视频 + 音频）',
    family: 'film',
    repo: 'Comfy-Org/MiniMax-H3',
    minVramGb: 12,
    minRamGb: 28,
    minDiskGb: 46,
    quality: 'high',
    notes: 'MiniMax H3 FL2VA 文生/图生视频 + 同步音频：int8 主模型 20.97GB + NVFP4 文本编码器 15.69GB + 视频/音频 VAE 3.4GB + 4 步 Turbo LoRA 1.96GB。16GB 显存需 ComfyUI 动态显存卸载（DynamicVRAM），建议 480P/5s 起测。',
    files: {
      unet: 'diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors',
      text_encoder: 'text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
      video_vae: 'vae/minimax_h3_video_vae_int8_convrot.safetensors',
      audio_vae: 'vae/minimax_h3_audio_vae_fp32.safetensors',
      lora1: 'loras/minimax_h3_fl2v_turbo_4step_v1.0_768p_comfyui_bf16.safetensors'
    }
  }
]

async function latestGithubRelease(repo, timeoutMs = 8000) {
  try {
    const data = await fetchJson(`${GITHUB_API}/repos/${repo}/releases/latest`, timeoutMs)
    return {
      tag: data.tag_name || null,
      publishedAt: data.published_at || null,
      assets: Array.isArray(data.assets)
        ? data.assets.map((asset) => ({
            name: asset.name,
            size: asset.size,
            url: asset.browser_download_url,
            digest: asset.digest || null
          }))
        : []
    }
  } catch {
    return null
  }
}

function pickPortableAsset(assets) {
  if (!Array.isArray(assets)) return null
  return assets.find((asset) => /windows_portable_nvidia.*\.7z$/i.test(asset.name))
    || assets.find((asset) => /windows.*portable.*\.7z$/i.test(asset.name))
    || assets.find((asset) => /windows.*\.7z$/i.test(asset.name))
    || null
}

/**
 * 框架候选：内置条目 + 在线刷新最新版本（失败就保留内置值）。
 * @param {{query?:string, online?:boolean, limit?:number}} [options]
 */
export async function searchFrameworks(options = {}) {
  const query = String(options.query || '').trim().toLowerCase()
  const online = options.online !== false
  const frameworks = FRAMEWORKS.map((item) => ({ ...item }))
  if (online) {
    await Promise.all(frameworks.map(async (framework) => {
      const release = await latestGithubRelease(framework.repo)
      if (!release) return
      framework.latest = release.tag || framework.latest
      framework.releasePublishedAt = release.publishedAt
      const asset = pickPortableAsset(release.assets)
      if (asset && framework.id === 'comfyui') {
        framework.install = {
          ...(framework.install || {}),
          type: 'portable-7z',
          platform: 'win32-x64',
          url: asset.url,
          mirrors: [`https://gh-proxy.com/${asset.url}`],
          filename: asset.name,
          sizeBytes: asset.size,
          digest: asset.digest || null
        }
      }
    }))
  }
  const filtered = query
    ? frameworks.filter((framework) => `${framework.id} ${framework.name} ${framework.strengths.join(' ')}`.toLowerCase().includes(query))
    : frameworks
  return filtered.slice(0, Math.max(1, Number(options.limit) || 10)).map((framework) => ({
    ...framework,
    installable: Boolean(framework.install),
    note: framework.adapterReady ? '可直接安装/连接' : '已收录，但适配器尚未实现；选择后需手工配置或等后续版本'
  }))
}

/**
 * 列仓库里的 safetensors/ckpt，并按角色粗分。
 * @param {string} repo
 * @param {{online?:boolean}} [options]
 */
export async function listRepoFiles(repo, options = {}) {
  if (!repo) throw new Error('repo 不能为空')
  if (options.online === false) throw new Error('离线模式不能列仓库文件')
  const data = await fetchJson(`${HF_MIRROR}/api/models/${repo}`)
  const siblings = Array.isArray(data.siblings) ? data.siblings.map((item) => item.rfilename).filter(Boolean) : []
  const weights = siblings.filter((name) => /\.(safetensors|ckpt)$/i.test(name))
  const byRole = { unet: [], clip: [], vae: [], checkpoint: [] }
  for (const name of weights) {
    const lower = name.toLowerCase()
    if (lower.includes('vae')) byRole.vae.push(name)
    else if (lower.includes('text_encoder') || lower.includes('clip') || lower.includes('qwen') && lower.includes('vl')) byRole.clip.push(name)
    else if (lower.includes('diffusion_models') || lower.includes('unet')) byRole.unet.push(name)
    else byRole.checkpoint.push(name)
  }
  return { repo, files: weights, byRole }
}

function chooseByPreference(list, preferences) {
  for (const preference of preferences) {
    const found = list.find((name) => preference.test(name))
    if (found) return found
  }
  return null
}

/**
 * 给一个仓库推荐角色→文件；推荐不出来就返回 null，让调用方标记 needsMapping。
 * @param {string} repo
 * @param {string} family
 */
export async function recommendModelFiles(repo, family) {
  const listing = await listRepoFiles(repo)
  const lower = String(repo || '').toLowerCase()
  if (family === 'z-image' || lower.includes('z_image') || lower.includes('z-image')) {
    const unet = chooseByPreference(listing.byRole.unet, [
      /z_image_turbo_int8_convrot/i,
      /z_image_turbo_bf16/i,
      /z_image_turbo.*\.safetensors$/i
    ])
    const clip = chooseByPreference(listing.byRole.clip, [
      /qwen_3_4b_fp8_mixed/i,
      /qwen_3_4b\.safetensors$/i,
      /qwen_3_4b.*\.safetensors$/i
    ])
    const vae = chooseByPreference(listing.byRole.vae, [/ae\.safetensors$/i])
    if (unet && clip && vae) return { unet, clip, vae }
    return null
  }
  if (family === 'qwen-image' || lower.includes('qwen-image')) {
    const unet = chooseByPreference(listing.byRole.unet, [
      /qwen_image_2\.1_int8_convrot/i,
      /qwen_image_2\.1_bf16/i,
      /qwen_image_2512_fp8/i,
      /qwen_image_2512_bf16/i,
      /qwen_image.*\.safetensors$/i
    ])
    const clip = chooseByPreference(listing.byRole.clip, [
      /qwen3vl_8b_int8_convrot/i,
      /qwen3vl_8b_w4a8/i,
      /qwen_2\.5_vl_7b_fp8_scaled/i,
      /qwen.*vl.*\.safetensors$/i
    ])
    const vae = chooseByPreference(listing.byRole.vae, [
      /qwen_image_2\.1_vae_bf16/i,
      /qwen_image_vae/i
    ])
    if (unet && clip && vae) return { unet, clip, vae }
    return null
  }
  if (family === 'sdxl') {
    const checkpoint = chooseByPreference([...listing.byRole.checkpoint, ...listing.byRole.unet], [/sd_xl_base_1\.0\.safetensors$/i, /sdxl.*\.safetensors$/i])
    return checkpoint ? { checkpoint } : null
  }
  if (family === 'sd15') {
    const checkpoint = chooseByPreference([...listing.byRole.checkpoint, ...listing.byRole.unet], [/v1-5-pruned-emaonly\.safetensors$/i, /\.safetensors$/i])
    return checkpoint ? { checkpoint } : null
  }
  return null
}

/**
 * 在线模型搜索：先匹配内置条目，再查 HuggingFace 镜像。
 * 搜索结果的 files 可能为空（needsMapping=true），安装前必须补映射。
 */
export async function searchModels(options = {}) {
  const query = String(options.query || '').trim().toLowerCase()
  const family = options.family || null
  const limit = Math.max(1, Math.min(20, Number(options.limit) || 10))
  const hardware = options.hardware || null
  const online = options.online !== false

  const curated = MODELS
    .filter((model) => (family ? model.family === family : true))
    .filter((model) => !query || `${model.id} ${model.name} ${model.family} ${model.notes}`.toLowerCase().includes(query))
    .map((model) => ({ ...model, source: 'curated', needsMapping: false, adapterReady: true }))

  if (curated.length >= limit || online === false) {
    return { models: rankModels(curated, hardware).slice(0, limit), sources: ['curated'] }
  }

  let remote = []
  if (query) {
    try {
      const url = `${HF_MIRROR}/api/models?search=${encodeURIComponent(query)}&limit=${Math.min(20, limit * 2)}&full=true&sort=downloads&direction=-1`
      const data = await fetchJson(url)
      if (Array.isArray(data)) {
        remote = data.map((item) => {
          const repo = item.id || item.modelId
          const fam = family || familyFromText(`${repo} ${(item.tags || []).join(' ')}`)
          return {
            id: `hf-${String(repo).replace(/[^A-Za-z0-9_-]+/g, '-').toLowerCase()}`,
            name: repo,
            family: fam,
            repo,
            minVramGb: fam === 'qwen-image' ? 12 : fam === 'sdxl' ? 8 : fam === 'sd15' ? 4 : null,
            quality: 'unknown',
            notes: '来自 HuggingFace 镜像搜索；安装前需要确认文件映射。',
            files: {},
            source: 'huggingface',
            needsMapping: true,
            downloads: item.downloads || 0,
            likes: item.likes || 0
          }
        })
      }
    } catch {
      remote = []
    }
  }

  const all = [...curated, ...remote.filter((item) => !curated.some((existing) => existing.repo === item.repo))]
  return { models: rankModels(all, hardware).slice(0, limit), sources: remote.length ? ['curated', 'huggingface'] : ['curated'] }
}

/**
 * 按“能不能跑”优先，再按质量/下载量排。
 */
export function rankModels(models, hardware) {
  const list = Array.isArray(models) ? models.map((model) => ({ ...model })) : []
  for (const model of list) {
    if (!hardware || model.minVramGb == null) {
      model.fits = null
    } else {
      const have = Number(hardware.totalVramMb)
      model.fits = Number.isFinite(have) && have > 0 ? have >= model.minVramGb * 1024 : null
    }
    model.rank = (model.fits === true ? 1000 : model.fits === false ? -1000 : 0)
      + (model.quality === 'high' ? 30 : model.quality === 'balanced' ? 20 : model.quality === 'fast' ? 10 : 0)
      + Math.min(50, Math.log10((model.downloads || 0) + 1) * 10)
  }
  return list.sort((a, b) => b.rank - a.rank)
}

/**
 * 一次性取“框架 + 模型”候选，供空注册表/硬件不支持/用户要求换新时使用。
 */
export async function searchCatalog(options = {}) {
  const [frameworks, modelResult] = await Promise.all([
    searchFrameworks({ query: options.query, online: options.online, limit: options.limit }),
    searchModels(options)
  ])
  return {
    fetchedAt: new Date().toISOString(),
    frameworks,
    models: modelResult.models,
    sources: ['curated', ...modelResult.sources.filter((source) => source !== 'curated')],
    hardware: options.hardware || null,
    notes: [
      '内置条目离线可用；在线刷新失败时保留内置版本。',
      '非 ComfyUI 框架已收录，但适配器尚未实现，安装/连接前请确认。'
    ]
  }
}

export function clearCatalogCache() {
  cache.clear()
}
