# Copyright (C) 2026 AICG3D
# SPDX-License-Identifier: GPL-3.0-or-later
# -*- coding: utf-8 -*-
"""加载诊断：把「某个子包导入失败」变成看得见的东西，而不是整包消失。

开源后用户环境千差万别（缺可选依赖、torch 版本冲突、别的插件改了全局），
任何一个子包在 import 阶段抛异常都不该让另外几十个节点一起消失。
这里负责：

* 记录每一段的失败原因（供 /aicg3d/api/meta 和前端提示使用）；
* 提供一个「AICG3D 加载报告」节点，把失败原因直接显示在画布上。
"""
from __future__ import annotations

import traceback

#: [{"section": "aicg3d_h3easy", "error": "..."}]
LOAD_ERRORS: list[dict[str, str]] = []
#: 成功注册的段名，便于排查「到底哪些部分没起来」
LOADED_SECTIONS: list[str] = []


def record_ok(section: str) -> None:
    if section not in LOADED_SECTIONS:
        LOADED_SECTIONS.append(section)


def record_error(section: str, exc: BaseException) -> None:
    detail = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__)).strip()
    LOAD_ERRORS.append({"section": section, "error": detail})
    try:
        print(f"[AICG3D] 子模块加载失败（{section}）：{exc}")
    except Exception:  # pragma: no cover - 仅防止日志本身崩溃
        pass


def report_text() -> str:
    if not LOAD_ERRORS:
        return "AICG3D：全部子模块加载正常。"
    lines = ["AICG3D 有子模块加载失败，相关节点无法使用：", ""]
    for item in LOAD_ERRORS:
        lines.append(f"● {item['section']}")
        tail = item["error"].strip().splitlines()
        lines.extend("    " + line for line in tail[-6:])
        lines.append("")
    lines.append("常见原因：缺少可选依赖（见 requirements-optional.txt）、Python 版本低于 3.10、")
    lines.append("或同时安装了提供同名节点的其他插件。修复后重启 ComfyUI 即可。")
    return "\n".join(lines)


def build_report_node():
    """构造一个只用于展示加载错误的节点类。"""
    from aicg3d import branding

    class AICG3DLoadReport:
        """把 AICG3D 的加载失败原因直接显示在节点上。"""

        @classmethod
        def INPUT_TYPES(cls):
            return {
                "required": {
                    "报告": ("STRING", {"multiline": True, "default": report_text(), "dynamicPrompts": False}),
                },
            }

        RETURN_TYPES = ()
        FUNCTION = "run"
        OUTPUT_NODE = True
        CATEGORY = "AICG3D/诊断"

        def run(self, **kwargs):
            # 诊断节点绝不把整个队列搞成失败：只把原因打到日志与节点下方。
            text = report_text()
            try:
                print("[AICG3D] " + text)
            except Exception:  # pragma: no cover - 日志编码异常时忽略
                pass
            return {"ui": {"text": [text]}}

    branding.apply(AICG3DLoadReport, "AICG3D_LoadReport")
    try:
        AICG3DLoadReport.CATEGORY = "AICG3D/诊断"
    except (AttributeError, TypeError):  # pragma: no cover
        pass
    return AICG3DLoadReport
