# 视频方言协议速查（MiniMax H3 / 通用）

## 1. 三种方言
| dialect | 用途 | 结构 |
|---|---|---|
| natural | 通用视频模型 | 中文结构化：主体与场景/动作时间轴/镜头/风格光线/声音/连续性 |
| reference | H3 全能参考（reference / reference-keyframe） | `subject_definitions:` + `detailed_description:` + `overall_soundscape:` + `non_diegetic_music:` |
| frames | H3 首尾帧/base（T2VA/I2VA/FL2VA/L2VA） | 首行对齐指令 + `integrated_multimodal_description:` + `overall_soundscape:` + `non_diegetic_music:` |

## 2. reference 骨架
```
subject_definitions:
<Subject 1> 为 <Picture 1> 中的{角色名}，保留{外貌特征}
<Subject 2> 为 <Picture 2> 中的场景（{场景名}），保留{关键结构}

detailed_description:
{全局风格/光线行}
[Shot 1] {景别机位}。{站位+动作+表情+持物+光}
[Shot 2] At 00:03.500, 硬切至{...}。{角色名}用{音色}，{delivery}说：<d>[中文] 台词</d>

overall_soundscape:
{环境音 或 N/A}

non_diegetic_music:
{N/A 或 配乐}
```
- `subject_definitions` 条数 = 参考图张数，最后一张必须是场景；不要写 `summary`/`retention_analysis`
- 风格句写在 [Shot 1] 之前
- 参考图 2–10 张；→ 编号必须与 references 顺序逐位一致

## 3. frames 骨架
```
For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.

integrated_multimodal_description:
[Shot 1] {风格句}。{机位}。{站位，动作…}
[Shot 2] At 00:04.800, 硬切至{机位}。{动作}。{台词}

overall_soundscape:
{环境音 或 N/A}

non_diegetic_music:
{N/A 或 配乐}
```
- 对齐指令按模式：T2VA（文）/ I2VA（首帧）/ FL2VA（首尾帧）/ L2VA（续写）
- 风格句写在 [Shot 1] 之后同一行开头
- 无 subject_definitions；不要混入 reference 块名

## 4. 硬规则
- 时间码三位小数（`At 00:04.800`），一镜一行 `[Shot N]`
- 台词：`{角色名}用{音色}，{delivery}说：<d>[中文] 台词</d>`；同一段三种模式都打 `<d>`
- 一段只用一个模式；`reference` 不挂首帧
- 硬切 / 同轴续接：新信息或换机位用硬切；同场景同人物同景别用同轴续接
- 否定句基本无效：用正向描述（"双唇闭合"而不是"别说话"）
- 台词字数要能装进镜头时长（约 4~5 字/秒）

## 5. 工具
- `compose_video_prompts({brief, mode, references, reference_map, dialect:"reference"|"frames", camera, ...})`
- `director_project({action:"render_shot", shotId, dialect:"auto"})`
- 输出带 `dialect_checks`（块名/时间码/块名混用/镜头编号检查）；失败先修提示词再出片
