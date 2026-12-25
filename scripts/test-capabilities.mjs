import assert from 'node:assert/strict'
import {
  CAPABILITY_IDS,
  capabilityState,
  inferGenerationTask,
  resolveCapabilityTarget,
  setCapabilityBinding
} from '../lib/capability-routing.js'
import { getActive, normalizeRegistry } from '../lib/registry.js'

const workflow = (id, kind, name = id) => ({ id, kind, task: kind, name })
const model = (id, name, workflows) => ({ id, name, workflows })
const registry = normalizeRegistry({
  engines: [
    {
      id: 'comfy',
      name: 'ComfyUI',
      adapter: 'comfyui',
      models: [
        model('m-image', '全能图像', [
          workflow('wf-t2i', 't2i'),
          workflow('wf-i2i', 'i2i'),
          workflow('wf-inpaint', 'inpaint')
        ]),
        model('m-video', '全能视频', [
          workflow('wf-t2v', 't2v'),
          workflow('wf-i2v', 'i2v'),
          workflow('wf-flf', 'flf2v')
        ])
      ]
    }
  ]
})
const active = () => getActive(registry)

// 四类固定顺序，不能由工作流名称自行扩张分类。
const state = capabilityState(registry)
assert.deepEqual(state.groups.map((group) => group.id), CAPABILITY_IDS)
assert.deepEqual(state.groups.map((group) => group.label), ['文生图', '图生图', '文生视频', '图生视频'])
assert.equal(state.totalCount, 4)
assert.equal(state.readyCount, 0, '尚未绑定前不应假装已选择')
assert.deepEqual(state.groups[0].options.map((item) => item.id), ['m-image'])
assert.deepEqual(state.groups[1].options.map((item) => item.id), ['m-image'])
assert.equal(state.groups[1].options[0].workflowCount, 2, '图生图应合并 i2i + inpaint 两套工作流')
assert.deepEqual(state.groups[2].options.map((item) => item.id), ['m-video'])
assert.deepEqual(state.groups[3].options.map((item) => item.id), ['m-video'])

// 一个模型可以同时出现在多个分类里；切换分类只改该分类的绑定。
setCapabilityBinding(registry, { engineId: 'comfy', capability: 't2i', modelId: 'm-image' })
setCapabilityBinding(registry, { engineId: 'comfy', capability: 'i2i', modelId: 'm-image' })
setCapabilityBinding(registry, { engineId: 'comfy', capability: 'i2v', modelId: 'm-video' })
const after = capabilityState(registry)
assert.equal(after.readyCount, 3)
assert.equal(after.groups[0].selectedModelId, 'm-image')
assert.equal(after.groups[1].selectedModelId, 'm-image')
assert.equal(after.groups[2].selectedModelId, null)
assert.equal(after.groups[3].selectedModelId, 'm-video')

// 生成按"任务所属分类"路由，而不是回退到 active 里的某个模型。
const t2i = resolveCapabilityTarget(registry, active(), { prompt: '一只猫' }, { mediaKind: 'image' })
assert.equal(t2i.capability, 't2i')
assert.equal(t2i.model.id, 'm-image')
assert.equal(t2i.workflow.id, 'wf-t2i')
const flf = resolveCapabilityTarget(registry, active(), { first_frame: 'a.png', last_frame: 'b.png' }, { mediaKind: 'video' })
assert.equal(flf.capability, 'i2v')
assert.equal(flf.task, 'flf2v')
assert.equal(flf.model.id, 'm-video')
assert.equal(flf.workflow.id, 'wf-flf')
const inpaint = resolveCapabilityTarget(registry, active(), { task: 'inpaint', image: 'a.png', mask: 'm.png' }, { mediaKind: 'image' })
assert.equal(inpaint.capability, 'i2i')
assert.equal(inpaint.workflow.id, 'wf-inpaint')

// 任务推断：素材决定图像/视频的类别；显式 task 优先。
assert.equal(inferGenerationTask('image', { prompt: 'x' }), 't2i')
assert.equal(inferGenerationTask('image', { image: 'a.png', instruction: 'edit' }), 'i2i')
assert.equal(inferGenerationTask('video', { prompt: 'x' }), 't2v')
assert.equal(inferGenerationTask('video', { first_frame: 'a.png' }), 'i2v')
assert.equal(inferGenerationTask('video', { first_frame: 'a.png', last_frame: 'b.png' }), 'flf2v')
assert.equal(inferGenerationTask('video', { references: ['a.png'] }), 'ref2v')

// 未绑定的分类明确报错，绝不偷偷拿别的模型顶上。
setCapabilityBinding(registry, { engineId: 'comfy', capability: 't2v', modelId: 'm-video' })
delete registry.capabilities.comfy.i2v
assert.throws(
  () => resolveCapabilityTarget(registry, active(), { first_frame: 'a.png' }, { mediaKind: 'video' }),
  /还没有为「图生视频」选择模型/
)

// 失效绑定保留在 selectedModelId 供界面提示，但不计入已选，也不参与生成。
registry.capabilities.comfy.i2i = { modelId: 'm-removed' }
const stale = capabilityState(registry)
assert.equal(stale.groups[1].selectedModelId, 'm-removed')
assert.equal(stale.groups[1].selectedValid, false)
assert.equal(stale.groups[1].selectedModelName, null)
assert.throws(
  () => resolveCapabilityTarget(registry, active(), { task: 'i2i', image: 'a.png' }, { mediaKind: 'image' }),
  /选择的模型已不存在/
)

// 工作流数量只统计该分类的任务，不把 t2v 算进图生视频；i2v 与 flf2v 各一套，共 2 套。
assert.equal(
  capabilityState(registry).groups[3].options[0].workflowCount,
  2
)

console.log('test-capabilities passed: four groups, routing, missing/stale bindings')
