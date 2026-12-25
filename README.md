# dsh-vision-generation (KS · image + video)

Image and video generation for DSH (`@kittensleepwalk/dsh-vision-generation`). Starting with 0.3.0 the plugin is engine-agnostic and separates four concerns:

```
generate_image → preflight → engine adapter → workflow IR → engine node graph
                    │            │                 │
                 registry      ComfyUI etc.   designed by the local model
```

- **Engine**: the drawing framework installed by the user. ComfyUI is fully supported; InvokeAI / SwarmUI / Forge are reserved adapter slots.
- **Model**: weights attached to an engine, with `minVramGb` and a role→file map.
- **Workflow**: an engine-neutral IR compiled into the engine's node graph. New models normally mean editing the IR or re-running the scaffold, not rewriting the plugin.

## New in 0.4: video & prompt enhancement

- **Multi-capability workflows**: registry workflows carry `kind / modes / tags / limits` (t2i, i2i, edit, t2v, i2v, first-last-frame, reference-to-video, continuation, upscale, interpolation). `generate_image` routes by task/media args, and native ComfyUI node graphs can be saved/validated with `workflow({action:"validate"|"save", graph})`.
- **Video**: `generate_video` accepts `references / first_frame / last_frame / keyframes / video`, uploads them to the engine, binds the workflow slots and returns the clip with a sidecar.
- **Prompt engine (rule-based, no LLM)**: `compose_video_prompts` (natural / frames / reference dialects with timecodes and constraints), `compose_edit_prompts`, `plan_video_prompts`, `evaluate_prompts`, and `director_project` for asset-locked, continuity-tracked multi-shot projects.
- `read_prompt_skill` now takes `topic` (`video / edit / director / dialects / storyboard`).
- **Built-in native templates & model**: four native graph templates under `resources/workflows/` (`Z-Image Turbo 文生图`, `Z-Image Turbo 图生图`, `MiniMax H3 文生视频`, `MiniMax H3 图生视频`, also listed in `templates.json`) and `minimax-h3-fl2va-int8` in the catalog. `generate_image` / `generate_video` route by `task` across all registered models (t2v → h3-t2v, i2v/flf2v → h3-i2v, i2i → z-image-i2i, t2i → z-image-t2i) and bind model files by role automatically.
- **Measured locally (RTX 4070 Ti SUPER 16GB, ComfyUI 0.48.0)**: Z-Image text-to-image 10.0 s; image-to-image 5.0 s (denoise 0.6); MiniMax H3 text-to-video 56.1 s (864×480, 24 fps, 124 frames = 5.17 s, with audio); image-to-video 52.1 s (640×640, same spec). Report and artifacts: `output/vision-demo/index.html`; run scripts: `output/artifacts/demo/run-t2v.mjs`, `run-i2v.mjs`.

## Install

```powershell
# from the DSH profile: pnpm add link:<this repo>
# or:
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -ProfileDir <profile dir>
```

Requires Node 20+. The plugin never imports `@deepseek-ai/*` host packages, so link installs do not fail on host module resolution.

## First run

`generate_image` always runs `preflight` first. It returns a structured `state` + `options`; the agent asks the user in natural language.

| state | meaning | options |
| --- | --- | --- |
| `empty` | registry is empty | install recommended engine+model / search online / skip |
| `missing` | recorded engine/model/files not found | reinstall current / search latest / skip |
| `hardware_unsupported` | recorded model exceeds VRAM | **registry is cleared**, then install/search/skip |
| `hardware_unknown` | VRAM not readable | try anyway / smaller model / skip |
| `workflow_required` | engine+model exist, no workflow | let the local model design one / skip |
| `invalid_workflow` | IR compile failed | redesign/fix / skip |
| `registry_corrupt` | registry JSON unreadable | rebuild (workflows lost, weights kept) / skip |
| `ready` | generation may proceed | — |

The registry lives at `~/.dsh-vision-generation/registry.json` (schema `dsh-image-registry/2`) and is organized as engine → model → workflow. Installation never fabricates a default workflow, so the first generation after install normally returns `workflow_required`.

## Tools

| tool | purpose |
| --- | --- |
| `generate_image` | preflight + image or video routed by `task` and media args (t2i/i2i/edit/t2v/i2v/flf2v/v2v…) |
| `generate_video` | video entry: references / first & last frame / keyframes / driving video |
| `image_engine` | install/register/start/status engine & model; `install` requires `confirm:true` |
| `workflow` | `guide / scaffold / validate / save / list / select / delete / nodes` (IR or native graph) |
| `generate_variants` | batch variants through the same runner |
| `generate_from_brief` | SKILL-driven prompt expansion + generation |
| `compose_prompts` | expand prompts only |
| `compose_video_prompts` / `compose_edit_prompts` | video/shot prompts (natural/frames/reference) and i2i/edit prompts |
| `plan_video_prompts` | storyboard plan then expanded prompts |
| `evaluate_prompts` | multi-metric prompt check + repair block |
| `director_project` | director-mode project ledger, asset locks, shot rendering, series export |
| `read_prompt_skill` | bundled illustration SKILL plus topical guides (`topic`) |
| `plan_prompts` | four style-family prompt groups for subagents |
| `assemble_captions` / `export_ppt` | caption boxes / editable PPTX |

`edit_image` and `image_models` are intentionally not registered in 0.3.0: they are bound to the old ComfyUI node graph and `config.models`.

## Release VRAM (unload image/video models)

- The Settings → Vision section has a “Release VRAM” button: unloads loaded image/video models without starting any engine and without touching the local language model.
- The session title-bar “Release VRAM” button (shared slot/id `local-gpu-unload-ks`); if another plugin (local-llm) mounted it first, clicking it also unloads vision models through the shared bus.
- Endpoint: `POST /dsh-vision-generation/api/vram/release` calls `POST /free` (`unload_models:true, free_memory:true`) on every local ComfyUI engine in the registry. Offline engines and engines without `/free` support are skipped; an engine with a running queue item is skipped so a generation is not interrupted; the call never starts an engine. Returns `{ ok, text, released, skipped, failed }`.
- Cross-plugin protocol: `window.__DSH_VRAM_RELEASE__` (`version: 1`) exposes `register(id, handler)` and `release(timeoutMs)`; both the local-llm and vision title-bar buttons call it, and one failing/timing-out plugin does not block the others.
- Test: `node scripts/test-vram-release.mjs` (included in `npm test`).

## Recommended model (2026-12)

For 16 GB VRAM, start with **Z-Image Turbo INT8**: a 6B distilled model, 8 steps, ~5.9 GB UNet + ~5.4 GB text encoder + 0.3 GB VAE. On the test machine (RTX 4070 Ti SUPER 16 GB) a 512×512 image took 6.1 s after the first load. Qwen-Image 2512 is stronger but needs 24 GB+ VRAM, so it is not the 16 GB default.

```powershell
image_engine({ action: "install", frameworkId: "comfyui", modelId: "z-image-turbo-int8", confirm: true })
```

## Workflow IR

Recommended loop for the local model:

1. `workflow({ action: "guide" })` — IR schema, ops, bindings, Z-Image/Qwen/SDXL examples.
2. `workflow({ action: "scaffold" })` — a starting point for the current model (10 nodes for Z-Image, 8 for Qwen, 7 for SDXL).
3. Edit only the necessary parts.
4. `workflow({ action: "validate", ir, online: true })` — offline compile plus `/object_info` checks.
5. `workflow({ action: "save", ir, name })` — write to the registry and make it active.

`model.files` may contain subdirectories (`diffusion_models/x.safetensors`). The compiler passes only the basename to loaders, because engine loaders resolve relative to the models root.

## Configuration

`~/.dsh-vision-generation/` (API prefix defaults to `/dsh-vision-generation/api`; on first run config/registry are inherited from `~/.dsh-vision-generation-ks/` → `~/.dsh-image-generation-ks/`):

- `config.json` — engine root, port candidates, defaults, output dir (legacy config is migrated into the registry).
- `registry.json` — engines/models/workflows.
- `runtime.json` — port of the engine process started by the plugin.
- `logs/` — startup logs.

## Limitations

- Only the ComfyUI adapter is complete. Other frameworks are catalog/adapter placeholders (`adapterReady:false`).
- Installation downloads the ComfyUI portable package (~2 GB) plus weights (multi-GB); user confirmation is mandatory.
- Real ComfyUI startup/generation has not been fully regression-tested on this machine; mock e2e and API tests pass. Start with a small 512×512 image after the first real install.
- The floating "Draw" header button was removed; settings is the single UI entry so preflight cannot be bypassed.
- The old edit/layer studio source is not migrated yet.

## License

MIT.
