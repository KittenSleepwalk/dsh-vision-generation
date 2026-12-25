# 视频提示词指南（v0.4）

> 由 read_prompt_skill({topic:"video"}) 读取。工具：compose_video_prompts / plan_video_prompts / evaluate_prompts / generate_video。

## 1. 工作流
1. 粗需求 → `compose_video_prompts({brief, mode?, duration?, ratio?, references?, audio?, camera?, must_keep?, negative?, dialect?})`
2. 读返回的【提示词】【负面】【逐条核对】；不要跳过核对
3. 出片 `generate_video({prompt, mode, duration, ratio, references/first_frame/last_frame/keyframes/video, workflow_id?, seed?})`
4. 出片后按 checks 逐条核对；未通过 → `compose_video_prompts({action:"repair", constraints, failed:["C2",...]})` 取 CORRECTIONS 片段，不必整段重写
5. 已有提示词只想打分 → `evaluate_prompts({action:"evaluate", prompt, mode})`

## 2. 模式（mode）
| 模式 | 输入 | 要点 |
|---|---|---|
| t2v | 无 | 主体+动作+镜头+声音写全 |
| i2v | first_frame | 首帧已是定格，动作只写"接下来怎么动" |
| flf2v | first_frame + last_frame | 首尾两帧固定，动作写"从 A 过渡到 B 的中间过程" |
| ref2v | references 2–10 张（最后一张是场景） | 用 <Picture N> 指代；多人物逐一说明身份锚点 |
| keyframes | keyframes[{image,frame}] | 每帧一个时间点；一帧一个静止瞬间 |
| v2v | video | 写"保留什么 / 改变什么" |
| continuation | 上一段视频/末帧 | 写"延续上一段的位置、朝向、手持、光线" |
| second-pass / video-upscale / video-interp | 素材 | 只写画质/放大/补帧目标，不重写剧情 |

## 3. 一条好视频提示词的 8 项指标（evaluate_prompts 也会按此打分）
主体保真 · 动作具体 · 镜头控制 · 视觉风格 · 连续性 · 音频 · 负面安全 · 长度预算
- 主体：名字 + 外观锚点（不写否定句）
- 动作：一个镜头一个主动作；用时间轴"0–3秒… 3–6秒…"
- 镜头：景别 + 机位/角度 + 运镜（推/拉/摇/移/跟/固定）+ 焦段（可选）
- 音频：对白/音效/环境声；不要就写"静音：无对白、无配乐"
- 负面：画面闪烁、主体变形、多余肢体、水印文字等

## 4. 方言（dialect）
- `natural`（默认）：中文结构化，适合通用视频模型与 seedance/kling 类
- `reference`（MiniMax H3 全能参考）：`subject_definitions:` + `detailed_description:` + `overall_soundscape:` + `non_diegetic_music:`；参考图 2–10 张，最后一张必须是场景；台词 `{角色名}用{音色}，{delivery}说：<d>[中文] …</d>`
- `frames`（MiniMax H3 首尾帧/base）：首行对齐指令（T2VA/I2VA/FL2VA/L2VA）+ `integrated_multimodal_description:` + 声景两行；风格句写在 [Shot 1] 之后
- 时间码一律三位小数：`At 00:04.800, 硬切至…`；reference 用 `00:04.800处 同轴续接/切换至`
- 一个镜头只选一个模式，不要混用；冲突时报错停手，别猜

## 5. 连续性（dream-studio 规则精简）
- 站位三件套：谁 + 站在场景哪个锚点（用 scenes[].anchors 词）+ 朝向 + 视线落点
- 支撑接触：躺/坐/跪/蹲/靠 必写支撑面
- 道具去哪了：切镜时写清"手持/放下/残留"
- 越轴：不要在相邻镜头突然左右镜像；需要反打写明
- 硬切/同轴续接由渲染器生成，手写不要改时间码格式
