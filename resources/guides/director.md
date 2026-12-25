# 导演模式指南（director_project，v0.4）

> 粗剧情 → 人物底案 → 故事/段格 → 关键帧 → 分镜视频提示词 → 出片 → 台账 → 导出。
> 所有创作文本由你（Agent）写；`director_project` 只做确定性结构、锁定门槛、校验、渲染和导出（不调用模型）。

## 1. 状态文件
`director/project.json`（可用 path 指定）。结构：`style{tier,prompt,ratio,seconds}` / `characters[]` / `scenes[]` / `props[]` / `episodes[]` / `shots[]` / `ledger[]` / `prompts[]`。

## 2. 流程（按序，禁止跳步）
1. `init({title, style:{tier, prompt, ratio, seconds}})`
2. `upsert kind=character`：name / voice（音色硬要求）/ look / prompt（外貌提示词）/ desire / flaw / secret / speech；场景写 anchors（锚点词）+ desc + 空镜 prompt；道具写 prompt
3. 出三视图/空镜/单体图（generate_image），再 `lock_asset({kind,id,refs:[图], image})`。
   - **未 locked 的资产不能进镜头**（validate 报 E-ASSET）
   - 角色缺 voice 不能锁定（E-VOICE）
4. `upsert kind=episode`（goal/obstacle/turn/cost/hook）+ `upsert kind=segment`（episodeId/title/fn/summary/hook/change/business/mode:"reference"|"frames"|"reference-keyframe"/cont）
5. `upsert kind=shot`：episodeId/segmentId/index/start/end/scale/cam/space/act/face/light/props/transition/characterIds/sceneId/dialogue{speaker,voice,text,delivery}
   - space 必须用场景 anchors 的锚点词（"木案后""路灯下"），不要只写画面左/右
6. `upsert kind=ledger`：九列 `worldPos / facing / cameraFocus / actionPhase / heldProps / residue / effectStage / lightTemp / notes`，填该镜末态
7. `validate`：E-ASSET/E-VOICE/E-KF/E-TIME 必须清零；W-PROP/W-AXIS/W-POS 逐条解释后修正
8. `render_keyframe({shotId})` → 纯画面关键帧（自动剥离运镜/时间码/台词）→ generate_image 出图
9. `render_shot({shotId, dialect?:"auto"|"natural"|"reference"|"frames"})` → 视频提示词
   - 有 2+ 参考（角色+场景）默认 reference；frames/i2v 用 frames；否则 natural
   - 返回末尾给出 runnable 的 generate_video 参数
10. `generate_video(...)` 出片 → `upsert kind=clip`（shotId, path, seed, workflowId, promptVersion）
11. `export_series({output?})` → dream-studio 风格 series.json（适配格式）

## 3. 做剧要点
- 集卡：目标/阻碍/转折/代价/钩子；段表只锁方向，切点与措辞可随片调
- 模式：默认 reference（人物图+场景图）；要精确卡构图用 reference-keyframe；像素级锁首尾才用 frames
- 续写判据：同场景 + 同人物 + 景别同档 + 时间连续；否则断开（新段 cont=false）
- 镜头写法：每镜一个动作相位 + 一个朝向；站位含锚点词与景深层；台词必须有说话角色
- 不要写否定句（"别动"→"保持原姿态"）；关键帧只写瞬间，视频只写可演动作
- 时长预算：对白时长按字数估算，再定切点（时间码由工具生成）
