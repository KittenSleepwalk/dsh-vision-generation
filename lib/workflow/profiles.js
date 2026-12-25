/**
 * 模型 family → 引擎节点映射。
 *
 * 这里是“换模型只改配置、不改工具”的关键：新增一个模型家族时，
 * 优先加一条 profile；只有当引擎出现全新的 op 时，才需要改编译器。
 *
 * 字段说明：
 *   loader: 'unet' 三件套 / 'checkpoint' 整合包
 *   unet/clip/vae: 单文件加载节点（仅 loader=unet 用）
 *   checkpoint: 整合包加载节点（仅 loader=checkpoint 用）
 *   text: 提示词编码节点；single=true 表示正负向合并在一个节点里
 *   defaults: 该家族推荐参数
 *   minVramGb: 粗估最低显存（用于预检，不替代实测）
 */

export const PROFILES = {
  'qwen-image': {
    id: 'qwen-image',
    label: 'Qwen-Image 2.x',
    aliases: ['qwen', 'qwen-image-2.1', 'qwen-image-2512', 'qwen_image'],
    loader: 'unet',
    unet: {
      class: 'UNETLoader',
      inputs: { unet_name: '$file', weight_dtype: 'default' }
    },
    clip: {
      class: 'CLIPLoader',
      inputs: { clip_name: '$file', type: 'qwen_image', device: 'default' }
    },
    vae: {
      class: 'VAELoader',
      inputs: { vae_name: '$file' }
    },
    text: {
      class: 'TextEncodeQwenImage21',
      single: true,
      inputs: { clip: '$clip', prompt: '$positive', negative_prompt: '$negative', resolution: 1024 },
      outputs: { positive: 0, negative: 1 }
    },
    negative: 'text',
    defaults: { width: 1024, height: 1024, steps: 40, cfg: 1, sampler: 'euler', scheduler: 'simple' },
    minVramGb: 12,
    requiredFiles: ['unet', 'clip', 'vae']
  },

  'z-image': {
    id: 'z-image',
    label: 'Z-Image',
    aliases: ['z-image-turbo', 'z_image', 'zimage', 'tongyi-z-image'],
    loader: 'unet',
    unet: {
      class: 'UNETLoader',
      inputs: { unet_name: '$file', weight_dtype: 'default' }
    },
    clip: {
      class: 'CLIPLoader',
      inputs: { clip_name: '$file', type: 'lumina2', device: 'default' }
    },
    vae: {
      class: 'VAELoader',
      inputs: { vae_name: '$file' }
    },
    text: {
      class: 'CLIPTextEncode',
      single: false,
      inputs: { clip: '$clip', text: '$text' },
      outputs: { positive: 0, negative: 0 }
    },
    negative: 'zero_out',
    sampling: {
      class: 'ModelSamplingAuraFlow',
      shift: 3
    },
    latent: {
      class: 'EmptySD3LatentImage'
    },
    defaults: { width: 1024, height: 1024, steps: 8, cfg: 1, sampler: 'res_multistep', scheduler: 'simple' },
    minVramGb: 12,
    requiredFiles: ['unet', 'clip', 'vae']
  },

  sdxl: {
    id: 'sdxl',
    label: 'SDXL',
    aliases: ['stable-diffusion-xl', 'sd-xl', 'sd_xl'],
    loader: 'checkpoint',
    checkpoint: {
      class: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: '$file' }
    },
    text: {
      class: 'CLIPTextEncode',
      single: false,
      inputs: { clip: '$clip', text: '$text' },
      outputs: { positive: 0, negative: 0 }
    },
    defaults: { width: 1024, height: 1024, steps: 30, cfg: 7, sampler: 'dpmpp_2m', scheduler: 'karras' },
    minVramGb: 8,
    requiredFiles: ['checkpoint']
  },

  sd15: {
    id: 'sd15',
    label: 'SD 1.5',
    aliases: ['sd-1.5', 'stable-diffusion-v1-5', 'sd1.5'],
    loader: 'checkpoint',
    checkpoint: {
      class: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: '$file' }
    },
    text: {
      class: 'CLIPTextEncode',
      single: false,
      inputs: { clip: '$clip', text: '$text' },
      outputs: { positive: 0, negative: 0 }
    },
    defaults: { width: 512, height: 512, steps: 25, cfg: 7, sampler: 'dpmpp_2m', scheduler: 'karras' },
    minVramGb: 4,
    requiredFiles: ['checkpoint']
  },

  /** 未知家族也能跑“整合包 + CLIPTextEncode”的通用图；不够用时走原生图逃生口。 */
  generic: {
    id: 'generic',
    label: '通用整合包（未知家族）',
    aliases: ['unknown', 'auto'],
    loader: 'checkpoint',
    checkpoint: {
      class: 'CheckpointLoaderSimple',
      inputs: { ckpt_name: '$file' }
    },
    text: {
      class: 'CLIPTextEncode',
      single: false,
      inputs: { clip: '$clip', text: '$text' },
      outputs: { positive: 0, negative: 0 }
    },
    defaults: { width: 1024, height: 1024, steps: 30, cfg: 7, sampler: 'dpmpp_2m', scheduler: 'karras' },
    minVramGb: 8,
    requiredFiles: ['checkpoint']
  }
}

export function listProfiles() {
  return Object.values(PROFILES).map((profile) => ({
    id: profile.id,
    label: profile.label,
    aliases: profile.aliases,
    minVramGb: profile.minVramGb,
    requiredFiles: profile.requiredFiles
  }))
}

export function profileForFamily(family) {
  const key = String(family || '').trim().toLowerCase()
  if (!key) return null
  if (PROFILES[key]) return PROFILES[key]
  for (const profile of Object.values(PROFILES)) {
    if ((profile.aliases || []).some((alias) => alias.toLowerCase() === key)) return profile
  }
  return null
}

/** 迁移旧配置时，默认按 Qwen 三件套解析。 */
export function profileForModel(model) {
  return profileForFamily(model && model.family) || PROFILES.generic
}
