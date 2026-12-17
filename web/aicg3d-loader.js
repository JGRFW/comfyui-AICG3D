/* ==========================================================================
    Copyright (C) 2026 AICG3D
    SPDX-License-Identifier: GPL-3.0-or-later
    本模块为新增代码（整合三个来源插件）
    ========================================================================== */

/* ==========================================================================
    AICG3D · MiniMax H3 加载器面板
   一个模型 + LoRA 槽位（面板上 1 条起，最多 9 条）+ 文本编码器 + 双 VAE。
   原生 combo 被隐藏，改由本面板统一驱动。
   ========================================================================== */
import { app } from "../../scripts/app.js";
import { refreshNodeLayout } from "./aicg3d-layout.js";
import {
    ensureTheme, el, toast, createSelect, widgetOf, setWidgetValue,
    library, formatSize, selectionText,
    markWidgetHidden, markWidgetVisible, autoHideWidgets, refreshVueWidgets,
    isOwnH3NodeData,
} from "./aicg3d-core.js";

const LOADER_CLASS = "MiniMaxH3EasyLoader";

/* 本插件的节点 ID 带 AICG3D_H3 前缀（上游 ComfyUI-MiniMaxH3-Easy 同名时两边必须分开），
   这里换算回上游那套类名，按名字匹配节点的逻辑就不用逐个改。 */
function h3ClassName(name) {
    const text = String(name ?? "");
    return text.startsWith("AICG3D_H3") ? `MiniMaxH3Easy${text.slice("AICG3D_H3".length)}` : text;
}
/* LoRA 槽位数量与「存档值在 widgets_values 里的下标」不再写死：
   启动时按后端 INPUT_TYPES 里 lora_1..lora_N 的实际定义顺序推算（见 deriveLoaderLayout）。
   下面两个常量只在推算失败时兜底，与 aicg3d_h3easy/nodes.py 的 LORA_SLOT_COUNT、
   LORA_SLOT_COUNT_LEGACY 是同一组历史值。 */
const FALLBACK_SLOT_COUNT = 9;
const FALLBACK_LEGACY_SLOT_COUNT = 4;
const NONE_VALUES = new Set(["", "none", "无", "不使用"]);

// 原生模型控件仍隐藏，由 AICG3D 自定义面板显示；保留在列表中可维持旧工作流的 widget 顺序。
const MODEL_WIDGETS = ["fl2va_model", "ref2va_model", "text_encoder", "video_vae", "audio_vae"];

/* 语义桥控件：追加在加速控件之后，旧工作流没有这几个值时按默认「不使用」处理。 */
const BRIDGE_WIDGETS = ["语义桥适配器", "语义桥强度", "语义桥幅度", "语义桥范围"];
const BRIDGE_OFF = "不使用";

// 面板建不起来时必须让节点退回原生控件，所以模型 / VAE 控件都算硬要求。
const REQUIRED_WIDGETS = ["fl2va_model", "ref2va_model", "text_encoder", "video_vae", "audio_vae"];

function isNone(value) {
    return NONE_VALUES.has(String(value ?? "").trim().toLowerCase());
}

const LORA_STATE_PROP = "aicg3d_lora_state";

function loraStateStore(node, create = true) {
    const current = node?.properties?.[LORA_STATE_PROP];
    if (current && typeof current === "object" && !Array.isArray(current)) return current;
    if (!create) return null;
    if (!node.properties || typeof node.properties !== "object") node.properties = {};
    const next = {};
    node.properties[LORA_STATE_PROP] = next;
    return next;
}

function readLoraState(node, index) {
    const state = loraStateStore(node, false)?.[String(index)];
    return state && typeof state === "object" && !Array.isArray(state) ? state : null;
}

function loraStateOf(node, index) {
    const store = loraStateStore(node, true);
    const key = String(index);
    const current = store[key];
    if (!current || typeof current !== "object" || Array.isArray(current)) store[key] = {};
    return store[key];
}

function clearLoraState(node, index) {
    const store = loraStateStore(node, false);
    if (store) delete store[String(index)];
}

/** 兜底布局：后端没给 nodeData（或结构对不上）时沿用历史写死的换算。 */
const FALLBACK_LOADER_LAYOUT = {
    slotCount: FALLBACK_SLOT_COUNT,
    savedIndex(index) {
        const base = MODEL_WIDGETS.length;
        if (index <= FALLBACK_LEGACY_SLOT_COUNT) return base + (index - 1) * 2;
        return base + FALLBACK_LEGACY_SLOT_COUNT * 2 + 1 + (index - FALLBACK_LEGACY_SLOT_COUNT - 1) * 2;
    },
};

/* 按后端 INPUT_TYPES 的真实顺序推算 LoRA 槽位布局：每个槽位占「权重名 + 权重值」两格。
   后端以后加减槽位或调整前后顺序，前端不用跟着改常量；结构对不上就退回兜底布局。
   说明：前 5 项固定是模型 / 编码器 / VAE（见 MODEL_WIDGETS），widgets_values 也只存
   这些可序列化的原生控件，所以这里的下标就是存档里的下标。 */
function deriveLoaderLayout(nodeData) {
    const input = nodeData?.input;
    const order = [
        ...Object.keys(input?.required || {}),
        ...Object.keys(input?.optional || {}),
    ];
    if (order.length < MODEL_WIDGETS.length + 2) return null;
    if (!MODEL_WIDGETS.every((name, position) => order[position] === name)) return null;
    const saved = new Map();
    for (let position = 0; position < order.length; position += 1) {
        const matched = /^lora_(\d+)$/.exec(order[position]);
        if (!matched) continue;
        const index = Number(matched[1]);
        if (!Number.isInteger(index) || index < 1) return null;
        if (order[position + 1] !== `lora_${index}_strength`) return null;
        saved.set(index, position);
    }
    const slotCount = saved.size ? Math.max(...saved.keys()) : 0;
    if (!slotCount || saved.size !== slotCount) return null;
    for (let index = 1; index <= slotCount; index += 1) {
        if (!saved.has(index)) return null;
    }
    return {
        slotCount,
        savedIndex: (index) => {
            const position = saved.get(index);
            return position === undefined ? -1 : position;
        },
    };
}

function layoutOf(node) {
    return node?.__a3LoaderLayout || FALLBACK_LOADER_LAYOUT;
}

/** LoRA 槽位在 widgets_values 里的下标（顺序由 aicg3d_h3easy/nodes.py 的 INPUT_TYPES 决定）。 */
function savedLoraIndex(node, index) {
    return layoutOf(node).savedIndex(index);
}

/** 载入工作流后槽位若被前端还原成空值，就按存档把 LoRA 补回去。
    只补后端仍然提供的权重，避免把一个不存在的文件写进节点。 */
function repairLoraFromArchive(node, values) {
    if (!Array.isArray(values)) return;
    const { slotCount } = layoutOf(node);
    for (let index = 1; index <= slotCount; index += 1) {
        const slot = savedLoraIndex(node, index);
        if (slot < 0) continue;
        const saved = values[slot];
        if (saved === undefined || saved === null || isNone(saved)) continue;
        const widget = widgetOf(node, `lora_${index}`);
        if (!widget || !isNone(widget.value)) continue;
        const options = Array.isArray(widget.options?.values) ? widget.options.values : null;
        if (options && !options.some((item) => String(item) === String(saved))) continue;
        const state = loraStateOf(node, index);
        if (state.enabled === false) continue;
        state.selected = String(saved);
        state.enabled = true;
        setWidgetValue(node, `lora_${index}`, saved);
        const strength = Number(values[slot + 1]);
        if (Number.isFinite(strength)) setWidgetValue(node, `lora_${index}_strength`, strength);
    }
}

/* ---------------- 跨机器体检：别人机器上的文件名自动修正 ----------------
   工作流会把"作者机器上的模型文件名"一起存进来。本插件的面板把 5 个原生 combo
   （含 ref2va_model）藏了起来，而隐藏的控件照样会被提交 —— 于是 ComfyUI 在
   执行前的输入校验阶段就报「无效输入…不可用」，偏偏 ref2va 那一栏面板上根本没有
   对应的行，用户点都点不到，只能卡死。载入时按三档处理：
     1) 同名文件换了目录 / 大小写 → 按文件名认回来；
     2) 认不回来 → 按槽位挑一条本机同类权重（模型挑 H3，参考槽挑自带参考能力的）；
     3) 实在没有 → 模型槽退回 none；CLIP / VAE 没有"无"这一项，保持不动并提示手选。
   LoRA 槽位同理（口径与 repairLoraFromArchive 一致：只认本机有的）。 */

/* 更靠前的规则更优先（按顺序 find，命中即用）。
   注意文件名里普遍带下划线，`\bh3\b` 在 `minimax_h3_...` 上永远匹配不到（_ 算单词字符），
   所以这里统一用 `[_-]` 这样的分隔符写法。 */
const FOREIGN_FIX_PATTERNS = {
    fl2va_model: [/minimax[_-]?h3/i, /fl2va/i, /fl2v/i, /h3/i, /minimax/i],
    ref2va_model: [/ref2va/i, /ref2v/i, /refdelta/i, /hybrid/i, /fused/i, /reference/i],
    text_encoder: [/minimax[_-]?h3/i, /(^|[_\-.])h3([_\-.]|$)/i, /qwen3vl/i, /qwen/i, /clip/i],
    video_vae: [/h3[_-]?video/i, /minimax[_-]?h3/i, /video/i],
    audio_vae: [/h3[_-]?audio/i, /minimax[_-]?h3/i, /audio/i],
};

function optionValuesOf(widget) {
    const values = Array.isArray(widget?.options?.values) ? widget.options.values
        : Array.isArray(widget?.options) ? widget.options : [];
    return values.map((item) => String(item));
}

/** 取文件名（去掉 MiniMax\\ 这类子目录前缀）用于"同一文件换了目录"的识别。 */
function fileBaseName(value) {
    const parts = String(value ?? "").trim().split(/[\\/]+/);
    return (parts[parts.length - 1] || "").toLowerCase();
}

/** 判断某个隐藏控件的值本机有没有，并给出替代值。to = null 表示需要人工处理。 */
function planForeignValueFix(widget, patterns) {
    if (!widget) return null;
    const value = String(widget?.value ?? "");
    if (isNone(value)) return null;
    const options = optionValuesOf(widget);
    if (!options.length) return null;
    if (options.some((item) => item === value)) return null;

    const base = fileBaseName(value);
    const sameFile = options.find((item) => fileBaseName(item) === base);
    if (sameFile) return { from: value, to: sameFile };

    for (const pattern of patterns || []) {
        const candidate = options.find((item) => !isNone(item) && pattern.test(item));
        if (candidate) return { from: value, to: candidate };
    }

    const noneOption = options.find((item) => isNone(item));
    return { from: value, to: noneOption || null };
}

function briefNames(items, limit = 3) {
    const list = items.map((item) => fileBaseName(item));
    if (list.length <= limit) return list.join("、");
    return `${list.slice(0, limit).join("、")} 等 ${list.length} 项`;
}

/** 把"别人机器上的文件名"换成本机可用的值，返回 {fixed, manual}。 */
function sanitizeForeignValues(node) {
    const fixed = [];
    const manual = [];
    const targets = MODEL_WIDGETS.map((name) => [name, FOREIGN_FIX_PATTERNS[name] || []]);
    const { slotCount } = layoutOf(node);
    for (let index = 1; index <= slotCount; index += 1) targets.push([`lora_${index}`, []]);
    // 语义桥只认同名文件；换不到就退回「不使用」，绝不自动换用另一颗适配器。
    targets.push(["语义桥适配器", []]);

    for (const [name, patterns] of targets) {
        let plan;
        try {
            plan = planForeignValueFix(widgetOf(node, name), patterns);
        } catch (error) {
            console.error("[AICG3D]", error);
            continue;
        }
        if (!plan) continue;
        if (plan.to) {
            setWidgetValue(node, name, plan.to);
            fixed.push(`${name} → ${fileBaseName(plan.to)}`);
        } else {
            manual.push(name);
        }
    }

    if (fixed.length || manual.length) {
        /* 载入工作流后会在 0 / 200 / 800ms 各体检一次：同一条提示只弹一次，
           否则没法自动修正的项（例如外机 CLIP / VAE）会把提示条连弹三遍。 */
        const signature = JSON.stringify([fixed, manual]);
        if (node.__a3ForeignToastSignature === signature) return { fixed, manual };
        node.__a3ForeignToastSignature = signature;
        const parts = [];
        if (fixed.length) parts.push(`已自动修正 ${fixed.length} 项（${briefNames(fixed)}）`);
        if (manual.length) parts.push(`请手动选择 ${manual.length} 项：${manual.join("、")}`);
        toast(`工作流里的文件名不属于本机 —— ${parts.join("；")}`, manual.length ? "warn" : "ok");
        console.info("[AICG3D] 跨机器文件名体检", { fixed, manual });
    }
    return { fixed, manual };
}

function hideWidget(widget) {
    if (!widget) return;
    widget.__a3Hidden = true;
    markWidgetHidden(widget);
}

function showWidget(widget) {
    if (!widget) return;
    widget.__a3Hidden = false;
    markWidgetVisible(widget);
}

/** 把 autoHideWidgets 在 addWidget 阶段藏掉的原生控件全部放回来。
    面板没建起来却把原生控件藏了，节点就是一片空白 —— 这是最坏的结果，必须兜住。 */
function restoreNativeWidgets(node) {
    let restored = 0;
    for (const widget of node?.widgets || []) {
        if (!widget?.__a3Hidden) continue;
        showWidget(widget);
        restored += 1;
    }
    if (restored) refreshVueWidgets(node);
    refreshLayout(node);
    return restored;
}

function refreshLayout(node) {
    refreshNodeLayout(node);
}

function comboOptions(widget, { noneLabel = "不使用" } = {}) {
    const values = Array.isArray(widget?.options?.values) ? widget.options.values
        : Array.isArray(widget?.options) ? widget.options : [];
    return values.map((value) => {
        const text = String(value);
        const parts = text.replaceAll("\\", "/").split("/").filter(Boolean);
        return {
            value: text,
            label: isNone(text) ? noneLabel : text,
            group: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
            keywords: text,
            title: text,
        };
    });
}

/** 把 LoRA 元信息并进下拉选项：显示体积、底模、触发词，并带缩略图。 */
function withLoraMeta(options, metas) {
    const index = new Map(metas.map((item) => [item.name, item]));
    return options.map((option) => {
        const meta = index.get(option.value);
        if (!meta) return option;
        return {
            ...option,
            label: meta.label || option.label,
            meta: formatSize(meta.size),
            preview: meta.preview || "",
            keywords: `${option.value} ${meta.base_model || ""} ${meta.trigger || ""} ${meta.title || ""}`,
            title: [meta.title || meta.label, meta.base_model && `底模 ${meta.base_model}`, meta.trigger && `触发词 ${meta.trigger}`]
                .filter(Boolean).join("\n"),
        };
    });
}

function buildLoraRow(node, index, loraMeta, onChange = () => {}) {
    const nameWidget = widgetOf(node, `lora_${index}`);
    const strengthWidget = widgetOf(node, `lora_${index}_strength`);
    const row = el("div", "a3-lora-row");
    const badge = el("span", "a3-lora-index", String(index));
    const body = el("div", "a3-lora-body");
    const nameLine = el("div", "a3-lora-name");
    const state = loraStateOf(node, index);

    let selectedValue = !isNone(state.selected) ? String(state.selected) : String(nameWidget?.value ?? "none");
    let enabled = state.enabled !== false && !isNone(selectedValue);
    let syncing = false;

    const preview = el("img", "a3-lora-preview");
    preview.alt = "";

    function optionExists(value) {
        const target = String(value ?? "");
        return optionValuesOf(nameWidget).some((item) => item === target);
    }

    function persist() {
        state.selected = isNone(selectedValue) ? "" : String(selectedValue);
        state.enabled = !!enabled && !isNone(selectedValue);
    }

    function setActual(value) {
        if (!nameWidget || syncing) return;
        const next = String(value ?? "none");
        if (String(nameWidget.value ?? "none") === next) return;
        syncing = true;
        nameWidget.value = next;
        try {
            nameWidget.callback?.(next, app.canvas, node, [0, 0], null);
        } finally {
            syncing = false;
        }
    }

    const toggle = el("button", "a3-switch a3-lora-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-label", "启用或停用此 LoRA");
    toggle.addEventListener("pointerdown", (event) => event.stopPropagation());
    toggle.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (isNone(selectedValue)) return;
        enabled = !enabled;
        persist();
        setActual(enabled ? selectedValue : "none");
        syncRow();
        onChange();
    });

    const select = createSelect({
        options: withLoraMeta(comboOptions(nameWidget), loraMeta),
        value: isNone(selectedValue) ? "none" : selectedValue,
        placeholder: "不使用",
        recentKey: "lora",
        onChange: (value) => {
            selectedValue = String(value ?? "none");
            if (enabled && !isNone(selectedValue)) setActual(selectedValue);
            else setActual("none");
            persist();
            syncRow();
            onChange();
        },
    });

    const strengthMin = Number(strengthWidget?.options?.min ?? -30);
    const strengthMax = Number(strengthWidget?.options?.max ?? 30);

    const number = el("input", "a3-number");
    number.type = "text";
    number.step = String(strengthWidget?.options?.step ?? 0.05);
    number.title = "LoRA 权重";
    number.value = Number(strengthWidget?.value ?? 1).toFixed(2);

    const writeStrength = (value) => {
        const parsed = Number(String(value ?? "").trim());
        if (!Number.isFinite(parsed)) {
            /* 非数字或清空：恢复成控件当前值，不能悄悄写成 0 把 LoRA 关掉。 */
            const current = Number(strengthWidget?.value);
            number.value = (Number.isFinite(current) ? current : 1).toFixed(2);
            return;
        }
        const next = Math.max(strengthMin, Math.min(strengthMax, parsed));
        number.value = next.toFixed(2);
        if (strengthWidget) {
            strengthWidget.value = next;
            strengthWidget.callback?.(next, app.canvas, node, [0, 0], null);
        }
        onChange();
    };

    number.addEventListener("change", () => writeStrength(number.value));
    number.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            number.blur();
        } else if (event.key === "Escape") {
            event.preventDefault();
            const current = Number(strengthWidget?.value);
            number.value = (Number.isFinite(current) ? current : 1).toFixed(2);
            number.blur();
        }
    });
    number.addEventListener("pointerdown", (event) => event.stopPropagation());

    /* 启用状态与权重都要按控件当前值重算：载入工作流是在面板建好之后
       才把存档写进控件的，用构造时的快照会让重启后的槽位显示成未启用。 */
    function syncStrength() {
        if (!strengthWidget) return;
        if (number === document.activeElement) return;
        const raw = Number(strengthWidget.value);
        const weight = Number.isFinite(raw) ? raw : 1;
        if (Math.abs(Number(number.value) - weight) < 1e-6) return;
        number.value = weight.toFixed(2);
    }

    function syncRow() {
        const actual = String(nameWidget?.value ?? "none");
        const saved = !isNone(state.selected) ? String(state.selected) : "";
        if (!isNone(saved)) selectedValue = saved;
        else if (!isNone(actual)) selectedValue = actual;

        if (state.enabled === false) enabled = false;
        else if (state.enabled === true) enabled = !isNone(selectedValue);
        else enabled = !isNone(actual);

        if (!isNone(actual) && !saved) {
            selectedValue = actual;
            enabled = true;
            persist();
        }

        if (enabled && !isNone(selectedValue) && optionExists(selectedValue) && actual !== selectedValue) {
            setActual(selectedValue);
        } else if (!enabled && actual !== "none") {
            setActual("none");
        } else if (enabled && !isNone(selectedValue) && !optionExists(selectedValue)) {
            enabled = false;
            persist();
            setActual("none");
        }

        const shown = isNone(selectedValue) ? "none" : selectedValue;
        const visibleOn = enabled && !isNone(selectedValue);
        row.classList.toggle("is-on", visibleOn);
        toggle.classList.toggle("is-on", visibleOn);
        toggle.disabled = isNone(selectedValue);
        toggle.title = isNone(selectedValue) ? "请先选择一个 LoRA" : (visibleOn ? "已启用；点击暂时停用" : "已停用；点击重新启用");
        select.setValue(shown);
        syncStrength();
        const meta = loraMeta.find((item) => item.name === selectedValue);
        if (meta?.preview) {
            preview.src = meta.preview;
            preview.hidden = false;
            preview.title = meta.title || meta.label || "";
        } else {
            preview.removeAttribute("src");
            preview.hidden = true;
        }
    }

    /* 单行布局：LoRA 下拉 → 权重输入框 → 开关，全部在同一水平线上。 */
    nameLine.append(select.element, preview, number);
    body.append(nameLine);
    row.append(badge, body, toggle);
    syncRow();

    return { row, sync: () => { select.setOptions(withLoraMeta(comboOptions(nameWidget), loraMeta)); syncRow(); } };
}

/* ---------------- 语义桥（动作逻辑） ----------------
   适配器不是 LoRA：它改写文本编码后的 CONDITIONING（[B,T,5120] 残差），
   所以放在「模型 / LoRA」之后单独一段，默认关闭，避免无意改变出片。 */
function buildBridgeSection(node, onChange = () => {}) {
    const adapterWidget = widgetOf(node, "语义桥适配器");
    const alphaWidget = widgetOf(node, "语义桥强度");
    const magnitudeWidget = widgetOf(node, "语义桥幅度");
    const scopeWidget = widgetOf(node, "语义桥范围");
    if (!adapterWidget) return null;

    const section = el("div", "a3-section");
    const head = el("div", "a3-section-head a3-section-head--toggle");
    const title = el("span", "a3-section-title");
    title.append(el("span", "a3-dot"), document.createTextNode("语义桥 · 动作逻辑"));
    const badge = el("span", "a3-badge", "关闭");

    /* 折叠开关：关闭时把下面所有设置项整段收起，打开才展开。
       状态存进节点属性，随工作流一起保存。默认：语义桥已启用时展开。 */
    const OPEN_PROP = "aicg3d_bridge_open";
    const currentAdapter = String(adapterWidget.value ?? BRIDGE_OFF);
    const storedOpen = node?.properties?.[OPEN_PROP];
    let open = typeof storedOpen === "boolean"
        ? storedOpen
        : (!isNone(currentAdapter) && currentAdapter !== BRIDGE_OFF);
    const body = el("div", "a3-bridge-body");

    const collapseToggle = el("button", "a3-switch a3-bridge-toggle");
    collapseToggle.type = "button";
    collapseToggle.setAttribute("aria-label", "展开或收起语义桥设置");

    function setOpen(next, notify = true) {
        open = !!next;
        if (node && (!node.properties || typeof node.properties !== "object")) node.properties = {};
        if (node) node.properties[OPEN_PROP] = open;
        body.hidden = !open;
        section.classList.toggle("is-open", open);
        collapseToggle.classList.toggle("is-on", open);
        head.title = open ? "点击收起语义桥设置" : "点击展开语义桥设置";
        // 初始构建时面板其余部分（LoRA 区等）还没就绪，不能触发刷新回调。
        if (notify) onChange();
    }

    const handleToggleClick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        setOpen(!open);
    };
    collapseToggle.addEventListener("pointerdown", (event) => event.stopPropagation());
    collapseToggle.addEventListener("click", handleToggleClick);
    head.addEventListener("click", handleToggleClick);

    head.append(title, el("span", "a3-spacer"), badge, collapseToggle);
    section.append(head, body);
    setOpen(open, false);

    const write = (widget, value) => {
        if (!widget) return;
        if (widget.value === value) return;
        widget.value = value;
        widget.callback?.(value, app.canvas, node, [0, 0], null);
    };

    const adapterValues = () => optionValuesOf(adapterWidget)
        .filter((item) => item && item !== BRIDGE_OFF);
    const adapterOptions = () => [
        { value: BRIDGE_OFF, label: "不使用（关闭）", group: "", keywords: BRIDGE_OFF, title: BRIDGE_OFF },
        ...adapterValues().map((value) => ({ value, label: value, group: "", keywords: value, title: value })),
    ];

    const adapterRow = el("div", "a3-row a3-row--wide");
    adapterRow.append(el("span", "a3-label", "适配器"));
    const adapterField = el("div", "a3-field");
    const adapterSelect = createSelect({
        options: adapterOptions(),
        value: String(adapterWidget.value ?? BRIDGE_OFF),
        placeholder: "不使用（关闭语义桥）",
        recentKey: "semantic_bridge",
        onChange: (value) => {
            write(adapterWidget, value || BRIDGE_OFF);
            if (!isNone(value) && String(value) !== BRIDGE_OFF) setOpen(true);
            sync();
            onChange();
        },
    });
    adapterField.append(adapterSelect.element);
    adapterRow.append(adapterField);
    body.append(adapterRow);

    const hint = el("div", "a3-hint");
    body.append(hint);

    const alphaRow = el("div", "a3-row a3-row--wide");
    alphaRow.append(el("span", "a3-label", "强度 α"));
    const alphaField = el("div", "a3-field");
    const slider = el("input", "a3-slider");
    slider.type = "range";
    slider.min = String(alphaWidget?.options?.min ?? 0);
    slider.max = String(alphaWidget?.options?.max ?? 1);
    slider.step = String(alphaWidget?.options?.step ?? 0.01);
    slider.value = String(alphaWidget?.value ?? 0.1);
    const number = el("input", "a3-number");
    number.type = "text";
    number.value = Number(slider.value).toFixed(2);
    slider.addEventListener("input", () => {
        number.value = Number(slider.value).toFixed(2);
        write(alphaWidget, Number(slider.value));
        sync();
    });
    number.addEventListener("change", () => {
        const raw = Number(number.value);
        const min = Number(slider.min);
        const max = Number(slider.max);
        const next = Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : Number(slider.value);
        slider.value = String(next);
        number.value = next.toFixed(2);
        write(alphaWidget, next);
        sync();
    });
    for (const element of [slider, number]) {
        element.addEventListener("pointerdown", (event) => event.stopPropagation());
    }
    alphaField.append(slider, number);
    alphaRow.append(alphaField);
    body.append(alphaRow);

    const makeComboRow = (label, widget, placeholder) => {
        const row = el("div", "a3-row a3-row--wide");
        row.append(el("span", "a3-label", label));
        const field = el("div", "a3-field");
        const select = createSelect({
            options: comboOptions(widget),
            value: String(widget?.value ?? ""),
            placeholder,
            recentKey: `semantic_bridge_${label}`,
            onChange: (value) => {
                write(widget, value);
                sync();
                onChange();
            },
        });
        field.append(select.element);
        row.append(field);
        body.append(row);
        return { row, select };
    };

    const magnitudeUI = makeComboRow("幅度", magnitudeWidget, "逐 token（推荐）");
    const scopeUI = makeComboRow("范围", scopeWidget, "首尾帧 · 纯文本（推荐）");

    function sync() {
        const current = String(adapterWidget.value ?? BRIDGE_OFF);
        if (adapterSelect.setOptions) adapterSelect.setOptions(adapterOptions());
        adapterSelect.setValue(current);
        const off = !current || current === BRIDGE_OFF;
        badge.textContent = off ? "关闭" : "开启";
        badge.classList.toggle("a3-badge--on", !off);
        for (const element of [slider, number]) element.disabled = off;
        for (const element of [magnitudeUI.select.element, scopeUI.select.element]) element.disabled = off;
        magnitudeUI.select.setValue(String(magnitudeWidget?.value ?? ""));
        scopeUI.select.setValue(String(scopeWidget?.value ?? ""));

        if (!adapterValues().length) {
            hint.textContent = "未发现语义桥权重：把 *.safetensors 放到 ComfyUI/models/semantic_bridge/ 后刷新页面。";
            return;
        }
        if (off) {
            hint.textContent = "未启用。开启后改写 H3 文本条件（非 LoRA），强化动作归属 / 状态继承 / 空间关系。";
            return;
        }
        if (String(scopeWidget?.value ?? "") === "含参考生视频（实验）") {
            hint.textContent = "已启用（含参考条件）：适配器未在 Ref2VA 上蒸馏，参考音频唱歌/口型可能变差，先小样验证。";
            return;
        }
        hint.textContent = "已启用：只改首尾帧 / 纯文本条件；作者建议 α 0.10 起步、A/B 用 0.15，高了不一定更好。";
    }

    sync();
    return { section, sync };
}

function buildPanel(node) {
    const SLOT_COUNT = layoutOf(node).slotCount;
    // a3-loader-panel：节点被拖得比内容矮时允许面板内部滚动，不把内容挤出节点外。
    const panel = el("div", "a3-panel a3-loader-panel");
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    panel.addEventListener("wheel", (event) => {
        if (event.target?.closest?.(".a3-menu")) return;
        event.stopPropagation();
    }, { passive: true });

    const head = el("div", "a3-head");
    head.append(el("span", "a3-logo", "AI"), el("span", "a3-title", "MiniMax H3 Aicg 加载器"));
    const summary = el("span", "a3-badge", "");
    head.append(el("span", "a3-spacer"), summary);
    panel.append(head);

    /* ---- 模型 / 编码器 / VAE ---- */
    const ioSection = el("div", "a3-section");
    const ioSelects = [];

    const modelRows = [
        ["fl2va_model", "FL2VA 模型", "无参考 / 首尾帧主模型"],
        ["ref2va_model", "REF2VA 模型", "多参考生视频主模型；留空则回退 FL2VA"],
    ];
    const modelSelects = [];
    const modelHint = el("span", "a3-hint");

    const updateModelHint = () => {
        const fl = String(widgetOf(node, "fl2va_model")?.value ?? "");
        const ref = String(widgetOf(node, "ref2va_model")?.value ?? "");
        if (isNone(fl) && isNone(ref)) {
            modelHint.textContent = "至少选择一个 H3 主模型";
        } else if (isNone(ref)) {
            modelHint.textContent = "REF2VA 留空：多参考任务将回退使用 FL2VA 模型";
        } else {
            modelHint.textContent = "多参考任务使用 REF2VA；无参考 / 首尾帧任务使用 FL2VA";
        }
    };

    for (const [name, label, placeholder] of modelRows) {
        const widget = widgetOf(node, name);
        const row = el("div", "a3-row a3-row--wide");
        row.append(el("span", "a3-label", label));
        const field = el("div", "a3-field");
        const select = createSelect({
            options: comboOptions(widget, { noneLabel: name === "ref2va_model" ? "无（回退 FL2VA）" : "未选择" }),
            value: String(widget?.value ?? ""),
            placeholder,
            recentKey: name,
            onChange: (value) => {
                if (widget) {
                    widget.value = value;
                    widget.callback?.(value, app.canvas, node, [0, 0], null);
                }
                updateModelHint();
                refreshLayout(node);
            },
        });
        field.append(select.element);
        row.append(field);
        ioSection.append(row);
        modelSelects.push({ widget, select });
        ioSelects.push({ widget, select });
    }
    ioSection.append(modelHint);
    updateModelHint();

    for (const [name, label, placeholder] of [
        ["text_encoder", "文本编码器", "选择文本编码器"],
        ["video_vae", "视频 VAE", "选择视频 VAE"],
        ["audio_vae", "音频 VAE", "选择音频 VAE"],
    ]) {
        const widget = widgetOf(node, name);
        const row = el("div", "a3-row a3-row--wide");
        row.append(el("span", "a3-label", label));
        const field = el("div", "a3-field");
        const select = createSelect({
            options: comboOptions(widget, { noneLabel: "未选择" }),
            value: String(widget?.value ?? ""),
            placeholder,
            recentKey: name,
            onChange: (value) => {
                if (widget) {
                    widget.value = value;
                    widget.callback?.(value, app.canvas, node, [0, 0], null);
                }
                refreshLayout(node);
            },
        });
        field.append(select.element);
        row.append(field);
        ioSection.append(row);
        ioSelects.push({ widget, select });
    }
    panel.append(ioSection);

    /* ---- LoRA ---- */
    const loraSection = el("div", "a3-section");
    const loraHead = el("div", "a3-section-head");
    const loraTitle = el("span", "a3-section-title");
    loraTitle.append(el("span", "a3-dot"), document.createTextNode("LoRA"));
    const clearLora = el("button", "a3-btn a3-btn--ghost", "清空");
    clearLora.type = "button";
    clearLora.addEventListener("click", () => {
        for (let index = 1; index <= SLOT_COUNT; index += 1) {
            setWidgetValue(node, `lora_${index}`, "none");
            setWidgetValue(node, `lora_${index}_strength`, 1);
            clearLoraState(node, index);
        }
        setCount(1);
    });
    loraHead.append(loraTitle, el("span", "a3-spacer"), clearLora);
    loraSection.append(loraHead);

    const loraRows = [];
    const rowsWrap = el("div", "a3-lora-rows");
    loraSection.append(rowsWrap);

    const loraRemove = el("button", "a3-btn a3-btn--icon", "−");
    const loraAdd = el("button", "a3-btn a3-btn--icon", "+");
    const loraCountText = el("span", "a3-lora-count", "");
    for (const button of [loraRemove, loraAdd]) button.type = "button";
    loraRemove.title = "减少一个 LoRA 槽位";
    loraAdd.title = "增加一个 LoRA 槽位";
    loraRemove.addEventListener("click", () => setCount(loraCount - 1));
    loraAdd.addEventListener("click", () => setCount(loraCount + 1));
    const loraFoot = el("div", "a3-lora-foot");
    loraFoot.append(el("span", "a3-spacer"), loraRemove, loraCountText, loraAdd);
    loraSection.append(loraFoot);
    panel.append(loraSection);

    // 没有 LoRA 控件就别留一块点不动的 LoRA 区域。
    const missingLora = [];
    for (let index = 1; index <= SLOT_COUNT; index += 1) {
        if (!widgetOf(node, `lora_${index}`) || !widgetOf(node, `lora_${index}_strength`)) missingLora.push(index);
    }
    if (missingLora.length) loraSection.style.display = "none";

    /* ---- 语义桥 ---- */
    const bridge = buildBridgeSection(node, () => {
        updateSummary();
        refreshLayout(node);
        /* 展开 / 收起会直接改变内容高度：收起的部分让节点跟着缩回来，
           但只缩「内容自己变矮的那一截」，用户手动拉高的空间不动。 */
        fitLoaderNode(node, { allowShrink: true });
    });
    if (bridge) panel.append(bridge.section);

    /* ---- LoRA 槽位状态 ---- */
    let loraMeta = [];
    let loraCount = 1;
    let loraBooted = false;

    /** 已启用槽位中最靠后的一位，最少为 1；用于载入工作流后展开需要的行。 */
    function requiredLoraCount() {
        for (let index = SLOT_COUNT; index >= 1; index -= 1) {
            const state = readLoraState(node, index);
            if (!isNone(widgetOf(node, `lora_${index}`)?.value) || !isNone(state?.selected)) return index;
        }
        return 1;
    }

    function applyRows() {
        while (loraRows.length < loraCount) {
            const entry = buildLoraRow(node, loraRows.length + 1, loraMeta, () => {
                updateSummary();
                refreshLayout(node);
            });
            loraRows.push(entry);
            rowsWrap.append(entry.row);
        }
        while (loraRows.length > loraCount) {
            loraRows.pop().row.remove();
        }
        for (const entry of loraRows) entry.sync();
    }

    function updateFoot() {
        loraCountText.textContent = `${loraCount} / ${SLOT_COUNT}`;
        loraRemove.disabled = loraCount <= 1;
        loraAdd.disabled = loraCount >= SLOT_COUNT;
    }

    function setCount(next) {
        const clamped = Math.max(1, Math.min(SLOT_COUNT, next));
        if (clamped < loraCount) {
            for (let index = clamped + 1; index <= loraCount; index += 1) {
                setWidgetValue(node, `lora_${index}`, "none");
                setWidgetValue(node, `lora_${index}_strength`, 1);
                clearLoraState(node, index);
            }
        }
        loraCount = clamped;
        applyRows();
        updateFoot();
        updateSummary();
        refreshLayout(node);
        /* 加行 / 减行都是用户主动操作：增行时补高，减行时把多出来的那截收回来。 */
        fitLoaderNode(node, { allowShrink: true });
    }

    /* ---- 汇总 ---- */
    function updateSummary() {
        const active = [];
        for (let index = 1; index <= loraCount; index += 1) {
            const value = widgetOf(node, `lora_${index}`)?.value;
            if (!isNone(value)) active.push(`${selectionText(value)?.split(/[\\/]/).pop() || value} @ ${Number(widgetOf(node, `lora_${index}_strength`)?.value ?? 1).toFixed(2)}`);
        }
        summary.textContent = active.length ? `LoRA ${active.length}` : "纯模型";
        summary.title = active.join("\n");
        clearLora.disabled = !active.length;
    }

    function syncAll() {
        for (const { widget, select } of ioSelects) select.setValue(String(widget?.value ?? ""));
        for (const { widget, select } of modelSelects) {
            select.setOptions(comboOptions(widget, {
                noneLabel: widget?.name === "ref2va_model" ? "无（回退 FL2VA）" : "未选择",
            }));
            select.setValue(String(widget?.value ?? ""));
        }
        updateModelHint();
        // 载入工作流时展开已写入的槽位，避免把已启用的 LoRA 藏在面板外。
        loraCount = Math.max(loraCount, requiredLoraCount());
        applyRows();
        updateFoot();
        updateSummary();
        bridge?.sync();
    }

    return {
        panel,
        syncAll,
        syncLoRA: (metas) => {
            loraMeta = Array.isArray(metas) ? metas : [];
            if (!loraBooted) {
                loraBooted = true;
                loraCount = requiredLoraCount();
            } else {
                loraCount = Math.max(loraCount, requiredLoraCount());
            }
            applyRows();
            updateFoot();
            updateSummary();
            resize(node);
        },
        updateSummary,
    };
}

/* 量「面板内容真实高度」（屏幕像素，含内边距、边框、行间距、子项外边距）。

   为什么不能读 panel.scrollHeight / clientHeight / offsetHeight：
   新版前端（Nodes 2.0 / Vue 节点）会把 DOM 控件元素加 `h-full`，父容器又是 `flex:1`，
   面板高度永远等于节点分给它的高度 —— 读到的是「盒子高度」，不是「内容高度」。
   把盒子高度当缺口去补节点，就会出现「缩一次长一截、越拖越长」。

   为什么按子项累加而不是把面板临时压成 height:auto：
   flex 子项的内联 height 会被 flex-basis 覆盖，压不动（实测压 0 仍读到盒子高度）。
   子项本身是自然高度（flex 0 1 auto），逐个量再加间距/内边距/边框，结果与盒子被拉多高无关。
   这是纯 DOM 行为，不依赖前端版本、不依赖是否开启 Nodes 2.0。 */
function measurePanelContentHeight(panel) {
    if (!panel || !panel.isConnected) return 0;
    const box = panel.getBoundingClientRect();
    if (!box.width || !box.height) return 0;
    const cssHeight = panel.offsetHeight || 0;
    /* 画布缩放（含浏览器缩放）后 rect 是屏幕尺寸，offsetHeight 是未缩放的 CSS 尺寸。 */
    const ratio = cssHeight > 0 ? box.height / cssHeight : 1;
    const scaleOf = (value) => value * (Number.isFinite(ratio) && ratio > 0 ? ratio : 1);
    const style = getComputedStyle(panel);
    const px = (name) => parseFloat(style.getPropertyValue(name)) || 0;
    let total = scaleOf(px("padding-top") + px("padding-bottom")
        + px("border-top-width") + px("border-bottom-width"));

    const rows = [];
    for (const child of panel.children) {
        if (!child.getClientRects().length) continue;
        const childStyle = getComputedStyle(child);
        if (childStyle.display === "none" || childStyle.visibility === "hidden") continue;
        // 脱离文档流的子项不占高度，算进来只会把节点撑高。
        if (childStyle.position === "absolute" || childStyle.position === "fixed") continue;
        rows.push({ height: child.getBoundingClientRect().height, childStyle });
    }
    if (!rows.length) return 0;
    for (const row of rows) {
        total += row.height;
        total += scaleOf((parseFloat(row.childStyle.marginTop) || 0)
            + (parseFloat(row.childStyle.marginBottom) || 0));
    }
    const gap = (parseFloat(style.rowGap) || parseFloat(style.gap) || 0) * (rows.length - 1);
    return Math.ceil(total + scaleOf(gap));
}

/* 控件行允许缩到的最小高度：固定值，不跟内容联动，
   这样拖动边缘缩放时高度只跟手，不会再被内容反推回去。 */
const LOADER_WIDGET_MIN_HEIGHT = 180;
/* 自动适配最多补三次（每次只补不足的部分），避免任何形式的来回拉扯。 */
const LOADER_FIT_MAX_PASSES = 3;
/* 节点（标题栏 + 面板）收缩时的硬下限，避免任何异常值把节点缩没。 */
const LOADER_NODE_MIN_HEIGHT = 60;

/* 画布缩放：节点 size 是画布坐标，DOM 量出来的是屏幕像素，换算必须除以缩放比。 */
function loaderCanvasScale() {
    const scale = Number(app?.canvas?.ds?.scale);
    return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

/* 把节点补高到能完整放下面板内容；只在挂载、增删 LoRA 行时调用。
   拖动缩放时一律不补高 —— 用户缩到多小就是多小，超出部分面板内裁切/滚动。
   为兼容老前端（老版本 litegraph 会在拖动时反复重排控件），这里再加两道闸：
   画布正在拖动节点、或刚刚被拖动过（冷却期内）时直接跳过补高。 */
const LOADER_RESIZE_COOLDOWN_MS = 320;

function loaderIsInteracting() {
    const canvas = app?.canvas;
    if (!canvas) return false;
    if (canvas.resizing_node || canvas.node_dragging || canvas.dragging_canvas) return true;
    const since = Number(canvas.__a3LoaderLastResizeAt || 0);
    return since > 0 && Date.now() - since < LOADER_RESIZE_COOLDOWN_MS;
}

function resize(node, attempt = 0, options = null) {
    const panel = node?.__a3LoaderPanel;
    if (!panel || !panel.isConnected) return 0;
    const contentHeight = measurePanelContentHeight(panel);
    if (contentHeight <= 1) return 0;
    const previousContentHeight = Number(node.__a3LoaderContentHeight || 0);
    node.__a3LoaderContentHeight = contentHeight;
    if (node.__a3LoaderSizing || loaderIsInteracting()) return contentHeight;
    const visible = panel.getBoundingClientRect().height;
    const deficit = contentHeight - visible;
    const sizeWidth = Number(node.size?.[0]);
    const sizeHeight = Number(node.size?.[1]);
    if (!Number.isFinite(sizeWidth) || !Number.isFinite(sizeHeight)) return contentHeight;
    /* 屏幕像素 ÷ 缩放比 = 画布单位。 */
    const cssHeight = panel.offsetHeight || 0;
    const ratio = cssHeight > 0 ? visible / cssHeight : loaderCanvasScale();
    const scale = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
    if (deficit <= 2) {
        /* 收缩只发生在用户主动收起语义桥 / 减 LoRA 行之后（options.allowShrink），
           且只收回「内容自己变矮的那一截」：内容比上次量到的小了多少、节点就最多缩多少，
           越过内容高度或用户手动拉高的空间一律不动，也不做多趟递归。 */
        const contentDrop = previousContentHeight > contentHeight ? previousContentHeight - contentHeight : 0;
        const excess = visible - contentHeight;
        const shrinkPx = options?.allowShrink === true && attempt === 0 ? Math.min(contentDrop, excess) : 0;
        if (shrinkPx > 4) {
            const shrink = Math.floor(shrinkPx / scale);
            const height = Math.ceil(sizeHeight - shrink);
            if (shrink >= 1 && height >= LOADER_NODE_MIN_HEIGHT) {
                node.__a3LoaderSizing = true;
                try {
                    node.setSize?.([sizeWidth, height]);
                } finally {
                    node.__a3LoaderSizing = false;
                }
            }
        }
        refreshLayout(node);
        return contentHeight;
    }
    if (attempt >= LOADER_FIT_MAX_PASSES) return contentHeight;
    /* 只补不足的部分；单次最多补 600 画布单位。 */
    const grow = Math.min(600, Math.ceil(deficit / scale) + 2);
    /* 宽度保持用户当前宽度，不强行拉宽（面板本身能换行适配窄宽度）。 */
    const height = Math.ceil(sizeHeight + grow);
    node.__a3LoaderSizing = true;
    try {
        node.setSize?.([sizeWidth, height]);
    } finally {
        node.__a3LoaderSizing = false;
    }
    refreshLayout(node);
    if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
            try { resize(node, attempt + 1, options); } catch (error) { console.error("[AICG3D]", error); }
        });
    }
    return contentHeight;
}

/* 用户改了面板结构（折叠语义桥 / 增删 LoRA 行）后调用：下一帧再量一次，
   避开「刚改完 DOM 还没排版」的时间点；allowShrink 只在用户主动操作时才会带。 */
function fitLoaderNode(node, options = null) {
    const run = () => {
        try { resize(node, 0, options); } catch (error) { console.error("[AICG3D]", error); }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 16);
}

/* 面板刚挂载时可能还没进文档（量不到内容），这里带退避重试，量到就收工。 */
function scheduleLoaderFit(node, attempt = 0) {
    const run = () => {
        let contentHeight = 0;
        try {
            contentHeight = resize(node);
        } catch (error) {
            console.error("[AICG3D]", error);
        }
        if (!contentHeight && attempt < 8) {
            setTimeout(() => scheduleLoaderFit(node, attempt + 1), 120 + attempt * 160);
        }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 16);
}

/** 上游 UI 会整表重排 node.widgets，可能把本面板摘掉，这里补回来。 */
function keepLoaderWidget(node) {
    const widget = node?.__a3LoaderWidget;
    const list = node?.widgets;
    if (!widget || !Array.isArray(list) || list.includes(widget)) return false;
    list.push(widget);
    if (Array.isArray(node._widgets)) node._widgets = list;
    refreshVueWidgets(node);
    refreshLayout(node);
    return true;
}

function installLoaderNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== LOADER_CLASS) return;
    // 上游同名插件（ComfyUI-MiniMaxH3-Easy）注册的那份加载器不要装本插件的面板。
    if (!isOwnH3NodeData(nodeData)) return;
    if (nodeType.prototype.__a3LoaderInstalled) return;
    nodeType.prototype.__a3LoaderInstalled = true;
    /* 以后端 INPUT_TYPES 的真实顺序为准推算槽位布局；推算失败才用历史常量兜底。 */
    const layout = deriveLoaderLayout(nodeData) || FALLBACK_LOADER_LAYOUT;

    const hiddenNames = [...MODEL_WIDGETS, ...BRIDGE_WIDGETS];
    for (let index = 1; index <= layout.slotCount; index += 1) {
        hiddenNames.push(`lora_${index}`, `lora_${index}_strength`);
    }
    autoHideWidgets(nodeType, hiddenNames);

    const setup = (node) => {
        if (!node || node.__a3LoaderSetup || typeof node.addDOMWidget !== "function") return;
        node.__a3LoaderLayout = layout;

        // 载入 / 新建时先体检一次，把别人机器上的文件名换成本机可用的值，面板才能显示正确内容。
        try {
            sanitizeForeignValues(node);
        } catch (error) {
            console.error("[AICG3D]", error);
        }

        /* 节点类被另一个同名插件（ComfyUI-MiniMaxH3-Easy）抢走注册时，节点上没有 LoRA 槽位。
           这时硬堆面板只会做出一个半残界面，而原生控件已经被 autoHideWidgets 藏了，
           结果是节点全空 —— 直接放弃面板，把原生控件放回来。 */
        const missing = REQUIRED_WIDGETS.filter((name) => !widgetOf(node, name));
        if (missing.length) {
            node.__a3LoaderSetup = true;
            if (!node.__a3LoaderSkipped) {
                node.__a3LoaderSkipped = true;
                console.warn(
                    `[AICG3D] 加载器面板已跳过：节点缺少控件 ${missing.join("、")}。`
                    + "通常是同时启用了 ComfyUI-MiniMaxH3-Easy（与本插件节点同名），已自动退回原生控件。",
                );
            }
            restoreNativeWidgets(node);
            return;
        }

        node.__a3LoaderSetup = true;
        ensureTheme();

        const hidden = [];
        for (const name of MODEL_WIDGETS) hidden.push(widgetOf(node, name));
        for (let index = 1; index <= layout.slotCount; index += 1) {
            hidden.push(widgetOf(node, `lora_${index}`), widgetOf(node, `lora_${index}_strength`));
        }
        for (const name of BRIDGE_WIDGETS) hidden.push(widgetOf(node, name));

        let built;
        try {
            built = buildPanel(node);
        } catch (error) {
            console.error("[AICG3D] 加载器面板初始化失败，保留原生控件", error);
            node.__a3LoaderSetup = false;
            restoreNativeWidgets(node);
            return;
        }

        let domWidget = null;
        try {
            domWidget = node.addDOMWidget("aicg3d_loader", "aicg3d_loader", built.panel, {
                serialize: false,
                // 固定最小高度：不在 afterResize 里按内容反推节点尺寸，
                // 否则 node.onResize → setSize → node.onResize 会自激，拖动时越拖越长。
                getMinHeight: () => LOADER_WIDGET_MIN_HEIGHT,
            });
        } catch (error) {
            console.error("[AICG3D] 加载器面板挂载失败，保留原生控件", error);
        }
        if (!domWidget) {
            node.__a3LoaderSetup = false;
            restoreNativeWidgets(node);
            return;
        }
        domWidget.serialize = false;
        node.__a3LoaderWidget = domWidget;
        node.__a3LoaderPanel = built.panel;
        // 固定最小高度，控件行不随内容变化而改动节点尺寸。
        domWidget.computeLayoutSize = () => ({
            minHeight: LOADER_WIDGET_MIN_HEIGHT, maxHeight: undefined, minWidth: 0,
        });

        // 原生 combo 一律隐藏，节点只显示 AICG3D 面板。
        for (const widget of hidden) hideWidget(widget);
        refreshVueWidgets(node);
        domWidget.hidden = false;
        domWidget.type = "aicg3d_loader";
        refreshLayout(node);
        scheduleLoaderFit(node);

        /* 记下「节点刚被拖动缩放」的时刻：补高逻辑据此避让。
           新前端有 canvas.resizing_node 可用，老前端不一定有，这个时间戳是通用兜底。 */
        if (!node.__a3LoaderResizeHooked) {
            node.__a3LoaderResizeHooked = true;
            const originalResize = node.onResize;
            node.onResize = function (...args) {
                if (!this.__a3LoaderSizing) {
                    try {
                        if (app?.canvas) app.canvas.__a3LoaderLastResizeAt = Date.now();
                    } catch (error) { /* 没有画布时忽略 */ }
                }
                return originalResize?.apply(this, args);
            };
        }

        /* 字体是异步加载的，面板会因此变高；字体就绪后再补一次（只一次，不成环）。 */
        try {
            document.fonts?.ready?.then(() => scheduleLoaderFit(node)).catch(() => {});
        } catch (error) { /* 老浏览器没有 document.fonts */ }

        built.syncAll();

        const applyMeta = (metas) => {
            built.syncLoRA(metas || []);
            resize(node);
        };
        applyMeta(node.__a3LoraMeta || []);
        library.loras()
            .then((metas) => { node.__a3LoraMeta = metas; applyMeta(metas); })
            .catch(() => applyMeta([]));

        node.__a3LoaderSync = () => { built.syncAll(); built.syncLoRA(node.__a3LoraMeta || []); };

        // 上游 UI 重排 node.widgets 后补几次保险，面板被摘掉就装回去。
        for (const delay of [0, 300, 1200]) {
            setTimeout(() => { keepLoaderWidget(node); scheduleLoaderFit(node); }, delay);
        }
    };

    const chain = (name, after) => {
        const original = nodeType.prototype[name];
        nodeType.prototype[name] = function (...args) {
            const result = original?.apply(this, args);
            try { after(this, args); } catch (error) { console.error("[AICG3D]", error); }
            return result;
        };
    };

    chain("onNodeCreated", (node) => setup(node));
    chain("onAdded", (node) => setup(node));
    chain("onConfigure", (node, args) => {
        setup(node);
        const saved = args?.[0]?.widgets_values;
        // widgets_values 到 onConfigure 才真正写回控件；必须在写回之后再体检一次，
        // 否则旧工作流里的 ref2va_model 外机文件名会在校验阶段报“不可用”。
        try {
            sanitizeForeignValues(node);
        } catch (error) {
            console.error("[AICG3D]", error);
        }
        node.__a3LoaderSync?.();
        // 载入工作流后再补几次：Nodes 2.0 的响应式控件表挂载时可能把值推回默认，
        // 补回存档里的 LoRA 并刷新面板，避免「保存好了、重启后又得重新选」。
        for (const delay of [0, 200, 800]) {
            setTimeout(() => {
                try {
                    sanitizeForeignValues(node);
                    repairLoraFromArchive(node, saved);
                    node.__a3LoaderSync?.();
                    scheduleLoaderFit(node);
                } catch (error) {
                    console.error("[AICG3D]", error);
                }
            }, delay);
        }
    });
}

app.registerExtension({
    name: "AICG3D.Loader",
    setup() {
        ensureTheme();
        // 便于确认浏览器实际跑的是哪一版前端逻辑（改 js 后需 Ctrl+F5 才会更新）。
        console.info("[AICG3D] 加载器面板 v1.1.39：槽位布局按后端自动推算、LoRA 单行布局、语义桥可折叠、面板内滚动");
    },
    beforeRegisterNodeDef(nodeType, nodeData) {
        installLoaderNode(nodeType, nodeData);
    },
});

export { toast, sanitizeForeignValues };
