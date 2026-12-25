# Changelog

Version history of `@kittensleepwalk/dsh-image-generation`.

The entries below were moved verbatim out of the original README's "版本更新" sections (v0.3 – v0.9), keeping the
original wording and technical detail. No dates were recorded, so entries are ordered by version number only
(newest first). Entries released under the same version number keep their original order.

---

## 未发布 — 设置页按「守夜规程」重做

- **UI 标准**：新增 `docs/ui-standard.md`（守夜规程 / Nightwatch v1.0），固定「守夜框 / 衔月头 / 月印 / 章节签 / 服务舱 / 能力簿 / 工坊笺 / 折页」等模组名，以及「分流键 / 溪选 / 线钮 / 状态点」等组件名；浅色与深色主题都使用宿主语义色，绿色只表达运行、已选与主操作；720px 以下重排。
- **服务舱**：启动与关闭改为左右两段式「分流键」（左启动、右关闭），仍是单个控件；右侧「打开 ComfyUI 网页」只在 `online` 后可用；外部启动的 ComfyUI 只显示地址、不给关闭。状态由 `/service/state` 与启动/停止返回驱动。
- **能力簿**：引擎不再做下拉框；四类能力固定为文生图、图生图、文生视频、图生视频，每类独立选择模型，下拉项显示支持的模型与「支持 N 套工作流」；切换立即保存。移除检索、安装、模型列表表格、工作流管理与引擎操作按钮；需要模型时在会话中用提示词让助手检索、安装并登记。设置页只保留服务与模型选择，并加一枚默认收起的「工坊笺」说明去处。
- **路由修正**：`matchWorkflowByTask` 先匹配精确任务再走别名（模型同时有 `i2v` 与 `flf2v` 时首尾帧不再被排前面的通用 `i2v` 截走）；`capabilityWorkflowCount` 按工作流去重（`flf2v` 与 `i2v`、`ref2i` 与 `i2i` 共用时不再重复计数）。
- **徽记**：守夜框右上角唯一完整月印；工坊笺用凤羽（羽引），空状态用祥云（云引）作单色小图，不复用完整徽记。
- **导航图标**：设置导航「图像与视频生成」左侧的默认齿轮换为「简徽」（`SigilMark`），素材由用户提供的 `小型logo (2).png` 提取为透明底原图 `assets/sigil-mark.png` 与两张同画布蒙版：线稿 `assets/sigil-mark-line.png` 用 CSS mask + `currentColor`，橙焰 `assets/sigil-mark-flame.png` 用 CSS mask + 固定 `#F47910`。浅色/深色主题下线稿随导航文字变色，橙焰保持原色。线稿层按 16px 显示约 1.3px 的 DSH 官方基准预先加粗（原图缩到 16px 仅约 0.48px），避免发丝线。同步设置页 UI 技能 1.1.4：两层蒙版按同一裁剪框紧裁为 456×370，线稿以半径 11px 重建（16px 下约 1.32px），图标在 16px 槽位里有效内容约 16×13px、上下留白约 1.5px，不再因透明边显得偏小；原图与火焰层内容未改。设置页内的月印位置与规则不变。
- **测试**：新增 `scripts/test-capabilities.mjs` 并接入 `npm test`：四类固定顺序、选项与工作流数、独立绑定、按分类与素材路由、未绑定/失效绑定报错。
- **文案**：安装/登记引导统一改为“在会话里让助手完成”；不再指向旧设置页的登记入口。

---

## v0.4.1 — 修复设置页与后端断联（工具 output schema 非法导致插件激活中断）

- **根因**：`lib/prompt-tools.js` 的 4 个视频/编辑/评估提示词工具与 `lib/director-tool.js` 的 `director_project` 输出 schema 只有 `required` 没有 `properties`，DSH 注册工具时抛 `JsonSchemaError: unsupported JSON schema: schema.required names "text" which is not in properties`，`apply()` 在注册 `compose_video_prompts` 处中断，后续工具与 `registerWebApi(ctx, config)` 都没执行；设置页调 `/state` 得到 404 空 body，前端 `response.json()` 抛出 `Unexpected end of JSON input`，表现为“引擎菜单（空）/硬件：检测中/连不上 DSH 后端”。
- **修复**：5 处输出 schema 补齐 `properties`（`text`、`ok`）；`lib/index.js` 把 `registerWebApi` 提前到工具注册之前，并用 `registerTool` 逐个 try/catch 注册，单个工具 schema 异常只记日志、不再拖垮 API 与其他工具。
- **前端容错**：`lib/client.js` 的 `call()` 先读文本再解析 JSON，对 404/空响应/非 JSON 给出可读错误（“插件接口不可用（HTTP 404）…请重启 DSH 后生效”），并加 `cache: 'no-store'`。
- **测试**：新增 `scripts/test-plugin-contract.mjs`（复刻 DSH 的 `required ⊆ properties` 递归校验；用模拟 ctx 调真实 `apply()`，断言 16 个工具 + Web API 注册成功、`GET /state` 返回合法 JSON），已接入 `npm test`。

---

## v0.4.0 — 图/视频多能力与提示词强化

- **插件更名**：`@kittensleepwalk/dsh-image-generation` → `@kittensleepwalk/dsh-vision-generation`；配置目录改为 `~/.dsh-vision-generation/`，API 前缀改为 `/dsh-vision-generation/api`（都去掉 `-ks` 后缀）；首次运行按 `~/.dsh-vision-generation-ks/` → `~/.dsh-image-generation-ks/` 的顺序自动继承旧目录的 `config.json` / `registry.json`。
- **工作流能力层**：`lib/workflow/capability.js` 按模板给出 `kind / modes / tags / limits`；`registry.normalizeWorkflow` 写入并在 `workflow({action:"list"})` 中返回；ComfyUI 原生节点图可直接登记（`graph + paramMap`，`workflow({action:"validate"|"save", graph})`）。
- **引擎**：`lib/workflow/native.js` 原生节点图绑定（Easy 节点模式/时长/分辨率、参考图/首尾帧/关键帧/驱动视频上传、引导链接入与旁路、参数推断）；`comfyui` 适配器新增 `generateNative`、`upload`、`validateNative`，输出返回 `media`（图/视频）。
- **生成入口**：`generate_image` 支持 `task / images / image / instruction / mask / references / first_frame / last_frame / keyframes / video / duration / fps / mode / resolution`，按任务与素材自动选工作流；新增 `generate_video`（`lib/video-tool.js`、`runner.runVideoGeneration`）。
- **提示词引擎**：`lib/prompt/*`（解析、指标、词典、合成、分镜计划、方言渲染、编辑提示）、`lib/prompt-tools.js`（`compose_video_prompts / compose_edit_prompts / plan_video_prompts / evaluate_prompts`）；`lib/director.js` + `lib/director-tool.js`（`director_project`）；`read_prompt_skill` 支持 `topic` 与 `resources/guides/*.md`。
- **内置原生模板与模型**：`resources/workflows/` 新增 4 个原生节点图模板（Z-Image Turbo 文生图/图生图、MiniMax H3 文生视频/图生视频），登记进 `templates.json`；`catalog` 新增 `minimax-h3-fl2va-int8`。`runner` 按 `task` 跨模型自动路由（t2v → h3-t2v、i2v/flf2v → h3-i2v、i2i → z-image-i2i、t2i → z-image-t2i），并按 `model.files` 角色自动绑定；`preflight` 的 ROLE_FOLDER 扩展到 unet/clip/vae/video_vae/audio_vae/lora/checkpoint。
- **视频元数据修复**：`lib/comfy.js` 的 `waitFor` 按文件名扩展名与 `metadata.kind` 识别 `output.images` 里的 mp4（SaveVideo 返回在 `images` 数组中）；`formatVideoResult` 对视频输出显示「已生成 视频」与 `[点击播放视频]` 链接。
- **本机实测（RTX 4070 Ti SUPER 16GB · ComfyUI 0.48.0）**：文生图（seed 12345，1024×1024，8 步，10.0s）、图生图（denoise 0.6，seed 32345，5.0s）、文生视频（MiniMax H3 FL2VA INT8 + 4 步 Turbo LoRA，480P 16:9 → 864×480，24fps，124 帧 ≈5.17s，H.264+AAC，56.1s）、图生视频（首帧 z-image-t2i.png，480P 1:1 → 640×640，24fps，124 帧 ≈5.17s，52.1s）全部通过；H3 权重 5 文件 42.03GB 安装于 portable 引擎。交付物与报告：`output/vision-demo/index.html`。
- **测试**：新增 `scripts/test-vision-flow.mjs`（9/9：含图片/视频原生模板结构与跨模型路由）；`npm test` 同时跑 `test-workflow.mjs` 与 `test-vision-flow.mjs`。

---

## v0.3.1 — DSH 0.3 工具输出严格 JSON 适配

- DSH 0.3 起工具返回值必须能无损序列化为 JSON；`image_engine({action:"status"})` 因 workflow 视图携带 `ir: undefined` 被宿主拒绝（`tool "image_engine" returned invalid output: value is not lossless JSON`）。
- `lib/tools/engine.js`：`includeIr=false` 时不再写入 `ir` 字段。
- 新增 `lib/json-safe.js`，在注册工具时统一清理 `undefined / NaN / Infinity / Date / 循环引用`，覆盖全部 10 个工具，避免各工具单独遗漏。
- 实测：0.3.0-rc.1 下设置页 `settings.section` 槽位正常激活；插件日志正常注册工具。该修复需重启 DSH 后生效。

---

## v0.3.0 — 引擎无关架构 / 注册表 / 工作流 IR

- **移除写死的 Qwen + ComfyUI 节点图**：`generate_image` 改为 `preflight → adapter → workflow IR → 引擎节点图`。
- **注册表**：`~/.dsh-image-generation-ks/registry.json`，按 engine → model → workflow 组织；旧 `config.json` 的模型选择会迁移。
- **引擎抽象**：`ComfyUIAdapter` 完整实现；InvokeAI / SwarmUI / Forge 保留 catalog 条目与适配器入口（`adapterReady:false`）。
- **工作流 IR**：`workflow` 工具提供 `guide/scaffold/validate/save/list/select/delete/nodes`；本机模型设计 IR，插件编译成节点图。换模型优先改 IR，不再重写插件。
- **预检状态机**：`empty / missing / hardware_unsupported / hardware_unknown / workflow_required / invalid_workflow / registry_corrupt / ready`，未通过时返回选项由 Agent 询问用户。
- **安装不伪造工作流**：`image_engine({action:"install"})` 只登记引擎/模型；首次出图先返回 `workflow_required`，避免“装完就有一份旧默认工作流”的隐性依赖。
- **设置页**：改为引擎菜单 + 模型 + 已保存工作流；顶部“画图”浮动按钮移除。
- **Z-Image Turbo 支持**：新增 `z-image` profile（UNETLoader + CLIPLoader(lumina2) + ConditioningZeroOut + ModelSamplingAuraFlow + EmptySD3LatentImage）；catalog 新增 `z-image-turbo-int8`，16GB 卡默认推荐；Qwen-Image 2512 的 `minVramGb` 修正为 24。
- **安装可靠性**：GitHub 直连在部分网络会卡 0 字节，ComfyUI 安装包增加 `gh-proxy.com` 镜像与 Windows `curl.exe` 流式下载；模型仍走 `hf-mirror.com`。ComfyUI 首次启动超时从 240s 提高到 600s。
- **真实回归（本机 RTX 4070 Ti SUPER 16GB）**：ComfyUI v0.48.0 + Z-Image Turbo INT8 三文件安装成功；真实 `/object_info` 校验 10 个节点通过；保存默认 T2I 工作流；512×512、8 步、seed 42 出图成功，耗时 6.1s。
- **修复**：`/state` 在线状态改为 `healthAt`；catalog 带子目录的模型文件名在编译时取 basename；`/object_info` 的 `object_info` 包裹兼容；`objectInfo()` 无参时返回全量节点；旧 install 脚本包名与 `package.json` 不一致；ComfyUI 启动失败提示仍指向 `~/.dsh-qwen-image`。
- 测试：`node scripts/test-workflow.mjs`（离线）、`node scripts/test-mock-e2e.mjs`（mock 引擎全链路）、`node scripts/test-install-skip.mjs`（不触网安装/预检）、`node scripts/test-zimage.mjs`（Z-Image 编译/推荐）通过。

---

## v0.9 — 文字/文字框全部交给 PPT + 气泡素材

按需求调整：
- **文字与文字框全部由 PPT 生成**：文字是 PPT 原生文本框（可改字/字号/颜色）；框不再由模型画、也不再由代码栅格化
- **气泡框/标注框用透明 PNG 素材**：`assets/callouts/`
  - 7 种框型：`rounded` 圆角、`bubble_left/right/top/bottom`（带尾巴气泡）、`pill` 胶囊、`tag` 标签
  - 5 种颜色：blue #3b7ea1 / amber #c98a2b / purple #8a5fbf / green #2f8f6b / red #b5546a
  - **框外完全透明（alpha=0）**，框内白底彩边；在 PPT 里按需**任意拉伸**成文字宽高
  - `manifest.json` 记录每种框型的内容区内边距，文字框自动避开气泡尾巴
- **PPTX 原件保存**：`export_ppt` 输出可编辑 .pptx，调版后截图即文字版
- 引导线仍是 PPT 原生圆点虚线（可改/可删）
- 素材生成脚本：`scripts/make_callout_assets.py`（首次导出缺失时自动生成）

实测（样例底案 + 5 标注 + 1 结论条）导出的 PPT：
- 图片 7 个（底案 1 + 标注框 6）
- 原生文本框 6 个，中文文字正确
- 原生圆点虚线 5 条
- 画布 1280×720，PPTX 可编辑

---

## v0.8 — SKILL 必读 + 多组提示词分发

问题：直接用 `generate_image` 会得到“单张图”流程，没有 4 风格、没有释义发散。
原因：SKILL 只在文档里，Agent 没读；单图工具没有合规约束。

修复：
- **SKILL 随插件分发**：`docs/配图提示词生成SKILL.md`，新工具 `read_prompt_skill` 让 LLM 直接读全文 + 摘要（角度/风格/参考图/样例/附录/策略）
- **`plan_prompts`**：按 SKILL 生成 4 组（不同风格分类）提示词，返回 groups[]，用于分发给子智能体并行出图
- **`generate_from_brief`**：一步到位（语义 2–3 解读 × 4 风格 = 12 条 → ×4 种子 = 48 张）
- **`generate_image` 合规拦截**：需求级长提示词（≥40 字且含句读）未传 `single_image_ok:true` 时直接拒绝，并返回正确流程；
  工具描述里写明“单张图仅用于明确只要一张/单次微调”

子智能体编排（可选）：
```
read_prompt_skill（读 SKILL）
  → plan_prompts({ brief })            # 4 组，风格分类互不相同
  → 每个子智能体：generate_variants({ variants: 本组 prompts })   # 并行
  → 主智能体 read_image 逐张核对 → assemble_captions / export_ppt
```
不分子智能体时：`generate_from_brief` 串行出同一套计划。

工具总数：9 个（generate_image / image_models / generate_variants / compose_prompts / generate_from_brief / assemble_captions / export_ppt / read_prompt_skill / plan_prompts）

---

## v0.7 — 参考样例：底案 → PPT 加字 → 截图

- 样例目录：`docs/参考样例（底案-PPT截图工作流）/`
  - `weather_infographic_handdrawn_底案.png`（无文字框的干净底案）
  - `天气预报的价值_可编辑版.pptx`（PPT 原生标注）
  - `weather_infographic_handdrawn_PPT截图文字版.png`（截图成品）
- 从样例解析出的设计规格：1280×720 画布；底案 left 13/top 108/w 1249/h 509；标注为白色圆角 + 彩色 1.5pt 边框 + 雅黑 15pt + **圆点虚线（ROUND_DOT）3pt** 引导线；底部白底紫边框结论条
- 新工具 `export_ppt`：底案 → 可编辑 PPTX（原生形状，可改字/挪位），用户在 PowerPoint 微调后截图即文字版
- 与 `assemble_captions` 的分工：
  - `assemble_captions`：直接栅格化出「文字版 PNG」（快，适合批量预览）
  - `export_ppt`：出可编辑 PPT（正式交付、需要改字/协作时用）
- 依赖：ComfyUI venv 已安装 `python-pptx`（`pip install python-pptx`）；无 LibreOffice 时无法自动截图，需在 PowerPoint 里截
- `skill.samples` 自动解析该样例三元组；测试含 samples 解析 + PPT 导出冒烟

---

## v0.6 — 文本框/气泡框：专门设计 + 代码组装

问题：让绘图模型自己画「空文本框」会得到位置随机、大小随意、没有引导线、和元素脱节的框。
方案：**图像只留干净区域，框和字由代码确定性绘制**。

- 出图默认文字策略改为 `clean-zones`：画面只留干净空白，**不画任何框/字**
- 新工具 `assemble_captions`：底案图 + 标签清单 → 三件套
  - `*_底案.png`（纯图像底案）
  - `*_文字版.png`（带框带字成品）
  - `*_captions.json`（框位/文字/字号/颜色，PPT/PS 可按坐标回填）
- 框型设计（4 类）：
  - `title` 顶部标题胶囊（白色填充 + 强调色竖条 + 雅黑粗体）
  - `label` 贴边标签（淡色填充 + 同色描边 + 引导线指向锚点）
  - `bubble` 气泡（带小尾巴指向锚点，用于提示/结论）
  - `footer` 底部结论条（居中胶囊）
- 排版：锚点相对坐标（0–1）；支持 `side: left/right/top/bottom`；右侧/左侧纵向均分、上下排横向均分、自动避让标题/底栏；超长自动换行 + 缩字号
- 实测：底案（干净留白）+ 7 个标签 → 文字版排版整齐、引导线准确、无假字

用法：
```
assemble_captions({
  base_image: '出图.png',
  labels: [
    {text:'神经网络的画室', shape:'title'},
    {text:'杂乱素材墙', side:'left', anchor_x:0.2, anchor_y:0.45},
    {text:'① 边缘/颜色', side:'bottom', anchor_x:0.33, anchor_y:0.38},
    {text:'猜错 → 调整', shape:'bubble', anchor_x:0.5, anchor_y:0.8}
  ]
})
```

---

## v0.5 — 按新版 SKILL（8 角度 / 三条铁律 / H 文字分离）重改

**SKILL 解析新增**
- 8 角度（A–H，含 H 文字）、三条铁律
- 「提示词生成流程」7 要素：主体 / 细节与属性 / 环境与场景 / 艺术风格 / 构图与视角 / 光照与色彩 / 画质与参数
- H 文字规则：图像/文字分离、留空文字框、字体默认黑体（雅黑）、保留纯图像底案
- 附录 24 条通用提示词样例（自动解析进 skill.appendixPrompts）

**提示词组装**
- 按 7 要素组织；画面正文保持简短（约束/要素只进 spec 供核对）
- 默认文字策略改为 `reserve-boxes`：**不渲染文字，只留 4–8 个空文字框/气泡框**
- 参考图优先使用 `底案（…）.png`（无字版）作为构图参考；`文字参考（…）.md` 进 spec，供 PPT/PS 后期加字

**去字底案流程（新增脚本）**
1. `node scripts/prep-text-masks.mjs <docs>`：Windows 中文 OCR（zh-Hans-CN）识别文字 → `_masks/` 遮罩 + `ocr.json`
2. `node scripts/refs-textless.mjs --mode=inpaint --masks=<docs>/_masks --outdir=<docs>`：按遮罩局部重绘，输出 `底案（…）.png`
3. `scripts/refs-textless.mjs --mode=img2img`（旧方案，保留兼容）
4. 文字内容单独整理为 `文字参考（…）.md`（7 份已生成）

> 说明：OCR 对低对比度/艺术字会漏检，漏掉的文字会留在底案上；可对底案再跑一轮 `prep-text-masks` + inpaint 收敛。

---

## v0.5 — 按新版 SKILL 重构

对齐要点：
- 三条铁律：具象固定（关键名词只留空白框）/ 抽象可具象但须贴合上下文 / 风格 Top-k 来自 4 个不同分类
- 8 角度：A 语义与关系、B 主体、C 骨架、D 细节、E 风格、F 画幅、G 配色光照、H 文字
- **提示词改为七要素框架**：Subject / Details & attributes / Environment & scene / Art style & medium / Composition & camera / Lighting & color / Quality & parameters（Negative 单列尾部）
- **主体七要素**：B1 主体类型（纯图形/IP/真实对象）、B2 抽象语义映射、B3 外观/动作/情绪/材质/主体关系/文字框位置/负面清单 → `inferSubject()` 输出主体类型、数量、空白文字框位置
- **H 文字**：默认「留空文字框」策略（3-6 个空白标签框/气泡框，框内无字，文字由 PPT/PS 后加）；`spec.textRules` 记录分离/底案/字体（黑体雅黑）
- C10 环形 loop 解禁：仅在「明确提出」或「大图局部关键释义」时使用
- 新增「艺术课讲义」风格（手绘水彩+拼贴+Risograph/丝网印感），艺术/讲义/科普需求默认优先
- `skill.promptFlow`（7 要素）、`skill.textRules`、`skill.appendixCount` 由 SKILL 解析；参考图支持同目录「底案（…）.png」「文字版（…）.png」

---

## v0.4 — 参考图接入 + 提示词瘦身

- 新参考图：`docs/参考图（…）.png` 共 7 张（手绘马克笔信息图 / 矢量分层图 / 3D 软塑 / 绘本彩铅），由 `lib/references.js` 解析
- SKILL 解析新增：参考图清单、风格 Top-k「4 个分类」、`C_ref` 约束
- **提示词瘦身**：画面正文只留「内容 + 短风格词 + 布局 + 比例 + 无文字」；编号约束/参考图说明/铁律只进 `spec` 元数据用于核对，不再进画面（实测：长约束会被模型当正文画成满屏假文字）
- 默认文字策略改为「无文字」：模型渲染中文标签不稳，标签建议 PPT 后期加
- 修复：`generate_from_brief` 现在会把 compose 的 `ratio` 映射成 `aspect_ratio`（之前恒出 1024×1024）
- 实测（深度学习逐层特征）：16:9 手绘马克笔叠层图，四层自下而上+短箭头+无文字，风格接近参考图

---

## v0.3 — SKILL 代码化

- SKILL 唯一权威文档：`docs/配图提示词生成SKILL.md`（用户重写版）
- 代码在运行时解析它（`lib/skill.js`）：铁律 → 每条提示词的 `[C_skill]` 约束；角度/风格/骨架/画幅表 → 目录与默认值；方案策略（语义 2–3、风格 ≥4、横竖各 ≥1）→ 组合器默认
- SKILL 缺失时退回内置默认，不阻塞出图；改 SKILL 后重启 DSH 即生效
- 新工具 `generate_from_brief`：读 SKILL → 语义维 2–3 解读 × 4 风格（默认 3×4=12 条提示词）→ ×4 种子 = 48 张 → 串行出图；`dry_run:true` 先审方案
- 说明文档：`docs/SKILL-代码化说明.md`
- 工具全景：`generate_image` / `image_models` / `generate_variants` / `compose_prompts` / `generate_from_brief`
