/**
 * 硬件探测：主要看显卡/显存，其次内存和磁盘。
 *
 * 不依赖 ComfyUI 是否启动；ComfyUI 的 /system_stats 只作为补充。
 * Windows 优先 nvidia-smi，其次 PowerShell WMI，最后 ComfyUI 统计。
 */

import { execFile, execFileSync } from 'node:child_process'
import os from 'node:os'
import { existsSync, statfsSync } from 'node:fs'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const WINDIR = process.env.WINDIR || process.env.SystemRoot || ''
const PROGRAM_FILES = process.env.ProgramFiles || process.env.ProgramW6432 || ''

const NVIDIA_SMI_CANDIDATES = [
  'nvidia-smi.exe',
  ...(WINDIR ? [pathJoin(WINDIR, 'System32', 'nvidia-smi.exe')] : []),
  ...(PROGRAM_FILES ? [pathJoin(PROGRAM_FILES, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe')] : [])
]

function pathJoin(...parts) {
  return parts.filter(Boolean).join('\\')
}

function toMb(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : null
}

function parseNvidiaCsv(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const gpus = []
  for (const line of lines) {
    const cols = line.split(',').map((item) => item.trim())
    if (cols.length < 4) continue
    const name = cols[0]
    const total = toMb(cols[1])
    const free = toMb(cols[2])
    const driver = cols[3]
    const memoryType = cols[4] || null
    if (!name) continue
    gpus.push({
      name,
      vendor: /nvidia/i.test(name) ? 'nvidia' : 'unknown',
      vramTotalMb: total,
      vramFreeMb: free,
      driver: driver || null,
      memoryType,
      source: 'nvidia-smi'
    })
  }
  return gpus
}

async function probeNvidiaSmi() {
  const args = [
    '--query-gpu=name,memory.total,memory.free,driver_version',
    '--format=csv,noheader,nounits'
  ]
  for (const bin of NVIDIA_SMI_CANDIDATES) {
    if (bin.includes('\\') && !existsSync(bin)) continue
    try {
      const { stdout } = await execFileAsync(bin, args, { timeout: 5000, windowsHide: true })
      const gpus = parseNvidiaCsv(stdout)
      if (gpus.length) return gpus
    } catch {
      // 继续尝试下一个路径/方式
    }
  }
  return []
}

async function probeWindowsWmi() {
  if (process.platform !== 'win32') return []
  const script = [
    '$ErrorActionPreference="SilentlyContinue"',
    'Get-CimInstance Win32_VideoController | ForEach-Object {',
    '  $name = $_.Name',
    '  $vram = $_.AdapterRAM',
    '  if ($null -eq $vram -or $vram -le 0) { $vram = $_.AdapterRAM }',
    '  "{0}|{1}" -f $name, $vram',
    '}'
  ].join('; ')
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 8000,
      windowsHide: true
    })
    const gpus = []
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const [name, raw] = line.split('|')
      if (!name || !name.trim()) continue
      const bytes = Number(raw)
      const mb = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / 1024 / 1024) : null
      gpus.push({
        name: name.trim(),
        vendor: /nvidia/i.test(name) ? 'nvidia' : /amd|radeon/i.test(name) ? 'amd' : /intel/i.test(name) ? 'intel' : 'unknown',
        vramTotalMb: mb,
        vramFreeMb: null,
        driver: null,
        memoryType: null,
        source: 'wmi',
        note: mb ? '显存来自 WMI AdapterRAM，可能不完整；以 nvidia-smi 为准' : 'WMI 未报告显存'
      })
    }
    return gpus
  } catch {
    return []
  }
}

function probeRamGb() {
  const bytes = os.totalmem()
  return Number.isFinite(bytes) ? Math.round((bytes / 1024 / 1024 / 1024) * 10) / 10 : null
}

function probePython() {
  const candidates = [process.platform === 'win32' ? 'python.exe' : 'python3', 'python']
  for (const bin of candidates) {
    try {
      const { stdout, stderr } = execFileSync(bin, ['--version'], { timeout: 4000, windowsHide: true, encoding: 'utf8' })
      const text = `${stdout || ''} ${stderr || ''}`.trim()
      const match = text.match(/Python\s+([0-9.]+)/i)
      if (match) return { command: bin, version: match[1] }
    } catch {
      // 继续
    }
  }
  return null
}

function probeDiskFreeGb(targetPath) {
  try {
    const stats = statfsSync(targetPath)
    if (stats && stats.bavail != null && stats.bsize != null) {
      return Math.round((stats.bavail * stats.bsize) / 1024 / 1024 / 1024)
    }
  } catch {
    // 忽略
  }
  return null
}

/**
 * @param {object} [options]
 * @param {object} [options.registry] 注册表（用于列出已注册模型的最低要求）
 * @param {string} [options.homeDir] 用于磁盘探测
 * @returns {Promise<object>}
 */
export async function probeHardware(options = {}) {
  let gpus = await probeNvidiaSmi()
  let source = 'nvidia-smi'
  if (!gpus.length) {
    gpus = await probeWindowsWmi()
    source = 'wmi'
  }
  if (!gpus.length) source = 'none'

  const best = gpus
    .filter((gpu) => Number.isFinite(gpu.vramTotalMb))
    .sort((a, b) => (b.vramTotalMb || 0) - (a.vramTotalMb || 0))[0] || null

  const hardware = {
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus() && os.cpus()[0] ? os.cpus()[0].model : null,
    ramGb: probeRamGb(),
    python: probePython(),
    gpus,
    primaryGpu: best,
    totalVramMb: best ? best.vramTotalMb : null,
    freeVramMb: best ? best.vramFreeMb : null,
    source,
    probedAt: new Date().toISOString(),
    diskFreeGb: probeDiskFreeGb(options.homeDir || os.homedir())
  }

  if (options.registry && Array.isArray(options.registry.engines)) {
    hardware.registeredModels = []
    for (const engine of options.registry.engines) {
      for (const model of engine.models || []) {
        hardware.registeredModels.push({
          engineId: engine.id,
          modelId: model.id,
          family: model.family || null,
          minVramGb: model.minVramGb != null ? model.minVramGb : null,
          fits: fitsRequirement({ minVramGb: model.minVramGb }, hardware).ok
        })
      }
    }
  }

  return hardware
}

/**
 * 判断硬件是否满足一条要求。
 * @param {{minVramGb?:number|null,minRamGb?:number|null,minDiskGb?:number|null,requireNvidia?:boolean}} requirement
 * @param {object} hardware
 */
export function fitsRequirement(requirement = {}, hardware = {}) {
  const reasons = []
  const minVram = requirement.minVramGb
  if (minVram != null && Number.isFinite(Number(minVram)) && Number(minVram) > 0) {
    const have = Number(hardware.totalVramMb)
    if (!Number.isFinite(have) || have <= 0) {
      reasons.push(`无法读取显存，模型要求至少 ${minVram} GB`)
    } else if (have < Number(minVram) * 1024) {
      reasons.push(`显存 ${Math.round(have / 1024)} GB 低于模型要求 ${minVram} GB`)
    }
  }
  if (requirement.requireNvidia === true && hardware.source === 'wmi') {
    reasons.push('模型要求 NVIDIA/CUDA，但只探测到 WMI 显卡')
  }
  const minRam = requirement.minRamGb
  if (minRam != null && Number.isFinite(Number(minRam)) && Number(minRam) > 0) {
    if (!Number.isFinite(Number(hardware.ramGb)) || Number(hardware.ramGb) < Number(minRam)) {
      reasons.push(`内存 ${hardware.ramGb || '未知'} GB 低于要求 ${minRam} GB`)
    }
  }
  const minDisk = requirement.minDiskGb
  if (minDisk != null && Number.isFinite(Number(minDisk)) && Number(minDisk) > 0) {
    if (!Number.isFinite(Number(hardware.diskFreeGb)) || Number(hardware.diskFreeGb) < Number(minDisk)) {
      reasons.push(`磁盘剩余 ${hardware.diskFreeGb == null ? '未知' : hardware.diskFreeGb} GB 低于要求 ${minDisk} GB`)
    }
  }
  return { ok: reasons.length === 0, reasons }
}

/**
 * 给模型挑一个能跑的最低要求描述。
 * @param {object} model
 */
export function requirementForModel(model = {}) {
  return {
    minVramGb: model.minVramGb != null ? model.minVramGb : null,
    minRamGb: model.minRamGb != null ? model.minRamGb : null,
    minDiskGb: model.minDiskGb != null ? model.minDiskGb : null,
    requireNvidia: model.requireNvidia === true
  }
}

export function describeHardware(hardware) {
  if (!hardware) return '硬件未知'
  const gpu = hardware.primaryGpu
  if (!gpu) return `未探测到可用显卡（${hardware.platform}/${hardware.arch}）`
  const vram = Number.isFinite(gpu.vramTotalMb) ? `${(gpu.vramTotalMb / 1024).toFixed(1)} GB` : '显存未知'
  return `${gpu.name} / ${vram} / 来源 ${hardware.source}`
}
