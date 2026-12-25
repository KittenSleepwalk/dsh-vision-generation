# dsh-vision-generation v0.4.0 全链路实测交付物

打开 [index.html](index.html) 查看可直接播放视频、并排对比图、流程图与全部中间产物的单页报告。

测试环境：RTX 4070 Ti SUPER 16 GB · ComfyUI 0.48.0（portable，端口 8188）· 2026-12-23。

## 四类交付物对照

| 能力 | 交付物 | 提示词 / 输入 | 参数与耗时 |
| --- | --- | --- | --- |
| 文生图 | `images/t2i-final.png`（最终选中的图，1024×1024） | 一只趴在窗台上的橘猫，午后阳光，胶片摄影 | Z-Image Turbo INT8 · `wf-z-image-t2i` · 8 步 · seed 12345 · 10.0 s |
| 图生图 | 原图 `images/i2i-original.png` → 新图 `images/i2i-edited.png` | 一只戴着红色针织围巾的橘猫趴在窗台上，午后阳光洒进来，胶片摄影 | `wf-z-image-i2i` · denoise 0.6 · seed 32345 · 5.0 s |
| 文生视频 | `videos/t2v.mp4`（5.1667 s）+ `diagrams/t2v-flow.svg` 流程图 + 中间产物 | 初始 brief：清晨的海边，一只金色金毛犬沿着湿润的沙滩欢快地小跑，海浪轻轻拍打岸边，镜头跟着它缓缓推进，海浪声与风声，暖色朝阳。 | MiniMax H3 FL2VA INT8 + 4 步 Turbo LoRA · `wf-minimax-h3-t2v` · 480P 16:9 → 864×480 · 24fps · 124 帧 · H.264+AAC · seed 20261223 · 56.1 s |
| 图生视频 | `videos/i2v.mp4`（5.1667 s）+ `diagrams/i2v-flow.svg` 流程图 + 中间产物；原图集 = `images/t2i-final.png`（首帧） | 初始 brief：窗台上的橘猫缓缓抬起头望向窗外，镜头极缓慢推近。环境声：远处轻微的风声与窗玻璃轻响。 | `wf-minimax-h3-i2v` · 480P 1:1 → 640×640 · 24fps · 124 帧 · H.264+AAC · seed 20261224 · 52.1 s · 首帧 → Easy `media_1` |

## 目录

- `images/`：`t2i-final.png`（文生图最终图）、`i2i-original.png`（图生图原图）、`i2i-edited.png`（图生图新图）
- `videos/`：`t2v.mp4`、`i2v.mp4`（均 124 帧 @24fps = 5.1667 s，含 AAC 音轨）
- `prompts/`：`t2v-prompt.json`、`i2v-prompt.json`（brief、合成后最终 prompt、negative_prompt、约束 checks、natural 中文版）
- `workflows/`：
  - 模板：`t2v-template.json`、`i2v-template.json`、`z-image-t2i-template.json`、`z-image-i2i-template.json`
  - 实际执行图（ComfyUI `/history` 取回）：`t2v-executed-workflow.json`（13 节点）、`i2v-executed-workflow.json`（14 节点，含 LoadImage 15 → media_1）
  - 历史输出：`t2v-executed-history.json`、`i2v-executed-history.json`
  - `sidecars/`：4 个能力的 sidecar JSON、两段视频的 av 探测 `probe.json`
- `frames/`：每段视频 0.0 / 2.0 / 4.0 s 抽帧、8 帧联系表 `*-contact.jpg`、视频封面 `*-poster.jpg`
- `diagrams/`：`t2v-flow.svg`、`i2v-flow.svg`（五阶段链路图）

## 复现

```powershell
cd "D:\AIProgram\插件\dsh-vision-generation（dsh-image-generation强化版）"

# 插件测试（9/9）
npm test

# 文生视频（脚本内含 compose_video_prompts 的完整参数）
node output/artifacts/demo/run-t2v.mjs
# 图生视频（首帧为 output/z-image-t2i.png）
node output/artifacts/demo/run-i2v.mjs
```

文生图 / 图生图命令见 `index.html` 第 1、2 节。H3 权重（5 文件 42.03 GB）已安装于
`C:/Users/10792/.dsh-vision-generation/engines/comfyui/ComfyUI_windows_portable/ComfyUI/models`，
工作流登记在 `C:/Users/10792/.dsh-vision-generation/registry.json`。

## 说明

- H3 连续帧数按 `block_count × 17 + 5` 对齐，5 秒 24fps 请求实际为 124 帧（5.1667 s）。
- 本次安装并实测 FL2VA（文生 / 首帧图生）权重及模板；`ref2v` 参考生视频需 ref2va 权重，本次未安装、未测。
- 节点侧 `prompt_optimizer_settings = False`，提示词由插件 `compose_video_prompts` 合成。
