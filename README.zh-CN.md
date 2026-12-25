# dsh-vision-generation（KS · 图/视频多能力）

DSH 的图像/视频生成插件（`@kittensleepwalk/dsh-vision-generation`）。0.3.0 起，插件不再把“ComfyUI + Qwen 节点图”写死在调用链里，而是拆成四层：

```
generate_image  →  预检  →  引擎适配器  →  workflow IR  →  引擎节点图
                     │            │              │
                 注册表/硬件    ComfyUI 等      由本机模型设计/校验/保存
```

- **引擎**：用户安装的绘图框架（当前完整支持 ComfyUI；InvokeAI / SwarmUI / Forge 已预留适配器入口）。
- **模型**：挂在某个引擎下的权重文件，带 `minVramGb` 和 `files` 映射。
- **工作流**：用引擎无关的 IR 描述，插件编译成该引擎的节点图。换模型时优先改 IR 或重新 scaffold，不需要重写插件。

## 0.4 新增：视频与提示词强化

- **多能力工作流**：注册表里的工作流带 `kind / modes / tags / limits`（文生图、图生图、编辑、文生视频、图生视频、首尾帧、参考生视频、续写、二采、放大、补帧等）。`generate_image` 会按任务和参数自动选工作流，也可直接跑 ComfyUI 原生节点图（`workflow({action:"validate"|"save", graph})`）。
- **视频生成**：新增 `generate_video` 工具，素材用 `references / first_frame / last_frame / keyframes / video` 传入，插件负责上传到引擎、按工作流槽位绑定并返回成片与 sidecar。
- **提示词强化（规则化，不调 LLM）**：
  - `compose_video_prompts`：把粗想法/脚本展开为镜头串，输出 `natural`（中文结构化）与 `frames` / `reference`（H3 方言，带时间码与对齐首行）三种方言，并用硬约束代码校验动作、运镜、站位、对白、物品方向等维度。
  - `compose_edit_prompts`：图生图/重绘/局部改写的结构化提示词，保护不变区域、指定编辑对象与改动用词。
  - `plan_video_prompts`：先出分镜计划（镜头、时长、素材位、台词），再二次展开为可拍提示词。
  - `evaluate_prompts`：对已有提示词做多指标体检，列出最弱维度并给出修复块。
  - `director_project`：导演模式项目（人物/场景/道具资产锁定、连贯性台账、镜头渲染、导出 `series.json`）。
- **`read_prompt_skill`**：新增 `topic = video / edit / director / dialects / storyboard`，读取内置指南（`resources/guides/*.md`）。
- **内置原生模板与模型**：新增 `resources/workflows/` 下 4 个原生节点图模板——`Z-Image Turbo 文生图`、`Z-Image Turbo 图生图`、`MiniMax H3 文生视频`、`MiniMax H3 图生视频`（同步登记进 `templates.json`）；`catalog` 新增 `minimax-h3-fl2va-int8`（H3 FL2VA INT8 全家桶）。`generate_image` / `generate_video` 按 `task` 在注册表全部模型里自动选工作流（t2v → h3-t2v、i2v/flf2v → h3-i2v、i2i → z-image-i2i、t2i → z-image-t2i），并自动按角色绑定模型权重文件。
- **本机实测（RTX 4070 Ti SUPER 16GB · ComfyUI 0.48.0）**：文生图 Z-Image Turbo（10.0s）、图生图（5.0s，denoise 0.6）、文生视频 MiniMax H3（56.1s，864×480 24fps 124 帧 ≈5.17s，带音频）、图生视频（52.1s，640×640 同规格）。完整交付物与报告：`output/vision-demo/index.html`；脚本：`output/artifacts/demo/run-t2v.mjs`、`run-i2v.mjs`。
- **测试**：`node scripts/test-vision-flow.mjs` 覆盖指标、方言、编辑提示、任务路由、模板结构与跨模型路由、导演全流程与提示词领读（9/9）。

## 安装

仓库根就是包根：

```powershell
# 方式一：直接按路径安装（开发时最直接）
# 在 DSH 的 profile 里执行：pnpm add link:<本目录>

# 方式二：脚本（会在 profile 里建 junction、写依赖、插 cordis entry）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -ProfileDir <profile目录>
```

安装后重启 DSH。插件只依赖 Node 20+，不 import `@deepseek-ai/*` 宿主包；link 安装不会因为找不到宿主 node_modules 而崩。

## 第一次出图会发生什么

`generate_image` 不是“直接开画”，而是先跑 `preflight`。所有分支都会返回结构化 `state` 和 `options`，由 Agent 用自然语言问用户：

| state | 含义 | 给用户的选项 |
| --- | --- | --- |
| `empty` | 注册表为空 | 安装推荐框架+模型；重新联网检索；跳过本插件 |
| `missing` | 注册表有记录，但按地址找不到引擎/模型/文件 | 按原记录重装；联网换新；跳过 |
| `hardware_unsupported` | 已登记模型超过显存 | **先清空注册表**，再给安装/检索/跳过选项 |
| `hardware_unknown` | 读不到显存 | 仍然尝试；换小模型；跳过 |
| `workflow_required` | 引擎和模型都在，但没有工作流 | 让本机模型设计工作流；跳过 |
| `invalid_workflow` | IR 编译失败 | 重新设计/修复；跳过 |
| `registry_corrupt` | 注册表 JSON 损坏 | 重建（会丢工作流记录，权重仍在）；跳过 |
| `ready` | 可以出图 | 直接生成 |

### 注册表

默认位置：`~/.dsh-vision-generation/registry.json`。

```jsonc
{
  "schema": "dsh-image-registry/2",
  "active": { "engineId": "comfyui-local", "modelId": "z-image-turbo-int8", "workflowId": "wf-..." },
  "engines": [
    {
      "id": "comfyui-local",
      "name": "ComfyUI（本地）",
      "adapter": "comfyui",
      "root": "~/.dsh-vision-generation/engines/comfyui",
      "endpoint": "http://127.0.0.1:8188",
      "models": [
        {
          "id": "z-image-turbo-int8",
          "name": "Z-Image Turbo INT8",
          "family": "z-image",
          "minVramGb": 12,
          "files": {
            "unet": "split_files/diffusion_models/z_image_turbo_int8_convrot.safetensors",
            "clip": "split_files/text_encoders/qwen_3_4b_fp8_mixed.safetensors",
            "vae": "split_files/vae/ae.safetensors"
          },
          "workflows": [
            { "id": "wf-...", "name": "默认文生图", "task": "t2i", "ir": { ... } }
          ]
        }
      ]
    }
  ]
}
```

安装/登记由 `image_engine` 工具完成；**安装不会伪造默认工作流**，所以装完第一次出图会先得到 `workflow_required`。

## 工具

| 工具 | 作用 |
| --- | --- |
| `generate_image` | 出图或视频；按 `task`（t2i/i2i/edit/t2v/i2v/flf2v/v2v…）和素材参数自动选工作流；先预检再执行 |
| `generate_video` | 视频专用入口：参考图/首尾帧/关键帧/驱动视频，返回成片与 sidecar |
| `image_engine` | 引擎/模型的安装、登记、启停、状态；`action=install` 需要 `confirm:true` |
| `workflow` | 工作流 IR 或原生节点图的 `guide / scaffold / validate / save / list / select / delete / nodes` |
| `generate_variants` | 多方案批量出图（同一条运行链，串行） |
| `generate_from_brief` | 按内置配图 SKILL 一步生成多组提示词并出图 |
| `compose_prompts` | 只展开提示词，不出图 |
| `compose_video_prompts` | 视频/分镜提示词展开（natural / frames / reference 方言） |
| `compose_edit_prompts` | 图生图/局部重绘提示词展开 |
| `plan_video_prompts` | 先分镜计划，再展开提示词 |
| `evaluate_prompts` | 多指标提示词体检 + 修复块 |
| `director_project` | 导演模式项目台账（资产锁定、连贯性、镜头渲染、导出） |
| `read_prompt_skill` | 读内置《配图提示词生成 SKILL》与专题指南（topic: video/i2i/director/storyboard/dialects） |
| `plan_prompts` | 按 SKILL 生成 4 组不同分类的提示词，交给子智能体并行出图 |
| `assemble_captions` / `export_ppt` | 给底案图加文字框，导出可编辑 PPTX |

`edit_image`、`image_models` 在 0.3.0 暂时不注册：它们绑定旧 ComfyUI 节点和旧 config.models，保留源码只为迁移参考。

## 释放显存（卸载图像/视频模型）

- 设置页只保留服务与模型选择，不再提供「释放显存」按钮；释放入口在会话标题栏右上。
- 会话标题栏右上「释放显存」按钮：卸载已加载的图像/视频模型，不启动引擎，也不影响本地语言模型；如果它由别的插件（本地语言模型）先挂上，点它也会通过共享总线一起卸载视觉模型。
- 接口：`POST /dsh-vision-generation/api/vram/release`，对注册表里每个本地 ComfyUI 引擎调用 `POST /free`（`unload_models:true, free_memory:true`）。离线/不支持释放显存的引擎跳过；`/queue` 显示正在生成时也跳过，不打断出图/出视频；不会自动启动引擎。返回 `{ ok, text, released, skipped, failed }`。
- 跨插件协议：`window.__DSH_VRAM_RELEASE__`（`version: 1`）提供 `register(id, handler)` 与 `release(timeoutMs)`；本地语言模型与视觉插件的标题栏按钮都改为调用它统一释放，单个插件失败/超时不影响其他插件。
- 测试：`node scripts/test-vram-release.mjs`（已包含在 `npm test`）。

## 当前推荐模型（2026-12）

16GB 显存优先 **Z-Image Turbo INT8**：6B 蒸馏模型、8 步出图，权重约 5.9GB，文本编码器约 5.4GB，VAE 约 0.3GB。本机 RTX 4070 Ti SUPER 实测 512×512 单张 6.1 秒（含模型首次加载后的热启动）。Qwen-Image 2512 质量更高但 24GB 起，16GB 卡不建议默认装。

```powershell
# 安装 ComfyUI + 推荐模型（需要用户确认下载）
image_engine({ action: "install", frameworkId: "comfyui", modelId: "z-image-turbo-int8", confirm: true })
```

## 工作流 IR（本机模型怎么设计）

推荐让模型按这个顺序做：

1. `workflow({ action: "guide" })`：看 IR schema、算子、参数绑定、Qwen/SDXL 示例。
2. `workflow({ action: "scaffold" })`：拿当前模型的起点（Z-Image 出 10 节点，SDXL 出 7 节点）。
3. 只改必要部分：`params`、节点 `inputs`、增删算子。
4. `workflow({ action: "validate", ir, online: true })`：离线编译 + 引擎侧 `/object_info` 校验。
5. `workflow({ action: "save", ir, name })`：写入注册表并设为当前工作流。

最小 IR 结构：

```jsonc
{
  "schema": "dsh-workflow-ir/1",
  "task": "t2i",
  "family": "qwen-image",
  "params": { "width": 1024, "height": 1024, "steps": 40, "cfg": 1, "sampler": "euler", "scheduler": "simple", "seed": 0 },
  "nodes": [
    { "id": "model", "op": "model.load", "inputs": { "unet": "$model.files.unet", "clip": "$model.files.clip", "vae": "$model.files.vae" } },
    { "id": "positive", "op": "text.encode", "inputs": { "clip": "$ref:model.clip", "text": "$params.prompt" } },
    { "id": "negative", "op": "text.encode", "inputs": { "clip": "$ref:model.clip", "text": "$params.negative_prompt" } },
    { "id": "latent", "op": "latent.empty", "inputs": { "width": "$params.width", "height": "$params.height", "batch": 1 } },
    { "id": "sample", "op": "sample", "inputs": { "model": "$ref:model.unet", "positive": "$ref:positive", "negative": "$ref:negative", "latent": "$ref:latent", "steps": "$params.steps", "cfg": "$params.cfg", "sampler": "$params.sampler", "scheduler": "$params.scheduler", "seed": "$params.seed", "denoise": 1 } },
    { "id": "decode", "op": "vae.decode", "inputs": { "vae": "$ref:model.vae", "samples": "$ref:sample" } },
    { "id": "save", "op": "save", "inputs": { "images": "$ref:decode", "prefix": "$params.prefix" } }
  ]
}
```

插件负责：按 `op` 选节点类、把 `$model` / `$params` / `$ref` 解析成实际值、把 `model.files` 的目录部分剥掉（引擎的 loader 只认 models 根下的文件名）。

## 配置

默认目录 `~/.dsh-vision-generation/`（首次运行会按 `~/.dsh-vision-generation-ks/` → `~/.dsh-image-generation-ks/` 的顺序继承已有的 config/registry；API 前缀默认 `/dsh-vision-generation/api`）：

- `config.json`：引擎目录、端口候选、默认档位、输出目录等（旧版 config 仍可读，会迁移进注册表）。
- `registry.json`：引擎/模型/工作流注册表。
- `runtime.json`：插件自己拉起的引擎端口，用于下次复用。
- `logs/`：启动日志。

关键配置：

```jsonc
{
  "comfy": {
    "root": "~/.dsh-vision-generation/engines/comfyui",
    "portCandidates": [8188, 8189, 8190, 8191, 8288, 8388],
    "idleShutdownMs": 900000
  },
  "defaults": { "preset": "standard", "steps": 40, "cfgScale": 1, "aspectRatio": "1:1" },
  "outputDir": ""
}
```

## 限制与已知问题

- **只有 ComfyUI 适配器完整可用**；InvokeAI / SwarmUI / Forge 的适配器是占位，`adapterReady:false`，安装前会提示。
- 安装需要下载 ComfyUI 便携包（约 2 GB）和模型权重（数 GB 到数十 GB），必须由用户确认；工具不会静默下载。
- 真实 ComfyUI 启动/出图尚未在本机做完整回归（离线 mock 与 API 已通过）；首次真实安装后建议先跑一张 512×512 小图。
- 设置页只保留“图像与视频生成”分区：服务舱（启动/关闭分流键 + 打开 ComfyUI 网页）、能力簿（文生图/图生图/文生视频/图生视频四类各选一个模型）和默认收起的工坊笺；顶部“画图”浮动按钮已移除。模型检索/安装/工作流管理只在会话中通过提示词完成。
- 设置页 UI 规范见 [docs/ui-standard.md](docs/ui-standard.md)（守夜规程 / Nightwatch v1.0，含模组、组件命名与徽记规则）。
- 旧 `edit_image` / `image_models` / 分层编辑器源码尚未迁移到新引擎层。

## 许可

MIT。
