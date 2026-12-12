/* ==========================================================================
    Copyright (C) 2026 AICG3D
    SPDX-License-Identifier: GPL-3.0-or-later
    本模块为新增代码（整合三个来源插件）
    ========================================================================== */

/* ==========================================================================
    AICG3D · 节点布局刷新适配层

   为什么需要这一层：
   ComfyUI 前端在 1.4x ~ 1.6x 之间换过节点渲染实现（classic canvas / Nodes 2.0），
   「让节点重新计算控件布局」这件事没有公开 API，各版本靠的私有字段并不一致：
   老版本认 `node._widgetSlotsDirty`，新版本改由 Vue 渲染、这个字段可能根本不被读取。

   直接写私有字段的问题不是会报错，而是某天前端改了名字，这里静默失效、
   面板和控件对不上，而且没有任何日志可查。所以统一收敛到这个文件：
   先走公开路径（setDirtyCanvas / graph.setDirtyCanvas），再按需补私有标记，
   私有字段全部做存在性判断。前端再改，只需要动这一个文件。
   ========================================================================== */

import { app } from "../../scripts/app.js";

/** 触发一次节点布局刷新；任何一步缺失都安全跳过。 */
export function refreshNodeLayout(node) {
    if (!node) return;
    // 公开路径：让画布重绘（所有版本都有）
    try {
        node.setDirtyCanvas?.(true, true);
    } catch (error) { /* 节点已移除时忽略 */ }
    try {
        app.graph?.setDirtyCanvas?.(true, true);
    } catch (error) { /* 画布未就绪时忽略 */ }

    // 私有路径：老版 litegraph 用这个标记触发控件槽位重排。
    // 写一个不存在的属性不会报错，只是新前端不读它，所以是无损的。
    try {
        node._widgetSlotsDirty = true;
    } catch (error) { /* 冻结对象时忽略 */ }
}
