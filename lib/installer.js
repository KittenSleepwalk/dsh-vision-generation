/**
 * 安装器：把“下载框架 + 下载模型”落成文件。
 *
 * 只负责文件系统；是否该装、装哪个由 preflight/引擎工具决定。
 * ComfyUI 便携包是 7z，Windows 用 7zr/7z 解压；没有 7z 时自动下载 7zr.exe。
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { CONFIG_DIR } from './config.js'
import { downloadToFile } from './models.js'
import { CODES, ImagePluginError } from './errors.js'
import { resolveComfyLayout } from './engines/comfyui.js'

const execFileAsync = promisify(execFile)

const DOWNLOAD_DIR = path.join(CONFIG_DIR, 'downloads')
const TOOLS_DIR = path.join(CONFIG_DIR, 'tools')
const ENGINES_DIR = path.join(CONFIG_DIR, 'engines')

const PROGRAM_FILES = process.env.ProgramFiles || process.env.ProgramW6432 || ''
const PROGRAM_FILES_X86 = process.env['ProgramFiles(x86)'] || ''

const SEVEN_ZIP_CANDIDATES = [
  '7z.exe',
  '7za.exe',
  '7zr.exe',
  ...(PROGRAM_FILES ? [path.join(PROGRAM_FILES, '7-Zip', '7z.exe')] : []),
  ...(PROGRAM_FILES_X86 ? [path.join(PROGRAM_FILES_X86, '7-Zip', '7z.exe')] : []),
  path.join(TOOLS_DIR, '7zr.exe')
]

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

async function find7z() {
  for (const candidate of SEVEN_ZIP_CANDIDATES) {
    if (candidate.includes('\\') && !fs.existsSync(candidate)) continue
    try {
      await execFileAsync(candidate, ['i'], { timeout: 10000, windowsHide: true })
      return candidate
    } catch {
      // 继续
    }
  }
  return null
}

async function ensure7z(onProgress) {
  const found = await find7z()
  if (found) return found
  ensureDir(TOOLS_DIR)
  const target = path.join(TOOLS_DIR, '7zr.exe')
  if (fs.existsSync(target) && fs.statSync(target).size > 100_000) return target
  if (onProgress) onProgress({ phase: 'download-7z', message: '下载 7zr.exe（解压 ComfyUI 便携包用）' })
  const url = 'https://www.7-zip.org/a/7zr.exe'
  await downloadToFile(url, target, {
    onProgress: (written, total) => {
      if (onProgress) onProgress({ phase: 'download-7z', downloadedBytes: written, totalBytes: total })
    }
  })
  if (!fs.existsSync(target) || fs.statSync(target).size < 100_000) {
    throw new ImagePluginError(
      CODES.SERVER_START_FAILED,
      '7zr.exe 下载失败或文件不完整',
      '手动安装 7-Zip，或把 7z.exe 加入 PATH 后重试'
    )
  }
  return target
}

/**
 * Windows 自带 curl 对 GitHub 镜像的兼容性明显好于 Node fetch：
 * fetch 会停在 0 字节，curl --http1.1 可正常流式下载。失败时返回 false，由调用方回退 fetch。
 */
async function downloadArchiveWithCurl(url, target, onProgress) {
  if (process.platform !== 'win32') return false
  const part = `${target}.part`
  return await new Promise((resolve) => {
    let child
    try {
      child = spawn('curl.exe', ['-L', '--fail', '--http1.1', '--retry', '5', '--retry-delay', '3', '-C', '-', '-o', part, url], {
        windowsHide: true,
        stdio: 'ignore'
      })
    } catch {
      resolve(false)
      return
    }
    let last = 0
    const timer = setInterval(() => {
      try {
        const bytes = fs.existsSync(part) ? fs.statSync(part).size : 0
        if (bytes !== last) {
          last = bytes
          if (onProgress) onProgress({ phase: 'download', percent: null, downloadedBytes: bytes, totalBytes: 0 })
        }
      } catch {
        // 忽略读取竞态
      }
    }, 2000)
    const finish = (ok) => {
      clearInterval(timer)
      if (!ok) {
        resolve(false)
        return
      }
      try {
        const bytes = fs.existsSync(part) ? fs.statSync(part).size : 0
        if (bytes <= 0) {
          resolve(false)
          return
        }
        fs.renameSync(part, target)
        resolve(true)
      } catch {
        resolve(false)
      }
    }
    child.once('error', () => finish(false))
    child.once('close', (code) => finish(code === 0))
  })
}

async function extract7z(archive, targetDir, onProgress) {
  const bin = await ensure7z(onProgress)
  ensureDir(targetDir)
  if (onProgress) onProgress({ phase: 'extract', message: `解压 ${path.basename(archive)} → ${targetDir}` })
  await execFileAsync(bin, ['x', archive, `-o${targetDir}`, '-y'], {
    timeout: 30 * 60 * 1000,
    windowsHide: true,
    maxBuffer: 1024 * 1024 * 8
  })
}

/**
 * 安装 ComfyUI 便携包。
 * @param {object} options
 * @param {object} options.framework catalog framework（含 install.url/filename/sizeBytes）
 * @param {string} [options.root] 目标目录；默认 ~/.dsh-vision-generation/engines/comfyui
 * @param {boolean} [options.force]
 * @param {(progress:object)=>void} [options.onProgress]
 */
export async function installComfyUI(options = {}) {
  const framework = options.framework || {}
  const install = framework.install || {}
  const url = install.url
  if (!/^https?:\/\//i.test(String(url || ''))) {
    throw new ImagePluginError(CODES.BAD_ARGS, '框架条目没有可下载的安装包 URL', '先联网刷新 catalog，或手动指定安装包')
  }
  const targetRoot = path.resolve(options.root || path.join(ENGINES_DIR, 'comfyui'))
  const layoutBefore = resolveComfyLayout(targetRoot)
  if (!options.force && layoutBefore.main && fs.existsSync(layoutBefore.main)) {
    return {
      installed: false,
      skipped: true,
      root: targetRoot,
      appRoot: layoutBefore.appRoot,
      main: layoutBefore.main,
      python: layoutBefore.python,
      note: '目标目录已有 ComfyUI，未覆盖'
    }
  }

  ensureDir(DOWNLOAD_DIR)
  const filename = path.basename(String(install.filename || url.split('?')[0].split('/').pop() || 'comfyui.7z'))
  const archive = path.join(DOWNLOAD_DIR, filename)
  const expected = Number(install.sizeBytes || 0)
  if (fs.existsSync(archive) && expected > 0 && fs.statSync(archive).size === expected) {
    if (options.onProgress) options.onProgress({ phase: 'download', percent: 100, skipped: true, message: '安装包已存在' })
  } else {
    // GitHub 直连在部分网络下会一直停在 0 字节；镜像优先，直连兜底。
    const candidates = [url, ...(Array.isArray(install.mirrors) ? install.mirrors : [])]
      .filter(Boolean)
      .filter((item, index, list) => list.indexOf(item) === index)
      .sort((a, b) => (a.startsWith('https://github.com') ? 1 : 0) - (b.startsWith('https://github.com') ? 1 : 0))
    const errors = []
    let downloaded = false
    for (const candidate of candidates) {
      if (fs.existsSync(`${archive}.part`)) fs.rmSync(`${archive}.part`, { force: true })
      if (options.onProgress) {
        options.onProgress({
          phase: 'download',
          percent: 0,
          message: `下载 ${filename}（${candidate.includes('gh-proxy') ? '镜像' : '直连'}）`
        })
      }
      try {
        const viaCurl = await downloadArchiveWithCurl(candidate, archive, options.onProgress)
        if (!viaCurl) {
          await downloadToFile(candidate, archive, {
            onProgress: (written, total) => {
              if (!options.onProgress) return
              const percent = total > 0 ? Math.min(99, Math.round((written / total) * 100)) : null
              options.onProgress({ phase: 'download', percent, downloadedBytes: written, totalBytes: total })
            }
          })
        }
        downloaded = true
        break
      } catch (error) {
        errors.push(`${candidate}: ${error.message}`)
      }
    }
    if (!downloaded) {
      throw new ImagePluginError(
        CODES.SERVER_START_FAILED,
        `ComfyUI 安装包下载失败：${errors.join('；')}`,
        '可手动下载安装包放到 ' + archive + '，或在有网络的机器上下载后复制过来'
      )
    }
  }

  const size = fs.existsSync(archive) ? fs.statSync(archive).size : 0
  if (expected > 0 && size !== expected) {
    throw new ImagePluginError(
      CODES.SERVER_START_FAILED,
      `安装包大小不符：期望 ${expected}，实际 ${size}`,
      '删除 .part 文件后重试；或手动下载安装包放到 ' + archive
    )
  }

  ensureDir(targetRoot)
  await extract7z(archive, targetRoot, options.onProgress)

  const layout = resolveComfyLayout(targetRoot)
  if (!layout.main || !fs.existsSync(layout.main)) {
    throw new ImagePluginError(
      CODES.SERVER_START_FAILED,
      `解压后没有找到 main.py（目标 ${targetRoot}）`,
      '检查安装包结构；ComfyUI 便携包通常解压出 ComfyUI_windows_portable/ComfyUI/main.py'
    )
  }

  return {
    installed: true,
    skipped: false,
    root: targetRoot,
    appRoot: layout.appRoot,
    main: layout.main,
    python: layout.python,
    archive,
    archiveBytes: size,
    note: '框架已安装；首次启动会创建/扫描模型目录'
  }
}

const ROLE_FOLDER = {
  unet: 'diffusion_models',
  clip: 'text_encoders',
  vae: 'vae',
  checkpoint: 'checkpoints'
}

/**
 * 安装一个模型的所有文件到引擎的 models 目录。
 * @param {object} options
 * @param {object} options.engine 注册表 engine
 * @param {object} options.model catalog model（含 repo/files）
 * @param {(progress:object)=>void} [options.onProgress]
 */
export async function installModelFiles(options = {}) {
  const engine = options.engine || {}
  const model = options.model || {}
  const repo = model.repo
  if (!repo) {
    throw new ImagePluginError(CODES.BAD_ARGS, '模型条目没有 repo，无法拼下载地址', '先 action=files 确认仓库和文件映射')
  }
  const files = model.files && typeof model.files === 'object' ? model.files : {}
  const roles = Object.entries(files).filter(([, file]) => typeof file === 'string' && file.trim())
  if (!roles.length) {
    throw new ImagePluginError(CODES.BAD_ARGS, '模型没有文件映射（files 为空）', '先为这个模型补齐 unet/clip/vae 或 checkpoint 的文件路径')
  }

  const layout = resolveComfyLayout(engine.root)
  if (!layout.modelsRoot) {
    throw new ImagePluginError(CODES.BAD_ARGS, '引擎没有 models 目录', '先安装/指定 ComfyUI 根目录')
  }

  const downloads = []
  let totalBytes = 0
  let totalWritten = 0
  for (const [role, rel] of roles) {
    const folder = ROLE_FOLDER[role]
    if (!folder) {
      throw new ImagePluginError(CODES.BAD_ARGS, `未知模型角色 ${role}`, `只能是 ${Object.keys(ROLE_FOLDER).join(' / ')}`)
    }
    const clean = String(rel).replace(/^\/+/, '')
    const target = path.join(layout.modelsRoot, folder, path.basename(clean))
    const url = `https://hf-mirror.com/${repo}/resolve/main/${clean.split('/').map(encodeURIComponent).join('/')}`
    ensureDir(path.dirname(target))
    downloads.push({ role, rel: clean, folder, target, url })
  }

  for (const item of downloads) {
    if (fs.existsSync(item.target) && fs.statSync(item.target).size > 0) {
      totalBytes += fs.statSync(item.target).size
      totalWritten += fs.statSync(item.target).size
      if (options.onProgress) options.onProgress({ phase: 'model', role: item.role, percent: 100, skipped: true, message: '已存在' })
      continue
    }
    if (options.onProgress) options.onProgress({ phase: 'model', role: item.role, percent: 0, message: `下载 ${path.basename(item.target)}` })
    const result = await downloadToFile(item.url, item.target, {
      onProgress: (written, total) => {
        if (!options.onProgress) return
        const percent = total > 0 ? Math.min(99, Math.round((written / total) * 100)) : null
        options.onProgress({ phase: 'model', role: item.role, percent, downloadedBytes: totalWritten + written, totalBytes: totalBytes + total })
      }
    })
    totalBytes += result.bytes
    totalWritten += result.bytes
  }

  return {
    installed: true,
    modelsRoot: layout.modelsRoot,
    files: downloads.map((item) => ({ role: item.role, file: item.target, url: item.url })),
    bytes: totalBytes
  }
}

export function defaultEngineRoot() {
  return path.join(ENGINES_DIR, 'comfyui')
}

export function installerPaths() {
  return {
    configDir: CONFIG_DIR,
    downloads: DOWNLOAD_DIR,
    tools: TOOLS_DIR,
    engines: ENGINES_DIR,
    defaultComfyRoot: defaultEngineRoot()
  }
}
