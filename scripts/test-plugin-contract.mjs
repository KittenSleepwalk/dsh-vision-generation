/**
 * 插件契约测试：复刻 DSH 的工具注册校验（required 的键必须出现在 properties），
 * 并用模拟宿主 ctx 走一遍真实的 apply()：16 个工具 + 设置页 Web API 都必须注册成功，
 * GET /state 必须返回可解析的 JSON（此前 5 处 output schema 非法会让 apply 在第 5 个
 * 注册点抛 JsonSchemaError，后续工具和 Web API 全部缺失，设置页报 Unexpected end of JSON input）。
 *
 * 运行：node scripts/test-plugin-contract.mjs
 */

import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const index = await import(pathToFileURL(path.join(here, '..', 'lib', 'index.js')).href)

const expectedTools = [
  'generate_image',
  'generate_video',
  'image_engine',
  'workflow',
  'generate_variants',
  'compose_prompts',
  'generate_from_brief',
  'assemble_captions',
  'export_ppt',
  'read_prompt_skill',
  'plan_prompts',
  'compose_video_prompts',
  'plan_video_prompts',
  'compose_edit_prompts',
  'evaluate_prompts',
  'director_project'
]

/** 递归收集 schema 中违反 DSH「required ⊆ properties」的路径。 */
function schemaErrors(schema, where, out = []) {
  if (Array.isArray(schema)) {
    schema.forEach((item, i) => schemaErrors(item, `${where}[${i}]`, out))
    return out
  }
  if (!schema || typeof schema !== 'object') return out
  if (Array.isArray(schema.required) && schema.required.length) {
    if (!schema.properties || typeof schema.properties !== 'object') {
      out.push(`${where}: required=[${schema.required.join(', ')}] 但没有 properties`)
    } else {
      for (const key of schema.required) {
        if (!(key in schema.properties)) out.push(`${where}: required 的 "${key}" 不在 properties 中`)
      }
    }
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [key, value] of Object.entries(schema.properties)) schemaErrors(value, `${where}.properties.${key}`, out)
  }
  for (const key of ['items', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'not', 'if', 'then', 'else', 'definitions', '$defs']) {
    if (schema[key] && typeof schema[key] === 'object') schemaErrors(schema[key], `${where}.${key}`, out)
  }
  return out
}

function assertValidSchema(schema, label) {
  const errors = schemaErrors(schema, label)
  assert.deepEqual(errors, [], `JSON schema 不合法：\n${errors.join('\n')}`)
}

function dshLikeCheck(tool) {
  for (const [label, schema] of [
    [`${tool.name}.parameters`, tool.parameters],
    [`${tool.name}.output`, tool.output && tool.output.schema]
  ]) {
    const errors = schemaErrors(schema, label)
    if (errors.length) {
      const error = new Error(`unsupported JSON schema: ${errors.join('; ')}`)
      error.name = 'JsonSchemaError'
      throw error
    }
  }
}

// 1) 模拟 DSH 宿主上下文：tools 注册时做与 DSH 同规则的 schema 校验；webServer 注入记录 API 路由。
const registered = []
let capturedRoute = null
const fakeCtx = {
  reflect: {
    get(key) {
      if (key !== 'tools') return undefined
      return {
        register(tool) {
          dshLikeCheck(tool)
          registered.push(tool)
        }
      }
    }
  },
  inject(services, callback) {
    if (!services.includes('webServer')) return
    callback({
      effect(fn) { return fn() },
      webServer: {
        register(route) {
          capturedRoute = route
          return () => {}
        }
      }
    })
  }
}

index.apply(fakeCtx, {})

// 2) 16 个工具全部注册成功且顺序一致，参数/输出 schema 全部合法。
assert.deepEqual(registered.map((tool) => tool.name), expectedTools, 'apply 应注册全部 16 个工具')
for (const tool of registered) {
  assertValidSchema(tool.parameters, `${tool.name}.parameters`)
  assertValidSchema(tool.output && tool.output.schema, `${tool.name}.output`)
  assert.equal(typeof tool.execute, 'function', `${tool.name} 缺少 execute`)
  assert.equal(typeof tool.output.render, 'function', `${tool.name} 缺少 output.render`)
}

// 3) Web API 在工具注册前就已挂载（即使某个工具将来再出问题，设置页也不会整片 404）。
assert.ok(capturedRoute, 'apply 应注册设置页 Web API')
assert.equal(capturedRoute.kind, 'prefix')
assert.equal(capturedRoute.path, '/dsh-vision-generation/api')
assert.equal(typeof capturedRoute.handler, 'function')

// 4) GET /state 必须返回可解析 JSON：设置页 refresh() 依赖它。
const req = {
  method: 'GET',
  url: '/dsh-vision-generation/api/state',
  headers: {},
  async *[Symbol.asyncIterator]() {}
}
const res = {
  status: 0,
  headers: null,
  body: '',
  writeHead(status, headers) { this.status = status; this.headers = headers },
  end(chunk) { if (chunk) this.body += String(chunk) }
}
await capturedRoute.handler(req, res)
assert.equal(res.status, 200, `GET /state 状态码应为 200，实际 ${res.status}：${res.body.slice(0, 200)}`)
let state
assert.doesNotThrow(() => { state = JSON.parse(res.body) }, 'GET /state 响应必须是合法 JSON')
assert.equal(state.ok, true, 'GET /state 响应 ok 应为 true')
assert.ok(Array.isArray(state.engines), 'GET /state 应包含 engines 数组')
assert.ok(state.hardware && typeof state.hardware === 'object', 'GET /state 应包含 hardware 对象')
assert.ok(state.active !== undefined, 'GET /state 应包含 active 字段')

console.log(`test-plugin-contract passed: ${registered.length} tools + web api /state`)
