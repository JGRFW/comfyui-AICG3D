# comfyui-AICG3D v1.1.37

![version](https://img.shields.io/badge/version-1.1.37-green)

本版本是**开源加固发布**。不新增节点、不改节点 ID、不改工作流连线，旧工作流可直接打开。
改动集中在「换一台别人的机器也能正常用，出问题能自己看出为什么」。

## 兼容性（请先读这三条）

- **明确 Python 下限 3.10**：`pyproject.toml` 增加 `requires-python = ">=3.10"`。此前在 3.9 环境会因 `X | None` 注解在导入期崩溃，又被 `__init__.py` 的兜底吞掉，表现为「装上了但一个节点都没有」。
- **加载失败不再全灭**：H3 主包 / V3 集成 / 文本 Skill / 提示词拆分 / Spark-TTS / 路由各自独立降级，任一段出错只损失那一段。有失败时，画布上会出现 **`AICG3D 加载报告`** 节点（分类 `AICG3D/诊断`），直接把失败模块和报错行摆在节点上。
- **启动横幅**：控制台打印一次 `[AICG3D] vX · Python X.Y.Z`；存在加载错误或与其他同类插件冲突时，右下角提示一次（同一会话只提示一次，`sessionStorage.clear()` 可复位）。

## 修复

- **加载器 / 技能库 / 提示词预设面板「越拖越长」**：面板高度改为按子项实测累加（`Σ 子项 rect 高度 + rowGap×(n−1) + padding + border`），叠加画布状态与 320ms 冷却双护栏，字体异步加载完成后补算一次。缩放只跟手，不再被内容顶高。
- 新增统一布局刷新入口 `web/aicg3d-layout.js`，三个面板不再各自维护 `onResize`，避免与其他插件钩子互相触发。
- issue #24 / #25；模型与 H3 Context 端口顺序调整后的报错；13 号链支持任意片段合成（含磁盘 MP4 恢复兜底）。

## 性能

- `/aicg3d/api/loras`、`/aicg3d/api/media` 增加 30s TTL 缓存，支持 `?refresh=1` 强制刷新。实测 276 个 LoRA：**299ms → 0.6ms**。
- `/aicg3d/api/meta` 新增 `python`、`load_errors`、`load_error_detail`、`loaded_sections`、`conflicts`，排障不必再翻日志。

## 国际化

- `locales/en/nodeDefs.json` 覆盖本插件全部 **53 个节点**英文名，`locales/en/main.json` 补齐 5 个分类英文名。
- **端口 / 控件名仍为中文**：机器翻译会产出「Negative Prompt → 否定提示」这类半成品，比中文更糟。下一步按人工词表（约 60 个高频 socket 名）逐条收敛。

## 工程

- 新增 CI：Python 全量编译 + 前端 `node --check` + 仓库契约测试。
- 新增 `SECURITY.md`（网络 / 磁盘 / 代码执行行为披露）、`CHANGELOG.md`。
- 新增 `tests/test_static_contracts.py`：不依赖 ComfyUI 运行时，校验 `requires-python`、编译、locales 结构、节点命名空间、前端相对导入。
- `.gitignore` 忽略 `backups/` 与本地 `prompt_presets/`（授权问题见 `THIRD_PARTY_NOTICES.md` 第 5 节）。

## 验证记录

- Python 3.13.12 + torch 2.10.0+cu130 离线加载：**53 节点全注册**、6 段 `loaded_sections`、`load_errors` 为空。
- 逐模块枚举核对节点覆盖（h3easy 30 + accel 1 + latent_upscaler 1 + character_motion 3 + final_upscale 1 + final_sequence_packed 3 + sampler 1 + nodes 2 + prompt_split 2 + sparktts 4 + integration 4），**无遗漏**。
- 25 条路由进程内调用正常；重启后 `/object_info` 中 53 个节点一个不缺，未出现加载报告节点。
- 浏览器控制台只见 `[AICG3D] v1.1.37 · Python 3.13.12` 与面板横幅，本插件 0 条 error。

## 升级方式

```bash
cd ComfyUI/custom_nodes/comfyui-AICG3D
git pull
```

改动了 Python 文件，**需要重启 ComfyUI**；之后浏览器 `Ctrl+F5` 刷新前端。

## 已知限制

- 端口/控件名未英文化（原因见上）。
- `aicg3d_h3easy/nodes.py`（1.6 万行）与 `web/minimax_h3_easy_ui_v4.js`（1.5 万行）尚未拆分——纯重构、零功能收益、回归风险最高，单独立项做。
