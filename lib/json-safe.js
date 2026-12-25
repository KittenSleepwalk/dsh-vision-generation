/**
 * DSH 0.3 起，工具返回值必须能无损序列化为 JSON。
 * 插件内部大量使用 `undefined` 表示“没有值”，在 0.2 的宽松校验下能过，
 * 但 0.3 会直接报 `tool ... returned invalid output: value is not lossless JSON`。
 *
 * 这里在注册工具时统一兜底：对象里 undefined 字段直接省略，数组里的
 * undefined 转 null，NaN/Infinity 转 null，Date 转 ISO 字符串，循环引用转 null。
 * 业务代码仍然可以返回 undefined，不必到处手写 if。
 */

export function toLosslessJson(value, seen = new WeakSet()) {
  if (value === undefined) return undefined
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') return Number.isFinite(value) ? value : null
  if (type === 'bigint') return value.toString()
  if (type === 'function' || type === 'symbol') return undefined
  if (value instanceof Date) return value.toISOString()
  if (type !== 'object') return value
  if (seen.has(value)) return null
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => {
      const clean = toLosslessJson(item, seen)
      return clean === undefined ? null : clean
    })
  }
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const clean = toLosslessJson(item, seen)
    if (clean !== undefined) out[key] = clean
  }
  return out
}

export function wrapToolForStrictJson(tool) {
  if (!tool || typeof tool.execute !== 'function') return tool
  return {
    ...tool,
    async execute(...args) {
      return toLosslessJson(await tool.execute(...args))
    }
  }
}
