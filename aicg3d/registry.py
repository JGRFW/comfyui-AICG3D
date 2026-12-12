# Copyright (C) 2026 AICG3D
# SPDX-License-Identifier: GPL-3.0-or-later

# -*- coding: utf-8 -*-
"""AICG3D 的统一节点注册表。

开源可靠性要点：

1. **绝不使用 "." 相对导入** —— 加载器把插件目录临时放进 sys.path，绝对导入才能稳定命中。
2. **每个子包独立降级** —— 任何一段导入失败只损失那一段的节点，其余照常注册；
   失败原因写进 ``aicg3d.diagnostics``，通过 /aicg3d/api/meta 和「加载报告」节点暴露，
   不再出现「装上了但一个节点都没有、也不知道为什么」。
3. **不抢占别人的 ID** —— 本插件统一 ``AICG3D_H3*`` / ``AICG3D_*`` 命名空间，
   旧 ID 只在没有其他插件占用时补注册。
"""
from __future__ import annotations

import sys

import aicg3d.branding as branding
import aicg3d.compat as compat
import aicg3d.diagnostics as diagnostics

NODE_ID_PREFIX = "AICG3D_H3"


def plugin_node_id(node_id: str) -> str:
    if compat and node_id.startswith(compat.UPSTREAM_PREFIX):
        return NODE_ID_PREFIX + node_id[len(compat.UPSTREAM_PREFIX):]
    return node_id


def _section(section: str, loader) -> tuple[dict, dict]:
    """执行一段加载；失败只记录，不向上抛，也不影响其他段。"""
    try:
        mapping, display = loader()
    except Exception as exc:  # noqa: BLE001 - 这里就是要吞掉并记录
        diagnostics.record_error(section, exc)
        return {}, {}
    diagnostics.record_ok(section)
    return dict(mapping or {}), dict(display or {})


def _module_mappings(module_name: str) -> tuple[dict, dict]:
    module = __import__(module_name, fromlist=["NODE_CLASS_MAPPINGS"])
    return module.NODE_CLASS_MAPPINGS, module.NODE_DISPLAY_NAME_MAPPINGS


def _integration_nodes() -> tuple[dict, dict]:
    """V3 integration nodes kept optional for older ComfyUI cores."""
    from aicg3d_h3goohai import nodes as goohai_nodes

    mapping = {
        "AICG3D_H3IntegrationGH": goohai_nodes.MiniMaxH3IntegrationGH,
        "AICG3D_H3IntegrationAdapterGH": goohai_nodes.MiniMaxH3IntegrationAdapterGH,
        "AICG3D_H3DualClockT8GH": goohai_nodes.MiniMaxH3DualClockT8GH,
        "AICG3D_H3AVDecodeT8GH": goohai_nodes.MiniMaxH3AVDecodeT8GH,
    }
    display = {
        "AICG3D_H3IntegrationGH": "MiniMax H3 Aicg 集成面板",
        "AICG3D_H3IntegrationAdapterGH": "MiniMax H3 Aicg 集成分离",
        "AICG3D_H3DualClockT8GH": "MiniMax H3 Aicg 双时钟采样器 T8",
        "AICG3D_H3AVDecodeT8GH": "MiniMax H3 Aicg AV 解码 T8",
    }
    return mapping, display


def _h3_easy() -> tuple[dict, dict]:
    import aicg3d_h3easy.character_motion as character_motion
    import aicg3d_h3easy.final_sequence_packed as final_sequence_packed
    import aicg3d_h3easy.final_upscale as final_upscale
    import aicg3d_h3easy.nodes as h3
    from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced

    mapping = dict(h3.NODE_CLASS_MAPPINGS)
    display = dict(h3.NODE_DISPLAY_NAME_MAPPINGS)
    mapping.update(character_motion.NODE_CLASS_MAPPINGS)
    display.update(character_motion.NODE_DISPLAY_NAME_MAPPINGS)
    mapping.update(final_upscale.NODE_CLASS_MAPPINGS)
    display.update(final_upscale.NODE_DISPLAY_NAME_MAPPINGS)
    mapping.update(final_sequence_packed.NODE_CLASS_MAPPINGS)
    display.update(final_sequence_packed.NODE_DISPLAY_NAME_MAPPINGS)
    mapping["MiniMaxH3EasySamplerAdvanced"] = AICG3DSamplerAdvanced
    display["MiniMaxH3EasySamplerAdvanced"] = "AICG-采样器（高级）"
    return mapping, display


_LEGACY_H3_COMPAT_IDS = {
    "MiniMaxH3EasyMediaLoader",
    "MiniMaxH3EasySequenceGlobal",
    "MiniMaxH3EasySequenceSegment",
    "MiniMaxH3EasySequenceCombine",
}


def _add_legacy_h3_compat(mapping: dict, display: dict, part_mapping: dict, part_display: dict) -> None:
    """Expose a few old MiniMaxH3Easy* IDs when no upstream pack owns them."""
    comfy_nodes = sys.modules.get("nodes")
    external_mappings = getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", {}) or {}
    for legacy_id in _LEGACY_H3_COMPAT_IDS:
        if legacy_id in external_mappings or legacy_id in mapping or legacy_id not in part_mapping:
            continue
        base_class = part_mapping[legacy_id]
        try:
            legacy_class = type(
                f"{base_class.__name__}LegacyCompat",
                (base_class,),
                {"DEPRECATED": True, "__module__": base_class.__module__},
            )
        except Exception as exc:  # noqa: BLE001
            diagnostics.record_error(f"legacy:{legacy_id}", exc)
            continue
        mapping[legacy_id] = legacy_class
        legacy_display = part_display.get(legacy_id)
        if legacy_display:
            display[legacy_id] = f"{legacy_display}（旧版兼容）"


def _add_legacy_ids(mapping: dict, display: dict) -> None:
    """旧 ID 兼容：只在没人占用时补注册，绝不覆盖别人的节点。"""
    comfy_nodes = sys.modules.get("nodes")
    external_mappings = getattr(comfy_nodes, "NODE_CLASS_MAPPINGS", {}) or {}
    for module_name in ("aicg3d.prompt_split", "aicg3d_sparktts"):
        try:
            module = __import__(module_name, fromlist=["LEGACY_NODE_CLASS_MAPPINGS"])
        except Exception as exc:  # noqa: BLE001
            diagnostics.record_error(f"legacy:{module_name}", exc)
            continue
        legacy_mapping = getattr(module, "LEGACY_NODE_CLASS_MAPPINGS", {}) or {}
        legacy_display = getattr(module, "LEGACY_NODE_DISPLAY_NAME_MAPPINGS", {}) or {}
        for node_id, node_class in legacy_mapping.items():
            if node_id in mapping or node_id in external_mappings:
                continue
            mapping[node_id] = node_class
            legacy_name = legacy_display.get(node_id)
            if legacy_name:
                display[node_id] = legacy_name


def build() -> tuple[dict, dict]:
    mapping: dict = {}
    display: dict = {}

    # ---- H3 主包（最大的一块）：失败也只影响它自己 ----
    part_mapping, part_display = _section("aicg3d_h3easy", _h3_easy)
    for node_id, node_class in part_mapping.items():
        own_id = plugin_node_id(node_id)
        mapping[own_id] = node_class
        if node_id in part_display:
            display[own_id] = part_display[node_id]

    # ---- V3 集成节点（可选，依赖较新内核）----
    integration_mapping, integration_display = _section("aicg3d_h3goohai", _integration_nodes)
    for node_id, node_class in integration_mapping.items():
        if node_id in mapping:
            continue
        mapping[node_id] = node_class
        if node_id in integration_display:
            display[node_id] = integration_display[node_id]

    # ---- 文本 / Skill / 姿势节点 ----
    for module_name in ("aicg3d.nodes", "aicg3d.prompt_split", "aicg3d_sparktts"):
        section_mapping, section_display = _section(
            module_name, lambda name=module_name: _module_mappings(name)
        )
        mapping.update(section_mapping)
        display.update(section_display)

    # ---- 旧 ID 兼容 ----
    _add_legacy_ids(mapping, display)
    _add_legacy_h3_compat(mapping, display, part_mapping, part_display)

    # ---- 品牌分类 ----
    for node_id, node_class in list(mapping.items()):
        try:
            branding.apply(node_class, node_id)
        except Exception as exc:  # noqa: BLE001
            diagnostics.record_error(f"branding:{node_id}", exc)

    # ---- 有失败时补一个「加载报告」节点，把原因直接摆在画布上 ----
    if diagnostics.LOAD_ERRORS:
        try:
            mapping["AICG3D_LoadReport"] = diagnostics.build_report_node()
            display["AICG3D_LoadReport"] = "AICG3D 加载报告（有子模块失败）"
        except Exception as exc:  # noqa: BLE001
            diagnostics.record_error("diagnostics", exc)

    # ---- 路由：失败不影响节点注册 ----
    try:
        import aicg3d.routes as routes

        routes.register_routes()
        diagnostics.record_ok("routes")
    except Exception as exc:  # noqa: BLE001
        diagnostics.record_error("aicg3d.routes", exc)

    # ---- 同名插件冲突提示（以前只探测、不告诉用户）----
    try:
        conflicts = compat.conflicting_plugins()
    except Exception as exc:  # noqa: BLE001
        conflicts = []
        diagnostics.record_error("compat", exc)
    if conflicts:
        try:
            print(
                "[AICG3D] 检测到同类插件同时启用：" + "、".join(conflicts)
                + "。它们与本插件注册同名节点，面板可能互相顶掉，建议只保留一个。"
            )
        except Exception:  # pragma: no cover
            pass

    return mapping, display
