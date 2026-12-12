/* ==========================================================================
    Copyright (c) 2026 nkxx188
    Licensed under the MIT License
    基于 ComfyUI-MiniMaxH3-Easy 修改
    原始来源: https://github.com/nkxx188/ComfyUI-MiniMaxH3-Easy
    ========================================================================== */

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { isOwnH3NodeData, isUpstreamH3NodeId } from "./aicg3d-core.js";

const NODE_CLASS = "MiniMaxH3Easy";
const CONTEXT_SEGMENTS_CLASS = "MiniMaxH3EasyContextSegments";
const SELECTED_VIDEO_CONTEXT_CLASS = "MiniMaxH3EasySelectedVideoContext";
/* comfyui-AICG3D-SKILLS 主节点：支持从资源库点击素材后插入 创意描述。 */
const AICG3D_SKILLS_PROMPT_CLASS = "AICG3D_SKILLS_PromptExpander";
const AICG3D_SKILLS_PROMPT_TITLE = "H3 多参考提示词推理";
const LOADER_CLASS = "MiniMaxH3EasyLoader";
const ADAPTER_CLASS = "MiniMaxH3EasyModelAdapter";
const MEDIA_LOADER_CLASS = "MiniMaxH3EasyMediaLoader";
const CHARACTER_VOICE_LIBRARY_CLASS = "MiniMaxH3EasyCharacterVoiceLibrary";
const MEDIA_BRIDGE_CLASS = "MiniMaxH3EasyMediaBridge";
const MEDIA_SPLITTER_CLASS = "MiniMaxH3EasyMediaSplitter";
const SEGMENT_RENDER_CLASS = "MiniMaxH3EasySegmentRender";
const SEGMENT_REFINE_CLASS = "MiniMaxH3EasySegmentRefine";
const SEGMENT_SAMPLE_SETUP_CLASS = "MiniMaxH3EasySegmentSampleSetup";
const SEGMENT_STEP_CLASS = "MiniMaxH3EasySegmentStep";
const SEGMENT_COLLECT_CLASS = "MiniMaxH3EasySegmentCollect";
const SEGMENT_DECODE_CLASS = "MiniMaxH3EasySegmentDecode";
const OUTPUT_CLASS = "MiniMaxH3EasyOutput";
const RENDER_CLASS = "MiniMaxH3EasyRenderAdvanced";
const RENDER_ACCEL_CLASS = "MiniMaxH3EasyRenderAdvancedWithModel";
const ADVANCED_OPTIONAL_INPUT_NAMES = Object.freeze([
    "sampler",
    "sigmas",
    "guide_image",
    "guide_audio",
    "digital_human_lowres_model",
    "digital_human_highres_model",
]);
/* AICG-渲染器（一采）：只跑一采，出成片，并顺手递一条「一采数据」给二采放大。 */
const RENDER_PASS1_CLASS = "MiniMaxH3EasyRenderPass1";
/* AICG-渲染器（二采放大）：接「一采数据」跑 Latent 放大 + 二采，面板和进度条与高级渲染器共用。 */
const RENDER_PASS2_CLASS = "MiniMaxH3EasyRenderPass2";
/* 成片高清二采放大：只处理最终合成后的整片，不介入视频段落接缝。 */
const FINAL_UPSCALE_CLASS = "MiniMaxH3EasyFinalHighResUpscale";
const FINAL_UPSCALE_PACKED_CLASS = "MiniMaxH3EasyFinalHighResUpscalePacked";
const FINAL_SEQUENCE_UPSCALE_CLASS = "MiniMaxH3EasyFinalSequenceUpscale";
/* AICG3D 无限段落顺序生成：视频段落只用一条 previous_segment 线串起来。 */
const SEQUENCE_SEGMENT_CLASS = "MiniMaxH3EasySequenceSegment";
const SEQUENCE_RESOURCE_PANEL_HEIGHT = 320;
/* 全局设置节点：分辨率 / 宽高比 / 帧率等全局参数，画布宽高由分辨率算出来只读显示。 */
const SEQUENCE_GLOBAL_CLASS = "MiniMaxH3EasySequenceGlobal";
const PROMPT_SEGMENT_SPLIT_CLASS = "MiniMaxH3EasyPromptSegmentSplit";
const EASY_SAMPLER_CLASS = "MiniMaxH3EasySampler";
const SELFLIFT_STRATEGY_CLASS = "MiniMaxH3EasySelfLiftStrategy";

/* 本插件的 H3 节点 ID 带 AICG3D_H3 前缀（上游 ComfyUI-MiniMaxH3-Easy 同理，
   两边同时启用时 ComfyUI 只会保留一份，所以必须分开名字）。
   下面所有按类名匹配节点的逻辑继续用上游那套名字，统一在这里换算。 */
function h3ClassName(name) {
    const text = String(name ?? "");
    return text.startsWith("AICG3D_H3") ? `MiniMaxH3Easy${text.slice("AICG3D_H3".length)}` : text;
}
/* 反向换算：本插件实际注册的节点 ID。装了同名插件时是 AICG3D_H3*，否则沿用上游名字。 */
function h3NodeId(legacyName) {
    const text = String(legacyName ?? "");
    if (!text.startsWith("MiniMaxH3Easy")) return text;
    const prefixed = `AICG3D_H3${text.slice("MiniMaxH3Easy".length)}`;
    return globalThis.LiteGraph?.registered_node_types?.[prefixed] ? prefixed : text;
}const LINKS_PROP = "minimax_h3_virtual_media_links";
const TEXT_ONLY_MEDIA_LINK_PROP = "minimax_h3_text_only_media_link";
const LEGACY_TEXT_ONLY_MEDIA_MODES_PROP = "minimax_h3_text_only_media_modes";
const PROMPT_DOC_PROP = "minimax_h3_prompt_reference_doc";
const PROMPT_VIEW_PROP = "minimax_h3_prompt_view_mode";
const PROMPT_AUTO_MARKER_PROP = "minimax_h3_auto_prompt_marker";
const SEQUENCE_GRAPH_SCOPE_PROP = "aicg3d_h3_sequence_cache_scope";
const FINAL_SEQUENCE_MANUAL_DRAW_PROP = "aicg3d_h3_final_sequence_manual_draw";
let sequenceDrawEventsInstalled = false;
let renderFullRunQueueHookInstalled = false;
let sequenceQueueHookInstalled = false;
let sequenceCombineInFlight = false;
let sequenceCombinePromptId = null;
const sequenceDrawSessions = new Map();
const sequenceDrawTargetNodes = new Map();
const sequenceCacheOnlyNodes = new Set();
const sequenceCacheOnlyCounts = new Map();
const sequenceCacheOnlyIndices = new Map();
const sequenceCacheOnlySegmentIds = new Map();
const sequenceCacheOnlyChainKeys = new Map();
const sequenceCacheOnlySegmentDirs = new Map();
const PROMPT_OPTIMIZER_SETTINGS_ENDPOINT = "/aicg3d/h3easy/prompt-optimizer/settings";
const PROMPT_OPTIMIZER_LOCAL_MODELS_ENDPOINT = "/aicg3d/h3easy/prompt-optimizer/local-models";
const PROMPT_OPTIMIZER_ENGINE_API = "api";
const PROMPT_OPTIMIZER_ENGINE_LOCAL = "local";
const PROMPT_OPTIMIZER_SETTINGS_DEFAULTS = Object.freeze({
    mode: "api",
    api_format: "openai",
    api_url: "",
    api_key: "",
    has_api_key: false,
    model: "",
    language: "en",
    read_media: false,
    output_language: "\u4e2d\u6587",
    local_model: "",
    local_mmproj: "",
    local_device: "cuda",
    optimize_on_run: false,
    unload_ollama_after_optimize: true,
});
let promptOptimizerSettingsCache = { ...PROMPT_OPTIMIZER_SETTINGS_DEFAULTS };
let promptOptimizerSettingsLoaded = false;
let promptOptimizerSettingsPromise = null;
let promptOptimizerSettingsModal = null;
let promptOptimizerSettingsOpening = null;
let promptOptimizerSettingsOpenedAt = 0;
let promptOptimizerLocalModelsCache = null;
let promptOptimizerLocalModelsPromise = null;
const RUNTIME_REF_PREFIX = "__MINIMAX_H3_REF_";
const UNRESOLVED_REF_PREFIX = "__MINIMAX_H3_UNRESOLVED_REF_";
const DIALOGUE_CLASS = "h3-dialogue-block";
const PROMPT_VIEW_STRUCTURED = "structured";
const PROMPT_VIEW_RAW = "raw";
/* 提示词方案列表：内置这份只是接口拿不到时的兜底。正常运行时会用
   ``/aicg3d/api/prompt-guides`` 返回的 prompt_guides/ 目录扫描结果整体替换，
   所以增删方案只需要在 prompt_guides/ 里加目录或删目录。 */
const PROMPT_GUIDE_ENDPOINT = "/aicg3d/api/prompt-guides";
const PROMPT_GUIDE_WIDGETS = ["prompt_optimizer_scene_guide", "scene_guide"];
const BUILTIN_PROMPT_GUIDES = [
    { value: "none", zh: "\u901a\u7528", en: "General only", languages: ["en", "zh"] },
    { value: "3d_animation_short", zh: "3D \u52a8\u753b\u77ed\u7247", en: "3D Animation Short", languages: ["en", "zh"] },
    { value: "brand_promo", zh: "\u54c1\u724c\u5ba3\u4f20\u7247", en: "Brand Promo Video", languages: ["en", "zh"] },
    { value: "coop_game_intro", zh: "\u5408\u4f5c\u6e38\u620f\u5f00\u573a", en: "Co-op Game Intro", languages: ["en", "zh"] },
    { value: "handdrawn_live", zh: "\u624b\u7ed8\u5b9e\u62cd\u878d\u5408", en: "Hand-drawn Live-action", languages: ["en", "zh"] },
    { value: "minimalist_product_ad", zh: "\u6781\u7b80\u4ea7\u54c1\u5e7f\u544a", en: "Minimalist Product Ad", languages: ["en", "zh"] },
    { value: "music_video_subtitle", zh: "\u97f3\u4e50\u89c6\u9891\u5b57\u5e55", en: "Music Video Subtitle", languages: ["en", "zh"] },
    { value: "paper_collage", zh: "\u7eb8\u5f20\u62fc\u8d34\u89e3\u8bf4", en: "Paper Collage Explainer", languages: ["en", "zh"] },
    { value: "papercraft_stop_motion", zh: "\u7eb8\u827a\u5b9a\u683c\u89e3\u8bf4", en: "Papercraft Stop-motion", languages: ["en", "zh"] },
    { value: "zh_dialogue", zh: "\u6587\u620f", en: "Dialogue and Performance", languages: ["zh"] },
    { value: "zh_action", zh: "\u52a8\u4f5c", en: "Action", languages: ["zh"] },
    { value: "zh_advertisement", zh: "\u5e7f\u544a", en: "Advertisement", languages: ["zh"] },
    { value: "eastern_megastructure_director", zh: "\u4e1c\u65b9\u5de8\u6784\u5bfc\u6f14", en: "Eastern Megastructure Director", languages: ["zh"] },
    { value: "phone_vlog", zh: "\u771f\u5b9e\u624b\u673a\u81ea\u62cd Vlog", en: "Real Phone Selfie Vlog", languages: ["zh"] },
    { value: "light_fresh_short_film", zh: "\u5149\u611f\u5c0f\u6e05\u65b0\u77ed\u7247", en: "Light Fresh Short Film", languages: ["zh"] },
    { value: "surreal_cinematic_keyframe_director", zh: "\u8d85\u73b0\u5b9e\u7535\u5f71\u5e95\u56fe\u5bfc\u6f14", en: "Surreal Cinematic Keyframe Director", languages: ["zh"] },
    { value: "short_scene_director_lite", zh: "15 \u79d2\u5267\u60c5\u955c\u5934\u5bfc\u6f14", en: "15s Scene Director Lite", languages: ["zh"] },
];
const PROMPT_GUIDES = [...BUILTIN_PROMPT_GUIDES];
const MODE_IMAGE = "image";
const MODE_T2VA = "T2VA";
const MODE_I2VA = "I2VA";
const MODE_FL2VA = "FL2VA";
const MODE_L2VA = "L2VA";
const MODE_REFERENCE = "reference";
const MODE_DIGITAL_HUMAN = "digital_human";
const KEYFRAME_MODES = new Set([MODE_IMAGE, MODE_I2VA, MODE_FL2VA, MODE_L2VA]);
const REFERENCE_MODES = new Set([MODE_REFERENCE, MODE_DIGITAL_HUMAN]);
const MODE_SEGMENTS = "context_segments";
const CONTEXT_AUDIO_GENERATED = "generated";
const CONTINUITY_GUIDE = "guide";
const CONTINUITY_LATENT = "latent_guide";
const CONTINUITY_SOFT_AV = "soft_av";
const CONTINUITY_HARD_AV = "hard_av";
const SELECTED_VIDEO_SEGMENT_WHOLE = "whole_video";
const SELECTED_VIDEO_SEGMENT_TIME_CUTS = "time_cuts";
const SELECTED_VIDEO_SEGMENT_FRAME_CUTS = "frame_cuts";
const SIMPLE_SWAP_UI_PROP = "minimax_h3_simple_swap_ui";
const REPLACEMENT_CUSTOM = "custom";
const REPLACEMENT_PEOPLE = "replace_people";
const REPLACEMENT_BACKGROUND = "replace_background";
const REPLACEMENT_MULTI = "multi_reference";
const SIMPLE_REPLACEMENT_PROMPTS = Object.freeze({
    [REPLACEMENT_PEOPLE]: "以 <Video 1> 为基础，将视频中的所有人物全部替换为 <Picture 1> 中的人物；所有人的身份、五官、发型、服装和体型严格参考 <Picture 1>，同时保持原视频的背景、镜头运动、人物动作、走位、构图、光线和时长完全不变。画面干净锐利，无文字水印。",
    [REPLACEMENT_BACKGROUND]: "将原视频中的背景、环境和场景整体替换为 <Picture 1> 中的背景；保持原视频中的所有人物身份、数量、服装、动作、走位、镜头运动、构图、光线和时长完全不变。画面干净锐利，无文字水印。",
    [REPLACEMENT_MULTI]: "以 <Video 1> 为基础，结合 <Picture 1> 和 <Picture 2> 的参考内容执行替换；由用户提示词决定替换人物、替换背景或同时替换人物和背景。保持原视频的镜头运动、动作、走位、构图、时长以及未被指定替换的内容一致。画面干净锐利，无文字水印。",
});
/* 「已选视频上下文」的输出画布：默认跟着原片走，需要时才指定档位。 */
const SELECTED_VIDEO_CANVAS_FOLLOW = "\u8ddf\u968f\u539f\u7247";
const SELECTED_VIDEO_CLEANUP_DEFAULT = "\u5378\u8f7d\u6a21\u578b";
const GUIDE_CONTEXT_FRAME_GRID = Object.freeze([5, 22, 39, 56, 73]);
const AV_CONTEXT_FRAME_GRID = Object.freeze([39, 90, 141]);
const AV_CONTINUITY_MODES = new Set([CONTINUITY_SOFT_AV, CONTINUITY_HARD_AV]);
const KEYFRAME_FIRST = "first";
const RESOLUTION_CUSTOM = "custom";
const REF_IMAGE_MATCH = "match";
const REF_IMAGE_1K = "1k";
const REF_IMAGE_15K = "1.5k";
const REF_IMAGE_2K = "2k";
const REF_IMAGE_ORIGINAL = "original";
const MAX_MEDIA = 15;
const MAX_IMAGES = 9;
const MAX_VIDEOS = 3;
const MAX_AUDIOS = 3;
/* 提示词编辑器默认高度（含 DOM 控件上下 margin）。
   base 为一行高的旧默认值，这里放大到约 4 倍。 */
const PROMPT_EDITOR_MIN_HEIGHT = 140;
const SEQUENCE_PROMPT_NODE_MIN_HEIGHT = 320;
const SEGMENT_MAX_COUNT = 30;
const SEGMENT_MAX_MEDIA = MAX_MEDIA * 3;
const SEGMENT_MAX_IMAGES = MAX_IMAGES * 3;
const SEGMENT_MAX_VIDEOS = MAX_VIDEOS * 3;
const SEGMENT_MAX_AUDIOS = MAX_AUDIOS * 3;
const MEDIA_BUNDLE_TYPE = "MINIMAX_H3_MEDIA_BUNDLE";
const MEDIA_BRIDGE_GROUPS = Object.freeze([
    { type: "image", count: "image_count", max: MAX_IMAGES },
    { type: "video", count: "video_count", max: MAX_VIDEOS },
    { type: "audio", count: "audio_count", max: MAX_AUDIOS },
]);
const MEDIA_SPLITTER_GROUPS = Object.freeze([
    { type: "image", count: "image_count", max: 27 },
    { type: "video", count: "video_count", max: 9 },
    { type: "audio", count: "audio_count", max: 9 },
]);
const MEDIA_SPLITTER_OUTPUT_TYPES = Object.freeze({
    image: "IMAGE",
    video: "VIDEO",
    audio: "AUDIO",
});
const MEDIA_LOADER_GROUPS = Object.freeze([
    { type: "image", key: "images" },
    { type: "audio", key: "audios" },
    { type: "video", key: "videos" },
]);
const MEDIA_LOADER_INTERNAL_DRAG_TYPE = "application/x-h3-media-loader-type";
let mediaLoaderInternalDrag = null;
let mediaLoaderActiveAudio = null;
let mediaLoaderActiveVideo = null;
let mediaLoaderActiveTrimOverlay = null;
const MIN_SECONDS = 0.2;
const MAX_SECONDS = 30;
const PROMPT_HISTORY_LIMIT = 120;
const PROMPT_UNDO_VERSION = "2026-08-05-editor-undo-shield-v1";
const CARET_SENTINEL = "\u200B";
const AUDIO_ICON_SVG = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='0.5' y='10' width='3' height='4' rx='1.5' fill='%2300e2bb'/%3E%3Crect x='5.5' y='7' width='3' height='10' rx='1.5' fill='%2300e2bb'/%3E%3Crect x='10.5' y='4' width='3' height='16' rx='1.5' fill='%2300e2bb'/%3E%3Crect x='15.5' y='7' width='3' height='10' rx='1.5' fill='%2300e2bb'/%3E%3Crect x='20.5' y='10' width='3' height='4' rx='1.5' fill='%2300e2bb'/%3E%3C/svg%3E";
const PRIMARY_BROWSER_LANGUAGE = String(globalThis.navigator?.language || globalThis.navigator?.languages?.[0] || "");
const ZH_BROWSER = /^(zh)(?:[-_]|$)/i.test(PRIMARY_BROWSER_LANGUAGE);
const TEXT = {
    finalUpscalePackedTitle: ZH_BROWSER ? "成片高清二采放大" : "Final HD Upscale",
    finalSequenceUpscaleTitle: ZH_BROWSER ? "最终合成 · 高清成片" : "Final Film · HD",
    finalUpscaleRelayEnabled: ZH_BROWSER ? "RelayVSR 放大" : "RelayVSR upscale",
    finalUpscaleRelayModel: ZH_BROWSER ? "RelayVSR 放大模型" : "RelayVSR model",
    finalUpscaleRelayVae: ZH_BROWSER ? "RelayVSR Flash VAE" : "RelayVSR Flash VAE",
    finalUpscaleRelayDetail: ZH_BROWSER ? "RelayVSR 细节强度" : "RelayVSR detail",
    finalUpscaleRelayExposureLock: ZH_BROWSER ? "RelayVSR 曝光锁定" : "RelayVSR exposure lock",
    customSigmasEnabled: ZH_BROWSER ? "自定义 Sigmas" : "Custom sigmas",
    customSigmasString: ZH_BROWSER ? "升格码（Sigmas 序列）" : "Sigma values",
    customSigmasSteps: ZH_BROWSER ? "Sigmas 步数" : "Sigma steps",
    finalUpscaleRefinerLora: ZH_BROWSER ? "二采精修 LoRA" : "Second-pass refiner LoRA",
    finalUpscaleAdvancedSettings: ZH_BROWSER ? "展开高级设置" : "Show advanced settings",
    finalSequenceFullAuto: ZH_BROWSER ? "全自动" : "Automatic",
    finalSequenceManualDraw: ZH_BROWSER ? "手动抽卡" : "Manual redraw",
    finalSequenceConfirmCompose: ZH_BROWSER ? "确认合成" : "Compose now",
    finalSequenceData: ZH_BROWSER ? "成片数据" : "Final sequence data",
    finalSegmentInput: ZH_BROWSER ? "最后一段" : "Final segment",
    image: ZH_BROWSER ? "\u56fe\u7247" : "Image",
    video: ZH_BROWSER ? "\u89c6\u9891" : "Video",
    audio: ZH_BROWSER ? "\u97f3\u9891" : "Audio",
    loadImage: ZH_BROWSER ? "\u52a0\u8f7d\u56fe\u7247" : "Load image",
    loadVideo: ZH_BROWSER ? "\u52a0\u8f7d\u89c6\u9891" : "Load video",
    loadAudio: ZH_BROWSER ? "\u52a0\u8f7d\u97f3\u9891" : "Load audio",
    deleteLink: ZH_BROWSER ? "\u5220\u9664" : "Delete",
    promptPlaceholder: "Prompt...",
    rawPromptPlaceholder: ZH_BROWSER ? "\u539f\u59cb\u63d0\u793a\u8bcd..." : "Raw prompt...",
    showRawPrompt: ZH_BROWSER ? "\u663e\u793a\u539f\u59cb\u63d0\u793a\u8bcd" : "Show raw prompt",
    showStructuredPrompt: ZH_BROWSER ? "\u8fd4\u56de\u7ed3\u6784\u5316\u7f16\u8f91" : "Back to structured editor",
    optimizePrompt: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u4f18\u5316" : "Prompt optimization",
    regeneratePrompt: ZH_BROWSER ? "\u91cd\u65b0\u751f\u6210" : "Regenerate",
    optimizerSettings: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u4f18\u5316\u8bbe\u7f6e" : "Prompt optimization settings",
    settingsOpen: ZH_BROWSER ? "\u6253\u5f00\u63d0\u793a\u8bcd\u4f18\u5316\u8bbe\u7f6e" : "Open prompt optimization API settings",
    settingsSave: ZH_BROWSER ? "\u4fdd\u5b58" : "Save",
    settingsCancel: ZH_BROWSER ? "\u53d6\u6d88" : "Cancel",
    settingsClose: ZH_BROWSER ? "\u5173\u95ed" : "Close",
    settingsSaved: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u4f18\u5316 API \u8bbe\u7f6e\u5df2\u4fdd\u5b58" : "Prompt optimization API settings saved",
    settingsLoadFailed: ZH_BROWSER ? "\u65e0\u6cd5\u8bfb\u53d6\u63d0\u793a\u8bcd\u4f18\u5316 API \u8bbe\u7f6e" : "Unable to load prompt optimization API settings",
    apiFormat: ZH_BROWSER ? "API \u683c\u5f0f" : "API format",
    apiUrl: ZH_BROWSER ? "API \u5730\u5740" : "API URL",
    apiKey: "API Key",
    apiModel: ZH_BROWSER ? "\u6a21\u578b\u540d" : "Model",
    promptLanguage: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u8bed\u8a00" : "Prompt language",
    promptGuide: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u65b9\u6848" : "Prompt Guide",
    readMedia: ZH_BROWSER ? "\u8bfb\u53d6\u5df2\u8fde\u63a5\u5a92\u4f53" : "Read connected media",
    optimizeOnRun: ZH_BROWSER ? "\u8fd0\u884c\u5de5\u4f5c\u6d41\u65f6\u81ea\u52a8\u4f18\u5316" : "Optimize when workflow runs",
    unloadOllamaAfterOptimize: ZH_BROWSER ? "\u4f18\u5316\u5b8c\u6210\u540e\u5378\u8f7d\u6a21\u578b" : "Unload model after optimization",
    optimizerMissing: ZH_BROWSER ? "\u8bf7\u586b\u5199 API \u5730\u5740\u548c\u6a21\u578b\u540d\uff1bGemini \u539f\u751f\u8fd8\u9700\u8981 API Key\u3002" : "Enter the API URL and model; Gemini Native also requires an API key.",
    optimizerMissingLocal: ZH_BROWSER ? "\u8bf7\u5148\u5728\u63d0\u793a\u8bcd\u4f18\u5316\u8bbe\u7f6e\u4e2d\u9009\u62e9\u672c\u5730\u89c6\u89c9\u6a21\u578b\u3002" : "Select a local vision model in the optimizer settings first.",
    optimizerEngine: ZH_BROWSER ? "\u4f18\u5316\u65b9\u5f0f" : "Optimization engine",
    localModel: ZH_BROWSER ? "\u672c\u5730\u6a21\u578b" : "Local model",
    localModelLoading: ZH_BROWSER ? "\u6b63\u5728\u8bfb\u53d6\u672c\u5730\u6a21\u578b..." : "Loading local models...",
    localModelEmpty: ZH_BROWSER ? "\u672a\u5728 models/llm \u4e2d\u627e\u5230\u89c6\u89c9\u6a21\u578b" : "No vision model found in models/llm",
    localModelFailed: ZH_BROWSER ? "\u672c\u5730\u6a21\u578b\u5217\u8868\u8bfb\u53d6\u5931\u8d25" : "Unable to read local models",
    localMmproj: ZH_BROWSER ? "\u89c6\u89c9\u6295\u5f71 (mmproj)" : "Vision projector (mmproj)",
    localMmprojAuto: ZH_BROWSER ? "\u81ea\u52a8\u5339\u914d" : "Auto-detect",
    localMmprojAutoMissing: ZH_BROWSER ? "\u672a\u81ea\u52a8\u5339\u914d\u5230\uff0c\u8bf7\u5728\u4e0b\u65b9\u624b\u52a8\u9009\u62e9" : "No auto match - pick one manually below",
    localDevice: ZH_BROWSER ? "\u672c\u5730\u8bbe\u5907" : "Local device",
    localDepsMissing: ZH_BROWSER ? "\u7f3a\u5c11\u4f9d\u8d56\uff1a" : "Missing dependencies: ",
    outputLanguage: ZH_BROWSER ? "\u8f93\u51fa\u8bed\u8a00" : "Output language",
    optimizerFailed: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u4f18\u5316\u5931\u8d25" : "Prompt optimization failed",
    optimizerRunning: ZH_BROWSER ? "\u6b63\u5728\u4f18\u5316" : "Optimizing",
    optimizerCancel: ZH_BROWSER ? "\u4e2d\u65ad\u4f18\u5316" : "Stop optimization",
    optimizerDone: ZH_BROWSER ? "\u4f18\u5316\u5b8c\u6210" : "Optimization complete",
    optimizerError: ZH_BROWSER ? "\u4f18\u5316\u5931\u8d25" : "Optimization failed",
    promptExternalConnected: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u6765\u81ea\u5916\u90e8\u6587\u672c\u8fde\u63a5" : "Prompt supplied by external text input",
    promptExternalEditableHint: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u6765\u81ea\u5916\u90e8\u6587\u672c\u8fde\u63a5\uff1b\u76f4\u63a5\u8f93\u5165\u4f1a\u81ea\u52a8\u65ad\u5f00\u8fd9\u6761\u63d0\u793a\u8bcd\u8fde\u7ebf" : "Prompt is supplied by an external text link; typing will disconnect it for this segment",
    referencePromptPlaceholder: ZH_BROWSER ? "Prompt... \u8f93\u5165 @ \u5f15\u7528\u5df2\u8fde\u63a5\u7d20\u6750" : "Prompt... Type @ to reference connected media",
    mentionTitle: ZH_BROWSER ? "\u5f15\u7528\u7d20\u6750" : "Reference media",
    mentionEmpty: ZH_BROWSER ? "\u5148\u5c06\u7d20\u6750\u8fde\u63a5\u5230\u4e3b\u8282\u70b9" : "Connect media to the main node first",
    mainTitle: "MiniMax H3 Aicg",
    selectedVideoContextTitle: ZH_BROWSER ? "MiniMax H3 Aicg 已选视频上下文" : "MiniMax H3 Aicg Selected Video Context",
    loaderTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u52a0\u8f7d\u5668" : "MiniMax H3 Aicg Loader",
    adapterTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u6a21\u578b\u4e2d\u8f6c" : "MiniMax H3 Aicg Model Bridge",
    mediaBridgeTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u5a92\u4f53\u4e2d\u8f6c" : "MiniMax H3 Aicg Media Bridge",
    mediaLoaderTitle: ZH_BROWSER ? "MiniMax H3 Aicg\u8d44\u6e90\u5e93" : "MiniMax H3 Aicg Resource Library",
    mediaSplitterTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u5a92\u4f53\u62c6\u5206" : "MiniMax H3 Aicg Media Splitter",
    mediaLoaderMenuTitle: ZH_BROWSER ? "\u8d44\u6e90\u5e93" : "Resource Library",
    mediaLoaderAll: ZH_BROWSER ? "\u7d20\u6750\u8d44\u6e90" : "Asset resources",
    mediaLoaderImages: ZH_BROWSER ? "\u56fe\u7247" : "Images",
    mediaLoaderAudio: ZH_BROWSER ? "\u97f3\u9891" : "Audio",
    mediaLoaderVideos: ZH_BROWSER ? "\u89c6\u9891" : "Videos",
    mediaLoaderUpload: ZH_BROWSER ? "\u4e0a\u4f20\u5a92\u4f53" : "Upload media",
    mediaLoaderClearAll: ZH_BROWSER ? "\u6e05\u7a7a\u6240\u6709" : "Clear all",
    mediaLoaderTrim: ZH_BROWSER ? "\u622a\u53d6\u7247\u6bb5" : "Trim clip",
    mediaLoaderTrimTitle: ZH_BROWSER ? "\u81ea\u7531\u622a\u53d6\u8981\u4f7f\u7528\u7684\u7247\u6bb5" : "Select the clip to use",
    mediaLoaderTrimStart: ZH_BROWSER ? "\u5f00\u59cb" : "Start",
    mediaLoaderTrimEnd: ZH_BROWSER ? "\u7ed3\u675f" : "End",
    mediaLoaderTrimDuration: ZH_BROWSER ? "\u9009\u53d6\u65f6\u957f" : "Selected duration",
    mediaLoaderTrimLength: ZH_BROWSER ? "\u622a\u53d6\u65f6\u957f" : "Clip length",
    mediaLoaderTrimPosition: ZH_BROWSER ? "\u9009\u6bb5\u4f4d\u7f6e" : "Clip position",
    mediaLoaderTrimPreview: ZH_BROWSER ? "\u64ad\u653e\u9009\u533a" : "Play selection",
    mediaLoaderTrimFull: ZH_BROWSER ? "\u4f7f\u7528\u5b8c\u6574\u7d20\u6750" : "Use full media",
    mediaLoaderCancel: ZH_BROWSER ? "\u53d6\u6d88" : "Cancel",
    mediaLoaderSave: ZH_BROWSER ? "\u4fdd\u5b58\u622a\u53d6" : "Save trim",
    mediaLoaderDrop: ZH_BROWSER ? "\u91ca\u653e\u4ee5\u6dfb\u52a0\u5a92\u4f53" : "Drop to add media",
    mediaLoaderReplace: ZH_BROWSER ? "\u66ff\u6362" : "Replace",
    mediaLoaderRemove: ZH_BROWSER ? "\u5220\u9664" : "Remove",
    mediaLoaderPlay: ZH_BROWSER ? "\u64ad\u653e" : "Play",
    mediaLoaderPause: ZH_BROWSER ? "\u6682\u505c" : "Pause",
    mediaLoaderEmpty: ZH_BROWSER ? "\u6682\u65e0\u5a92\u4f53" : "No media",
    mediaLoaderMissing: ZH_BROWSER ? "\u7d20\u6750\u7f3a\u5931" : "Missing media",
    mediaLoaderMissingShort: ZH_BROWSER ? "\u7f3a\u5931" : "Missing",
    mediaLoaderMissingCheck: ZH_BROWSER ? "\u68c0\u6d4b\u7d20\u6750\u662f\u5426\u7f3a\u5931" : "Check missing media",
    mediaLoaderCleanMissing: ZH_BROWSER ? "\u6e05\u7406\u7f3a\u5931\u7d20\u6750" : "Remove missing media",
    mediaLoaderLimit: ZH_BROWSER ? "\u5df2\u8fbe\u8be5\u5206\u533a\u4e0a\u9650" : "This section is full",
    mediaLoaderUnsupported: ZH_BROWSER ? "\u53ea\u652f\u6301\u56fe\u7247\u3001\u97f3\u9891\u6216\u89c6\u9891\u6587\u4ef6" : "Only image, audio, and video files are supported",
    outputTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u8f93\u51fa" : "MiniMax H3 Aicg Output",
    samplerTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u91c7\u6837" : "MiniMax H3 Aicg Sample",
    selfLiftTitle: "MiniMax H3 Aicg SelfLift",
    samplingPlan: ZH_BROWSER ? "\u91c7\u6837\u65b9\u6848" : "Sampling plan",
    sampledLatent: ZH_BROWSER ? "\u91c7\u6837 Latent" : "Sampled latent",
    transitionStep: ZH_BROWSER ? "\u4f4e\u5206\u8fa8\u7387\u6b65\u6570" : "Low-resolution steps",
    lowresScale: ZH_BROWSER ? "\u4f4e\u5206\u8fa8\u7387\u6bd4\u4f8b" : "Low-resolution scale",
    upscalerModel: ZH_BROWSER ? "Latent \u653e\u5927\u6a21\u578b" : "Latent upscaler model",
    cfg: "CFG",
    rho: "Rho",
    wMin: "W Min",
    wMax: "W Max",
    upscalerDevice: ZH_BROWSER ? "\u653e\u5927\u8bbe\u5907" : "Upscaler device",
    upscalerPrecision: ZH_BROWSER ? "\u653e\u5927\u7cbe\u5ea6" : "Upscaler precision",
    upscalerChunking: ZH_BROWSER ? "\u65f6\u95f4\u5206\u5757\u653e\u5927" : "Temporal chunked upscale",
    category: "AICG3D/H3 工作流",
    mode: ZH_BROWSER ? "\u6a21\u5f0f" : "Mode",
    audioMode: ZH_BROWSER ? "\u97f3\u9891\u6a21\u5f0f" : "Audio mode",
    prompt: ZH_BROWSER ? "\u63d0\u793a\u8bcd" : "Prompt",
    resolution: ZH_BROWSER ? "\u5206\u8fa8\u7387" : "Resolution",
    aspectRatio: ZH_BROWSER ? "\u5bbd\u9ad8\u6bd4" : "Aspect ratio",
    width: ZH_BROWSER ? "\u5bbd\u5ea6" : "Width",
    height: ZH_BROWSER ? "\u9ad8\u5ea6" : "Height",
    seconds: ZH_BROWSER ? "\u79d2\u6570" : "Seconds",
    advanced: ZH_BROWSER ? "\u9ad8\u7ea7\u9009\u9879" : "Advanced options",
    promptOptimizerSettings: ZH_BROWSER ? "\u6253\u5f00\u63d0\u793a\u8bcd\u4f18\u5316\u8bbe\u7f6e" : "Optimizer settings",
    promptOptimizerSceneGuide: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u65b9\u6848" : "Prompt Guide",
    contextPromptOptimizerMode: ZH_BROWSER ? "\u4f18\u5316\u65b9\u5f0f" : "Context optimization mode",
    contextPromptOptimizerConcurrency: ZH_BROWSER ? "\u5e76\u53d1\u6570" : "Optimization concurrency",
    fps: ZH_BROWSER ? "\u5e27\u7387 (FPS)" : "Frame rate (FPS)",
    keyframeRole: ZH_BROWSER ? "\u9996\u5c3e\u5e27\u8bbe\u7f6e" : "First/last frame setup",
    refImageSize: ZH_BROWSER ? "\u53c2\u8003\u56fe\u5c3a\u5bf8" : "Reference size",
    referenceMentionMode: ZH_BROWSER ? "@\u5f15\u7528\u65b9\u5f0f" : "@ reference mode",
    mentionByFilename: ZH_BROWSER ? "\u6309\u6587\u4ef6\u540d" : "By filename",
    mentionByIndex: ZH_BROWSER ? "\u6309\u5e8f\u53f7" : "By index",
    bundle: ZH_BROWSER ? "H3 \u6a21\u578b\u7ec4\u5408" : "H3 model bundle",
    fl2vaModel: ZH_BROWSER ? "FL2VA \u6a21\u578b" : "FL2VA model",
    ref2vaModel: ZH_BROWSER ? "REF2VA \u6a21\u578b" : "REF2VA model",
    textEncoder: ZH_BROWSER ? "\u6587\u672c\u7f16\u7801\u5668" : "Text encoder",
    videoVae: ZH_BROWSER ? "\u89c6\u9891 VAE" : "Video VAE",
    audioVae: ZH_BROWSER ? "\u97f3\u9891 VAE" : "Audio VAE",
    nonH3Policy: ZH_BROWSER ? "\u975e H3 \u6743\u91cd\u5904\u7406" : "Non-H3 weight handling",
    noneModel: ZH_BROWSER ? "\u65e0" : "None",
    outputModel: ZH_BROWSER ? "模型" : "Model",
    outputConditioning: "Conditioning",
    outputLatent: "Latent",
    outputVideoVae: "Video VAE",
    outputAudioVae: "Audio VAE",
    outputFps: "FPS",
    outputContext: "H3 Context",
    inputMedia: "AICG3D",
    selectedVideoInput: ZH_BROWSER ? "候选视频" : "Selected video",
    selectedVideoSegmentMode: ZH_BROWSER ? "候选视频分段方式" : "Candidate segmentation",
    selectedVideoTimeCuts: ZH_BROWSER ? "时间切点（秒）" : "Time cut points (seconds)",
    selectedVideoFrameCuts: ZH_BROWSER ? "帧切点（24 FPS）" : "Frame cut points (24 FPS)",
    mediaBundle: "AICG3D",
    selectedVideoAutoCuts: ZH_BROWSER ? "\u6bcf\u6bb5\u51e0\u79d2 \u2192 \u81ea\u52a8\u5207\u70b9" : "Auto cuts from segment seconds",
    selectedVideoAutoCutsSnap: ZH_BROWSER ? "\u5207\u70b9\u5bf9\u9f50 17 \u5e27\u6f5c\u7a7a\u95f4\u7f51\u683c" : "Snap cuts to the 17-frame latent grid",
    selectedVideoAutoCutsMax: ZH_BROWSER ? "\u6700\u5927\u5206\u6bb5\u6570" : "Maximum segments",
    selectedVideoVideoReference: ZH_BROWSER ? "\u6362\u4eba\u6a21\u5f0f\uff08\u5f00=\u539f\u7247\u5f53\u53c2\u8003\u91cd\u753b\uff1b\u5173=\u539f\u7247\u8d77\u6b65\u4fdd\u52a8\u4f5c\uff09" : "Swap mode (on = source as reference; off = keep source motion)",
    selectedVideoSourceScale: ZH_BROWSER ? "\u539f\u7247\u53c2\u8003\u5f3a\u5ea6\uff08\u8d8a\u5c0f\u8d8a\u4e0d\u6284\u539f\u7247\uff09" : "Source-clip reference strength",
    selectedVideoFaceAnchor: ZH_BROWSER ? "\u9501\u8138\uff1a\u628a\u53c2\u8003\u8138\u8d34\u5230\u539f\u7247\u9996\u5e27" : "Face anchor: paste the reference face onto the source first frame",
    replacementTarget: ZH_BROWSER ? "\u66ff\u6362\u5185\u5bb9" : "Replacement target",
    replacementPeople: ZH_BROWSER ? "\u66ff\u6362\u4eba\u7269" : "Replace people",
    replacementBackground: ZH_BROWSER ? "\u66ff\u6362\u80cc\u666f" : "Replace background",
    replacementCustom: ZH_BROWSER ? "\u81ea\u5b9a\u4e49" : "Custom",
    replacementMulti: ZH_BROWSER ? "\u591a\u53c2\u8003" : "Multi-reference",
    simpleSegmentSeconds: ZH_BROWSER ? "\u6bcf\u6bb5\u79d2\u6570\uff08\u81ea\u52a8\u5207\u5206\uff09" : "Seconds per segment (auto split)",
    replacementTotalSeconds: ZH_BROWSER ? "\u66ff\u6362\u603b\u65f6\u957f\uff08\u79d2\uff0c0=\u5168\u90e8\uff09" : "Total replacement seconds (0 = all)",
    replacementDescription: ZH_BROWSER ? "\u63d0\u793a\u8bcd" : "Prompt",
    imageCount: ZH_BROWSER ? "\u56fe\u7247\u6570\u91cf" : "Image count",
    videoCount: ZH_BROWSER ? "\u89c6\u9891\u6570\u91cf" : "Video count",
    audioCount: ZH_BROWSER ? "\u97f3\u9891\u6570\u91cf" : "Audio count",
    mediaSplitterEmptyOutputMode: ZH_BROWSER ? "\u7a7a\u7aef\u53e3\u5904\u7406" : "Empty output handling",
    seedLabel: "Seed",
    samplerName: ZH_BROWSER ? "\u91c7\u6837\u5668" : "Sampler",
    schedulerLabel: ZH_BROWSER ? "\u8c03\u5ea6\u5668" : "Scheduler",
    externalSampler: ZH_BROWSER ? "外部采样器" : "External sampler",
    externalSigmas: ZH_BROWSER ? "外部调度器（Sigmas）" : "External sigmas",
    stepsLabel: ZH_BROWSER ? "\u6b65\u6570" : "Steps",
    denoiseLabel: ZH_BROWSER ? "\u964d\u566a" : "Denoise",
    cleanupLabel: ZH_BROWSER ? "\u8fd0\u884c\u540e\u6e05\u7406" : "Cleanup after run",
    showAdvancedInputsLabel: ZH_BROWSER ? "\u9ad8\u7ea7\u8f93\u5165" : "Advanced inputs",
    guideImageLabel: ZH_BROWSER ? "\u5f15\u5bfc\u56fe\u7247" : "Guide image",
    guideAudioLabel: ZH_BROWSER ? "\u5f15\u5bfc\u97f3\u9891" : "Guide audio",
    guideFrameLabel: ZH_BROWSER ? "\u5f15\u5bfc\u5e27\u4f4d\u7f6e" : "Guide frame index",
    digitalHumanSelfLiftLabel: ZH_BROWSER ? "\u4e8c\u6b21\u91c7\u6837\u6d45\u7a7a\u95f4\u653e\u5927" : "Two-pass latent upscale",
    digitalHumanCfgLabel: ZH_BROWSER ? "\u4e8c\u91c7 CFG\uff08\u56fa\u5b9a 1.0\uff09" : "Second-pass CFG (fixed 1.0)",
    digitalHumanTransitionLabel: ZH_BROWSER ? "\u4e8c\u91c7\u91c7\u6837\u6b65\u6570" : "Second-pass steps",
    digitalHumanLowresScaleLabel: ZH_BROWSER ? "\u4e8c\u91c7\u964d\u566a" : "Second-pass denoise",
    digitalHumanUpscaleScaleLabel: ZH_BROWSER ? "\u9ad8\u6e05\u653e\u5927\u500d\u6570" : "HD upscale factor",
    digitalHumanUpscalerLabel: ZH_BROWSER ? "\u6f5c\u7a7a\u95f4\u653e\u5927\u5668" : "Latent upscaler",
    digitalHumanRefinerLoraLabel: ZH_BROWSER ? "二采 2K Refiner LoRA" : "Second-pass 2K refiner LoRA",
    digitalHumanLowresModelLabel: ZH_BROWSER ? "\u9996\u91c7\u6a21\u578b" : "First-pass model",
    digitalHumanHighresModelLabel: ZH_BROWSER ? "\u4e8c\u91c7\u6a21\u578b" : "Second-pass model",
    digitalHumanRifeLabel: ZH_BROWSER ? "\u6570\u5b57\u4eba RIFE \u667a\u80fd\u63d2\u5e27" : "Digital Human RIFE",
    digitalHumanRifeModelLabel: ZH_BROWSER ? "RIFE \u6a21\u578b\u68c0\u67e5\u70b9" : "RIFE model checkpoint",
    digitalHumanRifeMultiplierLabel: ZH_BROWSER ? "RIFE \u63d2\u5e27\u500d\u6570" : "RIFE multiplier",
    digitalHumanRifeFastLabel: ZH_BROWSER ? "RIFE \u5feb\u901f\u6a21\u5f0f" : "RIFE fast mode",
    digitalHumanRifeEnsembleLabel: ZH_BROWSER ? "RIFE \u96c6\u6210\u6a21\u5f0f" : "RIFE ensemble",
    digitalHumanRifeCacheLabel: ZH_BROWSER ? "RIFE N \u5e27\u540e\u6e05\u7f13\u5b58" : "RIFE cache interval",
    renderTitle: ZH_BROWSER ? "AICG-\u6e32\u67d3\u5668\uff08\u9ad8\u7ea7\uff09" : "AICG Render (Advanced)",
    renderAccelTitle: ZH_BROWSER ? "AICG-渲染器（高级·加速）" : "AICG Render (Advanced Accelerated)",
    renderVideo: ZH_BROWSER ? "\u6210\u7247\u89c6\u9891" : "Video",
    renderPass1Title: ZH_BROWSER ? "AICG-\u6e32\u67d3\u5668\uff08\u4e00\u91c7\uff09" : "AICG Render (Pass 1)",
    renderPass1Data: ZH_BROWSER ? "\u4e00\u91c7\u6570\u636e" : "Pass-1 data",
    renderPass2Data: ZH_BROWSER ? "\u4e8c\u91c7\u6570\u636e" : "Pass-2 data",
    decodeFirstPassLabel: ZH_BROWSER ? "\u4e00\u91c7\u89e3\u7801\u89c6\u9891" : "Decode first-pass video",
    renderPass2Title: ZH_BROWSER ? "AICG-\u6e32\u67d3\u5668\uff08\u4e8c\u91c7\u653e\u5927\uff09" : "AICG Render (Pass 2)",
    finalUpscaleTitle: ZH_BROWSER ? "\u6210\u7247\u9ad8\u6e05\u4e8c\u91c7\u653e\u5927" : "Final HD Upscale",
    finalUpscalePrefix: ZH_BROWSER ? "\u8f93\u51fa\u6587\u4ef6\u540d\u524d\u7f00" : "Output filename prefix",
    finalUpscaleSecondPass: ZH_BROWSER ? "H3 \u6f5c\u7a7a\u95f4\u4e8c\u91c7" : "H3 latent second pass",
    finalUpscaleLatentModel: ZH_BROWSER ? "\u6f5c\u7a7a\u95f4\u653e\u5927\u6a21\u578b" : "Latent upscale model",
    finalUpscaleMode: ZH_BROWSER ? "\u5c3a\u5bf8\u6a21\u5f0f" : "Size mode",
    finalUpscaleScale: ZH_BROWSER ? "\u653e\u5927\u500d\u6570" : "Upscale factor",
    finalUpscaleTargetWidth: ZH_BROWSER ? "\u76ee\u6807\u5bbd\u5ea6" : "Target width",
    finalUpscaleTargetHeight: ZH_BROWSER ? "\u76ee\u6807\u9ad8\u5ea6" : "Target height",
    finalUpscaleDevice: ZH_BROWSER ? "\u653e\u5927\u8bbe\u5907" : "Upscale device",
    finalUpscalePrecision: ZH_BROWSER ? "\u653e\u5927\u7cbe\u5ea6" : "Upscale precision",
    finalUpscaleSteps: ZH_BROWSER ? "\u91c7\u6837\u6b65\u6570" : "Sampling steps",
    finalUpscaleDenoise: ZH_BROWSER ? "\u4e8c\u91c7\u964d\u566a" : "Second-pass denoise",
    finalUpscaleSeed: ZH_BROWSER ? "\u4e8c\u91c7\u79cd\u5b50" : "Second-pass seed",
    finalUpscaleTiled: ZH_BROWSER ? "\u5206\u5757\u91c7\u6837" : "Tiled sampling",
    finalUpscaleRepairEngine: ZH_BROWSER ? "\u753b\u8d28\u4fee\u590d\u5f15\u64ce" : "Restoration engine",
    finalUpscaleRepairModel: ZH_BROWSER ? "\u4fee\u590d\u6a21\u578b" : "Restoration model",
    finalUpscaleRepairScale: ZH_BROWSER ? "\u4fee\u590d\u500d\u6570" : "Restoration scale",
    finalUpscaleRepairBatch: ZH_BROWSER ? "\u4fee\u590d\u6279\u6b21\u5e27\u6570" : "Restoration batch frames",
    finalUpscaleRepairOverlap: ZH_BROWSER ? "\u4fee\u590d\u65f6\u95f4\u91cd\u53e0" : "Restoration temporal overlap",
    finalUpscaleRepairColor: ZH_BROWSER ? "\u4fee\u590d\u989c\u8272\u6821\u51c6" : "Restoration color correction",
    finalUpscaleRepairQuality: ZH_BROWSER ? "\u4fee\u590d\u8d28\u91cf" : "Restoration quality",
    finalUpscaleRepairDevice: ZH_BROWSER ? "\u4fee\u590d\u8bbe\u5907" : "Restoration device",
    finalUpscaleRepairBlocks: ZH_BROWSER ? "SeedVR2 BlockSwap \u6570" : "SeedVR2 blocks to swap",
    finalUpscaleRepairOffload: ZH_BROWSER ? "\u4fee\u590d\u7a7a\u95f2\u8bbe\u5907" : "Restoration offload device",
    finalUpscaleRepairVaeTiling: ZH_BROWSER ? "SeedVR2 VAE \u5206\u5757" : "SeedVR2 VAE tiling",
    finalUpscaleExposureLock: ZH_BROWSER ? "\u9501\u5b9a\u539f\u59cb\u66dd\u5149" : "Lock source exposure",
    finalUpscaleWindowFrames: ZH_BROWSER ? "\u5355\u7a97\u53e3\u6700\u5927\u5e27\u6570" : "Maximum frames per window",
    finalUpscaleWindowOverlap: ZH_BROWSER ? "\u7a97\u53e3\u91cd\u53e0\u5e27\u6570" : "Window overlap frames",
    finalUpscalePreview: ZH_BROWSER ? "\u91c7\u6837\u9884\u89c8" : "Sampling preview",
    finalUpscalePreviewInterval: ZH_BROWSER ? "\u9884\u89c8\u95f4\u9694" : "Preview interval",
    finalUpscaleCleanup: ZH_BROWSER ? "\u8fd0\u884c\u540e\u6e05\u7406" : "Cleanup after run",
    renderFirstPassVideo: ZH_BROWSER ? "\u4e00\u91c7\u6210\u7247" : "First-pass video",
    pass2SeedLabel: ZH_BROWSER ? "\u4e8c\u91c7\u79cd\u5b50" : "Pass-2 seed",
    pass2DenoiseLabel: ZH_BROWSER ? "\u4e8c\u91c7\u964d\u566a" : "Pass-2 denoise",
    pass2TiledLabel: ZH_BROWSER ? "\u4e8c\u91c7\u5206\u5757\u91c7\u6837" : "Pass-2 tiled sampling",
    samplePreviewLabel: ZH_BROWSER ? "\u91c7\u6837\u9884\u89c8" : "Sampling preview",
    previewIntervalLabel: ZH_BROWSER ? "\u9884\u89c8\u95f4\u9694" : "Preview interval",
    upscalerScale: ZH_BROWSER ? "\u653e\u5927\u500d\u6570" : "Upscale scale",
    upscaleMode: ZH_BROWSER ? "\u8f93\u51fa\u5c3a\u5bf8\u6a21\u5f0f" : "Output size mode",
    targetWidth: ZH_BROWSER ? "\u76ee\u6807\u5bbd\u5ea6" : "Target width",
    targetHeight: ZH_BROWSER ? "\u76ee\u6807\u9ad8\u5ea6" : "Target height",
    outputFirstPassLabel: ZH_BROWSER ? "\u9644\u5e26\u4e00\u91c7\u6210\u7247" : "Also output first pass",
    pass2RepairEngine: ZH_BROWSER ? "\u4e8c\u91c7\u4fee\u590d\u5f15\u64ce" : "Pass-2 restoration engine",
    pass2RepairModel: ZH_BROWSER ? "\u4fee\u590d\u6a21\u578b" : "Restoration model",
    pass2RepairScale: ZH_BROWSER ? "\u4fee\u590d\u500d\u6570" : "Restoration scale",
    pass2RepairBatch: ZH_BROWSER ? "\u4fee\u590d\u6279\u6b21\u5e27\u6570" : "Restoration batch frames",
    pass2RepairOverlap: ZH_BROWSER ? "\u4fee\u590d\u65f6\u95f4\u91cd\u53e0" : "Restoration temporal overlap",
    pass2RepairColor: ZH_BROWSER ? "\u4fee\u590d\u989c\u8272\u6821\u51c6" : "Restoration color correction",
    pass2RepairQuality: ZH_BROWSER ? "RTX VSR \u8d28\u91cf" : "RTX VSR quality",
    pass2RepairDevice: ZH_BROWSER ? "\u4fee\u590d\u8bbe\u5907" : "Restoration device",
    pass2RepairBlocks: ZH_BROWSER ? "SeedVR2 BlockSwap \u6570" : "SeedVR2 blocks to swap",
    pass2RepairOffload: ZH_BROWSER ? "\u4fee\u590d\u7a7a\u95f2\u8bbe\u5907" : "Restoration offload device",
    pass2RepairVaeTiling: ZH_BROWSER ? "SeedVR2 VAE \u5206\u5757" : "SeedVR2 VAE tiling",
    renderPreviewIdle: ZH_BROWSER ? "\u8fd0\u884c\u4e2d\u8fd9\u91cc\u663e\u793a\u5b9e\u65f6\u9884\u89c8" : "Live preview appears here while running",
    renderProgressSample: ZH_BROWSER ? "\u91c7\u6837\u4e2d" : "Sampling",
    renderProgressDecode: ZH_BROWSER ? "\u89e3\u7801\u4e0e\u5408\u6210\u4e2d" : "Decoding",
    renderProgressUpscale: ZH_BROWSER ? "\u6f5c\u7a7a\u95f4\u4e8c\u6b21\u91c7\u6837\u653e\u5927\u4e2d" : "Two-pass latent upscaling",
    renderProgressSampleSecond: ZH_BROWSER ? "\u4e8c\u91c7\u91c7\u6837\u4e2d" : "Second pass sampling",
    renderProgressDone: ZH_BROWSER ? "\u5b8c\u6210" : "Done",
    renderProgressElapsed: ZH_BROWSER ? "\u5df2\u7528" : "Elapsed",
    renderProgressEta: ZH_BROWSER ? "\u5269\u4f59\u7ea6" : "ETA",
    renderMediaHint: ZH_BROWSER ? "\u7d20\u6750\u5728\u300cAICG3D\u8d44\u6e90\u5e93\u300d\u8282\u70b9\u91cc\u70b9\u9009" : "Assets come from the AICG3D Resource Library node",
    segmentSeeds: ZH_BROWSER ? "\u5206\u6bb5 Seed\uff08\u53ef\u9009\uff09" : "Segment seeds (optional)",
    segmentRenderTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u5206\u6bb5\u91c7\u6837" : "MiniMax H3 Aicg Segment Sample",
    segmentRefineTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u5206\u6bb5\u4e8c\u91c7" : "MiniMax H3 Aicg Segment Refine",
    segmentSampleSetupTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u91c7\u6837\u8bbe\u7f6e" : "MiniMax H3 Aicg Sample Setup",
    segmentSampleSetupPort: ZH_BROWSER ? "\u91c7\u6837\u8bbe\u7f6e" : "Sample Setup",
    segmentStepTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u5206\u6bb5\u6b65\u9aa4" : "MiniMax H3 Aicg Segment Step",
    segmentCollectTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u5206\u6bb5\u6c47\u603b" : "MiniMax H3 Aicg Segment Collect",
    segmentDecodeTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u5206\u6bb5\u89e3\u7801" : "MiniMax H3 Aicg Segment Decode",
    contextSegmentsTitle: ZH_BROWSER ? "MiniMax H3 Aicg \u4e0a\u4e0b\u6587\u5206\u6bb5" : "MiniMax H3 Aicg Context Segments",
    segmentSeconds: ZH_BROWSER ? "\u5206\u6bb5\u79d2\u6570" : "Segment seconds",
    segmentSecondsHint: ZH_BROWSER ? "\u9017\u53f7\u5206\u9694\u6bcf\u6bb5\u65f6\u957f\uff0c\u4f8b\u5982 10,8,5" : "Comma separated seconds per segment, e.g. 10,8,5",
     contextLength: ZH_BROWSER ? "\u4e0a\u4e0b\u6587\u5e27\u6570" : "Context frames",
    continuityMode: ZH_BROWSER ? "\u8fde\u7eed\u65b9\u5f0f" : "Continuity mode",
    segmentResult: ZH_BROWSER ? "\u5206\u6bb5\u7ed3\u679c" : "Segments",
    segmentPreview: ZH_BROWSER ? "\u9884\u89c8" : "Preview",
    refineMode: ZH_BROWSER ? "\u4e8c\u91c7\u653e\u5927\u6a21\u5f0f" : "Refine mode",
    refineExecution: ZH_BROWSER ? "\u4e8c\u91c7\u6267\u884c\u65b9\u5f0f" : "Refine execution",
    segmentIndex: ZH_BROWSER ? "\u5206\u6bb5\u5e8f\u53f7" : "Segment index",
    previousSegment: ZH_BROWSER ? "\u4e0a\u4e00\u5206\u6bb5" : "Previous segment",
    promptOverride: ZH_BROWSER ? "\u63d0\u793a\u8bcd\u8986\u76d6" : "Prompt override",
    tileWidth: ZH_BROWSER ? "Tile \u5bbd\u5ea6" : "Tile width",
    tileHeight: ZH_BROWSER ? "Tile \u9ad8\u5ea6" : "Tile height",
    tileOverlap: ZH_BROWSER ? "Tile \u91cd\u53e0\u533a" : "Tile overlap",
    tileFade: ZH_BROWSER ? "Tile \u63a5\u7f1d\u6e10\u53d8" : "Tile seam fade",
    aicg3dAssets: ZH_BROWSER ? "\u7d20\u6750\u5e93\uff1a\u70b9\u9009\u7d20\u6750\u63d2\u5165 @ \u5f15\u7528" : "Asset library: click a file to insert an @ reference",
    aicg3dSkills: ZH_BROWSER ? "\u6280\u80fd\u5e93\uff1a\u9009\u62e9 Skill \u5199\u5165\u63d0\u793a\u8bcd" : "Skill library: pick a skill for this prompt",
    canvasSize: ZH_BROWSER ? "\u753b\u5e03\u5c3a\u5bf8" : "Canvas size",
    handoffFrames: ZH_BROWSER ? "\u8854\u63a5\u5e27\u6570" : "Handoff frames",
    handoffMode: ZH_BROWSER ? "\u8854\u63a5\u65b9\u5f0f" : "Handoff mode",
    vramPolicy: ZH_BROWSER ? "\u663e\u5b58\u6536\u5c3e" : "VRAM cleanup",
    vramTier: ZH_BROWSER ? "\u663e\u5b58\u6863\u4f4d" : "VRAM tier",
    sequenceConfig: ZH_BROWSER ? "\u5168\u5c40\u8bbe\u7f6e" : "Global settings",
    sequenceSegmentOutput: ZH_BROWSER ? "\u89c6\u9891\u6bb5\u843d" : "Video segment",
    aicg3dNoTarget: ZH_BROWSER
        ? "\u8bf7\u5148\u628a AICG3D\u8d44\u6e90\u5e93 \u8fde\u63a5\u5230\u4e3b\u8282\u70b9\u6216\u89c6\u9891\u6bb5\u843d\u7684 AICG3D \u53e3\uff0c\u4e3b\u8282\u70b9\u8fd8\u9700\u5207\u5230\u53c2\u8003\u6216\u5206\u6bb5\u6a21\u5f0f\u3002"
        : "Connect the AICG3D Resource Library to the AICG3D input of a main node or video segment; main nodes also need reference or segmented mode.",
};
const OPTION_DEFS = {
    mode: {
        [MODE_REFERENCE]: ZH_BROWSER ? "Ref2VA 全能参考（推荐）" : "Ref2VA Full Reference (Recommended)",
        [MODE_T2VA]: ZH_BROWSER ? "T2VA 纯文本" : "T2VA Text-only",
        [MODE_I2VA]: ZH_BROWSER ? "I2VA 首帧参考" : "I2VA First-frame Reference",
        [MODE_FL2VA]: ZH_BROWSER ? "FL2VA 首尾帧参考" : "FL2VA First/Last-frame Reference",
        [MODE_L2VA]: ZH_BROWSER ? "L2VA 尾帧参考" : "L2VA Last-frame Reference",
        [MODE_IMAGE]: ZH_BROWSER ? "图生或首尾帧（兼容）" : "I2V or First/Last Frame (Legacy)",
        [MODE_DIGITAL_HUMAN]: ZH_BROWSER ? "数字人" : "Digital Human",
        [MODE_SEGMENTS]: ZH_BROWSER ? "上下文分段" : "Context Segments",
    },
    audio_mode: {
        [CONTEXT_AUDIO_GENERATED]: ZH_BROWSER ? "\u9ed8\u8ba4" : "Default",
        [MODE_DIGITAL_HUMAN]: ZH_BROWSER ? "\u6570\u5b57\u4eba" : "Digital Human",
    },
    keyframe_role: {
        first: ZH_BROWSER ? "\u9996\u5e27\u4f18\u5148" : "First frame priority",
        last: ZH_BROWSER ? "\u5c3e\u5e27\u4f18\u5148" : "Last frame priority",
    },
    ref_image_size: {
        [REF_IMAGE_MATCH]: ZH_BROWSER ? "\u5339\u914d\u751f\u6210\u5206\u8fa8\u7387" : "Match generation size",
        [REF_IMAGE_1K]: ZH_BROWSER ? "1K \u50cf\u7d20\uff081024\u00d71024 \u7b49\u6bd4\uff09" : "1K pixels (1024x1024 scaled)",
        [REF_IMAGE_15K]: ZH_BROWSER ? "1.5K \u50cf\u7d20\uff081536\u00d71536 \u7b49\u6bd4\uff09" : "1.5K pixels (1536x1536 scaled)",
        [REF_IMAGE_2K]: ZH_BROWSER ? "2K \u50cf\u7d20\uff082048\u00d72048 \u7b49\u6bd4\uff09" : "2K pixels (2048x2048 scaled)",
        [REF_IMAGE_ORIGINAL]: ZH_BROWSER ? "\u539f\u56fe\uff08\u4e0d\u7f29\u653e\uff09" : "Original (no scaling)",
    },
    reference_mention_mode: {
        filename: ZH_BROWSER ? "\u6309\u6587\u4ef6\u540d" : "By filename",
        index: ZH_BROWSER ? "\u6309\u5e8f\u53f7" : "By index",
    },
    refine_execution: {
        whole_segment: "Standard",
        tiled_low_vram: "Low VRAM Tile",
    },
    refine_mode: {
        pixel_resize: "Pixel Resize",
        latent_upscale: "Latent Upscale",
    },
    continuity_mode: {
        [CONTINUITY_LATENT]: "Motion Context",
        [CONTINUITY_GUIDE]: "RGB Guide",
        [CONTINUITY_SOFT_AV]: "Soft AV Prefix",
        [CONTINUITY_HARD_AV]: "Hard AV Prefix",
    },
    prompt_optimizer_mode: {
        api: ZH_BROWSER ? "\u5728\u7ebf API" : "Online API",
        local: ZH_BROWSER ? "\u672c\u5730\u89c6\u89c9\u6a21\u578b" : "Local vision model",
    },
    prompt_optimizer_api_format: {
        openai: ZH_BROWSER ? "OpenAI \u517c\u5bb9" : "OpenAI Compatible",
        responses: "OpenAI Responses",
        gemini: ZH_BROWSER ? "Gemini \u539f\u751f" : "Gemini Native",
        ollama: "Ollama",
    },
    prompt_optimizer_local_device: {
        cuda: "GPU (CUDA)",
        cpu: "CPU",
    },
    prompt_optimizer_output_language: {
        "\u4e2d\u6587": ZH_BROWSER ? "\u4e2d\u6587" : "Chinese",
        English: "English",
    },
    prompt_optimizer_scene_guide: {
        none: ZH_BROWSER ? "\u901a\u7528" : "General only",
    },
    prompt_optimizer_language: {
        en: ZH_BROWSER ? "English" : "English",
        zh: ZH_BROWSER ? "\u4e2d\u6587" : "Chinese",
    },
    context_prompt_optimizer_mode: {
        whole_sequence: ZH_BROWSER ? "\u6574\u4f53\u4f18\u5316" : "Whole sequence",
        per_segment: ZH_BROWSER ? "\u9010\u6bb5\u4f18\u5316" : "Per segment",
    },
    selected_video_segment_mode: {
        [SELECTED_VIDEO_SEGMENT_WHOLE]: ZH_BROWSER ? "整段视频" : "Whole video",
        [SELECTED_VIDEO_SEGMENT_TIME_CUTS]: ZH_BROWSER ? "按时间切分" : "Split by time",
        [SELECTED_VIDEO_SEGMENT_FRAME_CUTS]: ZH_BROWSER ? "按帧切分" : "Split by frame",
    },
    replacement_target: {
        [REPLACEMENT_CUSTOM]: ZH_BROWSER ? "自定义" : "Custom",
        [REPLACEMENT_PEOPLE]: ZH_BROWSER ? "替换人物" : "Replace people",
        [REPLACEMENT_BACKGROUND]: ZH_BROWSER ? "替换背景" : "Replace background",
        [REPLACEMENT_MULTI]: ZH_BROWSER ? "多参考" : "Multi-reference",
    },
    empty_output_mode: {
        block_missing: ZH_BROWSER ? "默认（跳过缺失输出）" : "Default (Skip Missing Outputs)",
        allow_none: ZH_BROWSER ? "允许空输出（None）" : "Allow empty outputs (None)",
    },
    resolution: {
        "360P": "360P",
        "416P": "416P",
        "480P": "480P",
        "540P": "540P",
        "640P": "640P",
        "720P": "720P",
        "768P": "768P",
        "832P": "832P",
        "928P": "928P",
        "1024P": "1024P",
        "1080P": "1080P",
        [RESOLUTION_CUSTOM]: "Custom",
    },
    aspect_ratio: {
        "1:1": "1:1",
        "2:3": "2:3",
        "3:2": "3:2",
        "3:4": "3:4",
        "4:3": "4:3",
        "9:16": "9:16",
        "16:9": "16:9",
        "21:9": "21:9",
    },
};
const OPTION_ALIASES = {
    mode: {
        [MODE_REFERENCE]: MODE_REFERENCE,
        "Ref2VA 全能参考（推荐）": MODE_REFERENCE,
        "Ref2VA 全能参考(推荐)": MODE_REFERENCE,
        "Ref2VA Full Reference (Recommended)": MODE_REFERENCE,
        "参考生视频": MODE_REFERENCE,
        "Reference-to-video": MODE_REFERENCE,
        [MODE_T2VA]: MODE_T2VA,
        "T2VA 纯文本": MODE_T2VA,
        "T2VA Text-only": MODE_T2VA,
        [MODE_I2VA]: MODE_I2VA,
        "I2VA 首帧参考": MODE_I2VA,
        "I2VA First-frame Reference": MODE_I2VA,
        [MODE_FL2VA]: MODE_FL2VA,
        "FL2VA 首尾帧参考": MODE_FL2VA,
        "FL2VA First/Last-frame Reference": MODE_FL2VA,
        [MODE_L2VA]: MODE_L2VA,
        "L2VA 尾帧参考": MODE_L2VA,
        "L2VA Last-frame Reference": MODE_L2VA,
        [MODE_IMAGE]: MODE_IMAGE,
        "图生或首尾帧": MODE_IMAGE,
        "图生或首尾帧视频": MODE_IMAGE,
        "图生或首尾帧（兼容）": MODE_IMAGE,
        "I2V or First/Last Frame": MODE_IMAGE,
        "I2V or First/Last Frame (Legacy)": MODE_IMAGE,
        [MODE_DIGITAL_HUMAN]: MODE_DIGITAL_HUMAN,
        "数字人": MODE_DIGITAL_HUMAN,
        "Digital Human": MODE_DIGITAL_HUMAN,
        [MODE_SEGMENTS]: MODE_SEGMENTS,
        "上下文分段": MODE_SEGMENTS,
        "Context Segments": MODE_SEGMENTS,
    },
    audio_mode: {
        [CONTEXT_AUDIO_GENERATED]: CONTEXT_AUDIO_GENERATED,
        "\u751f\u6210\u97f3\u9891": CONTEXT_AUDIO_GENERATED,
        "Generated Audio": CONTEXT_AUDIO_GENERATED,
        [MODE_DIGITAL_HUMAN]: MODE_DIGITAL_HUMAN,
        "\u6570\u5b57\u4eba\uff08Media \u97f3\u9891\u9a71\u52a8\uff09": MODE_DIGITAL_HUMAN,
        "Digital Human (Media Audio Drive)": MODE_DIGITAL_HUMAN,
    },
    keyframe_role: {
        first: "first",
        "\u9996\u5e27\u4f18\u5148": "first",
        "First frame priority": "first",
        last: "last",
        "\u5c3e\u5e27\u4f18\u5148": "last",
        "Last frame priority": "last",
    },
    ref_image_size: {
        [REF_IMAGE_MATCH]: REF_IMAGE_MATCH,
        "\u5339\u914d\u751f\u6210\u5206\u8fa8\u7387": REF_IMAGE_MATCH,
        "Match generation size": REF_IMAGE_MATCH,
        [REF_IMAGE_1K]: REF_IMAGE_1K,
        "\u77ed\u8fb9\u6700\u59271K\u50cf\u7d20": REF_IMAGE_1K,
        "Max 1K Short Edge": REF_IMAGE_1K,
        "1K \u9762\u79ef\uff08\u7ea61MP\uff09": REF_IMAGE_1K,
        "1K area (~1MP)": REF_IMAGE_1K,
        [REF_IMAGE_15K]: REF_IMAGE_15K,
        "1.5K \u9762\u79ef\uff08\u7ea62.25MP\uff09": REF_IMAGE_15K,
        "1.5K area (~2.25MP)": REF_IMAGE_15K,
        [REF_IMAGE_2K]: REF_IMAGE_2K,
        "\u77ed\u8fb9\u6700\u59272K\u50cf\u7d20": REF_IMAGE_2K,
        "Max 2K Short Edge": REF_IMAGE_2K,
        "2K \u9762\u79ef\uff08\u7ea64MP\uff09": REF_IMAGE_2K,
        "2K area (~4MP)": REF_IMAGE_2K,
        [REF_IMAGE_ORIGINAL]: REF_IMAGE_ORIGINAL,
        "\u539f\u56fe\uff08\u4e0d\u7f29\u653e\uff09": REF_IMAGE_ORIGINAL,
        "Original (no scaling)": REF_IMAGE_ORIGINAL,
    },
    reference_mention_mode: {
        filename: "filename",
        "\u6309\u6587\u4ef6\u540d": "filename",
        "By filename": "filename",
        index: "index",
        "\u6309\u5e8f\u53f7": "index",
        "By index": "index",
    },
    context_prompt_optimizer_mode: {
        whole_sequence: "whole_sequence",
        "\u6574\u4f53\u4f18\u5316": "whole_sequence",
        "Whole sequence": "whole_sequence",
        per_segment: "per_segment",
        "\u9010\u6bb5\u4f18\u5316": "per_segment",
        "Per segment": "per_segment",
    },
    continuity_mode: {
        [CONTINUITY_LATENT]: CONTINUITY_LATENT,
        "Motion Context": CONTINUITY_LATENT,
        "Latent Guide": CONTINUITY_LATENT,
        [CONTINUITY_GUIDE]: CONTINUITY_GUIDE,
        "RGB Guide": CONTINUITY_GUIDE,
        [CONTINUITY_SOFT_AV]: CONTINUITY_SOFT_AV,
        "Soft AV Prefix": CONTINUITY_SOFT_AV,
        [CONTINUITY_HARD_AV]: CONTINUITY_HARD_AV,
        "Hard AV Prefix": CONTINUITY_HARD_AV,
    },
    empty_output_mode: {
        block_missing: "block_missing",
        "跳过缺失输出": "block_missing",
        "Skip Missing Outputs": "block_missing",
        "默认（跳过缺失输出）": "block_missing",
        "Default (Skip Missing Outputs)": "block_missing",
        "原有模式": "block_missing",
        "原有模式（空端口不报错）": "block_missing",
        "原有模式（阻断空端口分支）": "block_missing",
        "Original (missing outputs do not error)": "block_missing",
        "Original (block missing-output branches)": "block_missing",
        original: "block_missing",
        "original mode": "block_missing",
        // Development builds briefly exposed a separate strict/count-check
        // choice.  Map those saved values to the preserved original mode so
        // old local test workflows remain displayable after its removal.
        strict: "block_missing",
        "媒体数量校验": "block_missing",
        "Media Count Check": "block_missing",
        "\u4e25\u683c\u6a21\u5f0f": "block_missing",
        "\u4e25\u683c\u6a21\u5f0f\uff08\u5a92\u4f53\u4e0d\u8db3\u65f6\u62a5\u9519\uff09": "block_missing",
        "Strict (error if media is missing)": "block_missing",
        "strict mode": "block_missing",
        error: "block_missing",
        allow_none: "allow_none",
        none: "allow_none",
        "\u5141\u8bb8\u7a7a\u8f93\u51fa": "allow_none",
        "\u5141\u8bb8\u7a7a\u8f93\u51fa\uff08None\uff09": "allow_none",
        "Allow empty outputs (None)": "allow_none",
        "allow empty outputs": "allow_none",
    },
};
const COLOR_IMAGE = "#5aa9f0";
const COLOR_LINK_BORDER = "rgba(0,0,0,0.5)";
const COMFY_NATIVE_LINK_COLOR = "#9A9";
const LABELS = {
    image: TEXT.image,
    video: TEXT.video,
    audio: TEXT.audio,
};
const LOADERS = {
    image: { classType: "LoadImage", label: TEXT.loadImage },
    video: { classType: "LoadVideo", label: TEXT.loadVideo },
    audio: { classType: "LoadAudio", label: TEXT.loadAudio },
};

/* 「无限段落顺序生成（全局设置）」用：分辨率的像素总量、宽高比和对齐步长，跟 Python 的
   RESOLUTION_MEGAPIXELS / ASPECT_RATIOS / h3.CANVAS_MULTIPLE 对齐，只用来算画布尺寸。 */
const CANVAS_MEGAPIXELS = {
    "360P": 0.2,
    "416P": 0.3,
    "480P": 0.4,
    "540P": 0.5,
    "640P": 0.7,
    "720P": 0.9,
    "768P": 1.0,
    "832P": 1.2,
    "928P": 1.5,
    "1024P": 1.8,
    "1080P": 2.0,
};
const CANVAS_ASPECT_RATIOS = {
    "1:1": [1, 1],
    "2:3": [2, 3],
    "3:2": [3, 2],
    "3:4": [3, 4],
    "4:3": [4, 3],
    "9:16": [9, 16],
    "16:9": [16, 9],
    "21:9": [21, 9],
};
const CANVAS_DIMENSION_MULTIPLE = 32;
const SEQUENCE_CANVAS_SIZE_ROW = 22;
/* 与视频段落常用的 512x296 成片预览保持同一宽高比。高度随节点宽度计算，
   不把视频硬塞进固定 150px 的小框里，也不会因为打开按钮/资源库自行改变节点宽度。 */
const SEQUENCE_STAGE_PREVIEW_ASPECT = 512 / 296;
const SEQUENCE_STAGE_PREVIEW_MIN_HEIGHT = 120;

let installed = false;
let patchedCanvas = false;
let patchedPrompt = false;
let linkMenu = null;
let createMenu = null;
let quickCreateCaptureCanvas = null;
let quickCreateCaptureCleanup = null;
let activePromptNode = null;
let activePromptRange = null;
let lastNativePromptControl = null;
let lastCapturedDropAt = 0;
let deferredCreateMenuPending = false;
let deferredCreateMenuToken = 0;
const videoThumbnailCache = new Map();
let mentionPreviewRefreshTimer = null;
let suppressNativeDropUntil = 0;
let nativeSearchSuppressStyle = null;
let releaseCreateMenuLinkHold = null;
let nativeThemeWatcherInstalled = false;
let lastVueNodesMode = null;

function installNativePromptControlTracking() {
    if (typeof document === "undefined" || document.__aicg3dNativePromptTrackingInstalled) return;
    document.__aicg3dNativePromptTrackingInstalled = true;
    const remember = (event) => {
        const target = event?.target;
        const control = target?.matches?.("textarea, input")
            ? target
            : target?.closest?.("textarea, input") || null;
        if (control && typeof control.selectionStart === "number") lastNativePromptControl = control;
    };
    document.addEventListener("focusin", remember, true);
    document.addEventListener("pointerdown", remember, true);
    document.addEventListener("input", remember, true);
    document.addEventListener("selectionchange", () => {
        const active = document.activeElement;
        if (active && typeof active.selectionStart === "number") lastNativePromptControl = active;
    }, true);
}

function nodeMatchesClass(node, className, displayName, installedMarker) {
    if (!node) return false;
    if (node.constructor?.prototype?.[installedMarker]) return true;
    /* 上游同名插件注册的节点实例不认：两套节点的类名一模一样，只比类名会让
       本插件的面板叠到上游那份节点上。 */
    const rawClass = String(node.comfyClass ?? node.type ?? node.constructor?.comfyClass ?? node.constructor?.type ?? "");
    if (rawClass && isUpstreamH3NodeId(rawClass, node.constructor?.nodeData || null)) return false;
    const candidates = [
        h3ClassName(node.comfyClass),
        h3ClassName(node.type),
        h3ClassName(node.constructor?.comfyClass),
        h3ClassName(node.constructor?.type),
        h3ClassName(node.constructor?.nodeData?.name),
        node.constructor?.nodeData?.display_name,
        node.title,
    ];
    return candidates.some((value) => value != null && [className, displayName].includes(String(value)));
}

function isAICG3DSkillsPromptNode(node) {
    const rawClass = String(node?.comfyClass ?? node?.type ?? node?.constructor?.comfyClass ?? node?.constructor?.type ?? "");
    return rawClass === AICG3D_SKILLS_PROMPT_CLASS || String(node?.title || "").includes(AICG3D_SKILLS_PROMPT_TITLE);
}


function isTarget(node) {
    return nodeMatchesClass(node, NODE_CLASS, TEXT.mainTitle, "__h3EasyNodeInstalled")
        || nodeMatchesClass(node, CONTEXT_SEGMENTS_CLASS, TEXT.contextSegmentsTitle, "__h3ContextSegmentsNodeInstalled")
        || nodeMatchesClass(node, SELECTED_VIDEO_CONTEXT_CLASS, TEXT.selectedVideoContextTitle, "__h3SelectedVideoContextNodeInstalled");
}

/* 「视频段落」「全局设置」不走主节点那套 mode / resolution 虚拟字段，所以故意不在
   isTarget 里；下面按类名 + 安装标记单独认这两个节点。 */
function isSequenceSegmentNode(node) {
    return nodeMatchesClass(node, SEQUENCE_SEGMENT_CLASS, null, "__h3SequenceSegmentInstalled");
}

function isSequenceGlobalNode(node) {
    return nodeMatchesClass(node, SEQUENCE_GLOBAL_CLASS, null, "__h3SequenceGlobalInstalled");
}

function isContextSegmentsNode(node) {
    return nodeMatchesClass(node, CONTEXT_SEGMENTS_CLASS, TEXT.contextSegmentsTitle, "__h3ContextSegmentsNodeInstalled");
}

function isSelectedVideoContextNode(node) {
    return nodeMatchesClass(node, SELECTED_VIDEO_CONTEXT_CLASS, TEXT.selectedVideoContextTitle, "__h3SelectedVideoContextNodeInstalled");
}
function isSimpleSwapContextNode(node) {
    return isSelectedVideoContextNode(node) && node?.properties?.[SIMPLE_SWAP_UI_PROP] === true;
}

function disableSimpleSwapPromptEditor(node) {
    if (!node) return;
    removePromptEditorWidgets(node);
    node.__h3EditorWrap?.remove?.();
    node.__h3Editor = null;
    node.__h3EditorWrap = null;
    node.__h3PromptEditorTools = null;
    node.__h3PromptViewButton = null;
    node.__h3DomWidget = null;
}

function selectedReplacementTarget(node) {
    const value = canonicalOption(
        "replacement_target",
        getWidgetValue(node, "replacement_target", REPLACEMENT_MULTI),
    );
    return [REPLACEMENT_PEOPLE, REPLACEMENT_BACKGROUND, REPLACEMENT_MULTI].includes(value)
        ? value
        : REPLACEMENT_MULTI;
}

function simpleReplacementPrompt(node, target) {
    const links = Array.isArray(node?.properties?.[LINKS_PROP]) ? node.properties[LINKS_PROP] : [];
    const imageCount = links.filter((link) => String(link?.media_type || "").toLowerCase() === "image").length;
    const description = String(getWidgetValue(node, "replacement_description", "") || "").trim();
    const existingPrompt = String(getWidgetValue(node, "prompt", "") || "").trim();
    if (target === REPLACEMENT_MULTI && (description || existingPrompt)) {
        return (description || existingPrompt)
            .replace(/图像\s*(\d+)/g, "<Picture $1>")
            .replace(/视频\s*(\d+)/g, "<Video $1>");
    }
    const picture = target === REPLACEMENT_BACKGROUND && imageCount >= 2 ? 2 : 1;
    const base = String(SIMPLE_REPLACEMENT_PROMPTS[target] || SIMPLE_REPLACEMENT_PROMPTS[REPLACEMENT_MULTI])
        .replace("<Picture 1>", `<Picture ${picture}>`);
    const prompt = description ? `${base} 补充要求：${description}` : base;
    return target === REPLACEMENT_PEOPLE
        ? `${prompt} 必须严格保持 <Picture 1> 中人物的脸部身份、五官比例和发型，不要生成另一个同风格人物。`
        : prompt;
}

function syncSimpleSwapSettings(node) {
    if (!isSimpleSwapContextNode(node)) return false;
    setConfiguredWidgetValue(node, "replacement_target", REPLACEMENT_MULTI);
    const target = selectedReplacementTarget(node);
    const prompt = simpleReplacementPrompt(node, target);
    setConfiguredWidgetValue(node, "mode", MODE_REFERENCE);
    setConfiguredWidgetValue(node, "prompt", prompt);
    setConfiguredWidgetValue(node, "segment_mode", SELECTED_VIDEO_SEGMENT_TIME_CUTS);
    setConfiguredWidgetValue(node, "segment_cuts", "");
    setConfiguredWidgetValue(node, "context_length", GUIDE_CONTEXT_FRAME_GRID[0]);
    setConfiguredWidgetValue(node, "continuity_mode", CONTINUITY_LATENT);
    setConfiguredWidgetValue(node, "advanced", false);
    setConfiguredWidgetValue(node, "keyframe_role", KEYFRAME_FIRST);
    setConfiguredWidgetValue(node, "ref_image_size", (target === REPLACEMENT_PEOPLE || target === REPLACEMENT_MULTI) ? REF_IMAGE_15K : REF_IMAGE_1K);
    setConfiguredWidgetValue(node, "reference_mention_mode", "index");
    setConfiguredWidgetValue(node, "prompt_optimizer_scene_guide", "none");
    setConfiguredWidgetValue(node, "context_prompt_optimizer_mode", "whole_sequence");
    setConfiguredWidgetValue(node, "context_prompt_optimizer_concurrency", 3);
    setConfiguredWidgetValue(node, "auto_cuts", true);
    setConfiguredWidgetValue(node, "snap_to_latent_grid", true);
    setConfiguredWidgetValue(node, "max_segments", 120);
    setConfiguredWidgetValue(node, "video_reference", target === REPLACEMENT_PEOPLE);
    setConfiguredWidgetValue(node, "face_anchor", target === REPLACEMENT_PEOPLE);
    setConfiguredWidgetValue(node, "source_reference_scale", target === REPLACEMENT_PEOPLE ? 0.15 : 0.34);
    setConfiguredWidgetValue(node, "cleanup_after_run", SELECTED_VIDEO_CLEANUP_DEFAULT);
    node.properties ||= {};
    node.properties[PROMPT_DOC_PROP] = {
        version: 1,
        text: prompt,
        parts: [{ type: "text", text: prompt }],
    };
    return true;
}

function orderSimpleSwapWidgets(node) {
    if (!isSimpleSwapContextNode(node) || !Array.isArray(node.widgets)) return false;
    const target = getWidget(node, "replacement_target");
    const seconds = getWidget(node, "segment_seconds");
    if (!target || !seconds) return false;
    const ordered = [
        target,
        getWidget(node, "prompt"),
        node.__h3DomWidget,
        getWidget(node, "replacement_total_seconds"),
        seconds,
        getWidget(node, "output_resolution"),
        getWidget(node, "output_aspect_ratio"),
        getWidget(node, "prompt_optimizer_settings"),
    ].filter(Boolean);
    const rest = node.widgets.filter((widget) => !ordered.includes(widget));
    const next = [...ordered, ...rest];
    if (next.every((widget, index) => node.widgets[index] === widget)) return false;
    node.widgets.splice(0, node.widgets.length, ...next);
    if (Array.isArray(node._widgets)) node._widgets.splice(0, node._widgets.length, ...next);
    node._widgetSlotsDirty = true;
    return true;
}

function isSelectedVideoContextSegmented(node) {
    if (!isSelectedVideoContextNode(node)) return false;
    const mode = canonicalOption(
        "selected_video_segment_mode",
        getWidgetValue(node, "segment_mode", SELECTED_VIDEO_SEGMENT_WHOLE),
    );
    return mode !== SELECTED_VIDEO_SEGMENT_WHOLE;
}

function isSegmentRefineNode(node) {
    return nodeMatchesClass(node, SEGMENT_REFINE_CLASS, TEXT.segmentRefineTitle, "__h3SegmentRefineInstalled");
}

function isRenderPass1Node(node) {
    return nodeMatchesClass(node, RENDER_PASS1_CLASS, TEXT.renderPass1Title, "__h3RenderPass1NodeInstalled");
}

function isRenderPass2Node(node) {
    return nodeMatchesClass(node, RENDER_PASS2_CLASS, TEXT.renderPass2Title, "__h3RenderPass2NodeInstalled");
}

function isFinalUpscaleNode(node) {
    return isFinalUpscalePackedNode(node)
        || isFinalSequenceUpscaleNode(node)
        || nodeMatchesClass(node, FINAL_UPSCALE_CLASS, TEXT.finalUpscaleTitle, "__h3FinalUpscaleNodeInstalled");
}

function isFinalUpscalePackedNode(node) {
    return nodeMatchesClass(
        node,
        FINAL_UPSCALE_PACKED_CLASS,
        TEXT.finalUpscalePackedTitle,
        "__h3FinalUpscalePackedNodeInstalled",
    );
}

function isFinalSequenceUpscaleNode(node) {
    return nodeMatchesClass(
        node,
        FINAL_SEQUENCE_UPSCALE_CLASS,
        TEXT.finalSequenceUpscaleTitle,
        "__h3FinalSequenceUpscaleNodeInstalled",
    );
}

function isSegmentSampleSetupNode(node) {
    return nodeMatchesClass(node, SEGMENT_SAMPLE_SETUP_CLASS, TEXT.segmentSampleSetupTitle, "__h3SegmentSampleSetupInstalled");
}

function isSegmentStepNode(node) {
    return nodeMatchesClass(node, SEGMENT_STEP_CLASS, TEXT.segmentStepTitle, "__h3SegmentStepInstalled");
}

function isSegmentCollectNode(node) {
    return nodeMatchesClass(node, SEGMENT_COLLECT_CLASS, TEXT.segmentCollectTitle, "__h3SegmentCollectInstalled");
}

function isLoader(node) {
    return nodeMatchesClass(node, LOADER_CLASS, TEXT.loaderTitle, "__h3EasyLoaderInstalled");
}

function isAdapter(node) {
    return nodeMatchesClass(node, ADAPTER_CLASS, TEXT.adapterTitle, "__h3EasyAdapterInstalled");
}

function isMediaBridge(node) {
    return nodeMatchesClass(node, MEDIA_BRIDGE_CLASS, TEXT.mediaBridgeTitle, "__h3EasyMediaBridgeInstalled");
}

function isMediaSplitter(node) {
    return nodeMatchesClass(node, MEDIA_SPLITTER_CLASS, TEXT.mediaSplitterTitle, "__h3EasyMediaSplitterInstalled");
}

function isMediaLoader(node) {
    return nodeMatchesClass(node, MEDIA_LOADER_CLASS, TEXT.mediaLoaderTitle, "__h3EasyMediaLoaderInstalled");
}

function isCharacterVoiceLibraryNode(node) {
    return nodeMatchesClass(node, CHARACTER_VOICE_LIBRARY_CLASS, "MiniMax H3 Aicg 角色音色库", "__h3CharacterVoiceLibraryInstalled");
}

function isMediaBridgeOutput(node, sourceSlot = 0, sourceType = "") {
    if (isMediaBridge(node) || isMediaLoader(node)) return true;
    const output = node?.outputs?.[Number(sourceSlot) || 0] || {};
    const type = String(sourceType || output.type || "").trim().toUpperCase();
    return type === MEDIA_BUNDLE_TYPE || String(output.name || "").toLowerCase() === "media_bundle";
}

function isOutput(node) {
    return nodeMatchesClass(node, OUTPUT_CLASS, TEXT.outputTitle, "__h3EasyOutputInstalled");
}

function mediaBridgeGroupForInput(name) {
    const match = /^(image|video|audio)_(\d+)$/.exec(String(name || ""));
    if (!match) return null;
    return { type: match[1], index: Number(match[2]) };
}

function isMediaBridgeManagedInputName(name) {
    return Boolean(mediaBridgeGroupForInput(name));
}

function mediaBridgeCount(node, group) {
    const raw = Number(getWidget(node, group.count)?.value);
    if (!Number.isFinite(raw)) return 0;
    return Math.max(0, Math.min(group.max, Math.floor(raw)));
}

function desiredMediaBridgeInputNames(node) {
    const names = [];
    for (const group of MEDIA_BRIDGE_GROUPS) {
        for (let index = 1; index <= mediaBridgeCount(node, group); index += 1) {
            names.push(`${group.type}_${index}`);
        }
    }
    return names;
}

function clampMediaBridgeWidgetValue(widget, group, value) {
    if (!widget) return 0;
    const parsed = Number.parseInt(value ?? widget.value ?? 0, 10);
    const clamped = Number.isFinite(parsed) ? Math.max(0, Math.min(group.max, parsed)) : 0;
    widget.value = clamped;
    return clamped;
}

function mediaBridgeInputLabel(name) {
    const parsed = mediaBridgeGroupForInput(name);
    if (!parsed) return String(name || "");
    const label = TEXT[parsed.type] || parsed.type;
    return `${label} ${parsed.index}`;
}

function findInputByName(node, name) {
    return (node?.inputs || []).find((input) => input?.name === name) || null;
}

/* Nodes 2.0 与画布模式都要求「提示词行」有一个可连线输入点。
   把原生 prompt 输入槽指向 DOM 编辑器 widget 后：
   1) 前端 buildSlotMetadata 会按 widget.name 注册槽位，编辑器行左侧出现 dot-only 输入点；
   2) litegraph 的 _arrangeWidgetInputSlots 会把该槽位坐标对齐到编辑器行。
   连线依然落在 inputs[prompt] 上（后端本就支持 prompt 被连线驱动），不需要改后端。 */
function promptEditorSlotWidget(node) {
    const widget = node?.__h3DomWidget;
    if (!widget || !Array.isArray(node?.widgets) || !node.widgets.includes(widget)) return null;
    return widget;
}

function markWidgetSlotLayoutDirty(node) {
    if (!node) return;
    node._widgetSlotsDirty = true;
    refreshVueNodeWidgets(node);
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
}

function bindPromptSlotToEditorWidget(node) {
    const input = promptInputSlot(node);
    const domWidget = promptEditorSlotWidget(node);
    if (!input || !domWidget) return false;
    if (input.widget === domWidget) return true;
    if (!input.__h3NativeWidget) input.__h3NativeWidget = input.widget || getWidget(node, "prompt") || null;
    input.widget = domWidget;
    markWidgetSlotLayoutDirty(node);
    return true;
}

function unbindPromptSlotFromEditorWidget(node) {
    const input = promptInputSlot(node);
    if (!input || !input.__h3NativeWidget) return false;
    if (input.widget !== input.__h3NativeWidget) {
        input.widget = input.__h3NativeWidget;
        input.__h3NativeWidget = null;
        markWidgetSlotLayoutDirty(node);
        return true;
    }
    input.__h3NativeWidget = null;
    return false;
}

function removeMediaBridgeInputAt(node, index) {
    if (typeof node.removeInput === "function") {
        node.removeInput(index);
        return;
    }
    if (node.inputs?.[index]?.link != null) node.disconnectInput?.(index);
    node.inputs?.splice(index, 1);
}

function updateMediaBridgeInputLinkTargets(node) {
    const graph = node?.graph || app.graph;
    if (!graph || !Array.isArray(node?.inputs)) return;
    node.inputs.forEach((input, index) => {
        if (input?.link == null) return;
        const link = getNativeGraphLink(graph, input.link);
        if (link) link.target_slot = index;
    });
}

function rebuildMediaBridgeInputs(node, desiredNames) {
    const desired = new Set(desiredNames);
    const desiredOrder = new Map(desiredNames.map((name, index) => [name, index]));
    const seen = new Set();
    const removeSlots = [];

    for (let index = 0; index < (node.inputs || []).length; index += 1) {
        const input = node.inputs[index];
        if (!isMediaBridgeManagedInputName(input?.name)) continue;
        if (!desired.has(input.name) || seen.has(input.name)) removeSlots.push(index);
        else seen.add(input.name);
    }
    for (const slot of removeSlots.reverse()) removeMediaBridgeInputAt(node, slot);

    let changed = removeSlots.length > 0;
    for (const name of desiredNames) {
        if (findInputByName(node, name)) continue;
        if (typeof node.addInput === "function") node.addInput(name, "*");
        else {
            node.inputs ||= [];
            node.inputs.push({ name, type: "*", link: null });
        }
        changed = true;
    }

    const managed = [];
    const unmanaged = [];
    for (const input of node.inputs || []) {
        if (!isMediaBridgeManagedInputName(input?.name)) {
            unmanaged.push(input);
            continue;
        }
        if (!desired.has(input.name)) continue;
        input.type ||= "*";
        const label = mediaBridgeInputLabel(input.name);
        setLocalizedSlotLabel(input, label);
        input.display_name = label;
        managed.push(input);
    }
    managed.sort((a, b) => desiredOrder.get(a.name) - desiredOrder.get(b.name));
    const sorted = [...managed, ...unmanaged];
    const orderChanged = sorted.length !== (node.inputs || []).length
        || sorted.some((input, index) => input !== node.inputs[index]);
    if (changed || orderChanged) {
        node.inputs ||= [];
        node.inputs.splice(0, node.inputs.length, ...sorted);
        updateMediaBridgeInputLinkTargets(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        node.graph?.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
        return true;
    }
    return false;
}

function mediaBridgeSignature(node) {
    return MEDIA_BRIDGE_GROUPS.map((group) => mediaBridgeCount(node, group)).join(":");
}

function updateMediaBridgeWidgets(node, options = {}) {
    if (!node || node.__h3MediaBridgeUpdating) return false;
    node.__h3MediaBridgeUpdating = true;
    try {
        const desiredNames = desiredMediaBridgeInputNames(node);
        const signature = mediaBridgeSignature(node);
        if (!options.force && node.__h3MediaBridgeSignature === signature) return false;
        node.__h3MediaBridgeSignature = signature;
        const changed = rebuildMediaBridgeInputs(node, desiredNames);
        localizeNodeInstance(node);
        refreshVueNodeWidgets(node);
        if (changed) repairNodeLayout(node);
        return changed;
    } finally {
        node.__h3MediaBridgeUpdating = false;
    }
}

function trimMediaBridgeNodeDataInputs(nodeData) {
    if (!nodeData?.input) return;
    const managed = /^(image|video|audio)_\d+$/;
    for (const section of ["required", "optional"]) {
        if (!nodeData.input[section] || typeof nodeData.input[section] !== "object") continue;
        for (const name of Object.keys(nodeData.input[section])) {
            if (managed.test(name)) delete nodeData.input[section][name];
        }
    }
    if (Array.isArray(nodeData.input_order?.required)) {
        nodeData.input_order.required = nodeData.input_order.required.filter((name) => !managed.test(String(name)));
    }
    if (Array.isArray(nodeData.input_order?.optional)) {
        nodeData.input_order.optional = nodeData.input_order.optional.filter((name) => !managed.test(String(name)));
    }
}

/* 成片高清节点只把「显示值」中文化；实际提交到 Python 的枚举值会在
   graphToPrompt 里统一转回稳定值，工作流和 API 都不会收到中文别名。 */
const FINAL_UPSCALE_COMBO_DEFS = Object.freeze({
    upscale_device: Object.freeze({ cuda: "GPU（CUDA）", cpu: "CPU" }),
    upscale_precision: Object.freeze({
        fp16: "FP16 半精度",
        bf16: "BF16 混合精度",
        fp32: "FP32 全精度",
    }),
    repair_color_correction: Object.freeze({
        lab: "LAB 色彩",
        wavelet: "小波",
        wavelet_adaptive: "自适应小波",
        hsv: "HSV 色相",
        adain: "AdaIN 风格",
        none: "不校准",
    }),
    repair_quality: Object.freeze({
        ULTRA: "超高质量",
        HIGH: "高质量",
        MEDIUM: "中等质量",
        LOW: "低质量",
    }),
    repair_device: Object.freeze({ cuda: "GPU（CUDA）", cpu: "CPU" }),
    repair_offload_device: Object.freeze({ cpu: "CPU", none: "不卸载" }),
});

function canonicalFinalUpscaleOption(name, value) {
    const raw = String(value ?? "");
    const definition = FINAL_UPSCALE_COMBO_DEFS[name];
    if (!definition) return raw;
    for (const [key, label] of Object.entries(definition)) {
        if (raw === key || raw === label) return key;
    }
    return raw;
}

function localizeFinalUpscaleCombo(widget) {
    const name = String(widget?.name || "");
    const definition = FINAL_UPSCALE_COMBO_DEFS[name];
    if (!widget || !definition) return false;
    const current = canonicalFinalUpscaleOption(name, widget.value);
    widget.options ||= {};
    widget.options.values = Object.values(definition);
    widget.value = definition[current] ?? widget.value;
    if (widget._state) widget._state.value = widget.value;
    widget.__h3FinalOptionName = name;
    return true;
}

function canonicalOption(name, value) {
    const raw = String(value ?? "");
    const alias = OPTION_ALIASES[name]?.[raw];
    if (alias !== undefined) return alias;
    const definition = OPTION_DEFS[name];
    if (definition) {
        for (const [key, label] of Object.entries(definition)) {
            if (raw === key || raw === label) return key;
        }
    }
    return raw;
}

function canonicalPromptGuide(value) {
    const raw = String(value ?? "");
    const found = PROMPT_GUIDES.find((item) => raw === item.value || raw === item.zh || raw === item.en);
    return found?.value || "none";
}

function promptGuideLanguage(value) {
    return String(value || "en").toLowerCase() === "zh" ? "zh" : "en";
}

function promptGuidesForLanguage(language) {
    const normalized = promptGuideLanguage(language);
    return PROMPT_GUIDES.filter((item) => !Array.isArray(item.languages) || item.languages.includes(normalized));
}

function promptGuideOptionsForLanguage(language) {
    return Object.fromEntries(
        promptGuidesForLanguage(language).map((item) => [item.value, ZH_BROWSER ? item.zh : item.en]),
    );
}

function promptGuideGraphs() {
    return renderProgressGraphs();
}

/** 把接口返回的一条方案整理成下拉要的形状；缺 id 的直接丢掉。 */
function normalizePromptGuideEntry(raw) {
    const value = String(raw?.id ?? "").trim();
    if (!value) return null;
    const fallbackName = String(raw?.name ?? "").trim() || value;
    const nameZh = String(raw?.name_zh ?? "").trim() || fallbackName;
    const nameEn = String(raw?.name_en ?? "").trim() || fallbackName;
    const languages = Array.isArray(raw?.languages) && raw.languages.length
        ? [...new Set(raw.languages.map((item) => promptGuideLanguage(item)))]
        : ["zh", "en"];
    return { value, zh: nameZh, en: nameEn, languages };
}

/** 列表变化后，把画布上已有的方案控件重新指向新选项。 */
function applyPromptGuideOptions() {
    for (const graph of promptGuideGraphs()) {
        for (const node of graph?._nodes || []) {
            for (const widget of node?.widgets || []) {
                if (!PROMPT_GUIDE_WIDGETS.includes(widget?.name)) continue;
                localizeComboWidget(widget, node);
            }
        }
    }
}

/** 用 prompt_guides/ 目录的真实内容替换内置列表：用户增删文件夹即时生效。 */
async function refreshPromptGuides() {
    const response = await api.fetchApi(PROMPT_GUIDE_ENDPOINT);
    if (!response.ok) throw new Error(`${PROMPT_GUIDE_ENDPOINT} -> HTTP ${response.status}`);
    const payload = await response.json();
    const guides = (payload?.guides || []).map(normalizePromptGuideEntry).filter(Boolean);
    if (!guides.length) return false;
    PROMPT_GUIDES.splice(0, PROMPT_GUIDES.length, ...guides);
    applyPromptGuideOptions();
    return true;
}

function canonicalPromptGuideForLanguage(value, language) {
    const raw = String(value ?? "");
    const found = promptGuidesForLanguage(language).find(
        (item) => raw === item.value || raw === item.zh || raw === item.en,
    );
    return found?.value || "none";
}

function localizeComboWidget(widget, node = null) {
    const name = String(widget?.name || "");
    if (name === "prompt_optimizer_scene_guide") {
        const current = canonicalPromptGuide(widget?.value);
        widget.options ||= {};
        widget.options.values = PROMPT_GUIDES.map((item) => ZH_BROWSER ? item.zh : item.en);
        widget.value = PROMPT_GUIDES.find((item) => item.value === current)?.[ZH_BROWSER ? "zh" : "en"] || widget.value;
        widget.__h3PromptGuideLocalized = true;
        return;
    }
    let definition = name === "segment_mode"
        ? OPTION_DEFS.selected_video_segment_mode
        : OPTION_DEFS[name];
    if (name === "mode" && node) {
        definition = isContextSegmentsNode(node)
            ? { [MODE_SEGMENTS]: OPTION_DEFS.mode[MODE_SEGMENTS] }
            : {
                [MODE_REFERENCE]: OPTION_DEFS.mode[MODE_REFERENCE],
                [MODE_T2VA]: OPTION_DEFS.mode[MODE_T2VA],
                [MODE_I2VA]: OPTION_DEFS.mode[MODE_I2VA],
                [MODE_FL2VA]: OPTION_DEFS.mode[MODE_FL2VA],
                [MODE_L2VA]: OPTION_DEFS.mode[MODE_L2VA],
                [MODE_IMAGE]: OPTION_DEFS.mode[MODE_IMAGE],
                [MODE_DIGITAL_HUMAN]: OPTION_DEFS.mode[MODE_DIGITAL_HUMAN],
            };
    }
    if (!widget || !definition) return;
    const current = canonicalOption(name, widget.value);
    widget.__h3OptionName = name;
    widget.options ||= {};
    widget.options.values = Object.values(definition);
    widget.value = definition[current] ?? widget.value;
}

function isNoneModelValue(value) {
    const normalized = String(value ?? "").trim().toLowerCase();
    return normalized === "none" || normalized === "\u65e0";
}

function localizeOptionalModelWidget(widget) {
    if (!widget) return;
    widget.options ||= {};
    const values = Array.isArray(widget.options.values) ? widget.options.values : [];
    widget.options.values = [...new Set(values.map((value) => isNoneModelValue(value) ? TEXT.noneModel : value))];
    if (isNoneModelValue(widget.value)) widget.value = TEXT.noneModel;
}

function setLocalizedSlotLabel(slot, label) {
    if (!slot || !label) return;
    slot.label = label;
    slot.localized_name = label;
}

function localizeFinalUpscaleWidgets(node) {
    if (!node) return false;
    const combined = isFinalSequenceUpscaleNode(node);
    const packed = isFinalUpscalePackedNode(node) || combined;
    node.title = combined
        ? TEXT.finalSequenceUpscaleTitle
        : packed
            ? TEXT.finalUpscalePackedTitle
            : TEXT.finalUpscaleTitle;
    const labels = {
        refiner_lora: TEXT.finalUpscaleRefinerLora,
        show_advanced_settings: TEXT.finalUpscaleAdvancedSettings,
        filename_prefix: TEXT.finalUpscalePrefix,
        second_pass: TEXT.finalUpscaleSecondPass,
        latent_upscale_model: TEXT.finalUpscaleLatentModel,
        upscale_mode: TEXT.finalUpscaleMode,
        upscale_scale: TEXT.finalUpscaleScale,
        target_width: TEXT.finalUpscaleTargetWidth,
        target_height: TEXT.finalUpscaleTargetHeight,
        upscale_device: TEXT.finalUpscaleDevice,
        upscale_precision: TEXT.finalUpscalePrecision,
        sampler_name: TEXT.samplerName,
        scheduler: TEXT.schedulerLabel,
        steps: TEXT.finalUpscaleSteps,
        second_pass_denoise: TEXT.finalUpscaleDenoise,
        second_pass_seed: TEXT.finalUpscaleSeed,
        tiled_sampling: TEXT.finalUpscaleTiled,
        tile_width: TEXT.tileWidth,
        tile_height: TEXT.tileHeight,
        tile_overlap: TEXT.tileOverlap,
        tile_fade: TEXT.tileFade,
        repair_engine: TEXT.finalUpscaleRepairEngine,
        repair_model: TEXT.finalUpscaleRepairModel,
        repair_scale: TEXT.finalUpscaleRepairScale,
        repair_batch_size: TEXT.finalUpscaleRepairBatch,
        repair_temporal_overlap: TEXT.finalUpscaleRepairOverlap,
        repair_color_correction: TEXT.finalUpscaleRepairColor,
        repair_quality: TEXT.finalUpscaleRepairQuality,
        repair_device: TEXT.finalUpscaleRepairDevice,
        repair_blocks_to_swap: TEXT.finalUpscaleRepairBlocks,
        repair_offload_device: TEXT.finalUpscaleRepairOffload,
        repair_vae_tiling: TEXT.finalUpscaleRepairVaeTiling,
        lock_source_exposure: TEXT.finalUpscaleExposureLock,
        max_window_frames: TEXT.finalUpscaleWindowFrames,
        window_overlap_frames: TEXT.finalUpscaleWindowOverlap,
        sample_preview: TEXT.finalUpscalePreview,
        preview_interval: TEXT.finalUpscalePreviewInterval,
        cleanup_after_run: TEXT.finalUpscaleCleanup,
        relay_vsr_enabled: TEXT.finalUpscaleRelayEnabled,
        relay_vsr_model: TEXT.finalUpscaleRelayModel,
        relay_vsr_vae: TEXT.finalUpscaleRelayVae,
        relay_vsr_detail: TEXT.finalUpscaleRelayDetail,
        relay_lock_source_exposure: TEXT.finalUpscaleRelayExposureLock,
    };
    for (const widget of node.widgets || []) {
        if (labels[widget.name]) widget.label = labels[widget.name];
        localizeFinalUpscaleCombo(widget);
    }
    for (const input of node.inputs || []) {
        if (input.name === "final_sequence") setLocalizedSlotLabel(input, TEXT.finalSequenceData);
        if (input.name === "final_segment") setLocalizedSlotLabel(input, TEXT.finalSegmentInput);
        if (input.name === "video") setLocalizedSlotLabel(input, TEXT.renderVideo);
        if (input.name === "h3_bundle") setLocalizedSlotLabel(input, TEXT.bundle);
        if (input.name === "model") setLocalizedSlotLabel(input, TEXT.outputModel);
    }
    const outputLabels = {
        video: TEXT.renderVideo,
        saved_file: ZH_BROWSER ? "保存路径" : "Saved file",
        seam_report: ZH_BROWSER ? "接缝报告" : "Seam report",
        upscale_report: ZH_BROWSER ? "高清处理报告" : "Upscale report",
    };
    for (const output of node.outputs || []) {
        const label = outputLabels[String(output?.name || "").toLowerCase()];
        if (label) setLocalizedSlotLabel(output, label);
    }
    return true;
}

function localizeNodeInstance(node) {
    if (!node) return;
    if (isFinalUpscaleNode(node)) {
        localizeFinalUpscaleWidgets(node);
        return;
    }
    const isPass1 = nodeMatchesClass(node, RENDER_PASS1_CLASS, TEXT.renderPass1Title, "__h3RenderPass1NodeInstalled");
    const isPass2 = nodeMatchesClass(node, RENDER_PASS2_CLASS, TEXT.renderPass2Title, "__h3RenderPass2NodeInstalled");
    const isRenderAccel = nodeMatchesClass(node, RENDER_ACCEL_CLASS, TEXT.renderAccelTitle, "__h3RenderNodeInstalled");
    if (isPass1 || isPass2 || isRenderAccel || nodeMatchesClass(node, RENDER_CLASS, TEXT.renderTitle, "__h3RenderNodeInstalled")) {
        node.title = isPass1 ? TEXT.renderPass1Title : isPass2 ? TEXT.renderPass2Title : isRenderAccel ? TEXT.renderAccelTitle : TEXT.renderTitle;
        const widgetLabels = {
            noise_seed: TEXT.seedLabel,
            sampler_name: TEXT.samplerName,
            scheduler: TEXT.schedulerLabel,
            steps: TEXT.stepsLabel,
            denoise: TEXT.denoiseLabel,
            cleanup_after_run: TEXT.cleanupLabel,
            show_advanced_inputs: TEXT.showAdvancedInputsLabel,
            decode_first_pass: TEXT.decodeFirstPassLabel,
            guide_frame_idx: TEXT.guideFrameLabel,
            digital_human_selflift: TEXT.digitalHumanSelfLiftLabel,
            digital_human_cfg: TEXT.digitalHumanCfgLabel,
            digital_human_transition_step: TEXT.digitalHumanTransitionLabel,
            digital_human_lowres_scale: TEXT.digitalHumanLowresScaleLabel,
            digital_human_upscaler_model: TEXT.digitalHumanUpscalerLabel,
            digital_human_upscale_scale: TEXT.digitalHumanUpscaleScaleLabel,
            digital_human_refiner_lora: TEXT.digitalHumanRefinerLoraLabel,
            relay_vsr_enabled: TEXT.finalUpscaleRelayEnabled,
            relay_vsr_model: TEXT.finalUpscaleRelayModel,
            relay_vsr_vae: TEXT.finalUpscaleRelayVae,
            relay_vsr_detail: TEXT.finalUpscaleRelayDetail,
            relay_lock_source_exposure: TEXT.finalUpscaleRelayExposureLock,
            custom_sigmas_enabled: TEXT.customSigmasEnabled,
            custom_sigmas_string: TEXT.customSigmasString,
            custom_sigmas_steps: TEXT.customSigmasSteps,
            second_pass_seed: TEXT.pass2SeedLabel,
            second_pass_denoise: TEXT.pass2DenoiseLabel,
            tiled_sampling: TEXT.pass2TiledLabel,
            tile_width: TEXT.tileWidth,
            tile_height: TEXT.tileHeight,
            tile_overlap: TEXT.tileOverlap,
            tile_fade: TEXT.tileFade,
            sample_preview: TEXT.samplePreviewLabel,
            preview_interval: TEXT.previewIntervalLabel,
            latent_upscale_model: TEXT.upscalerModel,
            upscale_scale: TEXT.upscalerScale,
            upscale_mode: TEXT.upscaleMode,
            target_width: TEXT.targetWidth,
            target_height: TEXT.targetHeight,
            upscale_device: TEXT.upscalerDevice,
            upscale_precision: TEXT.upscalerPrecision,
            upscale_chunking: TEXT.upscalerChunking,
            output_first_pass: TEXT.outputFirstPassLabel,
            repair_engine: TEXT.pass2RepairEngine,
            repair_model: TEXT.pass2RepairModel,
            repair_scale: TEXT.pass2RepairScale,
            repair_batch_size: TEXT.pass2RepairBatch,
            repair_temporal_overlap: TEXT.pass2RepairOverlap,
            repair_color_correction: TEXT.pass2RepairColor,
            repair_quality: TEXT.pass2RepairQuality,
            repair_device: TEXT.pass2RepairDevice,
            repair_blocks_to_swap: TEXT.pass2RepairBlocks,
            repair_offload_device: TEXT.pass2RepairOffload,
            repair_vae_tiling: TEXT.pass2RepairVaeTiling,
        };
        for (const widget of node.widgets || []) {
            if (widgetLabels[widget.name]) widget.label = widgetLabels[widget.name];
            localizeComboWidget(widget, node);
        }
        for (const input of node.inputs || []) {
            if (input.name === "h3_context") setLocalizedSlotLabel(input, TEXT.outputContext);
            if (input.name === "model") setLocalizedSlotLabel(input, TEXT.outputModel);
            if (input.name === "pass1") setLocalizedSlotLabel(input, TEXT.renderPass1Data);
            if (input.name === "sampler") setLocalizedSlotLabel(input, TEXT.externalSampler);
            if (input.name === "sigmas") setLocalizedSlotLabel(input, TEXT.externalSigmas);
            if (input.name === "guide_image") setLocalizedSlotLabel(input, TEXT.guideImageLabel);
            if (input.name === "guide_audio") setLocalizedSlotLabel(input, TEXT.guideAudioLabel);
            if (input.name === "digital_human_lowres_model") setLocalizedSlotLabel(input, TEXT.digitalHumanLowresModelLabel);
            if (input.name === "digital_human_highres_model") setLocalizedSlotLabel(input, TEXT.digitalHumanHighresModelLabel);
        }
        for (const output of node.outputs || []) {
            const outputName = String(output.name || "").toLowerCase();
            if (outputName === "video") setLocalizedSlotLabel(output, isPass1 ? TEXT.renderFirstPassVideo : TEXT.renderVideo);
            if (outputName === "pass1") setLocalizedSlotLabel(output, TEXT.renderPass1Data);
            if (outputName === "first_pass_video") setLocalizedSlotLabel(output, TEXT.renderFirstPassVideo);
            if (outputName === "pass_data") setLocalizedSlotLabel(output, TEXT.renderPass2Data);
        }
        if (isPass1 && Array.isArray(node.inputs)) {
            const modelIndex = node.inputs.findIndex((input) => input?.name === "model");
            const contextIndex = node.inputs.findIndex((input) => input?.name === "h3_context");
            if (modelIndex > contextIndex && contextIndex >= 0) {
                const [modelInput] = node.inputs.splice(modelIndex, 1);
                const nextContextIndex = node.inputs.findIndex((input) => input?.name === "h3_context");
                node.inputs.splice(nextContextIndex, 0, modelInput);
                if (Array.isArray(node._inputs) && node._inputs !== node.inputs) {
                    const rawModelIndex = node._inputs.findIndex((input) => input?.name === "model");
                    if (rawModelIndex >= 0) {
                        const [rawModelInput] = node._inputs.splice(rawModelIndex, 1);
                        const rawContextIndex = node._inputs.findIndex((input) => input?.name === "h3_context");
                        node._inputs.splice(rawContextIndex, 0, rawModelInput);
                    }
                }
                node._widgetSlotsDirty = true;
                node.setDirtyCanvas?.(true, true);
            }
        }
        if (!isPass1 && !isPass2) {
            const upscaler = getWidget(node, "digital_human_upscaler_model");
            const choices = Array.isArray(upscaler?.options?.values) ? upscaler.options.values : [];
            const v2 = choices.find((value) => String(value).includes("minimax_h3_latent_upscaler_3d_fp16_V2"));
            const v1 = choices.find((value) => String(value) === "minimax_h3_latent_upscaler_3d_fp16.safetensors");
            if (v2 && (!upscaler.value || String(upscaler.value) === v1)) upscaler.value = v2;
        }
        return;
    }
    if (isMediaSplitter(node)) {
        node.title = TEXT.mediaSplitterTitle;
        const countLabels = {
            image_count: TEXT.imageCount,
            video_count: TEXT.videoCount,
            audio_count: TEXT.audioCount,
            empty_output_mode: TEXT.mediaSplitterEmptyOutputMode,
        };
        for (const widget of node.widgets || []) {
            if (countLabels[widget.name]) widget.label = countLabels[widget.name];
            localizeComboWidget(widget, node);
        }
        for (const input of node.inputs || []) {
            if (input.name === "media_bundle") setLocalizedSlotLabel(input, TEXT.mediaBundle);
        }
        for (const output of node.outputs || []) {
            if (mediaSplitterGroupForOutput(output.name)) {
                setLocalizedSlotLabel(output, mediaSplitterOutputLabel(output.name));
            }
        }
        return;
    }
    if (isMediaLoader(node)) {
        node.title = TEXT.mediaLoaderTitle;
        const outputLabels = { media_bundle: TEXT.mediaBundle };
        for (const output of node.outputs || []) {
            const key = String(output.name || "").toLowerCase();
            if (outputLabels[key]) setLocalizedSlotLabel(output, outputLabels[key]);
        }
        return;
    }
    if (isMediaBridge(node)) {
        node.title = TEXT.mediaBridgeTitle;
        const countLabels = {
            image_count: TEXT.imageCount,
            video_count: TEXT.videoCount,
            audio_count: TEXT.audioCount,
        };
        for (const widget of node.widgets || []) {
            if (countLabels[widget.name]) widget.label = countLabels[widget.name];
        }
        for (const input of node.inputs || []) {
            if (isMediaBridgeManagedInputName(input.name)) setLocalizedSlotLabel(input, mediaBridgeInputLabel(input.name));
        }
        for (const output of node.outputs || []) {
            if (String(output.name || "").toLowerCase() === "media_bundle") setLocalizedSlotLabel(output, TEXT.mediaBundle);
        }
        return;
    }
    if (isLoader(node)) {
        node.title = TEXT.loaderTitle;
        const labels = { fl2va_model: TEXT.fl2vaModel, ref2va_model: TEXT.ref2vaModel, text_encoder: TEXT.textEncoder, video_vae: TEXT.videoVae, audio_vae: TEXT.audioVae, non_h3_policy: TEXT.nonH3Policy };
        for (const widget of node.widgets || []) {
            if (labels[widget.name]) widget.label = labels[widget.name];
            if (widget.name === "fl2va_model" || widget.name === "ref2va_model") localizeOptionalModelWidget(widget);
        }
        for (const input of node.inputs || []) if (labels[input.name]) setLocalizedSlotLabel(input, labels[input.name]);
        return;
    }
    if (isAdapter(node)) {
        node.title = TEXT.adapterTitle;
        const labels = { fl2va_model: TEXT.fl2vaModel, ref2va_model: TEXT.ref2vaModel, text_encoder: TEXT.textEncoder, video_vae: TEXT.videoVae, audio_vae: TEXT.audioVae };
        for (const input of node.inputs || []) if (labels[input.name]) setLocalizedSlotLabel(input, labels[input.name]);
        for (const output of node.outputs || []) if (String(output.name || "").toLowerCase() === "h3_bundle") setLocalizedSlotLabel(output, TEXT.bundle);
        return;
    }
    if (isOutput(node)) {
        node.title = TEXT.outputTitle;
        for (const input of node.inputs || []) {
            if (input.name === "h3_context") setLocalizedSlotLabel(input, TEXT.outputContext);
        }
        const outputLabels = { positive: TEXT.outputConditioning, latent: TEXT.outputLatent, video_vae: TEXT.outputVideoVae, audio_vae: TEXT.outputAudioVae, fps: TEXT.outputFps };
        for (const output of node.outputs || []) {
            const key = String(output.name || "").toLowerCase();
            if (outputLabels[key]) setLocalizedSlotLabel(output, outputLabels[key]);
        }
        return;
    }
    if (nodeMatchesClass(node, EASY_SAMPLER_CLASS, TEXT.samplerTitle, "__h3EasySamplerInstalled")) {
        node.title = TEXT.samplerTitle;
        for (const widget of node.widgets || []) {
            if (widget.name === "seed") widget.label = TEXT.seedLabel;
        }
        const inputLabels = {
            h3_context: TEXT.outputContext,
            model: TEXT.outputModel,
            sampling_plan: TEXT.samplingPlan,
        };
        for (const input of node.inputs || []) {
            if (inputLabels[input.name]) setLocalizedSlotLabel(input, inputLabels[input.name]);
        }
        for (const output of node.outputs || []) {
            if (output.name === "sampled_latent") setLocalizedSlotLabel(output, TEXT.sampledLatent);
        }
        return;
    }
    if (nodeMatchesClass(node, SELFLIFT_STRATEGY_CLASS, TEXT.selfLiftTitle, "__h3SelfLiftStrategyInstalled")) {
        node.title = TEXT.selfLiftTitle;
        const labels = {
            transition_step: TEXT.transitionStep,
            lowres_scale: TEXT.lowresScale,
            upscaler_model: TEXT.upscalerModel,
            advanced: TEXT.advanced,
            cfg: TEXT.cfg,
            rho: TEXT.rho,
            w_min: TEXT.wMin,
            w_max: TEXT.wMax,
            upscaler_device: TEXT.upscalerDevice,
            upscaler_precision: TEXT.upscalerPrecision,
            upscaler_chunking: TEXT.upscalerChunking,
        };
        for (const widget of node.widgets || []) {
            if (labels[widget.name]) widget.label = labels[widget.name];
            if (widget.name === "upscaler_model") localizeOptionalModelWidget(widget);
        }
        for (const output of node.outputs || []) {
            if (output.name === "sampling_plan") setLocalizedSlotLabel(output, TEXT.samplingPlan);
        }
        return;
    }
    if (nodeMatchesClass(node, SEGMENT_RENDER_CLASS, TEXT.segmentRenderTitle, "__h3SegmentRenderInstalled")) {
        node.title = TEXT.segmentRenderTitle;
        const widgetLabels = { seed: TEXT.seedLabel, segment_seeds: TEXT.segmentSeeds };
        for (const widget of node.widgets || []) {
            if (widgetLabels[widget.name]) widget.label = widgetLabels[widget.name];
        }
        const inputLabels = { h3_context: TEXT.outputContext, model: TEXT.outputModel, sampling_plan: TEXT.samplingPlan };
        for (const input of node.inputs || []) {
            if (inputLabels[input.name]) setLocalizedSlotLabel(input, inputLabels[input.name]);
        }
        const outputLabels = { segments: TEXT.segmentResult };
        for (const output of node.outputs || []) {
            if (outputLabels[output.name]) setLocalizedSlotLabel(output, outputLabels[output.name]);
        }
        return;
    }
    if (isSegmentStepNode(node)) {
        node.title = TEXT.segmentStepTitle;
        const widgetLabels = {
            seed: TEXT.seedLabel,
        };
        for (const widget of node.widgets || []) {
            if (widgetLabels[widget.name]) widget.label = widgetLabels[widget.name];
            localizeComboWidget(widget, node);
        }
        const inputLabels = {
            sample_setup: TEXT.segmentSampleSetupPort,
            previous_segment: TEXT.previousSegment,
            prompt_override: TEXT.promptOverride,
        };
        for (const input of node.inputs || []) {
            if (inputLabels[input.name]) setLocalizedSlotLabel(input, inputLabels[input.name]);
        }
        for (const output of node.outputs || []) {
            if (output.name === "segment") setLocalizedSlotLabel(output, TEXT.segmentResult);
        }
        return;
    }
    if (isSegmentSampleSetupNode(node)) {
        node.title = TEXT.segmentSampleSetupTitle;
        const inputLabels = {
            h3_context: TEXT.outputContext,
            model: TEXT.outputModel,
            sampling_plan: TEXT.samplingPlan,
        };
        for (const input of node.inputs || []) {
            if (inputLabels[input.name]) setLocalizedSlotLabel(input, inputLabels[input.name]);
        }
        for (const [index, output] of (node.outputs || []).entries()) {
            if (index === 0 || output.name === "setup" || output.name === "sample_setup") {
                setLocalizedSlotLabel(output, TEXT.segmentSampleSetupPort);
            }
        }
        return;
    }
    if (isSegmentCollectNode(node)) {
        node.title = TEXT.segmentCollectTitle;
        for (const input of node.inputs || []) {
            if (input.name === "final_segment") setLocalizedSlotLabel(input, TEXT.segmentResult);
        }
        for (const output of node.outputs || []) {
            if (output.name === "segments") setLocalizedSlotLabel(output, TEXT.segmentResult);
        }
        return;
    }
    if (nodeMatchesClass(node, SEGMENT_REFINE_CLASS, TEXT.segmentRefineTitle, "__h3SegmentRefineInstalled")) {
        node.title = TEXT.segmentRefineTitle;
        const widgetLabels = {
            refine_mode: TEXT.refineMode,
            refine_execution: TEXT.refineExecution,
            tile_width: TEXT.tileWidth,
            tile_height: TEXT.tileHeight,
            tile_overlap: TEXT.tileOverlap,
            tile_fade: TEXT.tileFade,
            segment_seeds: TEXT.segmentSeeds,
        };
        for (const widget of node.widgets || []) {
            if (widgetLabels[widget.name]) widget.label = widgetLabels[widget.name];
            localizeComboWidget(widget, node);
        }
        const inputLabels = { h3_context: TEXT.outputContext, segments: TEXT.segmentResult, model: TEXT.outputModel };
        for (const input of node.inputs || []) {
            if (inputLabels[input.name]) setLocalizedSlotLabel(input, inputLabels[input.name]);
        }
        const outputLabels = { refined_segments: TEXT.segmentResult };
        for (const output of node.outputs || []) {
            if (outputLabels[output.name]) setLocalizedSlotLabel(output, outputLabels[output.name]);
        }
        return;
    }
    if (nodeMatchesClass(node, SEGMENT_DECODE_CLASS, TEXT.segmentDecodeTitle, "__h3SegmentDecodeInstalled")) {
        node.title = TEXT.segmentDecodeTitle;
        for (const input of node.inputs || []) {
            if (input.name === "segments") setLocalizedSlotLabel(input, TEXT.segmentResult);
        }
        const outputLabels = { preview: TEXT.segmentPreview };
        for (const output of node.outputs || []) {
            if (outputLabels[output.name]) setLocalizedSlotLabel(output, outputLabels[output.name]);
        }
        return;
    }
    if (!isTarget(node)) return;
    node.title = isContextSegmentsNode(node)
        ? TEXT.contextSegmentsTitle
        : isSelectedVideoContextNode(node)
            ? TEXT.selectedVideoContextTitle
            : TEXT.mainTitle;
    const labels = { mode: TEXT.mode, prompt: TEXT.prompt, selected_video: TEXT.selectedVideoInput, segment_mode: TEXT.selectedVideoSegmentMode, segment_cuts: TEXT.selectedVideoTimeCuts, audio_mode: TEXT.audioMode, resolution: TEXT.resolution, aspect_ratio: TEXT.aspectRatio, width: TEXT.width, height: TEXT.height, seconds: TEXT.seconds, advanced: TEXT.advanced, prompt_optimizer_settings: `${TEXT.promptOptimizerSettings} · ${PROMPT_OPTIMIZER_UI_BUILD}`, prompt_optimizer_scene_guide: TEXT.promptOptimizerSceneGuide, context_prompt_optimizer_mode: TEXT.contextPromptOptimizerMode, context_prompt_optimizer_concurrency: TEXT.contextPromptOptimizerConcurrency, fps: TEXT.fps, keyframe_role: TEXT.keyframeRole, ref_image_size: TEXT.refImageSize, reference_mention_mode: TEXT.referenceMentionMode, segment_seconds: TEXT.segmentSeconds, context_length: TEXT.contextLength, continuity_mode: TEXT.continuityMode };
    labels.auto_cuts = TEXT.selectedVideoAutoCuts;
    labels.digital_human_rife = TEXT.digitalHumanRifeLabel;
    labels.digital_human_rife_model = TEXT.digitalHumanRifeModelLabel;
    labels.digital_human_rife_multiplier = TEXT.digitalHumanRifeMultiplierLabel;
    labels.digital_human_rife_fast_mode = TEXT.digitalHumanRifeFastLabel;
    labels.digital_human_rife_ensemble = TEXT.digitalHumanRifeEnsembleLabel;
    labels.digital_human_rife_clear_cache = TEXT.digitalHumanRifeCacheLabel;
    labels.snap_to_latent_grid = TEXT.selectedVideoAutoCutsSnap;
    labels.max_segments = TEXT.selectedVideoAutoCutsMax;
    labels.video_reference = TEXT.selectedVideoVideoReference;
    // 输出画布（分辨率 / 宽高比 / 宽 / 高）与收尾清理，只挂在「已选视频上下文」上。
    labels.output_resolution = TEXT.resolution;
    labels.output_aspect_ratio = TEXT.aspectRatio;
    labels.cleanup_after_run = TEXT.cleanupLabel;
    labels.source_reference_scale = TEXT.selectedVideoSourceScale;
    labels.face_anchor = TEXT.selectedVideoFaceAnchor;
    labels.replacement_target = TEXT.replacementTarget;
    labels.replacement_total_seconds = TEXT.replacementTotalSeconds;
    labels.replacement_description = TEXT.replacementDescription;
    for (const widget of node.widgets || []) {
        if (labels[widget.name]) widget.label = labels[widget.name];
        localizeComboWidget(widget, node);
    }
    if (isSimpleSwapContextNode(node)) {
        const target = getWidget(node, "replacement_target");
        if (target) {
            target.label = TEXT.replacementTarget;
            target.options ||= {};
            target.options.values = [TEXT.replacementMulti];
            target.value = TEXT.replacementMulti;
        }
        const seconds = getWidget(node, "segment_seconds");
        if (seconds) seconds.label = TEXT.simpleSegmentSeconds;
        const totalSeconds = getWidget(node, "replacement_total_seconds");
        if (totalSeconds) totalSeconds.label = TEXT.replacementTotalSeconds;
        const description = getWidget(node, "replacement_description");
        if (description) description.label = TEXT.replacementDescription;
        const optimizer = getWidget(node, "prompt_optimizer_settings");
        if (optimizer) optimizer.label = "提示词优化设置（模型在这里选择）";
    }
    for (const input of node.inputs || []) {
        if (input.name === "h3_bundle") setLocalizedSlotLabel(input, TEXT.bundle);
        if (input.name === "media") setLocalizedSlotLabel(input, TEXT.inputMedia);
        if (input.name === "selected_video") setLocalizedSlotLabel(input, TEXT.selectedVideoInput);
    }
    const outputLabels = { model: TEXT.outputModel, h3_context: TEXT.outputContext };
    for (const output of node.outputs || []) {
        const key = String(output.name || "").toLowerCase();
        if (outputLabels[key]) setLocalizedSlotLabel(output, outputLabels[key]);
    }
}

function localizeNodeDefinition(nodeData) {
    if (!nodeData || ![NODE_CLASS, CONTEXT_SEGMENTS_CLASS, SELECTED_VIDEO_CONTEXT_CLASS, LOADER_CLASS, ADAPTER_CLASS, MEDIA_LOADER_CLASS, MEDIA_BRIDGE_CLASS, MEDIA_SPLITTER_CLASS, OUTPUT_CLASS, EASY_SAMPLER_CLASS, SELFLIFT_STRATEGY_CLASS, SEGMENT_RENDER_CLASS, SEGMENT_SAMPLE_SETUP_CLASS, SEGMENT_STEP_CLASS, SEGMENT_COLLECT_CLASS, SEGMENT_REFINE_CLASS, SEGMENT_DECODE_CLASS, RENDER_CLASS, RENDER_PASS1_CLASS, RENDER_PASS2_CLASS, FINAL_UPSCALE_CLASS, FINAL_UPSCALE_PACKED_CLASS, FINAL_SEQUENCE_UPSCALE_CLASS].includes(h3ClassName(nodeData.name))) return;
    nodeData.display_name = h3ClassName(nodeData.name) === LOADER_CLASS
        ? TEXT.loaderTitle
        : h3ClassName(nodeData.name) === ADAPTER_CLASS
            ? TEXT.adapterTitle
            : h3ClassName(nodeData.name) === MEDIA_LOADER_CLASS
                ? TEXT.mediaLoaderTitle
            : h3ClassName(nodeData.name) === MEDIA_BRIDGE_CLASS
            ? TEXT.mediaBridgeTitle
            : h3ClassName(nodeData.name) === MEDIA_SPLITTER_CLASS
            ? TEXT.mediaSplitterTitle
            : h3ClassName(nodeData.name) === OUTPUT_CLASS
            ? TEXT.outputTitle
            : h3ClassName(nodeData.name) === EASY_SAMPLER_CLASS
            ? TEXT.samplerTitle
            : h3ClassName(nodeData.name) === SELFLIFT_STRATEGY_CLASS
            ? TEXT.selfLiftTitle
              : h3ClassName(nodeData.name) === SEGMENT_RENDER_CLASS
              ? TEXT.segmentRenderTitle
              : h3ClassName(nodeData.name) === SEGMENT_SAMPLE_SETUP_CLASS
              ? TEXT.segmentSampleSetupTitle
              : h3ClassName(nodeData.name) === SEGMENT_STEP_CLASS
             ? TEXT.segmentStepTitle
             : h3ClassName(nodeData.name) === SEGMENT_COLLECT_CLASS
             ? TEXT.segmentCollectTitle
             : h3ClassName(nodeData.name) === SEGMENT_REFINE_CLASS
            ? TEXT.segmentRefineTitle
            : h3ClassName(nodeData.name) === SEGMENT_DECODE_CLASS
            ? TEXT.segmentDecodeTitle
            : h3ClassName(nodeData.name) === CONTEXT_SEGMENTS_CLASS
            ? TEXT.contextSegmentsTitle
            : h3ClassName(nodeData.name) === SELECTED_VIDEO_CONTEXT_CLASS
            ? TEXT.selectedVideoContextTitle
            : h3ClassName(nodeData.name) === RENDER_CLASS
            ? TEXT.renderTitle
            : h3ClassName(nodeData.name) === RENDER_PASS1_CLASS
            ? TEXT.renderPass1Title
            : h3ClassName(nodeData.name) === RENDER_PASS2_CLASS
            ? TEXT.renderPass2Title
            : h3ClassName(nodeData.name) === FINAL_SEQUENCE_UPSCALE_CLASS
            ? TEXT.finalSequenceUpscaleTitle
            : h3ClassName(nodeData.name) === FINAL_UPSCALE_PACKED_CLASS
            ? TEXT.finalUpscalePackedTitle
            : h3ClassName(nodeData.name) === FINAL_UPSCALE_CLASS
            ? TEXT.finalUpscaleTitle
            : TEXT.mainTitle;
    nodeData.category = TEXT.category;
}

function getWidget(node, name) {
    return node?.widgets?.find((widget) => widget?.name === name) || null;
}

function getWidgetValue(node, name, fallback = "") {
    const widget = getWidget(node, name);
    return widget?.value ?? fallback;
}

function setWidgetValue(node, name, value) {
    const widget = getWidget(node, name);
    if (!widget) return false;
    widget.value = value;
    if (widget._state) widget._state.value = value;
    return true;
}

function toast(message, tone = "ok") {
    const severity = tone === "error" ? "error" : tone === "warn" ? "warn" : "success";
    try {
        const api = app?.extensionManager?.toast;
        if (api?.add) {
            api.add({ severity, summary: "AICG3D", detail: String(message || ""), life: 2600 });
            return true;
        }
    } catch (error) { /* fall through */ }
    console.info(`[AICG3D] ${message}`);
    return false;
}

function linkedInputValue(node, inputName) {
    const input = node?.inputs?.find((candidate) => String(candidate?.name || "") === String(inputName || ""));
    if (!input || input.link == null) return { found: false, value: undefined };
    const graph = node?.graph || app.graph;
    const link = getNativeGraphLink(graph, input.link);
    if (!link) return { found: false, value: undefined };
    const sourceId = link.origin_id ?? link.originId ?? link.from_id ?? link.fromId;
    const sourceNode = link.origin_node || link.originNode || link.fromNode || link.sourceNode
        || graph?.getNodeById?.(Number(sourceId));
    if (!sourceNode) return { found: false, value: undefined };
    const sourceSlot = Number(link.origin_slot ?? link.originSlot ?? link.from_slot ?? link.fromSlot ?? 0);
    const output = sourceNode.outputs?.[Number.isFinite(sourceSlot) ? sourceSlot : 0];
    const widgetName = output?.widget?.name || output?.widget?.widgetName || null;
    const sourceWidget = widgetName
        ? getWidget(sourceNode, widgetName)
        : sourceNode.widgets?.length === 1 ? sourceNode.widgets[0] : null;
    if (sourceWidget && sourceWidget.value !== undefined) {
        return { found: true, value: sourceWidget.value };
    }
    if (sourceNode.value !== undefined && typeof sourceNode.value !== "object") {
        return { found: true, value: sourceNode.value };
    }
    return { found: false, value: undefined };
}

function asBoolean(value, fallback = false) {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (["", "0", "false", "off", "no"].includes(normalized)) return false;
        if (["1", "true", "on", "yes"].includes(normalized)) return true;
    }
    return value == null ? fallback : Boolean(value);
}

const OPTIMIZER_DONE_SOUND_URL = new URL("./audio/done.mp3", import.meta.url).href;
let optimizerDoneAudio = null;

/** 提示词优化完成后的一声轻提示，失败静默，绝不打断流程。 */
function playOptimizerDoneSound() {
    try {
        optimizerDoneAudio?.pause?.();
        optimizerDoneAudio = new Audio(OPTIMIZER_DONE_SOUND_URL);
        optimizerDoneAudio.volume = 0.6;
        optimizerDoneAudio.play?.().catch(() => {});
    } catch {}
}

function generationMode(node) {
    return canonicalOption("mode", getWidgetValue(node, "mode", MODE_REFERENCE));
}

function isReferenceMode(node) {
    return REFERENCE_MODES.has(generationMode(node));
}

function isImageMode(node) {
    return KEYFRAME_MODES.has(generationMode(node));
}

function isTextOnlyMode(node) {
    return generationMode(node) === MODE_T2VA;
}

function mediaSplitterGroupForOutput(name) {
    const match = /^(image|video|audio)_(\d+)$/.exec(String(name || ""));
    if (!match) return null;
    return { type: match[1], index: Number(match[2]) };
}

function mediaSplitterCount(node, group) {
    const raw = Number(getWidget(node, group.count)?.value);
    if (!Number.isFinite(raw)) return 0;
    return Math.max(0, Math.min(group.max, Math.floor(raw)));
}

function desiredMediaSplitterOutputNames(node) {
    const names = [];
    for (const group of MEDIA_SPLITTER_GROUPS) {
        for (let index = 1; index <= mediaSplitterCount(node, group); index += 1) {
            names.push(`${group.type}_${index}`);
        }
    }
    return names;
}

function clampMediaSplitterWidgetValue(widget, group, value) {
    if (!widget) return 0;
    const parsed = Number.parseInt(value ?? widget.value ?? 0, 10);
    const clamped = Number.isFinite(parsed) ? Math.max(0, Math.min(group.max, parsed)) : 0;
    widget.value = clamped;
    return clamped;
}

function mediaSplitterOutputLabel(name) {
    const parsed = mediaSplitterGroupForOutput(name);
    if (!parsed) return String(name || "");
    const label = TEXT[parsed.type] || parsed.type;
    return `${label} ${parsed.index}`;
}

function mediaSplitterOutputType(name) {
    const parsed = mediaSplitterGroupForOutput(name);
    return parsed ? (MEDIA_SPLITTER_OUTPUT_TYPES[parsed.type] || "*") : "*";
}

function trimMediaSplitterNodeDataOutputs(nodeData) {
    if (!nodeData) return;
    const managed = /^(image|video|audio)_\d+$/;
    const names = Array.isArray(nodeData.output_name) ? nodeData.output_name : null;
    const outputTypes = Array.isArray(nodeData.output) ? nodeData.output : null;
    if (names && outputTypes) {
        const keep = names
            .map((name, index) => ({ name: String(name || ""), index }))
            .filter(({ name }) => !managed.test(name))
            .map(({ index }) => index);
        const filterByKeep = (value) => Array.isArray(value) ? keep.map((index) => value[index]) : value;
        nodeData.output = filterByKeep(outputTypes);
        nodeData.output_name = filterByKeep(names);
        if (Array.isArray(nodeData.output_is_list)) nodeData.output_is_list = filterByKeep(nodeData.output_is_list);
        if (Array.isArray(nodeData.output_tooltips)) nodeData.output_tooltips = filterByKeep(nodeData.output_tooltips);
        return;
    }
    // Older ComfyUI builds may expose a frontend `outputs` array instead of
    // the object-info parallel arrays. Keep the same cleanup compatible there.
    if (Array.isArray(nodeData.outputs)) {
        nodeData.outputs = nodeData.outputs.filter((output) => !managed.test(String(output?.name || "")));
    }
}

function updateMediaSplitterOutputLinkTargets(node) {
    const graph = node?.graph || app.graph;
    if (!graph || !Array.isArray(node?.outputs)) return;
    node.outputs.forEach((output, index) => {
        const rawLinks = Array.isArray(output?.links)
            ? output.links
            : output?.link == null ? [] : [output.link];
        for (const linkId of rawLinks) {
            const link = getNativeGraphLink(graph, linkId);
            if (!link) continue;
            // LiteGraph uses origin_slot. The aliases cover the current Vue
            // graph adapter and older workflow snapshots without changing
            // the link's identity.
            link.origin_slot = index;
            if ("originSlot" in link) link.originSlot = index;
            if ("from_slot" in link) link.from_slot = index;
            if ("fromSlot" in link) link.fromSlot = index;
        }
    });
}

function resizeMediaSplitterToContent(node) {
    if (!node || typeof node.computeSize !== "function" || typeof node.setSize !== "function") return;
    const measured = node.computeSize();
    if (!Array.isArray(measured) || !Number.isFinite(Number(measured[1]))) return;
    const currentWidth = Math.max(240, Number(node.size?.[0]) || 0, Number(measured[0]) || 0);
    const currentHeight = Number(node.size?.[1]) || 0;
    const targetHeight = Math.max(1, Math.ceil(Number(measured[1])));
    // Splitter has no expandable content area, so keeping the height equal to
    // its active output list avoids the giant 45-port box left by the static
    // backend schema. Width is preserved when the user made it wider.
    if (Math.abs(currentHeight - targetHeight) > 1) node.setSize([currentWidth, targetHeight]);
}

function removeMediaSplitterOutputAt(node, index) {
    const output = node?.outputs?.[index];
    const graph = node?.graph || app.graph;
    const links = Array.isArray(output?.links)
        ? [...output.links]
        : output?.link == null ? [] : [output.link];
    if (typeof node.removeOutput !== "function" && graph?.removeLink) {
        for (const linkId of links) graph.removeLink(linkId);
    }
    if (typeof node.removeOutput === "function") {
        node.removeOutput(index);
        return;
    }
    node.outputs?.splice(index, 1);
}

function rebuildMediaSplitterOutputs(node, desiredNames) {
    const desired = new Set(desiredNames);
    const desiredOrder = new Map(desiredNames.map((name, index) => [name, index]));
    const removeSlots = [];
    const seen = new Set();
    for (let index = 0; index < (node.outputs || []).length; index += 1) {
        const output = node.outputs[index];
        if (!mediaSplitterGroupForOutput(output?.name)) continue;
        if (!desired.has(output.name) || seen.has(output.name)) removeSlots.push(index);
        else seen.add(output.name);
    }
    for (const slot of removeSlots.reverse()) removeMediaSplitterOutputAt(node, slot);

    let changed = removeSlots.length > 0;
    for (const name of desiredNames) {
        if (node.outputs?.some((output) => output?.name === name)) continue;
        if (typeof node.addOutput === "function") node.addOutput(name, mediaSplitterOutputType(name));
        else {
            node.outputs ||= [];
            node.outputs.push({ name, type: mediaSplitterOutputType(name), links: null });
        }
        changed = true;
    }

    const managed = [];
    const unmanaged = [];
    for (const output of node.outputs || []) {
        if (!mediaSplitterGroupForOutput(output?.name)) {
            unmanaged.push(output);
            continue;
        }
        if (!desired.has(output.name)) continue;
        output.type = mediaSplitterOutputType(output.name);
        const label = mediaSplitterOutputLabel(output.name);
        setLocalizedSlotLabel(output, label);
        output.display_name = label;
        managed.push(output);
    }
    managed.sort((a, b) => desiredOrder.get(a.name) - desiredOrder.get(b.name));
    const sorted = [...managed, ...unmanaged];
    const orderChanged = sorted.length !== (node.outputs || []).length
        || sorted.some((output, index) => output !== node.outputs[index]);
    if (changed || orderChanged) {
        node.outputs ||= [];
        node.outputs.splice(0, node.outputs.length, ...sorted);
        updateMediaSplitterOutputLinkTargets(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        node.graph?.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
        return true;
    }
    return false;
}

function mediaSplitterSignature(node) {
    return MEDIA_SPLITTER_GROUPS.map((group) => mediaSplitterCount(node, group)).join(":");
}

function updateMediaSplitterWidgets(node, options = {}) {
    if (!node || node.__h3MediaSplitterUpdating) return false;
    node.__h3MediaSplitterUpdating = true;
    try {
        const signature = mediaSplitterSignature(node);
        if (!options.force && node.__h3MediaSplitterSignature === signature) return false;
        node.__h3MediaSplitterSignature = signature;
        const changed = rebuildMediaSplitterOutputs(node, desiredMediaSplitterOutputNames(node));
        localizeNodeInstance(node);
        refreshVueNodeWidgets(node);
        if (changed) {
            resizeMediaSplitterToContent(node);
            repairNodeLayout(node);
        }
        return changed;
    } finally {
        node.__h3MediaSplitterUpdating = false;
    }
}

function mediaReferenceMode(node) {
    return isReferenceMode(node) || isContextSegmentsNode(node) || isSelectedVideoContextNode(node);
}

// Context Segments uses the same media-mention editor as reference mode, but
// remains a separate execution mode and does not inherit reference-only UI.
// AICG3D：@ 素材引用对所有主节点模式开放（含图生视频 / 首尾帧），素材统一在
// 「AICG3D资源库」节点里点选，点一下就把 @ 引用写进当前节点。
function canUseMediaMentions(node) {
    // 「视频段落」没有 mode 之类的模式控件，写提示词就是在引用素材库里的素材。
    if (isSequenceSegmentNode(node)) return true;
    if (isAICG3DSkillsPromptNode(node)) return true;
    if (!isTarget(node)) return false;
    return isReferenceMode(node) || isImageMode(node) || isSegmentMode(node)
        || isContextSegmentsNode(node) || isSelectedVideoContextNode(node);
}

function isSegmentMode(node) {
    return canonicalOption("mode", getWidgetValue(node, "mode", MODE_IMAGE)) === MODE_SEGMENTS;
}

function isCustomResolution(node) {
    return canonicalOption("resolution", getWidgetValue(node, "resolution", "480P")) === RESOLUTION_CUSTOM;
}

function isAdvancedEnabled(node) {
    return asBoolean(getWidgetValue(node, "advanced", false));
}

function referenceMentionMode(node) {
    const value = canonicalOption("reference_mention_mode", getWidgetValue(node, "reference_mention_mode", "index"));
    return value === "index" ? "index" : "filename";
}

function ensureLinks(node) {
    node.properties ||= {};
    if (!Array.isArray(node.properties[LINKS_PROP])) {
        node.properties[LINKS_PROP] = [];
    }
    return node.properties[LINKS_PROP];
}

function isSameNode(left, right) {
    if (!left || !right) return false;
    if (left === right) return true;
    const leftId = Number(left.id);
    const rightId = Number(right.id);
    return Number.isFinite(leftId) && Number.isFinite(rightId) && leftId === rightId;
}

function resequence(node) {
    const counts = { image: 0, video: 0, audio: 0 };
    ensureLinks(node).forEach((link) => {
        const mediaType = String(link.media_type || "image").toLowerCase();
        const sequenceType = Object.hasOwn(counts, mediaType) ? mediaType : "image";
        counts[sequenceType] += 1;
        link.order = counts[sequenceType];
    });
}

function normalizeLinks(node, removeMissing = true) {
    const links = ensureLinks(node);
    const normalized = [];
    const seen = new Set();
    for (const link of links) {
        const sourceId = Number(link?.source_id);
        const sourceSlot = Number(link?.source_slot) || 0;
        const mediaType = String(link?.media_type || "image").toLowerCase();
        if (!Number.isFinite(sourceId) || !["image", "video", "audio"].includes(mediaType)) continue;
        if (Number.isFinite(Number(node?.id)) && sourceId === Number(node.id)) continue;
        const key = `${sourceId}:${sourceSlot}:${mediaType}`;
        if (seen.has(key)) continue;
        const canResolveSource = typeof app.graph?.getNodeById === "function";
        const source = canResolveSource ? app.graph.getNodeById(sourceId) : null;
        if (removeMissing && canResolveSource && !source) continue;
        seen.add(key);
        normalized.push({ ...link, source_id: sourceId, source_slot: sourceSlot, media_type: mediaType });
    }
    const changed = normalized.length !== links.length || normalized.some((link, index) => {
        const previous = links[index];
        return !previous
            || Number(previous.source_id) !== link.source_id
            || Number(previous.source_slot) !== link.source_slot
            || String(previous.media_type || "image").toLowerCase() !== link.media_type;
    });
    if (changed) node.properties[LINKS_PROP] = normalized;
    else if (links.some((link) => !Number.isFinite(Number(link?.order)))) node.properties[LINKS_PROP] = normalized;
    resequence(node);
    return ensureLinks(node);
}

function getSlotType(slot) {
    return String(slot?.type || slot?.datatype || slot?.label || "").toUpperCase();
}

function getMediaType(sourceType, sourceNode = null) {
    const type = String(sourceType || "").toUpperCase();
    if (type.includes("AUDIO")) return "audio";
    if (type.includes("VIDEO")) return "video";
    if (type.includes("IMAGE")) return "image";
    const name = String(sourceNode?.comfyClass || sourceNode?.type || "").toLowerCase();
    if (name.includes("audio")) return "audio";
    if (name.includes("video")) return "video";
    return "image";
}

function mediaLimits(node) {
    if (isContextSegmentsNode(node)) {
        // The context node owns one media library for the full sequence. Each
        // prompt block selects its own H3-sized subset, so the library scales
        // with the maximum thirty blocks instead of the single-shot limit.
        const digitalAudio = canonicalOption("audio_mode", getWidgetValue(node, "audio_mode", CONTEXT_AUDIO_GENERATED)) === MODE_DIGITAL_HUMAN;
        return {
            image: SEGMENT_MAX_IMAGES,
            video: SEGMENT_MAX_VIDEOS,
            audio: digitalAudio ? 1 : SEGMENT_MAX_AUDIOS,
            total: SEGMENT_MAX_MEDIA,
        };
    }
    if (isSelectedVideoContextNode(node)) {
        return { image: MAX_IMAGES, video: MAX_VIDEOS, audio: MAX_AUDIOS, total: MAX_MEDIA };
    }
    const mode = generationMode(node);
    if (mode === MODE_T2VA) return { image: 0, video: 0, audio: 0, total: 0 };
    if (mode === MODE_I2VA || mode === MODE_L2VA) return { image: 1, video: 0, audio: 0, total: 1 };
    if (mode === MODE_FL2VA) return { image: 2, video: 0, audio: 0, total: 2 };
    if (mode === MODE_IMAGE) return { image: 2, video: 0, audio: 0, total: 2 };
    if (mode === MODE_DIGITAL_HUMAN) {
        return { image: MAX_IMAGES, video: MAX_VIDEOS, audio: 1, total: MAX_MEDIA };
    }
    if (mode === MODE_REFERENCE) return { image: 9, video: 3, audio: 3, total: MAX_MEDIA };
    return { image: MAX_IMAGES, video: MAX_VIDEOS, audio: MAX_AUDIOS, total: MAX_MEDIA };
}

function transportMediaLimit(node) {
    return isContextSegmentsNode(node) ? SEGMENT_MAX_MEDIA : MAX_MEDIA;
}

function hasVirtualMediaLinks(node) {
    return isTarget(node) && normalizeLinks(node).length > 0;
}

function canCreateMediaLoaderFor(node) {
    if (isTextOnlyMode(node)) return false;
    return isTarget(node) && !hasVirtualMediaLinks(node) && !getNativeMediaBridgeLink(node);
}

function canAccept(node, mediaType) {
    if (!isTarget(node) || getNativeMediaBridgeLink(node)) return false;
    const limits = mediaLimits(node);
    if (!limits[mediaType]) return false;
    const links = ensureLinks(node);
    if (links.length >= limits.total) return false;
    const count = links.filter((link) => String(link.media_type || "image") === mediaType).length;
    return count < limits[mediaType];
}

function pruneLinksForMode(node) {
    const limits = mediaLimits(node);
    const counts = { image: 0, video: 0, audio: 0 };
    const kept = [];
    for (const link of ensureLinks(node)) {
        const type = String(link.media_type || "image");
        if (!limits[type] || counts[type] >= limits[type] || kept.length >= limits.total) continue;
        counts[type] += 1;
        kept.push(link);
    }
    node.properties[LINKS_PROP] = kept;
    resequence(node);
}

function getMediaInputIndex(node) {
return node?.inputs?.findIndex((input) => ["media", "AICG3D资源库"].includes(String(input?.name || ""))) ?? -1;
}

function getConnectionPosition(node, isInput, slotIndex) {
    const normalize = (point) => Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1])
        ? [point[0], point[1]]
        : null;
    const modern = isInput
        ? normalize(node?.getInputPos?.(slotIndex))
        : normalize(node?.getOutputPos?.(slotIndex));
    if (modern) return modern;
    const out = [0, 0];
    try {
        if (typeof node?.getConnectionPos === "function") {
            const legacy = normalize(node.getConnectionPos(isInput, slotIndex, out)) || normalize(out);
            if (legacy) return legacy;
        }
    } catch {
        // Fall through to stable LiteGraph geometry.
    }
    const slot = 40 + Math.max(0, slotIndex) * 20;
    return isInput
        ? [Number(node?.pos?.[0] || 0), Number(node?.pos?.[1] || 0) + slot]
        : [Number(node?.pos?.[0] || 0) + Number(node?.size?.[0] || 160), Number(node?.pos?.[1] || 0) + slot];
}

function getMediaDot(node) {
    const index = getMediaInputIndex(node);
    if (index < 0) return null;
    const point = getConnectionPosition(node, true, index);
    return { x: point[0], y: point[1] };
}

function graphPosition(canvas, event) {
    try {
        canvas.adjustMouseEvent?.(event);
    } catch {
        // Older LiteGraph builds do not expose adjustMouseEvent.
    }
    if (Array.isArray(canvas?.graph_mouse)) return [canvas.graph_mouse[0], canvas.graph_mouse[1]];
    if (Number.isFinite(event?.canvasX) && Number.isFinite(event?.canvasY)) return [event.canvasX, event.canvasY];
    const rect = canvas?.canvas?.getBoundingClientRect?.();
    const scale = canvas?.ds?.scale || 1;
    const offset = canvas?.ds?.offset || [0, 0];
    if (rect && Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
        return [(event.clientX - rect.left) / scale - offset[0], (event.clientY - rect.top) / scale - offset[1]];
    }
    return [0, 0];
}

function pointerGraphPosition(canvas, event) {
    if (Number.isFinite(event?.canvasX) && Number.isFinite(event?.canvasY)) return [event.canvasX, event.canvasY];
    const rect = canvas?.canvas?.getBoundingClientRect?.();
    if (rect && Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
        const scale = canvas?.ds?.scale || 1;
        const offset = canvas?.ds?.offset || [0, 0];
        return [(event.clientX - rect.left) / scale - offset[0], (event.clientY - rect.top) / scale - offset[1]];
    }
    return graphPosition(canvas, event);
}

function clientPosition(canvas, point) {
    const rect = canvas?.canvas?.getBoundingClientRect?.();
    if (!rect) return null;
    const scale = canvas?.ds?.scale || 1;
    const offset = canvas?.ds?.offset || [0, 0];
    return { x: rect.left + (point[0] + offset[0]) * scale, y: rect.top + (point[1] + offset[1]) * scale };
}

function connectingOutput(canvas) {
    const node = canvas?.connecting_node || canvas?.connectingNode;
    if (!node) return null;
    const raw = canvas.connecting_output ?? canvas.connecting_slot ?? canvas.connecting_output_slot;
    if (raw == null && canvas.connecting_input) return null;
    const index = typeof raw === "number" ? raw : Number(raw?.slot_index ?? raw?.slot ?? 0);
    const output = node.outputs?.[Number.isFinite(index) ? index : 0] || raw || {};
    return {
        sourceNode: node,
        sourceSlot: Number.isFinite(index) ? index : 0,
        sourceType: getSlotType(output),
    };
}

function connectingInput(canvas) {
    const node = canvas?.connecting_node || canvas?.connectingNode;
    const input = canvas?.connecting_input || canvas?.connectingInput;
    if (!node || !input || !isTarget(node)) return null;
    const index = typeof input === "number" ? input : node.inputs?.indexOf(input);
    const slot = node.inputs?.[Number.isFinite(index) ? index : -1];
    if (String(slot?.name || input?.name || "") !== "media") return null;
    return { targetNode: node };
}

function clearConnecting(canvas) {
    canvas.connecting_node = null;
    canvas.connecting_output = null;
    canvas.connecting_slot = null;
    canvas.connecting_pos = null;
    canvas.connecting_input = null;
}

function addVirtualLink(targetNode, sourceNode, sourceSlot, sourceType, mediaType = null) {
    if (!targetNode || !sourceNode || isSameNode(targetNode, sourceNode)) return false;
    if (isMediaBridgeOutput(sourceNode, sourceSlot, sourceType) || getNativeMediaBridgeLink(targetNode)) return false;
    const sourceId = Number(sourceNode.id);
    if (!Number.isFinite(sourceId)) return false;
    mediaType ||= getMediaType(sourceType, sourceNode);
    if (!canAccept(targetNode, mediaType)) return false;
    const links = ensureLinks(targetNode);
    const exists = links.some((link) => Number(link.source_id) === sourceId && Number(link.source_slot) === Number(sourceSlot));
    if (exists) return false;
    links.push({
        source_id: sourceId,
        source_slot: Number(sourceSlot) || 0,
        source_type: sourceType || "*",
        media_type: mediaType,
        order: links.length + 1,
    });
    resequence(targetNode);
    targetNode.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    app.graph?.change?.();
    requestMentionPreviewRefresh();
    return true;
}

function removeVirtualLink(node, index) {
    const links = ensureLinks(node);
    if (index < 0 || index >= links.length) return false;
    links.splice(index, 1);
    resequence(node);
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    app.graph?.change?.();
    requestMentionPreviewRefresh();
    return true;
}

function getNativeGraphLink(graph, linkId) {
    if (!graph || linkId == null) return null;
    const normalizedId = typeof linkId === "string" ? linkId.trim() : linkId;
    if (normalizedId === "") return null;
    const numericId = Number(normalizedId);
    const candidates = [normalizedId, String(normalizedId)];
    if (Number.isFinite(numericId)) candidates.push(numericId);
    for (const links of [graph.links, graph._links]) {
        if (!links) continue;
        if (typeof links.get === "function") {
            for (const candidate of candidates) {
                const link = links.get(candidate);
                if (link) return link;
            }
        }
        for (const candidate of candidates) {
            const link = links[candidate];
            if (link) return link;
        }
    }
    return null;
}

function setNativeLinkTargetSlot(link, index) {
    if (!link || !Number.isFinite(Number(index))) return false;
    const next = Number(index);
    let changed = Number(link.target_slot) !== next;
    link.target_slot = next;
    // A few LiteGraph/ComfyUI builds expose the camel-case alias as well.
    if ("targetSlot" in link) {
        changed = changed || Number(link.targetSlot) !== next;
        link.targetSlot = next;
    }
    return changed;
}

function setNativeLinkOriginSlot(link, index) {
    if (!link || !Number.isFinite(Number(index))) return false;
    const next = Number(index);
    let changed = Number(link.origin_slot) !== next;
    link.origin_slot = next;
    if ("originSlot" in link) {
        changed = changed || Number(link.originSlot) !== next;
        link.originSlot = next;
    }
    return changed;
}

function nodeInputDefinition(node, name) {
    const nodeData = node?.constructor?.nodeData || node?.nodeData;
    if (!nodeData || !name) return null;
    for (const section of [nodeData.input?.required, nodeData.input?.optional]) {
        if (section && Object.prototype.hasOwnProperty.call(section, name)) return section[name];
    }
    return null;
}

function nodeInputTypeFromDefinition(definition) {
    if (Array.isArray(definition)) {
        const rawType = definition[0];
        return Array.isArray(rawType) ? "COMBO" : String(rawType || "");
    }
    if (definition && typeof definition === "object") {
        const rawType = definition.type;
        return Array.isArray(rawType) ? "COMBO" : String(rawType || "");
    }
    return "";
}

function restoreWidgetInputContracts(node) {
    if (!node || !Array.isArray(node.inputs)) return false;
    let changed = false;
    for (const input of node.inputs) {
        const definition = nodeInputDefinition(node, String(input?.name || ""));
        const expectedType = nodeInputTypeFromDefinition(definition);
        if (!input || !expectedType) continue;
        // ComfyUI's Vue/LiteGraph frontend can leave a widget-backed socket
        // with a stale type after widgets are hidden/shown or reconstructed
        // while switching workflow tabs. The green socket is still rendered,
        // but the core rejects a connection before onConnectInput runs when
        // this type no longer matches the backend contract.
        if (String(input.type || "") !== expectedType) {
            input.type = expectedType;
            changed = true;
        }
        if (input.widget && !input.widget.name) {
            input.widget.name = input.name;
            changed = true;
        }
    }
    if (changed) {
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        node.graph?.setDirtyCanvas?.(true, true);
        if (app.graph === node.graph) app.graph.setDirtyCanvas?.(true, true);
    }
    return changed;
}

function reindexNativeInputLinks(node) {
    // Never fall back to the active graph here. A delayed restore callback can
    // outlive a node when the user switches workflow tabs; touching the new
    // active graph with the old node's link ids could corrupt an unrelated
    // workflow. Native links belong to the node's own graph only.
    const graph = node?.graph;
    if (!node || !graph || !Array.isArray(node.inputs)) return false;

    let changed = false;

    // The link object stores a numeric target slot, while the node owns the
    // authoritative input array. Dynamic transport sockets and frontend
    // widget reconstruction can change that numeric index during restore, so
    // repair every link that is currently attached to an input. This is safe
    // for ordinary data sockets too: it only makes the link point to the
    // input object that already owns the same link id.
    node.inputs.forEach((input, index) => {
        if (input?.link == null) return;
        const link = getNativeGraphLink(graph, input.link);
        if (link) changed = setNativeLinkTargetSlot(link, index) || changed;
    });

    if (changed) {
        node.setDirtyCanvas?.(true, true);
        graph.setDirtyCanvas?.(true, true);
        if (app.graph === graph) app.graph.setDirtyCanvas?.(true, true);
    }
    return changed;
}

function scheduleNativeInputLinkReindex(node) {
    if (!node) return;
    const run = () => reindexNativeInputLinks(node);
    if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(run));
    } else {
        setTimeout(run, 0);
    }
}

function getNativeMediaBridgeLink(node) {
    // 「视频段落」不是主节点（没有 mode / 虚拟素材线），但它的 media 输入同样是直接接
    // AICG3D 资源库的，所以这里一并放行：素材库点选才能把引用写进段落提示词。
    if (!isTarget(node) && !isSequenceSegmentNode(node) && !isAICG3DSkillsPromptNode(node)) return null;
    const inputIndex = getMediaInputIndex(node);
    const input = inputIndex >= 0 ? node.inputs?.[inputIndex] : null;
    if (input?.link == null) return null;
    const graph = node.graph || app.graph;
    const link = getNativeGraphLink(graph, input.link);
    if (!link) return null;
    const sourceId = link.origin_id ?? link.originId ?? link.from_id ?? link.fromId;
    const sourceNode = link.origin_node || link.originNode || link.fromNode || link.sourceNode
        || graph?.getNodeById?.(Number(sourceId));
    if (!sourceNode) return null;
    const resolvedSourceId = sourceId ?? sourceNode.id;
    if (resolvedSourceId == null) return null;
    const rawSourceSlot = link.origin_slot ?? link.originSlot ?? link.from_slot ?? link.fromSlot ?? 0;
    const parsedSourceSlot = Number(rawSourceSlot);
    const sourceSlot = Number.isFinite(parsedSourceSlot) ? parsedSourceSlot : 0;
    const sourceOutput = sourceNode?.outputs?.[sourceSlot] || {};
    const sourceType = link.type ?? link.origin_type ?? link.originType ?? sourceOutput.type ?? "";
    if (!isMediaBridgeOutput(sourceNode, sourceSlot, sourceType)) return null;
    return {
        source_id: resolvedSourceId,
        source_slot: sourceSlot,
    };
}

function getMediaBridgeLink(node) {
    return getNativeMediaBridgeLink(node);
}

function restoreLegacyTextOnlyMediaModes(node, graph) {
    const savedModes = node.properties?.[LEGACY_TEXT_ONLY_MEDIA_MODES_PROP];
    if (!savedModes || typeof savedModes !== "object") return false;
    let changed = false;
    for (const [sourceId, savedMode] of Object.entries(savedModes)) {
        const sourceNode = graph?.getNodeById?.(Number(sourceId));
        if (!sourceNode) continue;
        const mode = Number(savedMode);
        sourceNode.mode = Number.isFinite(mode) ? mode : 0;
        sourceNode.setDirtyCanvas?.(true, true);
        changed = true;
    }
    delete node.properties[LEGACY_TEXT_ONLY_MEDIA_MODES_PROP];
    return changed;
}

function syncTextOnlyMediaSource(node) {
    if (!isTarget(node)) return false;
    if (node.__h3SyncingTextOnlyMedia) return false;
    node.__h3SyncingTextOnlyMedia = true;
    try {
        const graph = node.graph || app.graph;
        const propertyStore = node.properties || (node.properties = {});
        let changed = restoreLegacyTextOnlyMediaModes(node, graph);
        if (isTextOnlyMode(node)) {
            const inputSlot = getMediaInputIndex(node);
            if (inputSlot < 0) return changed;
            const currentInput = node.inputs?.[inputSlot];
            const mediaLink = getNativeMediaBridgeLink(node);
            if (propertyStore[TEXT_ONLY_MEDIA_LINK_PROP] && currentInput?.link == null) return changed;
            if (!mediaLink) return changed;
            const rawLinkId = currentInput?.link;
            const runtimeLink = getNativeGraphLink(graph, rawLinkId);
            const sourceNode = graph?.getNodeById?.(Number(mediaLink.source_id));
            const sourceMode = Number.isFinite(Number(sourceNode?.mode))
                && Number(sourceNode.mode) !== Number(globalThis.LiteGraph?.NEVER ?? 2)
                ? Number(sourceNode.mode)
                : 0;
            if (!propertyStore[TEXT_ONLY_MEDIA_LINK_PROP]) {
                propertyStore[TEXT_ONLY_MEDIA_LINK_PROP] = {
                    source_id: Number(mediaLink.source_id),
                    source_slot: Number(mediaLink.source_slot ?? runtimeLink?.origin_slot ?? 0),
                    target_slot: inputSlot,
                    source_mode: sourceMode,
                    type: runtimeLink?.type || "MINIMAX_H3_MEDIA_BUNDLE",
                };
            }
            if (sourceNode && Number(sourceNode.mode) === Number(globalThis.LiteGraph?.NEVER ?? 2)) {
                sourceNode.mode = 0;
                sourceNode.setDirtyCanvas?.(true, true);
                changed = true;
            }
            if (typeof node.disconnectInput === "function") node.disconnectInput(inputSlot);
            if (node.inputs?.[inputSlot]?.link != null && typeof graph?.removeLink === "function" && rawLinkId != null) {
                graph.removeLink(rawLinkId);
            }
            if (node.inputs?.[inputSlot]) node.inputs[inputSlot].link = null;
            node.setDirtyCanvas?.(true, true);
            graph?.setDirtyCanvas?.(true, true);
            graph?.change?.();
            return true;
        }
        const savedLink = propertyStore[TEXT_ONLY_MEDIA_LINK_PROP];
        if (!savedLink || typeof savedLink !== "object") {
            if (changed) {
                graph?.setDirtyCanvas?.(true, true);
                graph?.change?.();
            }
            return changed;
        }
        const sourceNode = graph?.getNodeById?.(Number(savedLink.source_id));
        const sourceSlot = Number(savedLink.source_slot);
        const targetSlot = Number(savedLink.target_slot);
        if (Number.isFinite(sourceSlot) && Number.isFinite(targetSlot)) {
            if (sourceNode?.connect) {
                sourceNode.connect(sourceSlot, node, targetSlot);
                changed = true;
            } else if (typeof graph?.addLink === "function") {
                graph.addLink(Number(savedLink.source_id), sourceSlot, node.id, targetSlot, savedLink.type);
                changed = true;
            }
        }
        if (sourceNode && savedLink.source_mode != null) {
            const sourceMode = Number(savedLink.source_mode);
            sourceNode.mode = Number.isFinite(sourceMode) ? sourceMode : 0;
            sourceNode.setDirtyCanvas?.(true, true);
        }
        delete propertyStore[TEXT_ONLY_MEDIA_LINK_PROP];
        node.setDirtyCanvas?.(true, true);
        graph?.setDirtyCanvas?.(true, true);
        graph?.change?.();
        return changed;
    } finally {
        node.__h3SyncingTextOnlyMedia = false;
    }
}

function enforceMediaInputExclusivity(node) {
    if (!isTarget(node) || !getNativeMediaBridgeLink(node)) return false;
    const links = ensureLinks(node);
    if (!links.length) return false;
    node.properties[LINKS_PROP] = [];
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    app.graph?.change?.();
    requestMentionPreviewRefresh();
    return true;
}

function connectionSource(output, originNode, originSlot = 0) {
    const sourceNode = originNode && typeof originNode === "object"
        ? originNode
        : output?.node || output?.origin_node || output?.originNode || null;
    const parsedSlot = Number(originSlot ?? output?.slot_index ?? output?.slot ?? 0);
    return {
        node: sourceNode,
        slot: Number.isFinite(parsedSlot) ? parsedSlot : 0,
        type: getSlotType(output),
    };
}

function rejectsMixedMediaConnection(targetNode, inputIndex, output, originNode, originSlot) {
    const input = targetNode?.inputs?.[Number(inputIndex)];
    if (!isTarget(targetNode) || String(input?.name || "") !== "media") return false;
    const source = connectionSource(output, originNode, originSlot);
    if (!source.node) return false;
    if (isMediaBridgeOutput(source.node, source.slot, source.type)) return hasVirtualMediaLinks(targetNode);
    return Boolean(getNativeMediaBridgeLink(targetNode));
}

function convertNativeMediaConnection(targetNode, inputIndex, linkInfo = null) {
    if (!isTarget(targetNode) || targetNode.__h3VirtualWireClearing) return false;
    const input = targetNode.inputs?.[inputIndex];
    if (!input || !/^media(?:_\d+)?$/i.test(String(input.name || ""))) return false;

    const graph = targetNode.graph || app.graph;
    const linkId = input.link ?? linkInfo?.id ?? linkInfo?.link_id ?? linkInfo?.linkId;
    const nativeLink = getNativeGraphLink(graph, linkId) || linkInfo;
    if (!nativeLink) return false;

    const directSourceCandidate = nativeLink.origin_node || nativeLink.originNode
        || nativeLink.fromNode || nativeLink.sourceNode;
    const directSource = directSourceCandidate && typeof directSourceCandidate === "object"
        ? directSourceCandidate
        : null;
    const sourceId = nativeLink.origin_id ?? nativeLink.originId
        ?? nativeLink.from_id ?? nativeLink.fromId
        ?? (directSourceCandidate && typeof directSourceCandidate !== "object" ? directSourceCandidate : directSource?.id);
    const sourceNode = directSource || graph?.getNodeById?.(Number(sourceId));
    if (!sourceNode || isSameNode(targetNode, sourceNode)) return false;

    const rawSourceSlot = nativeLink.origin_slot ?? nativeLink.originSlot
        ?? nativeLink.from_slot ?? nativeLink.fromSlot ?? nativeLink.from?.slot ?? 0;
    const parsedSourceSlot = Number(rawSourceSlot);
    const sourceSlot = Number.isFinite(parsedSourceSlot) ? parsedSourceSlot : 0;
    const output = sourceNode.outputs?.[sourceSlot] || {};
    const sourceType = getSlotType(output)
        || String(nativeLink.type || nativeLink.origin_type || nativeLink.originType || "*").toUpperCase();
    if (isMediaBridgeOutput(sourceNode, sourceSlot, sourceType)) return false;

    const added = addVirtualLink(targetNode, sourceNode, sourceSlot, sourceType);
    targetNode.__h3VirtualWireClearing = true;
    try {
        if (targetNode.inputs?.[inputIndex]?.link != null && typeof targetNode.disconnectInput === "function") {
            targetNode.disconnectInput(inputIndex);
        } else if (linkId != null && typeof graph?.removeLink === "function") {
            graph.removeLink(linkId);
        }
        if (targetNode.inputs?.[inputIndex]) targetNode.inputs[inputIndex].link = null;
    } finally {
        targetNode.__h3VirtualWireClearing = false;
    }

    targetNode.setDirtyCanvas?.(true, true);
    graph?.setDirtyCanvas?.(true, true);
    requestMentionPreviewRefresh();
    return added;
}

function scheduleNativeMediaConnectionConversion(targetNode, inputIndex, linkInfo = null) {
    setTimeout(() => convertNativeMediaConnection(targetNode, inputIndex, linkInfo), 0);
    if (!linkInfo) setTimeout(() => convertNativeMediaConnection(targetNode, inputIndex), 50);
}

function cubicPoint(start, end, t) {
    const cp1 = [start[0] + 80, start[1]];
    const cp2 = [end[0] - 80, end[1]];
    const mt = 1 - t;
    return [
        mt * mt * mt * start[0] + 3 * mt * mt * t * cp1[0] + 3 * mt * t * t * cp2[0] + t * t * t * end[0],
        mt * mt * mt * start[1] + 3 * mt * mt * t * cp1[1] + 3 * mt * t * t * cp2[1] + t * t * t * end[1],
    ];
}

function linkGeometry(targetNode, link) {
    const sourceNode = targetNode.graph?.getNodeById?.(Number(link.source_id));
    const dot = getMediaDot(targetNode);
    if (!sourceNode || !dot) return null;
    const source = getConnectionPosition(sourceNode, false, Number(link.source_slot) || 0);
    const target = [dot.x, dot.y];
    return { sourceNode, source, target, mid: cubicPoint(source, target, 0.5) };
}

function getComfyLinkTypeColor(type) {
    const colors = globalThis.LGraphCanvas?.link_type_colors || {};
    const raw = String(type || "");
    const candidates = [raw, raw.toUpperCase(), raw.toLowerCase()].filter(Boolean);
    for (const candidate of candidates) {
        if (colors[candidate]) return colors[candidate];
    }
    return "";
}

function getComfyDefaultLinkColor(canvas) {
    return canvas?.default_link_color || globalThis.LiteGraph?.LINK_COLOR || COMFY_NATIVE_LINK_COLOR;
}

function linkColor(canvas, targetNode, sourceNode, link) {
    if (linkHighlighted(canvas, targetNode, sourceNode)) return "#FFF";
    const typedColor = getComfyLinkTypeColor(link?.source_type);
    if (typedColor) return typedColor;
    return String(link?.media_type || "image") === "image" ? COLOR_IMAGE : getComfyDefaultLinkColor(canvas);
}

function linkHighlighted(canvas, targetNode, sourceNode) {
    return Boolean(
        targetNode?.selected || sourceNode?.selected ||
        canvas?.selectedItems?.has?.(targetNode) || canvas?.selectedItems?.has?.(sourceNode) ||
        canvas?.selected_nodes?.[targetNode?.id] || canvas?.selected_nodes?.[sourceNode?.id]
    );
}

function hitTestLinks(graph, x, y) {
    let best = null;
    for (const targetNode of graph?._nodes || []) {
        if (!isTarget(targetNode)) continue;
        const links = ensureLinks(targetNode);
        links.forEach((link, index) => {
            const geometry = linkGeometry(targetNode, link);
            if (!geometry) return;
            const distance = Math.hypot(x - geometry.mid[0], y - geometry.mid[1]);
            if (distance <= 18 && (!best || distance < best.distance)) best = { targetNode, index, point: geometry.mid, distance };
        });
    }
    return best;
}

function closeContextMenuCompat(menu) {
    menu?.close?.();
    menu?.remove?.();
    globalThis.LiteGraph?.ContextMenu?.closeAllContextMenus?.(globalThis.window);
    if (typeof document !== "undefined") {
        document.querySelectorAll(".litecontextmenu").forEach((element) => element.remove());
    }
}

function closeLinkMenu() {
    linkMenu?.close?.();
    linkMenu?.remove?.();
    linkMenu = null;
}

function openLinkMenu(canvas, hit, event) {
    closeLinkMenu();
    const anchor = clientPosition(canvas, hit.point) || { x: event?.clientX || 0, y: event?.clientY || 0 };
    const menuEvent = typeof PointerEvent === "function"
        ? new PointerEvent("pointerdown", { clientX: anchor.x + 8, clientY: anchor.y + 8, bubbles: true, cancelable: true })
        : new MouseEvent("mousedown", { clientX: anchor.x + 8, clientY: anchor.y + 8, bubbles: true, cancelable: true });
    let menuInstance = null;
    const remove = () => {
        removeVirtualLink(hit.targetNode, hit.index);
        closeContextMenuCompat(menuInstance);
        if (linkMenu === menuInstance) linkMenu = null;
    };
    if (globalThis.LiteGraph?.ContextMenu) {
        menuInstance = new globalThis.LiteGraph.ContextMenu([
            { content: TEXT.deleteLink, callback: remove },
        ], { event: menuEvent });
        linkMenu = menuInstance;
    }
}

function openCreateMenu(canvas, targetNode, event, allowedTypes) {
    if (!targetNode) return;
    closeContextMenuCompat(createMenu);
    createMenu = null;
    releaseCreateMenuLinkHold?.();
    releaseCreateMenuLinkHold = null;
    const [x, y] = Number.isFinite(event?.canvasX) && Number.isFinite(event?.canvasY)
        ? [event.canvasX, event.canvasY]
        : graphPosition(canvas, event);
    const anchor = clientPosition(canvas, [x, y]) || { x: event?.clientX || 0, y: event?.clientY || 0 };
    const menuEvent = typeof PointerEvent === "function"
        ? new PointerEvent("pointerdown", { clientX: anchor.x, clientY: anchor.y, bubbles: true, cancelable: true })
        : new MouseEvent("mousedown", { clientX: anchor.x, clientY: anchor.y, bubbles: true, cancelable: true });
    let menuInstance = null;
    const finish = () => {
        closeContextMenuCompat(menuInstance);
        if (createMenu === menuInstance) createMenu = null;
        releaseCreateMenuLinkHold?.();
        releaseCreateMenuLinkHold = null;
        deferredCreateMenuPending = false;
        setNativeSearchVisualSuppression(false);
        clearTemporaryRenderLink(canvas);
    };
    const items = [];
    items.push(...allowedTypes.filter((type) => canAccept(targetNode, type)).map((type) => ({
        content: LOADERS[type].label,
        callback: () => {
            createResourceNode(canvas, targetNode, type, [x, y]);
            finish();
        },
    })));
    if (canCreateMediaLoaderFor(targetNode)) {
        items.push({
            content: TEXT.mediaLoaderMenuTitle,
            callback: () => {
                createMediaLoaderNode(canvas, targetNode, [x, y]);
                finish();
            },
        });
    }
    if (!globalThis.LiteGraph?.ContextMenu || !items.length) {
        deferredCreateMenuPending = false;
        setNativeSearchVisualSuppression(false);
        clearTemporaryRenderLink(canvas);
        return;
    }
    releaseCreateMenuLinkHold = holdDroppedLinkForMenu(canvas, { canvasX: x, canvasY: y });
    setNativeSearchVisualSuppression(true);
    menuInstance = new globalThis.LiteGraph.ContextMenu(items, { event: menuEvent });
    createMenu = menuInstance;
    menuInstance.controller?.signal?.addEventListener?.("abort", () => {
        if (createMenu === menuInstance) createMenu = null;
        releaseCreateMenuLinkHold?.();
        releaseCreateMenuLinkHold = null;
        deferredCreateMenuPending = false;
        setNativeSearchVisualSuppression(false);
        clearTemporaryRenderLink(canvas);
    }, { once: true });
}

function alignNodeOutputToDrop(node, slot, position) {
    if (!node || slot < 0 || !Number.isFinite(position?.[0]) || !Number.isFinite(position?.[1])) return false;
    const current = node.pos || [0, 0];
    const connection = getConnectionPosition(node, false, slot);
    if (!Number.isFinite(connection?.[0]) || !Number.isFinite(connection?.[1])) return false;
    node.pos = [current[0] + position[0] - connection[0], current[1] + position[1] - connection[1]];
    node.setDirtyCanvas?.(true, true);
    return true;
}

function createResourceNode(canvas, targetNode, mediaType, position) {
    const spec = LOADERS[mediaType];
    const graph = canvas?.graph || app.graph;
    const LiteGraph = globalThis.LiteGraph;
    if (!spec || !graph || !LiteGraph?.createNode) return false;
    const node = LiteGraph.createNode(spec.classType);
    if (!node) return false;
    node.pos = [position[0], position[1]];
    graph.add(node);
    const slot = node.outputs?.findIndex((output) => getMediaType(getSlotType(output), node) === mediaType) ?? 0;
    alignNodeOutputToDrop(node, slot, position);
    if (isVueNodesMode() && typeof requestAnimationFrame === "function") {
        const placedPosition = [Number(node.pos?.[0]) || 0, Number(node.pos?.[1]) || 0];
        requestAnimationFrame(() => {
            const stillAtPlacedPosition = Math.abs((Number(node.pos?.[0]) || 0) - placedPosition[0]) < 0.5
                && Math.abs((Number(node.pos?.[1]) || 0) - placedPosition[1]) < 0.5;
            if (stillAtPlacedPosition) alignNodeOutputToDrop(node, slot, position);
        });
    }
    const output = node.outputs?.[slot] || {};
    addVirtualLink(targetNode, node, slot, getSlotType(output) || mediaType.toUpperCase(), mediaType);
    graph.setDirtyCanvas?.(true, true);
    return true;
}

function createMediaLoaderNode(canvas, targetNode, position) {
    if (!canCreateMediaLoaderFor(targetNode)) return false;
    const graph = canvas?.graph || app.graph;
    const LiteGraph = globalThis.LiteGraph;
    if (!graph || !LiteGraph?.createNode) return false;
    const node = LiteGraph.createNode(h3NodeId(MEDIA_LOADER_CLASS));
    if (!node) return false;
    node.pos = [position[0], position[1]];
    graph.add(node);
    const outputSlot = node.outputs?.findIndex((output, index) => isMediaBridgeOutput(node, index, getSlotType(output))) ?? -1;
    const inputSlot = getMediaInputIndex(targetNode);
    if (outputSlot < 0 || inputSlot < 0) {
        graph.remove?.(node);
        return false;
    }
    alignNodeOutputToDrop(node, outputSlot, position);
    const connected = node.connect?.(outputSlot, targetNode, inputSlot);
    if (!connected) {
        graph.remove?.(node);
        return false;
    }
    graph.setDirtyCanvas?.(true, true);
    return true;
}

function getSlotIndex(slots, rawSlot) {
    if (typeof rawSlot === "number") return slots?.[rawSlot] ? rawSlot : -1;
    for (const key of ["slot_index", "slot", "index"]) {
        const value = rawSlot?.[key];
        if (typeof value === "number" && slots?.[value]) return value;
    }
    if (Array.isArray(slots) && rawSlot) {
        const direct = slots.indexOf(rawSlot);
        if (direct >= 0) return direct;
        const name = typeof rawSlot === "string" ? rawSlot : rawSlot?.name;
        if (name) return slots.findIndex((slot) => slot?.name === name);
    }
    return -1;
}

function getPendingConnectorLink(canvas) {
    const link = canvas?.linkConnector?.renderLinks?.at?.(0);
    if (!link) return null;
    const endpointNode = link.node || link.fromNode || link.originNode || link.sourceNode || link.toNode || link.targetNode
        || link.inputNode || link.outputNode;
    const endpointSlot = link.fromSlot ?? link.slot ?? link.output ?? link.input ?? link.toSlot ?? {};
    const toType = String(link.toType || link.targetType || link.targetSlotType || "").toLowerCase();
    let direction = toType.includes("output") ? "from_input" : "from_output";
    const inputIndex = getSlotIndex(endpointNode?.inputs, endpointSlot);
    const outputIndex = getSlotIndex(endpointNode?.outputs, endpointSlot);
    if (inputIndex >= 0 && outputIndex < 0) direction = "from_input";
    if (outputIndex >= 0 && inputIndex < 0) direction = "from_output";
    if (direction === "from_input") {
        const input = endpointNode?.inputs?.[inputIndex] || endpointSlot;
        if (!isTarget(endpointNode) || String(input?.name || "") !== "media") return null;
        return { direction, targetNode: endpointNode, targetSlot: inputIndex };
    }
    const output = endpointNode?.outputs?.[outputIndex] || endpointSlot || {};
    return {
        direction,
        sourceNode: endpointNode,
        sourceSlot: Math.max(0, outputIndex),
        sourceType: getSlotType(output),
    };
}

function nodeAtGraphPoint(canvas, x, y, ignoredNode = null) {
    const nodes = canvas?.graph?._nodes || app.graph?._nodes || [];
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
        const node = nodes[index];
        if (!node || node === ignoredNode) continue;
        const pos = node.pos || [0, 0];
        const size = node.size || node.computeSize?.() || [0, 0];
        if (x >= pos[0] && y >= pos[1] && x <= pos[0] + Number(size[0] || 0) && y <= pos[1] + Number(size[1] || 0)) return node;
    }
    return null;
}

function findNativeSearchContainer() {
    const active = document.activeElement;
    const activeRoot = active?.closest?.("[role='search'], .node-search-box-dialog-mask, .invisible-dialog-root, .p-dialog, [data-pc-name='dialog']");
    return document.querySelector(".node-search-box-dialog-mask .comfy-vue-node-search-container")
        || document.querySelector(".invisible-dialog-root .comfy-vue-node-search-container")
        || document.querySelector(".comfy-vue-node-search-container")
        || activeRoot
        || document.querySelector("[role='search']");
}

function findNativeSearchInput(container) {
    const active = document.activeElement;
    if (active?.tagName === "INPUT" && (!container || container.contains(active))) return active;
    return container?.querySelector?.('input[id^="comfy-vue-node-search-box-input-"]')
        || container?.querySelector?.(".comfy-vue-node-search-box input")
        || container?.querySelector?.("input")
        || document.querySelector('input[id^="comfy-vue-node-search-box-input-"]');
}

function setNativeSearchVisualSuppression(enabled) {
    const className = "minimax-h3-easy-hide-native-search";
    if (enabled) {
        if (!nativeSearchSuppressStyle) {
            nativeSearchSuppressStyle = document.createElement("style");
            nativeSearchSuppressStyle.textContent = `
body.${className} .node-search-box-dialog-mask,
body.${className} .p-dialog-mask:has(.comfy-vue-node-search-container),
body.${className} .invisible-dialog-root:has(.comfy-vue-node-search-container),
body.${className} .comfy-vue-node-search-container {
    opacity: 0 !important;
    pointer-events: none !important;
}`;
            document.head?.appendChild(nativeSearchSuppressStyle);
        }
        document.body?.classList?.add(className);
    } else {
        document.body?.classList?.remove(className);
    }
}

function closeNativeNodeSearchSoon() {
    const close = () => {
        const container = findNativeSearchContainer();
        const input = findNativeSearchInput(container);
        if (!container && !input) return;
        const init = { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true };
        input?.dispatchEvent?.(new KeyboardEvent("keydown", init));
        container?.dispatchEvent?.(new KeyboardEvent("keydown", init));
        document.dispatchEvent(new KeyboardEvent("keydown", init));
    };
    for (const delay of [0, 16, 50, 120]) setTimeout(close, delay);
}

function holdDroppedLinkForMenu(canvas, detail) {
    const events = canvas?.linkConnector?.events;
    if (!events) return null;
    const preventReset = (event) => event.preventDefault?.();
    canvas.linkConnector.state ||= {};
    if (Number.isFinite(detail?.canvasX) && Number.isFinite(detail?.canvasY)) {
        canvas.linkConnector.state.snapLinksPos = [detail.canvasX, detail.canvasY];
    }
    events.addEventListener("reset", preventReset, { once: true });
    return () => events.removeEventListener("reset", preventReset);
}

function clearTemporaryRenderLink(canvas) {
    const connector = canvas?.linkConnector;
    connector?.reset?.();
    if (Array.isArray(connector?.renderLinks)) connector.renderLinks.length = 0;
    canvas?.setDirty?.(true, true);
    (canvas?.graph || app.graph)?.setDirtyCanvas?.(true, true);
}

function shouldSuppressNativeDrop(type) {
    return type === "dropped-on-canvas"
        && (Boolean(createMenu) || deferredCreateMenuPending)
        && performance.now() < suppressNativeDropUntil;
}

function suppressNativeDrop(event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    event?.stopImmediatePropagation?.();
    closeNativeNodeSearchSoon();
}

function primeInputDropSuppression(canvas) {
    const pending = getPendingConnectorLink(canvas);
    if (pending?.direction !== "from_input") return false;
    deferredCreateMenuPending = true;
    suppressNativeDropUntil = performance.now() + 1000;
    setNativeSearchVisualSuppression(true);
    closeNativeNodeSearchSoon();
    return true;
}

function getTargetInputLinkId(pending) {
    if (!pending?.targetNode) return null;
    const inputIndex = getSlotIndex(pending.targetNode.inputs, pending.targetSlot);
    return inputIndex >= 0 ? pending.targetNode.inputs?.[inputIndex]?.link ?? null : null;
}

function getVirtualLinkCount(node) {
    return isTarget(node) ? ensureLinks(node).length : 0;
}

function hasDeferredInputDropConnected(canvas, pending, before, nativeLinkCreated = false) {
    if (nativeLinkCreated) return true;
    const inputLinkId = getTargetInputLinkId(pending);
    if (inputLinkId != null && inputLinkId !== before.inputLinkId) return true;
    if (getVirtualLinkCount(pending?.targetNode) > before.virtualLinkCount) return true;
    const graphVersion = Number((canvas?.graph || app.graph)?._version) || 0;
    return graphVersion > before.graphVersion;
}

function buildInputDropDetail(canvas, event) {
    const [canvasX, canvasY] = pointerGraphPosition(canvas, event);
    return {
        clientX: event?.clientX,
        clientY: event?.clientY,
        canvasX,
        canvasY,
        shiftKey: Boolean(event?.shiftKey),
        ctrlKey: Boolean(event?.ctrlKey),
        metaKey: Boolean(event?.metaKey),
        altKey: Boolean(event?.altKey),
        pointerType: event?.pointerType,
        originalEvent: event,
        target: event?.target,
    };
}

function scheduleDeferredInputCreateMenu(canvas, event, pending, allowed) {
    if (pending?.direction !== "from_input") return false;
    const token = ++deferredCreateMenuToken;
    const detail = buildInputDropDetail(canvas, event);
    const linkSnapshot = { ...pending };
    const before = {
        inputLinkId: getTargetInputLinkId(linkSnapshot),
        virtualLinkCount: getVirtualLinkCount(linkSnapshot.targetNode),
        graphVersion: Number((canvas?.graph || app.graph)?._version) || 0,
    };

    deferredCreateMenuPending = true;
    suppressNativeDropUntil = performance.now() + 1000;
    setNativeSearchVisualSuppression(true);
    closeNativeNodeSearchSoon();
    const releaseDeferredHold = holdDroppedLinkForMenu(canvas, detail);
    const events = canvas?.linkConnector?.events;
    let settled = false;
    let nativeLinkCreated = false;

    const cleanupNativeListeners = () => {
        events?.removeEventListener?.("link-created", onNativeLinkCreated);
        events?.removeEventListener?.("after-drop-links", onAfterDropLinks);
    };
    const releaseHold = () => releaseDeferredHold?.();
    const finishConnected = () => {
        if (settled || token !== deferredCreateMenuToken) return false;
        if (!hasDeferredInputDropConnected(canvas, linkSnapshot, before, nativeLinkCreated)) return false;
        settled = true;
        deferredCreateMenuPending = false;
        cleanupNativeListeners();
        releaseHold();
        setNativeSearchVisualSuppression(false);
        clearTemporaryRenderLink(canvas);
        return true;
    };
    const onNativeLinkCreated = () => {
        nativeLinkCreated = true;
        setTimeout(() => finishConnected(), 0);
    };
    const onAfterDropLinks = () => setTimeout(() => finishConnected(), 0);
    const checkConnectedSoon = () => {
        if (settled || token !== deferredCreateMenuToken || finishConnected()) return;
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => finishConnected());
    };

    events?.addEventListener?.("link-created", onNativeLinkCreated);
    events?.addEventListener?.("after-drop-links", onAfterDropLinks);
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(checkConnectedSoon);
    setTimeout(checkConnectedSoon, 16);
    setTimeout(checkConnectedSoon, 32);

    setTimeout(() => {
        if (settled) return;
        if (token !== deferredCreateMenuToken) {
            settled = true;
            cleanupNativeListeners();
            releaseHold();
            setNativeSearchVisualSuppression(false);
            return;
        }
        deferredCreateMenuPending = false;
        if (createMenu) {
            settled = true;
            cleanupNativeListeners();
            releaseHold();
            return;
        }
        if (finishConnected()) return;

        settled = true;
        cleanupNativeListeners();
        releaseHold();
        suppressNativeDropUntil = performance.now() + 800;
        openCreateMenu(canvas, linkSnapshot.targetNode, detail, allowed);
        closeNativeNodeSearchSoon();
    }, 70);
    return true;
}

function installQuickCreateCapture(canvas) {
    if (!canvas?.canvas || !canvas?.linkConnector?.events) return false;
    if (canvas === quickCreateCaptureCanvas && canvas.__h3EasyQuickCreateCaptureInstalled) return true;

    // Nodes 2.0 can replace app.canvas while the page is starting. A module-global
    // "installed" flag leaves the handlers attached to the discarded canvas and
    // makes the live canvas rely on the less reliable mouse-up fallback. Remove the
    // old global listeners and install against the current canvas instance instead.
    quickCreateCaptureCleanup?.();
    quickCreateCaptureCleanup = null;
    quickCreateCaptureCanvas = canvas;
    canvas.__h3EasyQuickCreateCaptureInstalled = true;
    const handler = (event) => {
        // A ContextMenu item click also bubbles through the global pointer-up
        // listeners while the temporary connector is still being held. Without
        // this guard, the first menu click is mistaken for another canvas drop:
        // the temporary line is reset and the menu is reopened before its item
        // callback can create the resource node.
        if (createMenu || deferredCreateMenuPending || event?.target?.closest?.(".litecontextmenu")) return;
        if (event?.button > 0 || performance.now() - lastCapturedDropAt < 80) return;
        const pending = getPendingConnectorLink(canvas);
        if (!pending) return;
        const [x, y] = pointerGraphPosition(canvas, event);
        if (pending.direction === "from_output") {
            const target = (canvas.graph?._nodes || []).find((node) => {
                if (!isTarget(node)) return false;
                const dot = getMediaDot(node);
                return dot && Math.hypot(x - dot.x, y - dot.y) <= 18;
            });
            if (!target) return;
            if (isSameNode(target, pending.sourceNode)) return;
            if (isMediaBridgeOutput(pending.sourceNode, pending.sourceSlot, pending.sourceType)) {
                if (!hasVirtualMediaLinks(target)) return;
                lastCapturedDropAt = performance.now();
                event.preventDefault?.();
                event.stopPropagation?.();
                event.stopImmediatePropagation?.();
                canvas.linkConnector.reset?.();
                return;
            }
            if (getNativeMediaBridgeLink(target)) {
                lastCapturedDropAt = performance.now();
                event.preventDefault?.();
                event.stopPropagation?.();
                event.stopImmediatePropagation?.();
                canvas.linkConnector.reset?.();
                return;
            }
            const added = addVirtualLink(target, pending.sourceNode, pending.sourceSlot, pending.sourceType);
            if (!added) return;
            lastCapturedDropAt = performance.now();
            event.preventDefault?.();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
            canvas.linkConnector.reset?.();
            closeNativeNodeSearchSoon();
            return;
        }
        const allowed = isTextOnlyMode(pending.targetNode)
            ? []
            : mediaReferenceMode(pending.targetNode) ? ["image", "video", "audio"] : ["image"];
        if (!allowed.length) return;
        if (scheduleDeferredInputCreateMenu(canvas, event, pending, allowed)) {
            lastCapturedDropAt = performance.now();
        }
    };
    const pointerTargets = [window, document, canvas.canvas];
    for (const target of pointerTargets) {
        target.addEventListener?.("pointerup", handler, true);
        target.addEventListener?.("mouseup", handler, true);
    }

    const events = canvas.linkConnector.events;
    const originalDispatch = typeof events.dispatch === "function" ? events.dispatch : null;
    const originalDispatchEvent = events.dispatchEvent;
    let wrappedDispatch = null;
    let wrappedDispatchEvent = null;
    if (originalDispatch) {
        wrappedDispatch = function dispatchWithMediaDropGuard(type, detail) {
            if (type === "before-drop-links") primeInputDropSuppression(canvas);
            if (shouldSuppressNativeDrop(type)) {
                closeNativeNodeSearchSoon();
                return false;
            }
            return originalDispatch.call(events, type, detail);
        };
        events.dispatch = wrappedDispatch;
    }
    wrappedDispatchEvent = function dispatchEventWithMediaDropGuard(event) {
        if (event?.type === "before-drop-links") primeInputDropSuppression(canvas);
        if (shouldSuppressNativeDrop(event?.type)) {
            suppressNativeDrop(event);
            return false;
        }
        return originalDispatchEvent.call(events, event);
    };
    events.dispatchEvent = wrappedDispatchEvent;
    const beforeDropLinksHandler = () => primeInputDropSuppression(canvas);
    const droppedOnCanvasHandler = (event) => {
        if (shouldSuppressNativeDrop(event?.type)) suppressNativeDrop(event);
    };
    events.addEventListener("before-drop-links", beforeDropLinksHandler, { capture: true });
    events.addEventListener("dropped-on-canvas", droppedOnCanvasHandler, { capture: true });

    quickCreateCaptureCleanup = () => {
        for (const target of pointerTargets) {
            target.removeEventListener?.("pointerup", handler, true);
            target.removeEventListener?.("mouseup", handler, true);
        }
        events.removeEventListener?.("before-drop-links", beforeDropLinksHandler, { capture: true });
        events.removeEventListener?.("dropped-on-canvas", droppedOnCanvasHandler, { capture: true });
        if (wrappedDispatch && events.dispatch === wrappedDispatch) events.dispatch = originalDispatch;
        if (events.dispatchEvent === wrappedDispatchEvent) events.dispatchEvent = originalDispatchEvent;
        canvas.__h3EasyQuickCreateCaptureInstalled = false;
        if (quickCreateCaptureCanvas === canvas) quickCreateCaptureCanvas = null;
    };
    return true;
}

function drawLinks(canvas, ctx) {
    const graph = canvas?.graph || app.graph;
    if (!graph?._nodes || canvas.links_render_mode === globalThis.LiteGraph?.HIDDEN_LINK) return;
    let missingLinkFound = false;
    for (const targetNode of graph._nodes) {
        if (!isTarget(targetNode)) continue;
        const links = ensureLinks(targetNode);
        for (const link of links) {
            const geometry = linkGeometry(targetNode, link);
            if (!geometry) {
                missingLinkFound = true;
                continue;
            }
            const highlighted = linkHighlighted(canvas, targetNode, geometry.sourceNode);
            const color = linkColor(canvas, targetNode, geometry.sourceNode, link);
            const width = canvas.connections_width || 3;
            ctx.save();
            ctx.lineJoin = "round";
            ctx.shadowBlur = 0;
            ctx.shadowColor = "transparent";
            ctx.beginPath();
            ctx.moveTo(geometry.source[0], geometry.source[1]);
            ctx.bezierCurveTo(geometry.source[0] + 80, geometry.source[1], geometry.target[0] - 80, geometry.target[1], geometry.target[0], geometry.target[1]);
            ctx.lineWidth = width + 4;
            ctx.strokeStyle = canvas.render_connections_border !== false && !canvas.low_quality ? COLOR_LINK_BORDER : "transparent";
            if (ctx.strokeStyle !== "transparent") ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(geometry.source[0], geometry.source[1]);
            ctx.bezierCurveTo(geometry.source[0] + 80, geometry.source[1], geometry.target[0] - 80, geometry.target[1], geometry.target[0], geometry.target[1]);
            ctx.lineWidth = width;
            ctx.strokeStyle = color;
            ctx.stroke();
            if (canvas.linkMarkerShape !== 0 && (canvas.ds?.scale ?? 1) >= 0.6 && canvas.highquality_render !== false) {
                ctx.beginPath();
                ctx.arc(geometry.mid[0], geometry.mid[1], 5, 0, Math.PI * 2);
                ctx.fillStyle = color;
                ctx.fill();
                ctx.fillStyle = highlighted ? "#222" : "#fff";
                ctx.font = "bold 7px sans-serif";
                ctx.textAlign = "center";
                ctx.textBaseline = "middle";
                ctx.fillText(String(link.order || 1), geometry.mid[0], geometry.mid[1] + 0.3);
            }
            ctx.restore();
        }
    }
    if (missingLinkFound) requestMentionPreviewRefresh();
}

function patchCanvas() {
    const canvas = app.canvas;
    if (!canvas || canvas.__h3EasyCanvasPatched || typeof canvas.drawConnections !== "function") return;
    canvas.__h3EasyCanvasPatched = true;
    patchedCanvas = true;
    const originalDraw = canvas.drawConnections;
    canvas.drawConnections = function drawConnectionsWithH3Links(ctx) {
        const result = originalDraw?.apply(this, arguments);
        const connectionContext = ctx || this.bgctx || this.ctx;
        const onConnectionLayer = connectionContext?.canvas === this?.bgcanvas || connectionContext === this?.bgctx || !this?.bgcanvas;
        if (connectionContext && onConnectionLayer) drawLinks(this, connectionContext);
        return result;
    };

    const originalDown = canvas.processMouseDown;
    canvas.processMouseDown = function processMouseDownWithH3Links(event) {
        if (!getInputConnection(this)) {
            const [x, y] = graphPosition(this, event);
            const hit = hitTestLinks(this.graph || app.graph, x, y);
            if (hit) {
                openLinkMenu(this, hit, event);
                event?.preventDefault?.();
                event?.stopImmediatePropagation?.();
                return true;
            }
        }
        const result = originalDown?.apply(this, arguments);
        return result;
    };

    const linkPointerHandler = (event) => {
        if (getPendingConnectorLink(canvas) || connectingOutput(canvas) || connectingInput(canvas)) return;
        const [x, y] = graphPosition(canvas, event);
        const hit = hitTestLinks(canvas.graph || app.graph, x, y);
        if (!hit) return;
        openLinkMenu(canvas, hit, event);
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
    };
    canvas.canvas?.addEventListener?.("pointerdown", linkPointerHandler, true);
    installQuickCreateCapture(canvas);
}

function getInputConnection(canvas) {
    const node = canvas?.connecting_node || canvas?.connectingNode;
    const input = canvas?.connecting_input || canvas?.connectingInput;
    if (!node || !isTarget(node) || !input) return null;
    const slot = typeof input === "number" ? node.inputs?.[input] : input;
    if (String(slot?.name || "") !== "media") return null;
    return { targetNode: node };
}

function promptInputSlot(node) {
    return (node?.inputs || []).find((input) => String(input?.name || "") === "prompt") || null;
}

function promptInputIsConnected(node) {
    return promptInputSlot(node)?.link != null;
}

function buildRuntimePrompt(node, runtimeLinks) {
    const promptWidget = getWidget(node, "prompt");
    const fallback = String(promptWidget?.value || "");
    const doc = node?.properties?.[PROMPT_DOC_PROP];
    if (!Array.isArray(doc?.parts)) return fallback;
    // 素材加载器以原生 bundle 接入时没有虚拟连线：@ 引用按加载器内的素材
    // 顺序定位，该顺序与 bundle 的序列化顺序（图 / 音 / 视频）一致。
    const bridgeOptions = runtimeLinks.length ? [] : mentionOptions(node);
    return doc.parts.map((part) => {
        if (part?.type === "dialogue") return `<d>${String(part.text || "")}</d>`;
        if (part?.type !== "mention") return String(part?.text || "");
        const mediaType = String(part.mediaType || "image").toLowerCase();
        const partSourceId = part.sourceId != null && Number.isFinite(Number(part.sourceId)) ? Number(part.sourceId) : null;
        const partOrdinal = Number(part.ordinal);
        let index = -1;
        if ((referenceMentionMode(node) === "index" || partSourceId == null) && Number.isFinite(partOrdinal) && partOrdinal > 0) {
            let ordinal = 0;
            for (let runtimeIndex = 0; runtimeIndex < runtimeLinks.length; runtimeIndex += 1) {
                const link = runtimeLinks[runtimeIndex];
                if (String(link.media_type || "image").toLowerCase() !== mediaType) continue;
                ordinal += 1;
                if (ordinal === partOrdinal) {
                    index = runtimeIndex;
                    break;
                }
            }
        }
        if (index < 0 && partSourceId != null) {
            index = runtimeLinks.findIndex((link) =>
                Number(link.source_id) === partSourceId
                && Number(link.source_slot) === Number(part.sourceSlot || 0)
                && String(link.media_type || "image").toLowerCase() === mediaType
            );
        }
        if (index < 0 && bridgeOptions.length) {
            const mediaIndex = Number(part.mediaIndex);
            if (Number.isFinite(mediaIndex) && mediaIndex > 0 && mediaIndex <= bridgeOptions.length) {
                index = mediaIndex - 1;
            } else {
                const match = bridgeOptions.findIndex((option) =>
                    String(option.type || "image").toLowerCase() === mediaType
                    && (!Number.isFinite(partOrdinal) || Number(option.ordinal) === partOrdinal)
                    && (partSourceId == null || Number(option.sourceId) === partSourceId));
                if (match >= 0) index = match;
            }
        }
        if (index >= 0) return `${RUNTIME_REF_PREFIX}${index + 1}__`;
        if (!canUseMediaMentions(node)) return String(part.tag || part.token || "");
        return `${UNRESOLVED_REF_PREFIX}${mediaType}__`;
    }).join("");
}

function preserveLinkedPromptInput(promptNode, node, name, fallbackValue) {
    const input = node?.inputs?.find((slot) => String(slot?.name || "") === name);
    if (input?.link != null) {
        const link = getNativeGraphLink(node.graph || app.graph, input.link);
        const originId = link?.origin_id ?? link?.originId;
        const originSlot = link?.origin_slot ?? link?.originSlot ?? 0;
        if (originId != null) {
            promptNode.inputs[name] = [String(originId), Number(originSlot) || 0];
            return;
        }
    }

    const existing = promptNode?.inputs?.[name];
    if (Array.isArray(existing) && existing.length >= 2) return;
    promptNode.inputs[name] = fallbackValue;
}

function patchGraphToPrompt() {
    if (patchedPrompt || typeof app.graphToPrompt !== "function") return;
    patchedPrompt = true;
    const original = app.graphToPrompt;
    app.graphToPrompt = async function graphToPromptWithOrderedMedia() {
        const promptData = await original.apply(this, arguments);
        const output = promptData?.output || {};
        for (const node of app.graph?._nodes || []) {
            // 无限段落：把稳定的工作流缓存作用域写进每一个提交；最终合成在
            // “只合成”模式下会临时移除 final_segment 连线，避免重跑上游段落。
            const sequencePromptNode = output[String(node.id)];
            if (sequencePromptNode && isSequenceSegmentNode(node)) {
                sequencePromptNode.inputs ||= {};
                sequencePromptNode.inputs.sequence_scope = sequenceGraphScope(node.graph || app.graph);
                const drawTarget = sequenceDrawTargetNodes.get(String(node.id));
                if (drawTarget) {
                    sequencePromptNode.inputs.sequence_scope = drawTarget.scope;
                    if (String(drawTarget.previousNodeId || "").trim()) {
                        // 单段抽卡必须切断上一段依赖，否则 ComfyUI 会把整条前半链
                        // 作为本次输出节点的依赖重新执行。后端会从本次进程内的段落
                        // 缓存恢复上一段，只采样当前目标段。
                        sequencePromptNode.inputs.previous_segment = "__aicg3d_cached_previous__";
                        sequencePromptNode.inputs.draw_previous_from_cache = true;
                        sequencePromptNode.inputs.draw_previous_chain_key = String(drawTarget.chainKey || "");
                        sequencePromptNode.inputs.draw_previous_index = Math.max(1, Number(drawTarget.previousIndex) || 1);
                        sequencePromptNode.inputs.draw_previous_node_id = String(drawTarget.previousNodeId || "");
                    }
                    sequencePromptNode.inputs.draw_previous_scope = String(drawTarget.scope || "");
                }
            }
            if (sequencePromptNode && sequenceSlotIndex(node.inputs, "final_segment") >= 0) {
                sequencePromptNode.inputs ||= {};
                sequencePromptNode.inputs.cache_scope = sequenceGraphScope(node.graph || app.graph);
                if (sequenceCacheOnlyNodes.has(String(node.id))) {
                    sequencePromptNode.inputs.final_segment = "__aicg3d_cache_only__";
                    sequencePromptNode.inputs.cache_only = true;
                    sequencePromptNode.inputs.cache_segment_count = Number(sequenceCacheOnlyCounts.get(String(node.id)) || 0);
                    sequencePromptNode.inputs.cache_segment_indices = JSON.stringify(
                        sequenceCacheOnlyIndices.get(String(node.id)) || [],
                    );
                    sequencePromptNode.inputs.cache_segment_nodes = JSON.stringify(
                        sequenceCacheOnlySegmentIds.get(String(node.id)) || [],
                    );
                    sequencePromptNode.inputs.cache_chain_key = String(sequenceCacheOnlyChainKeys.get(String(node.id)) || "");
                    sequencePromptNode.inputs.cache_segment_directory = String(sequenceCacheOnlySegmentDirs.get(String(node.id)) || "");
                } else {
                    sequencePromptNode.inputs.cache_only = false;
                    delete sequencePromptNode.inputs.cache_segment_count;
                    delete sequencePromptNode.inputs.cache_segment_indices;
                    delete sequencePromptNode.inputs.cache_segment_nodes;
                    delete sequencePromptNode.inputs.cache_chain_key;
                    delete sequencePromptNode.inputs.cache_segment_directory;
                }
            }
            // Segment Refine has its own inputs and is intentionally excluded
            // from the main/context media patch above. Its localized combo
            // labels still need to be converted back to backend enum values.
            if (isFinalUpscaleNode(node)) {
                const promptNode = output[String(node.id)];
                if (promptNode) {
                    promptNode.inputs ||= {};
                    for (const name of Object.keys(FINAL_UPSCALE_COMBO_DEFS)) {
                        if (!Array.isArray(promptNode.inputs[name])) {
                            promptNode.inputs[name] = canonicalFinalUpscaleOption(
                                name,
                                getWidgetValue(node, name, promptNode.inputs[name]),
                            );
                        }
                    }
                }
                continue;
            }
            if (isSegmentRefineNode(node)) {
                const promptNode = output[String(node.id)];
                if (!promptNode) continue;
                promptNode.inputs ||= {};
                if (!Array.isArray(promptNode.inputs.refine_mode)) {
                    promptNode.inputs.refine_mode = canonicalOption(
                        "refine_mode",
                        getWidgetValue(node, "refine_mode", "pixel_resize"),
                    );
                }
                if (!Array.isArray(promptNode.inputs.refine_execution)) {
                    promptNode.inputs.refine_execution = canonicalOption(
                        "refine_execution",
                        getWidgetValue(node, "refine_execution", "whole_segment"),
                    );
                }
                continue;
            }
            if (!isTarget(node)) continue;
            const promptNode = output[String(node.id)];
            if (!promptNode) continue;
            promptNode.inputs ||= {};
            const textOnlyMode = isTextOnlyMode(node);
            const mediaBridgeLink = textOnlyMode ? null : getMediaBridgeLink(node);
            if (mediaBridgeLink) promptNode.inputs.media = [String(mediaBridgeLink.source_id), mediaBridgeLink.source_slot];
            else delete promptNode.inputs.media;
            for (let index = 1; index <= transportMediaLimit(node); index += 1) {
                delete promptNode.inputs[`media_${index}`];
                delete promptNode.inputs[`media_type_${index}`];
            }
            if (node.__h3Editor) syncPromptFromEditor(node, false);
            const runtimeLinks = textOnlyMode || mediaBridgeLink
                ? []
                : normalizeLinks(node).filter((link) => Boolean(output[String(link.source_id)]));
            runtimeLinks.forEach((link, index) => {
                const source = output[String(link.source_id)];
                const slot = Number(link.source_slot) || 0;
                promptNode.inputs[`media_${index + 1}`] = [String(link.source_id), slot];
                promptNode.inputs[`media_type_${index + 1}`] = String(link.media_type || "image");
            });
            const promptInput = promptInputSlot(node);
            const promptLinkId = promptInput?.link;
            const existingPromptLink = promptNode.inputs.prompt;
            const hasPromptConnection = promptLinkId != null || Array.isArray(existingPromptLink);
            if (!hasPromptConnection) {
                promptNode.inputs.prompt = buildRuntimePrompt(node, runtimeLinks);
            } else if (promptLinkId != null && (!Array.isArray(existingPromptLink) || existingPromptLink.length < 2)) {
                // ComfyUI normally preserves connected widget inputs in graphToPrompt.
                // Reconstruct the link as a fallback for frontends that omit it after
                // the custom DOM editor replaces the native prompt widget.
                const promptLink = getNativeGraphLink(node.graph || app.graph, promptLinkId);
                const originId = promptLink?.origin_id ?? promptLink?.originId;
                const originSlot = promptLink?.origin_slot ?? promptLink?.originSlot ?? 0;
                if (originId != null) promptNode.inputs.prompt = [String(originId), Number(originSlot) || 0];
            }
            promptNode.inputs.mode = canonicalOption("mode", getWidgetValue(node, "mode", MODE_IMAGE));
            if (!isSelectedVideoContextNode(node)) {
                promptNode.inputs.resolution = canonicalOption("resolution", getWidgetValue(node, "resolution", "480P"));
                promptNode.inputs.aspect_ratio = canonicalOption("aspect_ratio", getWidgetValue(node, "aspect_ratio", "16:9"));
                preserveLinkedPromptInput(promptNode, node, "width", Number(getWidgetValue(node, "width", 1344)));
                preserveLinkedPromptInput(promptNode, node, "height", Number(getWidgetValue(node, "height", 768)));
                preserveLinkedPromptInput(
                    promptNode,
                    node,
                    "seconds",
                    Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Number(getWidgetValue(node, "seconds", 5)) || 5)),
                );
            } else {
                // 「已选视频上下文」的输出画布由节点自己的
                // 「输出分辨率 / 输出宽高比 / 宽·高」三组控件决定（默认跟随原片），
                // 时长仍取自视频；所以这里只丢掉旧 Easy 的 seconds / fps，
                // output_* 那几格原样传给后端。
                delete promptNode.inputs.resolution;
                delete promptNode.inputs.aspect_ratio;
                delete promptNode.inputs.width;
                delete promptNode.inputs.height;
                delete promptNode.inputs.seconds;
                delete promptNode.inputs.fps;
            }
            promptNode.inputs.advanced = asBoolean(getWidgetValue(node, "advanced", false));
            promptNode.inputs.prompt_optimizer_settings = false;
            promptNode.inputs.prompt_optimizer_scene_guide = promptOptimizerGuideForNode(node);
            promptNode.inputs.prompt_optimizer_resources = textOnlyMode
                ? "[]"
                : JSON.stringify(promptOptimizerResources(node));
            promptNode.inputs.prompt_optimizer_marker = JSON.stringify(node.properties?.[PROMPT_AUTO_MARKER_PROP] || {});
            promptNode.inputs.prompt_optimizer_prompt_connected = hasPromptConnection;
            if (!isSelectedVideoContextNode(node)) {
                promptNode.inputs.fps = Number(getWidgetValue(node, "fps", 24));
            }
            promptNode.inputs.keyframe_role = canonicalOption("keyframe_role", getWidgetValue(node, "keyframe_role", KEYFRAME_FIRST));
            promptNode.inputs.ref_image_size = canonicalOption("ref_image_size", getWidgetValue(node, "ref_image_size", REF_IMAGE_1K));
            promptNode.inputs.reference_mention_mode = canonicalOption("reference_mention_mode", getWidgetValue(node, "reference_mention_mode", "index"));
            if (isContextSegmentsNode(node)) {
                promptNode.inputs.audio_mode = canonicalOption(
                    "audio_mode",
                    getWidgetValue(node, "audio_mode", CONTEXT_AUDIO_GENERATED),
                );
                // Context Segments uses the per-segment seconds string as the
                // authoritative duration plan. Preserve an external link to
                // this widget instead of replacing it with the stale local
                // widget value during graph-to-prompt normalization.
                preserveLinkedPromptInput(
                    promptNode,
                    node,
                    "segment_seconds",
                    String(getWidgetValue(node, "segment_seconds", "") || ""),
                );
                promptNode.inputs.context_length = Number(getWidgetValue(node, "context_length", 5)) || 5;
                promptNode.inputs.continuity_mode = canonicalOption(
                    "continuity_mode",
                    getWidgetValue(node, "continuity_mode", CONTINUITY_LATENT),
                );
                promptNode.inputs.context_prompt_optimizer_mode = canonicalOption(
                    "context_prompt_optimizer_mode",
                    getWidgetValue(node, "context_prompt_optimizer_mode", "whole_sequence"),
                );
                promptNode.inputs.context_prompt_optimizer_concurrency = Math.max(
                    1,
                    Math.min(20, Number(getWidgetValue(node, "context_prompt_optimizer_concurrency", 3)) || 3),
                );
            } else if (isSelectedVideoContextNode(node)) {
                promptNode.inputs.segment_mode = canonicalOption(
                    "selected_video_segment_mode",
                    getWidgetValue(node, "segment_mode", SELECTED_VIDEO_SEGMENT_WHOLE),
                );
                promptNode.inputs.segment_cuts = String(getWidgetValue(node, "segment_cuts", "") || "");
                promptNode.inputs.context_length = Number(getWidgetValue(node, "context_length", 5)) || 5;
                promptNode.inputs.continuity_mode = canonicalOption(
                    "continuity_mode",
                    getWidgetValue(node, "continuity_mode", CONTINUITY_LATENT),
                );
                promptNode.inputs.context_prompt_optimizer_mode = canonicalOption(
                    "context_prompt_optimizer_mode",
                    getWidgetValue(node, "context_prompt_optimizer_mode", "whole_sequence"),
                );
                promptNode.inputs.context_prompt_optimizer_concurrency = Math.max(
                    1,
                    Math.min(20, Number(getWidgetValue(node, "context_prompt_optimizer_concurrency", 3)) || 3),
                );
            }
        }
        return promptData;
    };
}

function editorText(editor) {
    let result = "";
    const visit = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            result += String(node.textContent || "").replaceAll("\u200B", "");
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        if (node.classList?.contains("h3-mention-chip")) {
            result += node.dataset.token || "";
            return;
        }
        if (node.tagName === "BR") {
            result += "\n";
            return;
        }
        const block = ["DIV", "P"].includes(node.tagName);
        if (block && result && !result.endsWith("\n")) result += "\n";
        for (const child of node.childNodes || []) visit(child);
    };
    for (const child of editor.childNodes || []) visit(child);
    return result;
}

function sourceLabel(node) {
    return String(node?.title || node?.comfyClass || node?.type || "Media");
}

function widgetFilename(value) {
    const candidate = typeof value === "object" ? (value?.filename || value?.name || "") : value;
    const text = String(candidate || "").trim();
    if (!text || /^data:|^blob:|^https?:/i.test(text)) return "";
    return text.split(/[\\/]/).pop() || text;
}

function sourceFilename(node, mediaType) {
    if (!node) return "";
    const preferred = {
        image: ["image", "filename", "file"],
        video: ["video", "file", "filename", "video_file", "videofile"],
        audio: ["audio", "file", "filename", "audio_file", "audiofile"],
    }[mediaType] || ["file", "filename"];
    const preferredSet = new Set(preferred);
    const widgets = Array.isArray(node.widgets) ? node.widgets : [];
    const ordered = [
        ...widgets.filter((widget) => preferredSet.has(String(widget?.name || "").toLowerCase())),
        ...widgets,
    ];
    for (const widget of ordered) {
        const name = String(widget?.name || "").toLowerCase();
        const filename = widgetFilename(widget?.value);
        if (!filename) continue;
        if (preferredSet.has(name) || /\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov|mkv|avi|m4v|mp3|wav|flac|ogg|m4a)$/i.test(filename)) return filename;
    }
    return widgetFilename(node?.properties?.filename || node?.properties?.file || "");
}

function mediaLoaderStorageWidget(node) {
    if (isMediaLoader(node)) return getWidget(node, "media_state");
    if (isSequenceSegmentNode(node)) return getWidget(node, "inline_media_state");
    return null;
}

function mediaLoaderState(node) {
    const widget = mediaLoaderStorageWidget(node);
    if (!widget) return { images: [], audios: [], videos: [] };
    let value = widget.value;
    if (isSequenceSegmentNode(node) && !value) value = node.properties?.minimax_h3_inline_media_state || "";
    if (typeof value === "string") {
        try { value = JSON.parse(value || "{}"); } catch { value = {}; }
    }
    const state = { images: [], audios: [], videos: [] };
    for (const group of MEDIA_LOADER_GROUPS) {
        const values = Array.isArray(value?.[group.key]) ? value[group.key] : [];
        const normalized = values.map((entry) => {
            const filename = typeof entry === "object" ? entry?.filename : entry;
            return String(filename || "").replaceAll("\\", "/").replace(/^\/+/, "").trim();
        }).filter((filename) => filename && !filename.split("/").includes(".."))
            .filter((filename, index, list) => list.indexOf(filename) === index);
        state[group.key] = normalized;
    }
    return state;
}

function mediaLoaderEntryUrl(filename, type) {
    const normalized = mediaLoaderNormalizeFilename(filename);
    if (!normalized) return "";
    const parts = normalized.split("/");
    const name = parts.pop() || normalized;
    const params = new URLSearchParams({ filename: name, type: "input" });
    if (parts.length) params.set("subfolder", parts.join("/"));
    return `/view?${params.toString()}`;
}

function mediaLoaderMentionOptions(source, targetNode = source) {
    source = isMediaLoader(source) || isSequenceSegmentNode(source) ? source : null;
    if (!source) return [];
    const state = mediaLoaderState(source);
    const result = [];
    const counts = { image: 0, video: 0, audio: 0 };
    // Match the loader bundle's serialized order exactly. H3 still assigns
    // the official type-local Picture/Video/Audio tags downstream.
    for (const type of ["image", "audio", "video"]) {
        const key = `${type}s`;
        for (const filename of state[key] || []) {
            counts[type] += 1;
            const ordinal = counts[type];
            const tag = promptMentionTag(type, ordinal);
            const mode = referenceMentionMode(targetNode);
            const fullLabel = filename.split(/[\\/]/).pop() || filename;
            const label = mode === "index" ? `${LABELS[type] || type}${ordinal}` : truncateMentionLabel(fullLabel);
            result.push({
                type, tag, token: `@${mode === "index" ? label : fullLabel}`, label, fullLabel,
                ordinal, referenceMode: mode, source: TEXT.mediaLoaderMenuTitle,
                sourceId: Number(source.id), sourceSlot: 0, mediaIndex: result.length + 1,
                previewUrl: mediaLoaderEntryUrl(filename, type), filename,
            });
        }
    }
    return result;
}

function truncateMentionLabel(value, maxLength = 22) {
    const text = String(value || "");
    if (text.length <= maxLength) return text;
    return `${text.slice(0, Math.max(4, maxLength - 1))}\u2026`;
}

function sequenceSegmentResourceSource(node) {
    const seen = new Set();
    let current = node;
    while (current && isSequenceSegmentNode(current) && !seen.has(current)) {
        seen.add(current);
        const state = mediaLoaderState(current);
        if (Object.values(state).some((entries) => entries.length > 0)) return current;
        current = previousSequenceSegment(current);
    }
    return null;
}

function mentionOptions(node) {
    if (!canUseMediaMentions(node)) return [];
    if (isSequenceSegmentNode(node) && sequenceSegmentResourceSource(node) === node) {
        return mediaLoaderMentionOptions(node, node);
    }
    const native = getNativeMediaBridgeLink(node);
    const loader = native ? app.graph?.getNodeById?.(Number(native.source_id)) : null;
    if (loader && isMediaLoader(loader)) return mediaLoaderMentionOptions(loader, node);
    if (isSequenceSegmentNode(node)) {
        const inherited = sequenceSegmentResourceSource(previousSequenceSegment(node));
        if (inherited) return mediaLoaderMentionOptions(inherited, node);
    }
    const links = normalizeLinks(node);
    const mediaOrder = { image: 0, video: 1, audio: 2 };
    const orderedLinks = links
        .map((link, index) => ({ link, index }))
        .sort((left, right) => {
            const leftType = String(left.link.media_type || "image").toLowerCase();
            const rightType = String(right.link.media_type || "image").toLowerCase();
            return (mediaOrder[leftType] ?? 0) - (mediaOrder[rightType] ?? 0) || left.index - right.index;
        })
        .map((entry) => ({ link: entry.link, mediaIndex: entry.index + 1 }));
    const counts = { image: 0, video: 0, audio: 0 };
    const mode = referenceMentionMode(node);
    return orderedLinks.map(({ link, mediaIndex }) => {
        const type = String(link.media_type || "image");
        counts[type] = (counts[type] || 0) + 1;
        const ordinal = counts[type];
        const tag = type === "image" ? `<Picture ${ordinal}>` : type === "video" ? `<Video ${ordinal}>` : `<Audio ${ordinal}>`;
        const source = app.graph?.getNodeById?.(Number(link.source_id));
        watchMediaSourceNode(source);
        const filename = sourceFilename(source, type);
        const fullLabel = filename || sourceLabel(source);
        const label = mode === "index" ? `${LABELS[type] || type}${ordinal}` : truncateMentionLabel(fullLabel);
        return {
            type,
            tag,
            token: `@${mode === "index" ? label : fullLabel}`,
            label,
            fullLabel,
            ordinal,
            referenceMode: mode,
            source: sourceLabel(source),
            sourceId: Number(link.source_id),
            sourceSlot: Number(link.source_slot) || 0,
            mediaIndex,
            previewUrl: sourcePreviewUrl(source, type),
        };
    });
}

function findMentionOption(options, reference, mode) {
    const type = String(reference?.mediaType || reference?.type || "image").toLowerCase();
    const ordinal = Number(reference?.ordinal);
    const rawSourceId = reference?.sourceId;
    const sourceId = rawSourceId == null || rawSourceId === "" ? Number.NaN : Number(rawSourceId);
    const sourceSlot = Number(reference?.sourceSlot) || 0;
    const findByOrdinal = () => Number.isFinite(ordinal) && ordinal > 0
        ? options.find((item) => item.type === type && Number(item.ordinal) === ordinal)
        : null;
    if (mode === "index") return findByOrdinal();
    if (Number.isFinite(sourceId)) {
        return options.find((item) => Number(item.sourceId) === sourceId
            && Number(item.sourceSlot) === sourceSlot
            && item.type === type) || null;
    }
    // Official tags pasted before their media exists only carry a type and an
    // ordinal. In filename mode, use that ordinal once to claim the future
    // source; after resolution updateMentionChip stores sourceId/sourceSlot and
    // the reference becomes source-bound like any other filename-mode chip.
    return findByOrdinal();
}

function isLikelyVideoUrl(url) {
    const value = String(url || "").toLowerCase();
    return /\.(mp4|webm|mov|mkv|avi|m4v)(?:[?#].*)?$/.test(value)
        || /[?&]filename=[^&]*\.(mp4|webm|mov|mkv|avi|m4v)(?:[&#]|$)/.test(value);
}

function mediaViewUrlFromWidgets(node, preferredNames) {
    const widgets = Array.isArray(node?.widgets) ? node.widgets : [];
    const preferred = new Set(preferredNames);
    const candidates = [
        ...widgets.filter((widget) => preferred.has(String(widget?.name || "").toLowerCase())),
        ...widgets,
    ];
    for (const widget of candidates) {
        const value = widget?.value;
        if (!value) continue;
        const filename = typeof value === "object" ? value?.filename : value;
        if (!filename) continue;
        const name = String(widget?.name || "").toLowerCase();
        if (!preferred.has(name) && !/\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(String(filename))) continue;
        const params = new URLSearchParams({
            filename: String(filename),
            type: typeof value === "object" ? String(value.type || "input") : "input",
        });
        if (typeof value === "object" && value.subfolder) params.set("subfolder", String(value.subfolder));
        return `/view?${params.toString()}`;
    }
    return "";
}

function getNodeVideoSrc(node) {
    for (const widget of node?.widgets || []) {
        const element = widget?.element;
        const video = element?.matches?.("video") ? element : element?.querySelector?.("video");
        if (video?.currentSrc || video?.src) return video.currentSrc || video.src;
    }
    return mediaViewUrlFromWidgets(node, ["video", "file", "filename", "video_file", "videofile"]);
}

function refreshMentionPreviews() {
    for (const node of app.graph?._nodes || []) {
        if (!isTarget(node) && !isSequenceSegmentNode(node) && !isSequenceGlobalNode(node)) continue;
        normalizeLinks(node);
        if (!canUseMediaMentions(node)) {
            closeMentionMenu(node);
            continue;
        }
        const options = mentionOptions(node);
        const currentMode = referenceMentionMode(node);
        for (const chip of node.__h3Editor?.querySelectorAll?.(".h3-mention-chip") || []) {
            const sourceId = chip.dataset.sourceId ? Number(chip.dataset.sourceId) : null;
            const ordinal = Number(chip.dataset.ordinal) || null;
            const option = findMentionOption(options, {
                mediaType: chip.dataset.mediaType || "image",
                ordinal,
                sourceId,
                sourceSlot: Number(chip.dataset.sourceSlot) || 0,
            }, currentMode);
            updateMentionChip(chip, option || {
                type: chip.dataset.mediaType || "image",
                token: chip.dataset.token || "",
                label: chip.dataset.label || chip.dataset.fullLabel || "",
                fullLabel: chip.dataset.fullLabel || chip.dataset.label || "",
                referenceMode: currentMode,
                ordinal,
                sourceId,
                sourceSlot: Number(chip.dataset.sourceSlot) || 0,
                previewUrl: "",
                unresolved: true,
                pending: sourceId == null && ordinal != null,
            });
        }
        if (node.__h3Editor) syncPromptFromEditor(node, false);
        const menu = node.__h3MentionMenu;
        if (menu) {
            const query = String(menu.mention?.query || "").toLowerCase();
            menu.options = options.filter((option) => !query || `${option.label} ${option.fullLabel || ""} ${option.source}`.toLowerCase().includes(query));
            menu.activeIndex = Math.min(menu.activeIndex, Math.max(0, menu.options.length - 1));
            renderMentionMenu(node);
        }
        node.setDirtyCanvas?.(true, true);
    }
    app.graph?.setDirtyCanvas?.(true, true);
}

function updateMentionChip(chip, option) {
    if (!chip || !option) return;
    const nextToken = option.token || option.tag || chip.dataset.token || "";
    const nextTag = option.tag || chip.dataset.tag || nextToken;
    const nextLabel = option.label || chip.dataset.label || nextToken;
    const nextFullLabel = option.fullLabel || nextLabel;
    const nextPreviewUrl = option.previewUrl || "";
    chip.classList.toggle("is-pending", Boolean(option.pending));
    chip.classList.toggle("is-unresolved", Boolean(option.unresolved) && !option.pending);
    chip.dataset.token = nextToken;
    chip.dataset.tag = nextTag;
    chip.dataset.label = nextLabel;
    chip.dataset.fullLabel = nextFullLabel;
    chip.dataset.mediaType = option.type || chip.dataset.mediaType || "image";
    chip.dataset.referenceMode = option.referenceMode || chip.dataset.referenceMode || "index";
    chip.dataset.ordinal = Number(option.ordinal) || chip.dataset.ordinal || "";
    chip.dataset.mediaIndex = Number(option.mediaIndex) || chip.dataset.mediaIndex || "";
    chip.dataset.pendingReference = option.pending ? "true" : "";
    if (option.sourceId != null) chip.dataset.sourceId = String(option.sourceId);
    if (option.sourceSlot != null) chip.dataset.sourceSlot = String(Number(option.sourceSlot) || 0);
    chip.dataset.previewUrl = nextPreviewUrl;
    chip.title = option.pending
        ? (ZH_BROWSER ? "\u7b49\u5f85\u8fde\u63a5\u5bf9\u5e94\u5e8f\u53f7\u7684\u5a92\u4f53\u7d20\u6750" : "Waiting for media with the matching index")
        : option.unresolved
            ? (ZH_BROWSER ? "\u5df2\u65ad\u5f00\uff1a\u8bf7\u91cd\u65b0\u8fde\u63a5\u6216\u5220\u9664\u8be5\u5f15\u7528" : "Disconnected: reconnect or remove this reference")
        : nextFullLabel;
    const label = chip.querySelector?.(".h3-mention-chip-label");
    if (label) label.textContent = `@${nextLabel}`;
    const thumb = chip.querySelector?.(".h3-mention-chip-thumb");
    if (thumb && (thumb.dataset?.previewUrl !== nextPreviewUrl || thumb.dataset?.mediaType !== (option.type || "image"))) {
        const replacement = makeMentionThumb(option);
        replacement.dataset.previewUrl = nextPreviewUrl;
        thumb.replaceWith(replacement);
    } else if (!thumb) {
        const replacement = makeMentionThumb(option);
        replacement.dataset.previewUrl = nextPreviewUrl;
        chip.prepend(replacement);
    }
}

function requestMentionPreviewRefresh() {
    if (mentionPreviewRefreshTimer) return;
    mentionPreviewRefreshTimer = setTimeout(() => {
        mentionPreviewRefreshTimer = null;
        refreshMentionPreviews();
    }, 0);
}

function watchMediaSourceNode(node) {
    if (!node) return;
    node.__h3MediaSourceWatchInstalled = true;
    for (const widget of node.widgets || []) {
        if (!widget || widget.__h3MediaSourceWatchInstalled) continue;
        widget.__h3MediaSourceWatchInstalled = true;
        const originalCallback = widget.callback;
        widget.callback = function onMediaSourceWidgetChange(value) {
            const result = originalCallback?.apply(this, arguments);
            requestMentionPreviewRefresh();
            return result;
        };
        const element = widget.inputEl || widget.element;
        element?.addEventListener?.("change", requestMentionPreviewRefresh, true);
        element?.addEventListener?.("input", requestMentionPreviewRefresh, true);
    }
}

function installMediaSourceNode(nodeType, nodeData) {
    const name = String(h3ClassName(nodeData?.name) || "").toLowerCase();
    if (!name.includes("loadimage") && !name.includes("loadvideo") && !name.includes("loadaudio")) return;
    if (nodeType.prototype.__h3MediaSourceInstalled) return;
    nodeType.prototype.__h3MediaSourceInstalled = true;
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3MediaSource() {
        const result = originalCreated?.apply(this, arguments);
        watchMediaSourceNode(this);
        return result;
    };
const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3MediaSource(info) {
        const result = originalConfigure?.apply(this, arguments);
        watchMediaSourceNode(this);
        requestMentionPreviewRefresh();
        return result;
    };
}

function getVideoFrameThumbnail(videoUrl) {
    if (!videoUrl) return "";
    const cached = videoThumbnailCache.get(videoUrl);
    if (cached?.dataUrl) return cached.dataUrl;
    if (cached?.loading) return "";
    if (cached?.failed) {
        if (Date.now() - Number(cached.failedAt || 0) < 1800) return "";
        videoThumbnailCache.delete(videoUrl);
    }
    if (!isLikelyVideoUrl(videoUrl) && !/^blob:|^data:video\//i.test(videoUrl)) return "";

    const entry = { loading: true, dataUrl: "" };
    videoThumbnailCache.set(videoUrl, entry);
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    let finished = false;
    let sampleTimes = [];
    let sampleIndex = 0;
    let bestFrame = null;

    const cleanup = () => {
        video.removeAttribute("src");
        video.load?.();
    };
    const succeed = (dataUrl) => {
        if (finished || !dataUrl) return;
        finished = true;
        entry.loading = false;
        entry.dataUrl = dataUrl;
        cleanup();
        requestMentionPreviewRefresh();
    };
    const fail = () => {
        if (finished) return;
        finished = true;
        entry.loading = false;
        entry.failed = true;
        entry.failedAt = Date.now();
        cleanup();
    };
    const measureFrame = (context, width, height) => {
        try {
            const data = context.getImageData(0, 0, width, height).data;
            let total = 0;
            let bright = 0;
            let count = 0;
            const stride = 4 * Math.max(1, Math.floor((width * height) / 1600));
            for (let index = 0; index < data.length; index += stride) {
                const luminance = (data[index] * 0.2126) + (data[index + 1] * 0.7152) + (data[index + 2] * 0.0722);
                total += luminance;
                if (luminance > 24) bright += 1;
                count += 1;
            }
            const average = count ? total / count : 0;
            const brightRatio = count ? bright / count : 0;
            return { score: average + brightRatio * 90, usable: average > 18 || brightRatio > 0.035 };
        } catch {
            return { score: 255, usable: true };
        }
    };
    const capture = () => {
        if (finished || !video.videoWidth || !video.videoHeight) return;
        try {
            const canvas = document.createElement("canvas");
            const scale = Math.min(1, 96 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
            canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
            const context = canvas.getContext("2d");
            context.drawImage(video, 0, 0, canvas.width, canvas.height);
            const quality = measureFrame(context, canvas.width, canvas.height);
            const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
            if (!bestFrame || quality.score > bestFrame.score) bestFrame = { dataUrl, score: quality.score };
            if (quality.usable) succeed(dataUrl);
            else seekNextSample();
        } catch {
            fail();
        }
    };
    const captureDecodedFrame = () => {
        if (finished) return;
        if (typeof video.requestVideoFrameCallback === "function") video.requestVideoFrameCallback(capture);
        else setTimeout(capture, 80);
    };
    const seekNextSample = () => {
        if (finished) return;
        if (sampleIndex >= sampleTimes.length) {
            if (bestFrame?.dataUrl && bestFrame.score > 18) succeed(bestFrame.dataUrl);
            else fail();
            return;
        }
        const nextTime = sampleTimes[sampleIndex++];
        try {
            if (Math.abs(Number(video.currentTime || 0) - nextTime) < 0.015) captureDecodedFrame();
            else video.currentTime = nextTime;
        } catch {
            captureDecodedFrame();
        }
    };

    setTimeout(fail, 4500);
    video.addEventListener("loadedmetadata", () => {
        const duration = Number(video.duration);
        if (!Number.isFinite(duration) || duration <= 0) sampleTimes = [0];
        else {
            const end = Math.max(0, duration - 0.06);
            sampleTimes = Array.from(new Set([
                duration * 0.12,
                0.5,
                duration * 0.3,
                duration * 0.55,
                duration * 0.8,
            ].map((time) => Number(Math.min(end, Math.max(0, time)).toFixed(3)))));
        }
        seekNextSample();
    }, { once: true });
    video.addEventListener("seeked", captureDecodedFrame);
    video.addEventListener("error", fail, { once: true });
    video.src = videoUrl;
    video.load?.();
    return "";
}

function sourcePreviewUrl(node, mediaType) {
    if (!node) return "";
    if (mediaType === "audio") return "";
    if (mediaType === "image") {
        const currentImageUrl = mediaViewUrlFromWidgets(node, ["image", "file", "filename"]);
        if (currentImageUrl) return currentImageUrl;
    }
    const image = (node.imgs || []).find((item) => item?.src && !isLikelyVideoUrl(item.src));
    if (image?.src) return image.src;
    for (const widget of node.widgets || []) {
        const element = widget?.element;
        const img = element?.matches?.("img") ? element : element?.querySelector?.("img");
        if (img?.src) return img.src;
        const video = element?.matches?.("video") ? element : element?.querySelector?.("video");
        if (mediaType === "video" && video?.poster) return video.poster;
    }
    if (mediaType === "video") return getVideoFrameThumbnail(getNodeVideoSrc(node));
    const value = getWidget(node, "image")?.value;
    const filename = typeof value === "object" ? value?.filename : value;
    if (!filename) return "";
    const params = new URLSearchParams({ filename: String(filename), type: typeof value === "object" ? String(value.type || "input") : "input" });
    if (typeof value === "object" && value.subfolder) params.set("subfolder", String(value.subfolder));
    return `/view?${params.toString()}`;
}

function makeAudioIcon(className) {
    const image = document.createElement("img");
    image.className = className;
    image.alt = "";
    image.draggable = false;
    image.setAttribute("aria-hidden", "true");
    image.src = AUDIO_ICON_SVG;
    image.style.background = "transparent";
    return image;
}

function makeMentionThumb(option, menu = false) {
    const className = menu ? "h3-mention-menu-thumb" : "h3-mention-chip-thumb";
    if (option.type === "audio") {
        const audio = makeAudioIcon(className);
        audio.dataset.previewUrl = "";
        audio.dataset.mediaType = "audio";
        return audio;
    }
    if (option.previewUrl) {
        const image = document.createElement("img");
        image.className = className;
        image.alt = "";
        image.draggable = false;
        image.src = option.previewUrl;
        image.dataset.previewUrl = option.previewUrl;
        image.dataset.mediaType = option.type || "image";
        image.addEventListener("error", () => image.replaceWith(makeMentionThumb({ ...option, previewUrl: "" }, menu)), { once: true });
        return image;
    }
    const icon = document.createElement("span");
    icon.className = `${className} is-${option.type || "image"}`;
    icon.setAttribute("aria-hidden", "true");
    icon.dataset.previewUrl = "";
    icon.dataset.mediaType = option.type || "image";
    return icon;
}

function makeMentionChip(option) {
    const chip = document.createElement("span");
    chip.className = `h3-mention-chip${option.pending ? " is-pending" : option.unresolved ? " is-unresolved" : ""}`;
    chip.contentEditable = "false";
    chip.dataset.token = option.token || option.tag || "";
    chip.dataset.tag = option.tag || option.token || "";
    chip.dataset.label = option.label || "";
    chip.dataset.fullLabel = option.fullLabel || option.label || "";
    chip.dataset.mediaType = option.type || "image";
    chip.dataset.referenceMode = option.referenceMode || "index";
    chip.dataset.ordinal = Number(option.ordinal) || "";
    chip.dataset.mediaIndex = Number(option.mediaIndex) || "";
    chip.dataset.sourceId = option.sourceId != null ? String(option.sourceId) : "";
    chip.dataset.sourceSlot = String(option.sourceSlot || 0);
    chip.dataset.previewUrl = option.previewUrl || "";
    chip.dataset.pendingReference = option.pending ? "true" : "";
    chip.title = option.pending
        ? (ZH_BROWSER ? "\u7b49\u5f85\u8fde\u63a5\u5bf9\u5e94\u5e8f\u53f7\u7684\u5a92\u4f53\u7d20\u6750" : "Waiting for media with the matching index")
        : option.unresolved
            ? (ZH_BROWSER ? "\u5df2\u65ad\u5f00\uff1a\u8bf7\u91cd\u65b0\u8fde\u63a5\u6216\u5220\u9664\u8be5\u5f15\u7528" : "Disconnected: reconnect or remove this reference")
        : (option.fullLabel || option.label || "");
    const label = document.createElement("span");
    label.className = "h3-mention-chip-label";
    label.textContent = `@${option.label || ""}`;
    chip.append(makeMentionThumb(option), label);
    chip.addEventListener("pointerdown", (event) => {
        if (event.target?.closest?.(".h3-mention-chip-label")) return;
        event.preventDefault();
        event.stopPropagation();
        const selection = window.getSelection?.();
        if (!selection) return;
        const range = document.createRange();
        const before = event.clientX < chip.getBoundingClientRect().left + chip.getBoundingClientRect().width / 2;
        before ? range.setStartBefore(chip) : range.setStartAfter(chip);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
    });
    return chip;
}

function isDialogueBlock(node) {
    return node?.nodeType === Node.ELEMENT_NODE && node.classList?.contains(DIALOGUE_CLASS);
}

function dialogueBlockText(block) {
    return editorText(block);
}

function makeDialogueBlock(value = "") {
    const block = document.createElement("span");
    block.className = DIALOGUE_CLASS;
    block.spellcheck = false;
    block.dataset.dialogue = "true";
    appendTextWithBreaks(block, value);
    if (!String(value || "")) block.append(makeCaretSentinel());
    return block;
}

function ensureDialogueInnerCaret(block) {
    if (!block || dialogueBlockText(block)) return;
    if (![...(block.childNodes || [])].some((node) => isCaretSentinelText(node))) {
        block.append(makeCaretSentinel());
    }
}

function appendDialogueBlock(container, value = "") {
    container.append(makeCaretSentinel(), makeDialogueBlock(value), makeCaretSentinel());
}

function appendPromptTextWithDialogueBlocks(container, value) {
    const source = String(value || "");
    const pattern = /<d>([\s\S]*?)<\/d>/gi;
    let cursor = 0;
    let match;
    while ((match = pattern.exec(source))) {
        appendTextWithBreaks(container, source.slice(cursor, match.index));
        appendDialogueBlock(container, match[1]);
        cursor = match.index + match[0].length;
    }
    appendTextWithBreaks(container, source.slice(cursor));
}

function promptViewMode(node) {
    return String(node?.properties?.[PROMPT_VIEW_PROP] || PROMPT_VIEW_STRUCTURED) === PROMPT_VIEW_RAW
        ? PROMPT_VIEW_RAW
        : PROMPT_VIEW_STRUCTURED;
}

function isRawPromptMode(node) {
    return promptViewMode(node) === PROMPT_VIEW_RAW;
}

function setPromptViewMode(node, mode) {
    if (!node) return;
    node.properties ||= {};
    node.properties[PROMPT_VIEW_PROP] = mode === PROMPT_VIEW_RAW ? PROMPT_VIEW_RAW : PROMPT_VIEW_STRUCTURED;
}

function promptMentionTag(type, ordinal) {
    const mediaType = String(type || "image").toLowerCase();
    const index = Number(ordinal);
    if (!Number.isFinite(index) || index <= 0) return "";
    if (mediaType === "image") return "<Picture " + index + ">";
    if (mediaType === "video") return "<Video " + index + ">";
    if (mediaType === "audio") return "<Audio " + index + ">";
    return "";
}

function promptTextFromPart(part) {
    if (part?.type === "dialogue") return "<d>" + String(part.text || "") + "</d>";
    if (part?.type !== "mention") return String(part?.text || "");
    return String(part.tag || part.token || promptMentionTag(part.mediaType, part.ordinal) || "");
}

function promptDocTextFromParts(parts) {
    return (Array.isArray(parts) ? parts : []).map((part) => promptTextFromPart(part)).join("");
}

function promptPartsFromText(node, value) {
    const text = String(value || "");
    const parts = [];
    const pushText = (chunk) => {
        const next = String(chunk || "");
        if (!next) return;
        if (parts.at(-1)?.type === "text") parts[parts.length - 1].text += next;
        else parts.push({ type: "text", text: next });
    };
    let plainStart = 0;
    let cursor = 0;
    const candidates = pastedMentionCandidates(node);
    while (cursor < text.length) {
        const dialogueMatch = text.slice(cursor).match(/^<d>([\s\S]*?)<\/d>/i);
        const match = dialogueMatch ? {
            raw: dialogueMatch[0],
            kind: "dialogue",
            text: dialogueMatch[1] || "",
        } : pastedOfficialMediaTagMatch(node, text, cursor)
            || candidates.find((candidate) => text.slice(cursor, cursor + candidate.raw.length).toLocaleLowerCase() === candidate.raw.toLocaleLowerCase());
        if (!match) {
            cursor += 1;
            continue;
        }
        if (plainStart < cursor) pushText(text.slice(plainStart, cursor));
        if (match.kind === "dialogue") {
            parts.push({ type: "dialogue", text: match.text });
            cursor += match.raw.length;
            plainStart = cursor;
            continue;
        }
        const option = match.option || {};
        parts.push({
            type: "mention",
            token: match.raw || option.token || "",
            tag: option.tag || match.raw || option.token || "",
            label: option.label || "",
            fullLabel: option.fullLabel || option.label || "",
            mediaType: option.type || "image",
            referenceMode: option.referenceMode || referenceMentionMode(node),
            ordinal: Number(option.ordinal) || null,
            mediaIndex: Number(option.mediaIndex) || null,
            sourceId: option.sourceId != null ? Number(option.sourceId) : null,
            sourceSlot: Number(option.sourceSlot) || 0,
            previewUrl: option.previewUrl || "",
            unresolved: Boolean(option.unresolved),
            pending: Boolean(option.pending),
        });
        cursor += match.raw.length;
        plainStart = cursor;
    }
    if (plainStart < text.length) pushText(text.slice(plainStart));
    return parts;
}

function serializeRawPromptDoc(node, editor) {
    let text = "";
    const parts = [];
    const pushText = (value) => {
        const next = String(value || "").replaceAll(CARET_SENTINEL, "");
        if (!next) return;
        text += next;
    };
    const visit = (item) => {
        if (item.nodeType === Node.TEXT_NODE) {
            pushText(item.textContent);
            return;
        }
        if (item.nodeType !== Node.ELEMENT_NODE) return;
        if (isDialogueBlock(item)) {
            const dialogue = dialogueBlockText(item);
            text += `<d>${dialogue}</d>`;
            return;
        }
        if (isMentionChip(item)) {
            text += String(item.dataset.tag || item.dataset.token || "");
            return;
        }
        if (item.tagName === "BR") {
            text += "\n";
            return;
        }
        for (const child of item.childNodes || []) visit(child);
    };
    for (const child of editor.childNodes || []) visit(child);
    return {
        version: 1,
        text,
        parts: promptPartsFromText(node, text),
    };
}

function appendRawPromptText(container, value) {
    appendTextWithBreaks(container, String(value || ""));
}

function serializeEditorDoc(editor) {
    const node = editorPromptNode(editor);
    if (isRawPromptMode(node)) {
        const current = node?.properties?.[PROMPT_DOC_PROP];
        if (!node?.__h3RawPromptNeedsSync && current) return clonePromptDoc(current);
        return serializeRawPromptDoc(node, editor);
    }
    const parts = [];
    const pushText = (text) => {
        const value = String(text || "").replaceAll("\u200B", "");
        if (!value) return;
        if (parts.at(-1)?.type === "text") parts[parts.length - 1].text += value;
        else parts.push({ type: "text", text: value });
    };
    const visit = (item) => {
        if (item.nodeType === Node.TEXT_NODE) {
            pushText(item.textContent);
            return;
        }
        if (item.nodeType !== Node.ELEMENT_NODE) return;
        if (isDialogueBlock(item)) {
            const text = dialogueBlockText(item);
            parts.push({ type: "dialogue", text });
            return;
        }
        if (item.classList?.contains("h3-mention-chip")) {
            parts.push({
                type: "mention",
                token: item.dataset.token || "",
                tag: item.dataset.tag || item.dataset.token || "",
                label: item.dataset.label || "",
                fullLabel: item.dataset.fullLabel || item.dataset.label || "",
                mediaType: item.dataset.mediaType || "image",
                referenceMode: item.dataset.referenceMode || "index",
                ordinal: Number(item.dataset.ordinal) || null,
                mediaIndex: Number(item.dataset.mediaIndex) || null,
                sourceId: item.dataset.sourceId ? Number(item.dataset.sourceId) : null,
                sourceSlot: Number(item.dataset.sourceSlot) || 0,
                previewUrl: item.dataset.previewUrl || "",
            });
            return;
        }
        if (item.tagName === "BR") {
            pushText("\n");
            return;
        }
        const block = ["DIV", "P"].includes(item.tagName);
        if (block && parts.length && !(parts.at(-1)?.type === "text" && parts.at(-1).text.endsWith("\n"))) pushText("\n");
        for (const child of item.childNodes || []) visit(child);
    };
    for (const child of editor.childNodes || []) visit(child);
    return {
        version: 1,
        text: promptDocTextFromParts(parts),
        parts,
    };
}

function appendTextWithBreaks(container, value) {
    String(value || "").split("\n").forEach((part, index) => {
        if (index) container.append(document.createElement("br"));
        if (part) container.append(document.createTextNode(part));
    });
}

function renderEditorFromNode(node, force = false) {
    const editor = node?.__h3Editor;
    const widget = getWidget(node, "prompt") || getWidget(node, "创意描述");
    if (!editor || !widget || (document.activeElement === editor && !force)) return;
    const doc = node.properties?.[PROMPT_DOC_PROP];
    editor.textContent = "";
    const raw = isRawPromptMode(node);
    editor.classList.toggle("is-raw", raw);
    node.__h3EditorWrap?.classList?.toggle("is-raw", raw);
    if (raw) {
        closeMentionMenu(node);
        appendRawPromptText(editor, Array.isArray(doc?.parts) ? promptDocTextFromParts(doc.parts) : String(doc?.text ?? widget.value ?? ""));
        return;
    }
    if (!Array.isArray(doc?.parts)) {
        appendPromptTextWithDialogueBlocks(editor, String(widget.value || ""));
        return;
    }
    const live = mentionOptions(node);
    for (const part of doc.parts) {
        if (part?.type === "dialogue") {
            appendDialogueBlock(editor, String(part.text || ""));
            continue;
        }
        if (part?.type !== "mention") {
            appendTextWithBreaks(editor, part?.text || "");
            continue;
        }
        const currentMode = referenceMentionMode(node);
        const partSourceId = part.sourceId != null && Number.isFinite(Number(part.sourceId)) ? Number(part.sourceId) : null;
        const partOrdinal = Number(part.ordinal) || null;
        const option = findMentionOption(live, {
            mediaType: part.mediaType || "image",
            ordinal: partOrdinal,
            sourceId: partSourceId,
            sourceSlot: Number(part.sourceSlot) || 0,
        }, currentMode);
        editor.append(makeMentionChip({
            type: part.mediaType || option?.type || "image",
            token: option?.token || part.token || option?.tag || "",
            tag: option?.tag || part.tag || part.token || "",
            label: option?.label || part.label || part.token || "",
            fullLabel: option?.fullLabel || part.fullLabel || part.label || part.token || "",
            referenceMode: currentMode,
            ordinal: option?.ordinal ?? part.ordinal,
            sourceId: option?.sourceId ?? part.sourceId,
            sourceSlot: option?.sourceSlot ?? part.sourceSlot ?? 0,
            previewUrl: option?.previewUrl || "",
            unresolved: !option,
            pending: !option && partSourceId == null && partOrdinal != null,
        }));
    }
}

function syncPromptFromEditor(node, markDirty = true) {
    const editor = node?.__h3Editor;
    const widget = getWidget(node, "prompt");
    if (!editor || !widget || node.__h3EditorSyncing) return;
    node.__h3EditorSyncing = true;
    try {
        const doc = serializeEditorDoc(editor);
        widget.value = doc.text;
        if (widget._state) widget._state.value = doc.text;
        node.properties ||= {};
        node.properties[PROMPT_DOC_PROP] = doc;
        syncModeWidgets(node);
        if (isRawPromptMode(node)) node.__h3RawPromptNeedsSync = false;
        syncSegmentSummary(node);
        if (markDirty) {
            node.setDirtyCanvas?.(true, true);
            app.graph?.setDirtyCanvas?.(true, true);
            app.graph?.change?.();
        }
    } finally {
        node.__h3EditorSyncing = false;
    }
}

function clonePromptDoc(doc) {
    const source = doc && typeof doc === "object" ? doc : {};
    return {
        version: 1,
        text: String(source.text || ""),
        parts: Array.isArray(source.parts) ? source.parts.map((part) => ({ ...part })) : [],
    };
}

function promptDocKey(doc) {
    return JSON.stringify(clonePromptDoc(doc));
}

function editorPromptNode(editor) {
    return editor?.__h3PromptNode || null;
}

function editorFromEvent(event) {
    const target = event?.target;
    if (target?.closest) {
        const editor = target.closest(".h3-prompt-editor");
        if (editor) return editor;
    }
    const active = typeof document !== "undefined" ? document.activeElement : null;
    return active?.closest?.(".h3-prompt-editor") || activePromptNode?.__h3Editor || null;
}

/* 素材库是独立面板，点它的那一瞬间提示词编辑器已经失焦，实时 selection 找不回光标。
   所以光标每落一次就记一份「节点 + 位置」，点素材时按这份记录插回原处。 */
function rememberPromptCaret(node, range) {
    if (node) activePromptNode = node;
    if (range) activePromptRange = range;
}

function currentCaretRange(editor) {
    if (!editor) return null;
    const selection = typeof window !== "undefined" ? window.getSelection?.() : null;
    if (!selection?.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return null;
    return range.cloneRange();
}

/* 把光标放回记录下来的位置。必须先聚焦再落 range，因为重新聚焦会把光标重置掉。 */
function restoreCaretRange(editor, range) {
    if (!editor || !range || !editor.contains(range.startContainer)) return false;
    editor.focus({ preventScroll: true });
    const selection = window.getSelection?.();
    if (!selection) return false;
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
}

function captureActivePromptCaret() {
    if (typeof document === "undefined") return;
    const selection = window.getSelection?.();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const container = range.startContainer;
    const element = container?.nodeType === 1 ? container : container?.parentElement;
    const editor = element?.closest?.(".h3-prompt-editor") || null;
    if (!editor) return;
    const node = editorPromptNode(editor);
    if (!node) return;
    rememberPromptCaret(node, currentCaretRange(editor));
}

function isPromptUndoRedoEvent(event) {
    if (!(event?.ctrlKey || event?.metaKey)) return false;
    const key = String(event.key || "").toLowerCase();
    const code = String(event.code || "");
    return key === "z" || key === "y" || code === "KeyZ" || code === "KeyY";
}

function ensurePromptHistory(node) {
    const editor = node?.__h3Editor;
    if (!editor) return null;
    if (node.__h3PromptHistory) return node.__h3PromptHistory;
    const doc = clonePromptDoc(serializeEditorDoc(editor));
    node.__h3PromptHistory = {
        undo: [{ doc }],
        redo: [],
        lastKey: promptDocKey(doc),
        applying: false,
    };
    return node.__h3PromptHistory;
}

function resetPromptHistory(node) {
    node.__h3PromptHistory = null;
    ensurePromptHistory(node);
}

function pushPromptHistory(node) {
    const history = ensurePromptHistory(node);
    const editor = node?.__h3Editor;
    if (!history || !editor || history.applying) return;
    const doc = clonePromptDoc(serializeEditorDoc(editor));
    const key = promptDocKey(doc);
    if (key === history.lastKey) return;
    history.undo.push({ doc });
    if (history.undo.length > PROMPT_HISTORY_LIMIT) history.undo.shift();
    history.redo = [];
    history.lastKey = key;
}

function setEditorCaretAtEnd(editor) {
    if (!editor) return;
    const selection = window.getSelection?.();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
}

function applyPromptHistoryEntry(node, entry) {
    const history = node?.__h3PromptHistory;
    const editor = node?.__h3Editor;
    const widget = getWidget(node, "prompt");
    if (!history || !editor || !entry?.doc || !widget) return false;
    history.applying = true;
    try {
        const doc = clonePromptDoc(entry.doc);
        node.properties ||= {};
        node.properties[PROMPT_DOC_PROP] = doc;
        widget.value = doc.text;
        if (widget._state) widget._state.value = doc.text;
        renderEditorFromNode(node, true);
        syncPromptFromEditor(node, false);
        history.lastKey = promptDocKey(doc);
    } finally {
        history.applying = false;
    }
    closeMentionMenu(node);
    editor.focus();
    setEditorCaretAtEnd(editor);
    return true;
}

function handlePromptHistoryKeydown(node, event) {
    if (!isPromptUndoRedoEvent(event)) return false;
    event.preventDefault?.();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();
    const history = ensurePromptHistory(node);
    if (!history) return true;
    const key = String(event.key || "").toLowerCase();
    const isRedo = key === "y" || String(event.code || "") === "KeyY" || (key === "z" && event.shiftKey);
    if (isRedo) {
        const entry = history.redo.pop();
        if (!entry) return true;
        history.undo.push(entry);
        applyPromptHistoryEntry(node, entry);
        return true;
    }
    if (history.undo.length <= 1) return true;
    const current = history.undo.pop();
    if (current) history.redo.push(current);
    applyPromptHistoryEntry(node, history.undo[history.undo.length - 1]);
    return true;
}

function handlePromptUndoRedoCapture(event) {
    if (!isPromptUndoRedoEvent(event)) return;
    const node = editorPromptNode(editorFromEvent(event));
    if (node && !node.__h3PromptComposing) {
        pushPromptHistory(node);
        handlePromptHistoryKeydown(node, event);
    }
}

function handlePromptHistoryBeforeInputCapture(event) {
    if (event?.inputType !== "historyUndo" && event?.inputType !== "historyRedo") return;
    const node = editorPromptNode(editorFromEvent(event));
    if (!node || node.__h3PromptComposing) return;
    const isRedo = event.inputType === "historyRedo";
    pushPromptHistory(node);
    handlePromptHistoryKeydown(node, {
        ctrlKey: true,
        metaKey: false,
        shiftKey: isRedo,
        key: isRedo ? "y" : "z",
        code: isRedo ? "KeyY" : "KeyZ",
        preventDefault: () => event.preventDefault?.(),
        stopPropagation: () => event.stopPropagation?.(),
        stopImmediatePropagation: () => event.stopImmediatePropagation?.(),
    });
}

function ensurePromptUndoRedoShield() {
    if (globalThis.__AICG3D_H3_PROMPT_UNDO_SHIELD_INSTALLED || typeof window === "undefined") return;
    globalThis.__AICG3D_H3_PROMPT_UNDO_SHIELD_INSTALLED = true;
    window.addEventListener("keydown", handlePromptUndoRedoCapture, true);
    window.addEventListener("pointerdown", (event) => {
        const editor = event?.target?.closest?.(".h3-prompt-editor");
        // 点到画布空白或素材库时不清空记录：光标还留在那个段落里，
        // 素材库点选应该插回原处，而不是落到画布当前选中的节点上。
        if (editor) rememberPromptCaret(editorPromptNode(editor), null);
    }, true);
    document.addEventListener("focusin", (event) => {
        const editor = event?.target?.closest?.(".h3-prompt-editor");
        if (editor) rememberPromptCaret(editorPromptNode(editor), null);
    }, true);
    document.addEventListener("selectionchange", captureActivePromptCaret, true);
    document.addEventListener("beforeinput", handlePromptHistoryBeforeInputCapture, true);
}

function preparePromptEditorForUndo(editor) {
    if (!editor) return;
    if (editor.__h3UndoPrepared && editor.dataset?.h3UndoVersion === PROMPT_UNDO_VERSION) return;
    editor.setAttribute("data-h3-undo-version", PROMPT_UNDO_VERSION);
    try {
        Object.defineProperty(editor, "type", {
            value: "textarea",
            configurable: true,
        });
    } catch {
        editor.type = "textarea";
    }
    editor.__h3UndoPrepared = true;
}

function getMentionRange(editor) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !selection.isCollapsed) return null;
    const caret = selection.getRangeAt(0);
    if (!editor.contains(caret.startContainer)) return null;
    if (caret.startContainer.parentElement?.closest?.(`.${DIALOGUE_CLASS}`)) return null;
    // Mention chips are contentEditable=false elements whose visible text also
    // contains an "@". Reading cloneContents().textContent therefore made a
    // normal character typed after an existing chip look like an active @ query.
    // Build a small editable-text stream instead, treating chips and line breaks
    // as hard boundaries.
    const units = [];
    const visit = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            if (!node.parentElement?.closest?.(".h3-mention-chip")) units.push({ kind: "text", node });
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        if (isDialogueBlock(node)) {
            units.push({ kind: "dialogue", node });
            return;
        }
        if (node.classList?.contains("h3-mention-chip")) {
            units.push({ kind: "chip", node });
            return;
        }
        if (node.tagName === "BR") {
            units.push({ kind: "break", node });
            return;
        }
        for (const child of node.childNodes || []) visit(child);
    };
    visit(editor);

    if (caret.startContainer.nodeType !== Node.TEXT_NODE) return null;
    const currentIndex = units.findIndex((unit) => unit.kind === "text" && unit.node === caret.startContainer);
    if (currentIndex < 0) return null;

    const selected = [];
    for (let index = currentIndex; index >= 0; index -= 1) {
        const unit = units[index];
        if (unit.kind !== "text") break;
        const end = index === currentIndex ? caret.startOffset : (unit.node.textContent || "").length;
        selected.unshift({ unit, text: (unit.node.textContent || "").slice(0, end) });
    }
    const before = selected.map((entry) => entry.text).join("");
    const match = before.match(/@[^@\n]*$/);
    if (!match) return null;

    const targetStart = before.length - match[0].length;
    let offset = 0;
    const range = document.createRange();
    for (const entry of selected) {
        const next = offset + entry.text.length;
        if (targetStart <= next) {
            range.setStart(entry.unit.node, Math.max(0, targetStart - offset));
            break;
        }
        offset = next;
    }
    range.setEnd(caret.startContainer, caret.startOffset);
    return { range, query: match[0].slice(1) };
}

function closeMentionMenu(node) {
    const menu = node?.__h3MentionMenu;
    menu?.element?.remove?.();
    if (node) node.__h3MentionMenu = null;
}

function dialogueBlockAtSelection(editor) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount) return null;
    const container = selection.getRangeAt(0).startContainer;
    const element = container.nodeType === Node.ELEMENT_NODE ? container : container.parentElement;
    const block = element?.closest?.(`.${DIALOGUE_CLASS}`);
    return block && editor.contains(block) ? block : null;
}

function dialogueBoundary(block, side) {
    if (!block?.parentNode) return null;
    const sibling = side === "before" ? block.previousSibling : block.nextSibling;
    if (isCaretSentinelText(sibling)) return sibling;
    const marker = makeCaretSentinel();
    block.parentNode.insertBefore(marker, side === "before" ? block : block.nextSibling);
    return marker;
}

function setCaretAtEndOfNode(node) {
    if (!node) return;
    const selection = window.getSelection?.();
    if (!selection) return;
    const range = document.createRange();
    let target = node;
    while (target?.lastChild) target = target.lastChild;
    if (target?.nodeType === Node.TEXT_NODE) {
        range.setStart(target, target.textContent.length);
    } else if (target?.parentNode && target !== node) {
        range.setStartAfter(target);
    } else {
        range.setStart(node, node.childNodes.length);
    }
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function exitDialogueBlock(node, editor, block) {
    const marker = dialogueBoundary(block, "after");
    if (!marker) return false;
    const text = String(marker.textContent || "");
    const index = text.indexOf(CARET_SENTINEL);
    editor.focus({ preventScroll: true });
    setCaretAtNode(marker, index >= 0 ? index + CARET_SENTINEL.length : text.length);
    closeMentionMenu(node);
    return true;
}

function insertDialogueBlockAtSelection(node, editor) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !editor) return false;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return false;
    if (dialogueBlockAtSelection(editor)) return false;
    range.deleteContents();
    const before = makeCaretSentinel();
    const block = makeDialogueBlock("");
    const after = makeCaretSentinel();
    const fragment = document.createDocumentFragment();
    fragment.append(before, block, after);
    range.insertNode(fragment);
    editor.focus({ preventScroll: true });
    setCaretAtEndOfNode(block);
    closeMentionMenu(node);
    return true;
}

function insertSegmentDividerAtSelection(node, editor) {
    // The selected-video context can also be segmented by time/frame.  Keep
    // the shortcut disabled for whole-video mode, where `---` is ordinary
    // prompt text, but allow the same structured-editor shortcut as Context
    // Segments when multiple candidate-video segments are active.
    if (!isSegmentMode(node) && !isSelectedVideoContextSegmented(node)) return false;
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !editor) return false;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return false;
    range.deleteContents();
    const divider = document.createTextNode("\n---\n");
    range.insertNode(divider);
    range.setStartAfter(divider);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    editor.focus({ preventScroll: true });
    closeMentionMenu(node);
    return true;
}

function findDialogueAcrossWhitespace(start, root, direction) {
    let current = start;
    const skipped = [];
    while (current) {
        if (isDialogueBlock(current)) return { block: current, skipped };
        if (isIgnorableTextNode(current)) {
            skipped.push(current);
            current = adjacentLeaf(current, root, direction);
            continue;
        }
        return null;
    }
    return null;
}

function deleteLastDialogueContent(block) {
    const leaves = [];
    const visit = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            leaves.push(node);
            return;
        }
        if (node.nodeType === Node.ELEMENT_NODE && node.tagName === "BR") {
            leaves.push(node);
            return;
        }
        for (const child of node.childNodes || []) visit(child);
    };
    for (const child of block.childNodes || []) visit(child);
    for (let index = leaves.length - 1; index >= 0; index -= 1) {
        const leaf = leaves[index];
        if (leaf.nodeType === Node.TEXT_NODE) {
            if (deleteLastVisibleChar(leaf)) {
                setCaretAtEndOfNode(block);
                return true;
            }
            if (!leaf.textContent) leaf.remove();
            continue;
        }
        if (leaf.nodeType === Node.ELEMENT_NODE && leaf.tagName === "BR") {
            const next = leaf.nextSibling;
            leaf.remove();
            if (isOnlyCaretSentinelText(next)) next.remove();
            setCaretAtEndOfNode(block);
            return true;
        }
    }
    ensureDialogueInnerCaret(block);
    setCaretAtEndOfNode(block);
    return false;
}

function removeDialogueBlock(block) {
    if (!block?.parentNode) return false;
    const parent = block.parentNode;
    const before = block.previousSibling;
    const after = block.nextSibling;
    let marker = isCaretSentinelText(before) ? before : null;
    if (!marker) {
        marker = makeCaretSentinel();
        parent.insertBefore(marker, block);
    }
    block.remove();
    if (after !== marker && isOnlyCaretSentinelText(after)) after.remove();
    setCaretAtNode(marker, marker.textContent.length);
    return true;
}

function backspaceDialogueBoundary(editor, node) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !selection.isCollapsed) return false;
    const activeBlock = dialogueBlockAtSelection(editor);
    if (activeBlock) {
        if (!dialogueBlockText(activeBlock)) {
            const removed = removeDialogueBlock(activeBlock);
            if (removed) closeMentionMenu(node);
            return removed;
        }
        return false;
    }
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.startContainer)) return false;
    const scan = getDeletionScanStart(range, editor, "backward");
    if (!scan) return false;
    const found = findDialogueAcrossWhitespace(scan.start, editor, "backward");
    if (!found?.block) return false;
    for (const skipped of found.skipped) skipped.remove?.();
    const block = found.block;
    if (dialogueBlockText(block)) {
        if (!deleteLastDialogueContent(block)) return false;
        closeMentionMenu(node);
        return true;
    }
    const removed = removeDialogueBlock(block);
    if (removed) closeMentionMenu(node);
    return removed;
}

function positionMentionMenu(element, editor) {
    const selection = window.getSelection?.();
    const caret = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null;
    const editorRect = editor.getBoundingClientRect();
    const rect = caret && (caret.width || caret.height) ? caret : editorRect;
    const width = Math.min(280, Math.max(198, element.offsetWidth || 198));
    const height = Math.min(360, element.offsetHeight || 120);
    let left = rect.left;
    let top = rect.bottom + 6;
    if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
    if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
    element.style.left = `${Math.max(8, Math.round(left))}px`;
    element.style.top = `${Math.max(8, Math.round(top))}px`;
}

function mentionInsertRange(editor) {
    const selection = window.getSelection?.();
    if (selection?.rangeCount) {
        const candidate = selection.getRangeAt(0);
        if (editor.contains(candidate.startContainer) && editor.contains(candidate.endContainer)) return candidate;
    }
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    return range;
}

function placeCaretAtEditorEnd(editor) {
    editor.focus({ preventScroll: true });
    const selection = window.getSelection?.();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
}

function nativeTextControl(widget) {
    const direct = [widget?.inputEl, widget?.element];
    const nested = direct.flatMap((element) => [
        element?.matches?.("textarea, input") ? element : null,
        element?.querySelector?.("textarea, input") || null,
    ]);
    return [...direct, ...nested].find((element) =>
        element && typeof element.selectionStart === "number" && typeof element.setSelectionRange === "function"
    ) || null;
}

function bindNativeTextSelection(node, widget, control) {
    if (!widget || !control || widget.__a3NativeSelectionControl === control) return;
    const capture = () => {
        if (node) activePromptNode = node;
        const limit = String(widget.value || "").length;
        const start = Math.max(0, Math.min(limit, Number(control.selectionStart) || 0));
        const end = Math.max(start, Math.min(limit, Number(control.selectionEnd) || start));
        widget.__a3NativeSelection = [start, end];
    };
    for (const eventName of ["focus", "click", "select", "mouseup", "keyup", "input"]) {
        control.addEventListener(eventName, capture, true);
    }
    widget.__a3NativeSelectionControl = control;
    capture();
}

/* 没有富编辑器的节点（例如「视频段落」）把素材引用按官方标签写进 prompt 控件。 */
function appendMentionTagToWidget(node, option) {
    const widget = getWidget(node, "prompt") || getWidget(node, "创意描述");
    if (!widget) return false;
    const tag = String(option.tag || option.token || "").trim();
    if (!tag) return false;
    const expected = String(widget.value || "");
    const direct = nativeTextControl(widget);
    const last = lastNativePromptControl?.isConnected !== false ? lastNativePromptControl : null;
    let control = last && String(last.value ?? expected) === expected ? last : null;
    if (!control && direct && String(direct.value ?? expected) === expected) control = direct;
    if (!control) control = direct || last;
    const current = String(control?.value ?? expected);
    let start = current.length;
    let end = start;
    if (control) {
        bindNativeTextSelection(node, widget, control);
        const remembered = widget.__a3NativeSelection;
        const focused = document.activeElement === control;
        if (!focused && remembered) {
            start = Math.max(0, Math.min(current.length, Number(remembered[0]) || 0));
            end = Math.max(start, Math.min(current.length, Number(remembered[1]) || start));
        } else if (focused) {
            start = Math.max(0, Math.min(current.length, Number(control.selectionStart) || 0));
            end = Math.max(start, Math.min(current.length, Number(control.selectionEnd) || start));
        }
    }
    const needsLeadingSpace = start > 0 && !/\s$/.test(current.slice(0, start));
    const needsTrailingSpace = end < current.length ? !/^\s/.test(current.slice(end)) : true;
    const insertion = `${needsLeadingSpace ? " " : ""}${tag}${needsTrailingSpace ? " " : ""}`;
    const next = current.slice(0, start) + insertion + current.slice(end);
    const caret = start + insertion.length;
    widget.value = next;
    if (control) {
        control.value = next;
        control.setSelectionRange(caret, caret);
        widget.__a3NativeSelection = [caret, caret];
    }
    if (widget._state) widget._state.value = widget.value;
    pushPromptHistory(node);
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    app.graph?.change?.();
    return true;
}

/**
 * 把一个素材引用写进节点的提示词编辑器。range 为空时优先使用实时光标，
 * 编辑器失焦时使用最后一次光标；没有记录才追加到末尾。
 * 原始提示词和原生 textarea 都写入官方标签文本。
 */
function insertMentionOption(node, option, range = null) {
    if (!node || !option) return false;
    disconnectSequencePromptInputForEdit(node);
    const editor = node.__h3Editor;
    // 没有富编辑器就直接写官方标签，跟原始视图同一种写法。
    if (!editor) return appendMentionTagToWidget(node, option);
    // 传进来的位置可能已经失效（编辑器重建过），只认还在这个编辑器里的 range。
    const saved = range && editor.contains(range.startContainer) && editor.contains(range.endContainer)
        ? range
        : null;
    if (isRawPromptMode(node)) {
        // 原始视图直接写官方标签（<Picture N> 等），运行时会照常解析。
        const text = `${option.tag || option.token || ""} `;
        if (!saved || !restoreCaretRange(editor, saved)) placeCaretAtEditorEnd(editor);
        insertPlainText(editor, text);
        syncPromptFromEditor(node);
        pushPromptHistory(node);
        rememberPromptCaret(node, currentCaretRange(editor));
        return true;
    }
    const target = saved || mentionInsertRange(editor);
    target.deleteContents();
    const before = document.createTextNode("\u200B");
    const chip = makeMentionChip(option);
    const after = document.createTextNode("\u200B");
    const fragment = document.createDocumentFragment();
    fragment.append(before, chip, after);
    target.insertNode(fragment);
    const selection = window.getSelection?.();
    let nextCaret = null;
    if (selection) {
        const caret = document.createRange();
        caret.setStart(after, after.textContent.length);
        caret.collapse(true);
        selection.removeAllRanges();
        selection.addRange(caret);
        nextCaret = caret.cloneRange();
    }
    rememberPromptCaret(node, nextCaret);
    syncPromptFromEditor(node);
    pushPromptHistory(node);
    return true;
}

function chooseMention(node, option) {
    const range = node?.__h3MentionMenu?.mention?.range;
    if (!range || !node?.__h3Editor) return;
    insertMentionOption(node, option, range);
    closeMentionMenu(node);
    node.__h3Editor.focus();
}

function renderMentionMenu(node) {
    const state = node?.__h3MentionMenu;
    if (!state) return;
    const { element, options, activeIndex } = state;
    element.textContent = "";
    const title = document.createElement("div");
    title.className = "h3-mention-menu-title";
    title.textContent = TEXT.mentionTitle;
    element.append(title);
    if (!options.length) {
        const empty = document.createElement("div");
        empty.className = "h3-mention-menu-empty";
        empty.textContent = TEXT.mentionEmpty;
        element.append(empty);
        return;
    }
    options.forEach((option, index) => {
        const item = document.createElement("div");
        item.className = `h3-mention-menu-item${index === activeIndex ? " is-active" : ""}`;
        const main = document.createElement("div");
        main.className = "h3-mention-menu-main";
        main.textContent = option.label;
        main.title = option.fullLabel || option.label || "";
        const detail = document.createElement("div");
        detail.className = "h3-mention-menu-detail";
        detail.textContent = option.source;
        const text = document.createElement("div");
        text.append(main, detail);
        item.append(makeMentionThumb(option, true), text);
        item.addEventListener("pointermove", () => {
            if (!node.__h3MentionMenu || node.__h3MentionMenu.activeIndex === index) return;
            node.__h3MentionMenu.activeIndex = index;
            renderMentionMenu(node);
        });
        item.addEventListener("pointerdown", (event) => {
            event.preventDefault();
            event.stopPropagation();
            chooseMention(node, option);
        });
        element.append(item);
    });
}

function openMentionMenu(node, editor) {
    if (!canUseMediaMentions(node)) {
        closeMentionMenu(node);
        return false;
    }
    const mention = getMentionRange(editor);
    if (!mention) {
        closeMentionMenu(node);
        return false;
    }
    const query = mention.query.toLowerCase();
    const options = mentionOptions(node).filter((option) => !query || `${option.label} ${option.fullLabel || ""} ${option.source}`.toLowerCase().includes(query));
    const existing = node.__h3MentionMenu;
    if (existing) {
        existing.mention = mention;
        existing.options = options;
        existing.activeIndex = Math.min(existing.activeIndex, Math.max(0, options.length - 1));
        renderMentionMenu(node);
        positionMentionMenu(existing.element, editor);
        return true;
    }
    const element = document.createElement("div");
    element.className = "h3-mention-menu";
    applyNativeEditorTheme(element);
    document.body.append(element);
    node.__h3MentionMenu = { element, mention, options, activeIndex: 0 };
    renderMentionMenu(node);
    positionMentionMenu(element, editor);
    return true;
}

function syncMentionMenuToCaret(node, editor) {
    if (!canUseMediaMentions(node) || !getMentionRange(editor)) {
        closeMentionMenu(node);
        return false;
    }
    return openMentionMenu(node, editor);
}

function setWidgetOption(widget, key, value) {
    if (!widget) return;
    widget.options ||= {};
    if (value === undefined) delete widget.options[key];
    else widget.options[key] = value;
    if (widget._state?.options) {
        if (value === undefined) delete widget._state.options[key];
        else widget._state.options[key] = value;
    }
    if (key === "hidden" || key === "canvasOnly") scheduleVueWidgetRefresh(widget.node);
}

function isVueNodesMode() {
    return Boolean(globalThis.LiteGraph?.vueNodesMode);
}

function applyNativeEditorTheme(element) {
    if (!element?.style) return;
    const LiteGraph = globalThis.LiteGraph || {};
    const modern = isVueNodesMode();
    const widgetBg = LiteGraph.WIDGET_BGCOLOR || "#222";
    const widgetText = LiteGraph.WIDGET_TEXT_COLOR || "#ddd";
    const outline = LiteGraph.WIDGET_OUTLINE_COLOR || "rgba(255, 255, 255, 0.18)";
    const menuBg = LiteGraph.NODE_DEFAULT_BGCOLOR || "#1f1f1f";
    const signature = `${modern ? 1 : 0}|${widgetBg}|${widgetText}|${outline}|${menuBg}`;
    if (element.__h3NativeThemeSignature === signature) return;
    element.__h3NativeThemeSignature = signature;
    element.classList?.toggle("h3-native-vue-nodes", modern);
    element.classList?.toggle("h3-native-legacy-nodes", !modern);
    if (modern) {
        element.style.setProperty("--h3-native-widget-bg", "var(--component-node-widget-background, var(--secondary-background, #222))");
        element.style.setProperty("--h3-native-widget-text", "var(--component-node-foreground, var(--base-foreground, #ddd))");
        element.style.setProperty("--h3-native-widget-outline", "var(--component-node-widget-background-highlighted, var(--border-default, rgba(255, 255, 255, 0.18)))");
        element.style.setProperty("--h3-native-widget-focus", "var(--component-node-widget-background-highlighted, var(--border-default, rgba(255, 255, 255, 0.28)))");
        element.style.setProperty("--h3-native-widget-muted", "var(--component-node-foreground-secondary, var(--muted-foreground, rgba(255, 255, 255, 0.42)))");
        element.style.setProperty("--h3-native-menu-bg", "var(--component-node-widget-background, var(--comfy-menu-bg, #1f1f1f))");
        element.style.setProperty("--h3-native-widget-radius", "var(--radius-lg, 8px)");
        element.style.setProperty("--h3-native-widget-padding", "8px 12px");
        element.style.setProperty("--h3-native-widget-line-height", "var(--text-xs--line-height, 1.3333333)");
        element.style.setProperty("--h3-native-widget-text-size", "var(--text-xs, var(--comfy-textarea-font-size, 12px))");
        return;
    }
    element.style.setProperty("--h3-native-widget-bg", `var(--comfy-input-bg, ${widgetBg})`);
    element.style.setProperty("--h3-native-widget-text", `var(--input-text, ${widgetText})`);
    element.style.setProperty("--h3-native-widget-outline", `var(--border-color, ${outline})`);
    element.style.setProperty("--h3-native-widget-focus", `var(--border-color, ${outline})`);
    element.style.setProperty("--h3-native-widget-muted", "rgba(255, 255, 255, 0.42)");
    element.style.setProperty("--h3-native-menu-bg", `var(--comfy-menu-bg, ${menuBg})`);
    element.style.setProperty("--h3-native-widget-radius", "0px");
    element.style.setProperty("--h3-native-widget-padding", "2px");
    element.style.setProperty("--h3-native-widget-line-height", "normal");
    element.style.setProperty("--h3-native-widget-text-size", "var(--comfy-textarea-font-size, 12px)");
}

function syncEditorThemes(force = false) {
    const modern = isVueNodesMode();
    repairCanvasContainerLayout();
    if (!force && lastVueNodesMode === modern) return;
    lastVueNodesMode = modern;
    for (const node of app.graph?._nodes || []) {
        if (!isTarget(node) && !isSequenceSegmentNode(node)) continue;
        applyNativeEditorTheme(node.__h3EditorWrap);
        applyNativeEditorTheme(node.__h3MentionMenu?.element);
        configurePromptOptimizerEntryWidget(node);
    }
    app.graph?.setDirtyCanvas?.(true, true);
}

function repairCanvasContainerLayout() {
    const canvas = document.getElementById("graph-canvas-container")
        || document.querySelector(".graph-canvas-container");
    if (!canvas?.style) return false;
    const { style } = canvas;
    // Older builds could walk out of a Vue DOM widget and lock the whole graph
    // host to a widget row height. Only heal that exact signature; leave any
    // viewport sizing owned by ComfyUI itself untouched.
    const badFlex = /^0 0 \d+(?:\.\d+)?px$/.test(String(style.flex || "").trim());
    if (style.alignSelf !== "start" || style.overflow !== "visible" || !badFlex) return false;
    for (const property of ["height", "min-height", "max-height", "flex", "align-self", "overflow"]) {
        style.removeProperty(property);
    }
    app.graph?.setDirtyCanvas?.(true, true);
    return true;
}

const DOM_WIDGET_LAYOUT_BOUNDARIES = [
    "#graph-canvas-container",
    ".graph-canvas-container",
    ".comfyui-body",
    "#vue-app",
    "main",
    "body",
    "html",
].join(",");

function forEachDOMWidgetHost(row, callback, { maxDepth = 3 } = {}) {
    let host = row?.parentElement || null;
    for (let depth = 0; host && depth < maxDepth; depth += 1, host = host.parentElement) {
        if (!(host instanceof HTMLElement) || host.matches(DOM_WIDGET_LAYOUT_BOUNDARIES)) break;
        callback(host, depth);
        if (host.classList?.contains("lg-node-widget")) break;
    }
}

function installNativeThemeWatcher() {
    if (nativeThemeWatcherInstalled) return;
    nativeThemeWatcherInstalled = true;
    lastVueNodesMode = null;
    setInterval(() => syncEditorThemes(), 1000);
    for (const delay of [0, 60, 180]) setTimeout(() => syncEditorThemes(true), delay);
}

function patchEditorKeyHandling() {
    const proto = globalThis.LGraphCanvas?.prototype;
    if (!proto || proto.__aicg3dH3PromptKeyHandlingPatched || typeof proto.processKey !== "function") return;
    proto.__aicg3dH3PromptKeyHandlingPatched = true;
    const original = proto.processKey;
    proto.processKey = function processKeyWithH3PromptEditor(event) {
        const editor = event?.target?.closest?.(".h3-prompt-editor")
            || document.activeElement?.closest?.(".h3-prompt-editor")
            || activePromptNode?.__h3Editor;
        if (editor) {
            const node = editorPromptNode(editor);
            if (node && isPromptUndoRedoEvent(event)) handlePromptHistoryKeydown(node, event);
            return;
        }
        return original.apply(this, arguments);
    };
}

function hideOriginalPromptWidget(widget) {
    if (!widget) return;
    if (!widget.__h3PromptHidden) {
        widget.__h3PromptHidden = true;
        widget.__h3OriginalType = widget.type;
        widget.__h3OriginalComputeSize = widget.computeSize;
        widget.__h3OriginalHidden = widget.hidden;
        widget.__h3OriginalOptionsHidden = widget.options?.hidden;
        widget.__h3OriginalOptionsCanvasOnly = widget.options?.canvasOnly;
    }
    widget.hidden = true;
    setWidgetOption(widget, "hidden", true);
    setWidgetOption(widget, "canvasOnly", true);
    widget.type = "hidden";
    widget.computeSize = () => [0, -4];
}

function restoreOriginalPromptWidget(widget) {
    if (!widget?.__h3PromptHidden) return;
    widget.type = widget.__h3OriginalType || "customtext";
    widget.computeSize = widget.__h3OriginalComputeSize || (() => [220, 120]);
    widget.hidden = widget.__h3OriginalHidden ?? false;
    setWidgetOption(widget, "hidden", widget.__h3OriginalOptionsHidden);
    setWidgetOption(widget, "canvasOnly", widget.__h3OriginalOptionsCanvasOnly);
    widget.__h3PromptHidden = false;
}

function hideDomEditorWidget(widget) {
    if (!widget) return;
    if (!widget.__h3EditorHidden) {
        widget.__h3EditorHidden = true;
        widget.__h3EditorType = widget.type;
        widget.__h3EditorComputeSize = widget.computeSize;
    }
    widget.hidden = true;
    setWidgetOption(widget, "hidden", true);
    widget.type = "hidden";
    widget.computeSize = () => [0, -4];
}

function showDomEditorWidget(widget) {
    if (!widget?.__h3EditorHidden) return;
    widget.type = widget.__h3EditorType || "h3_prompt_mentions";
    if (widget.__h3EditorComputeSize) widget.computeSize = widget.__h3EditorComputeSize;
    else {
        try {
            delete widget.computeSize;
        } catch {
            widget.computeSize = undefined;
        }
    }
    widget.hidden = false;
    setWidgetOption(widget, "hidden", false);
    widget.__h3EditorHidden = false;
}

function refreshVueNodeWidgets(node) {
    if (!Array.isArray(node?.widgets) || node.widgets.length === 0) return;
    try {
        if (isVueNodesMode()) {
            // Nodes 2.0：重新赋值数组不一定会触发前端重新映射，pop/push 才会。
            const last = node.widgets[node.widgets.length - 1];
            node.widgets.pop();
            node.widgets.push(last);
        }
        // LiteGraph owns the widget instances and slot bindings in classic
        // canvas mode. Replacing the array detaches DOM widgets, so a dirty
        // redraw is the only refresh that is safe there.
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    } catch { /* Some frontends expose widgets as a read-only field. */ }
}

/* Nodes 2.0 下，改 hidden/canvasOnly 后必须让前端重新读一次 node.widgets，
   否则隐藏不生效（节点上会留下一整块空白）。这里合并到一帧里做。 */
const vueWidgetRefreshQueue = new Set();
let vueWidgetRefreshPending = false;

function scheduleVueWidgetRefresh(node) {
    if (!node || !isVueNodesMode()) return;
    vueWidgetRefreshQueue.add(node);
    if (vueWidgetRefreshPending) return;
    vueWidgetRefreshPending = true;
    const run = () => {
        vueWidgetRefreshPending = false;
        const pending = [...vueWidgetRefreshQueue];
        vueWidgetRefreshQueue.clear();
        for (const item of pending) refreshVueNodeWidgets(item);
    };
    if (typeof globalThis.requestAnimationFrame === "function") globalThis.requestAnimationFrame(run);
    else setTimeout(run, 0);
}

function getConditionalWidgetHeight(node, widget) {
    if (!widget) return Number(globalThis.LiteGraph?.NODE_WIDGET_HEIGHT) || 20;
    const storedHeight = Number(widget.__h3ConditionalRowHeight);
    if (Number.isFinite(storedHeight) && storedHeight > 0) return storedHeight;
    const measure = widget.__h3ConditionalOrigComputeSize || widget.computeSize;
    try {
        const measured = measure?.call(widget, Math.max(80, Number(node?.size?.[0]) || 220));
        const height = Number(measured?.[1]);
        if (Number.isFinite(height) && height > 0) {
            widget.__h3ConditionalRowHeight = height;
            return height;
        }
    } catch { /* Use the standard row height when a widget cannot be measured. */ }
    const height = Number(widget.computedHeight) > 0
        ? Number(widget.computedHeight)
        : Number(globalThis.LiteGraph?.NODE_WIDGET_HEIGHT) || 20;
    widget.__h3ConditionalRowHeight = height;
    return height;
}

function adjustNodeHeight(node, delta) {
    if (!node?.size || !Number.isFinite(delta) || !delta) return;
    const width = Number(node.size[0]) || 0;
    const beforeHeight = Number(node.size[1]) || 0;
    const nextHeight = Math.max(0, beforeHeight + delta);
    const nextSize = [width, nextHeight];
    node.setSize?.(nextSize);
    if (node.size) {
        node.size[0] = width;
        node.size[1] = nextHeight;
    } else {
        node.size = nextSize;
    }
    node._widgetSlotsDirty = true;
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
}

function setNodeSizeExact(node, size) {
    if (!node || !Array.isArray(size) || size.length < 2) return false;
    const width = Number(size[0]);
    const height = Number(size[1]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return false;
    const nextSize = [width, height];
    node.setSize?.(nextSize);
    if (Array.isArray(node.size)) {
        node.size[0] = width;
        node.size[1] = height;
    } else {
        node.size = nextSize;
    }
    node._widgetSlotsDirty = true;
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    return true;
}

function restorePromptEditorStableSize(node) {
    if (isSequenceSegmentNode(node)) return false;
    const stableSize = Array.isArray(node?.__h3EditorStableSize) ? [...node.__h3EditorStableSize] : null;
    if (!stableSize || stableSize.length < 2) return false;
    const restored = setNodeSizeExact(node, stableSize);
    if (restored) node.__h3EditorStableSize = null;
    return restored;
}

function hideConditionalWidget(widget) {
    if (!widget) return false;
    let compactSize = false;
    try {
        const measured = widget.computeSize?.();
        compactSize = Number(measured?.[0]) === 0 && Number(measured?.[1]) === -4;
    } catch { /* The widget may not expose a measurable size yet. */ }
    const wasVisible = widget.hidden !== true
        || widget.options?.hidden !== true
        || widget.type !== "hidden"
        || !compactSize;
    const originalType = widget.type;
    const originalComputeSize = widget.computeSize;
    const originalHidden = widget.hidden;
    if (widget.type !== "hidden") widget.__h3ConditionalOrigType = widget.type;
    if (!Object.prototype.hasOwnProperty.call(widget, "__h3ConditionalOrigComputeSize")) {
        widget.__h3ConditionalOrigComputeSize = originalComputeSize;
        widget.__h3ConditionalHadComputeSize = Object.prototype.hasOwnProperty.call(widget, "computeSize");
        widget.__h3ConditionalOrigHidden = originalHidden;
        widget.__h3ConditionalOrigOptionsHidden = widget.options?.hidden;
        widget.__h3ConditionalOrigOptionsCanvasOnly = widget.options?.canvasOnly;
        widget.__h3ConditionalOrigComputedHeight = widget.computedHeight;
        widget.__h3ConditionalHadComputedHeight = Object.prototype.hasOwnProperty.call(widget, "computedHeight");
    }
    widget.hidden = true;
    if (widget.inputEl) widget.inputEl.style.display = "none";
    if (widget.element) widget.element.style.display = "none";
    widget.type = "hidden";
    widget.computeSize = () => [0, -4];
    widget.computedHeight = 0;
    setWidgetOption(widget, "hidden", true);
    setWidgetOption(widget, "canvasOnly", true);
    if (widget._state) {
        widget._state.hidden = true;
        widget._state.type = "hidden";
        widget._state.computedHeight = 0;
    }
    return wasVisible;
}

function showConditionalWidget(widget, node = null) {
    if (!widget) return false;
    const wasHidden = widget.type === "hidden"
        || widget.hidden === true
        || widget.options?.hidden === true
        || widget._state?.type === "hidden"
        || widget._state?.hidden === true
        || widget._state?.options?.hidden === true;
    if (!wasHidden) return false;
    widget.hidden = widget.__h3ConditionalOrigHidden ?? false;
    if (widget.inputEl) widget.inputEl.style.display = "";
    if (widget.element) widget.element.style.display = "";
    if (widget.type === "hidden") widget.type = widget.__h3ConditionalOrigType || "combo";
    if (widget.__h3ConditionalHadComputeSize) widget.computeSize = widget.__h3ConditionalOrigComputeSize;
    else delete widget.computeSize;
    if (widget.__h3ConditionalHadComputedHeight) widget.computedHeight = widget.__h3ConditionalOrigComputedHeight;
    else delete widget.computedHeight;
    setWidgetOption(widget, "hidden", false);
    setWidgetOption(widget, "canvasOnly", false);
    if (widget._state) {
        widget._state.hidden = widget.hidden;
        widget._state.type = widget.type;
        if (widget.__h3ConditionalHadComputedHeight) widget._state.computedHeight = widget.computedHeight;
        else delete widget._state.computedHeight;
        widget._state.options ||= {};
        if (widget.options?.hidden === undefined) delete widget._state.options.hidden;
        else widget._state.options.hidden = widget.options.hidden;
        if (widget.options?.canvasOnly === undefined) delete widget._state.options.canvasOnly;
        else widget._state.options.canvasOnly = widget.options.canvasOnly;
    }
    localizeComboWidget(widget, node);
    return wasHidden;
}

function setConditionalWidgetVisible(node, widget, visible, { adjustHeight = true } = {}) {
    if (!widget) return false;
    node.__h3ConditionalVisibility ||= new Map();
    const key = String(widget.name || widget.label || node.widgets?.indexOf(widget) || "widget");
    const previousTarget = node.__h3ConditionalVisibility.get(key);
    const rowHeight = getConditionalWidgetHeight(node, widget);
    // A hidden ComfyUI widget still contributes -4 px through computeSize().
    // Showing a row therefore needs rowHeight + 4 px, not just rowHeight;
    // otherwise the flexible prompt editor is compressed a little for every
    // expanded setting row instead of the node extending downward.
    const layoutDelta = rowHeight + 4;
    const changed = visible ? showConditionalWidget(widget, node) : hideConditionalWidget(widget);
    node.__h3ConditionalVisibility.set(key, Boolean(visible));
    if (!changed) return false;
    // Change height only when the desired state actually changed. ComfyUI may
    // reconstruct widget visibility while switching workflow tabs; that is a
    // visual reset, not a user-requested row insertion/removal, and must not
    // grow the node again.
    if (adjustHeight && (previousTarget === undefined || previousTarget !== Boolean(visible))) {
        adjustNodeHeight(node, visible ? layoutDelta : -layoutDelta);
    }
    refreshVueNodeWidgets(node);
    restoreWidgetInputContracts(node);
    node._widgetSlotsDirty = true;
    return true;
}

function advancedOptionalInputIsConnected(node, name) {
    const input = (node?.inputs || []).find((slot) => String(slot?.name || "") === name);
    if (!input) return false;
    return input.link != null || (Array.isArray(input.links) && input.links.length > 0);
}

const advancedOptionalInputNameSet = new Set(ADVANCED_OPTIONAL_INPUT_NAMES);
const advancedOptionalDomState = new Map();
let advancedOptionalDomObserver = null;
let advancedOptionalDomSyncRaf = 0;

function advancedOptionalSlotKeys(node) {
    // Keep the backend input array untouched. Nodes 2.0 exposes the stable slot
    // key on its rendered row, so visibility is applied to that row only.
    const nodeId = String(node?.id ?? "");
    const keys = new Set();
    if (!nodeId || nodeId === "undefined" || nodeId === "null") return keys;
    for (const [index, input] of (node.inputs || []).entries()) {
        if (!advancedOptionalInputNameSet.has(String(input?.name || ""))) continue;
        keys.add(`${nodeId}-in-${index}`);
    }
    return keys;
}

function applyAdvancedOptionalDomRow(row, visible) {
    if (!(row instanceof HTMLElement)) return;
    row.hidden = !visible;
    row.setAttribute("aria-hidden", visible ? "false" : "true");
    if (visible) {
        row.style.removeProperty("display");
        delete row.dataset.aicg3dAdvancedCollapsed;
    } else {
        row.style.display = "none";
        row.dataset.aicg3dAdvancedCollapsed = "true";
    }
}

function applyAdvancedOptionalDomState(state) {
    if (!state?.node || !state.keys?.size) return;
    for (const element of document.querySelectorAll("[data-slot-key]")) {
        const slotKey = String(element?.dataset?.slotKey || "");
        if (!state.keys.has(slotKey)) continue;
        const row = element.closest?.(".lg-slot.lg-slot--input");
        applyAdvancedOptionalDomRow(row, state.visible);
    }
}

function refreshAdvancedOptionalDomStates() {
    const graphNodes = app.graph?._nodes || [];
    for (const [nodeId, state] of advancedOptionalDomState) {
        if (!graphNodes.includes(state.node)) {
            advancedOptionalDomState.delete(nodeId);
            continue;
        }
        applyAdvancedOptionalDomState(state);
    }
}

function ensureAdvancedOptionalDomObserver() {
    if (advancedOptionalDomObserver || typeof MutationObserver !== "function" || !document.body) return;
    let refreshPending = false;
    advancedOptionalDomObserver = new MutationObserver(() => {
        if (refreshPending) return;
        refreshPending = true;
        const run = () => {
            refreshPending = false;
            refreshAdvancedOptionalDomStates();
        };
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
        else setTimeout(run, 0);
    });
    advancedOptionalDomObserver.observe(document.body, { childList: true, subtree: true });
}

function scheduleAdvancedOptionalDomSync(node) {
    if (!node) return;
    const finalize = () => {
        const nodeId = String(node?.id ?? "");
        if (!nodeId || nodeId === "undefined" || nodeId === "null") return;
        const visible = asBoolean(getWidgetValue(node, "show_advanced_inputs", false), false);
        const state = { node, keys: advancedOptionalSlotKeys(node), visible };
        advancedOptionalDomState.set(nodeId, state);
        ensureAdvancedOptionalDomObserver();
        applyAdvancedOptionalDomState(state);
    };
    finalize();
    if (advancedOptionalDomSyncRaf) cancelAnimationFrame(advancedOptionalDomSyncRaf);
    if (typeof requestAnimationFrame === "function") {
        advancedOptionalDomSyncRaf = requestAnimationFrame(() => {
            advancedOptionalDomSyncRaf = 0;
            finalize();
        });
    }
    setTimeout(finalize, 80);
}

function hiddenAdvancedOptionalCanvasInputs(node) {
    return (node?.inputs || []).filter((input) =>
        advancedOptionalInputNameSet.has(String(input?.name || ""))
        && (input.hidden === true || input.visible === false)
    );
}

function withCompactAdvancedOptionalCanvasLayout(node, draw) {
    // Classic LiteGraph measures every input before positioning the widgets.
    // During that one synchronous layout pass, place collapsed optional slots on
    // the final visible input row, then restore their original slot data.
    if (!node || globalThis.LiteGraph?.vueNodesMode) return draw();
    const inputs = node.inputs || [];
    const hiddenInputs = hiddenAdvancedOptionalCanvasInputs(node);
    if (!hiddenInputs.length) return draw();
    const firstOptionalIndex = inputs.findIndex((input) =>
        advancedOptionalInputNameSet.has(String(input?.name || ""))
    );
    const anchorIndex = firstOptionalIndex > 0 ? firstOptionalIndex - 1 : -1;
    const anchorPos = anchorIndex >= 0 ? node.getInputPos?.(anchorIndex) : null;
    const rowHeight = Number(globalThis.LiteGraph?.NODE_SLOT_HEIGHT) || 20;
    const compactPos = [
        rowHeight * 0.5,
        anchorPos ? anchorPos[1] - node.pos[1] : rowHeight * 0.7,
    ];
    const savedPositions = hiddenInputs.map((input) => ({
        input,
        own: Object.prototype.hasOwnProperty.call(input, "pos"),
        pos: input.pos,
    }));
    for (const input of hiddenInputs) input.pos = [...compactPos];
    try {
        return draw();
    } finally {
        for (const saved of savedPositions) {
            if (saved.own) saved.input.pos = saved.pos;
            else delete saved.input.pos;
        }
    }
}

function installAdvancedOptionalCanvasSlotFilter(node) {
    if (!node || typeof node.drawSlots !== "function" || node.__h3AdvancedDrawSlotsFiltered) return;
    const originalDrawSlots = node.drawSlots;
    node.__h3AdvancedDrawSlotsFiltered = true;
    node.__h3AdvancedOriginalDrawSlots = originalDrawSlots;
    node.drawSlots = function drawSlotsH3AdvancedWithoutCollapsedInputs(ctx, options) {
        const concrete = this._concreteInputs;
        const inputs = this.inputs || [];
        if (!Array.isArray(concrete) || !concrete.length || !inputs.length) {
            return originalDrawSlots.call(this, ctx, options);
        }
        const hiddenInputs = new Set(inputs.filter((input) =>
            advancedOptionalInputNameSet.has(String(input?.name || ""))
            && (input.hidden === true || input.visible === false)
        ));
        if (!hiddenInputs.size) return originalDrawSlots.call(this, ctx, options);
        const hiddenNames = new Set([...hiddenInputs].map((input) => String(input?.name || "")));
        const filtered = concrete.filter((slot, index) => {
            if (hiddenInputs.has(slot)) return false;
            if (index >= inputs.length) return true;
            const indexedInput = inputs[index];
            if (hiddenInputs.has(indexedInput)) return false;
            return !(hiddenNames.has(String(slot?.name || ""))
                && String(indexedInput?.name || "") === String(slot?.name || ""));
        });
        if (filtered.length === concrete.length) return originalDrawSlots.call(this, ctx, options);
        this._concreteInputs = filtered;
        try {
            return originalDrawSlots.call(this, ctx, options);
        } finally {
            this._concreteInputs = concrete;
        }
    };
    if (!node.__h3AdvancedCanvasLayoutFiltered && typeof node.arrange === "function") {
        const originalArrange = node.arrange;
        node.__h3AdvancedCanvasLayoutFiltered = true;
        node.__h3AdvancedOriginalArrange = originalArrange;
        node.arrange = function arrangeH3AdvancedWithoutCollapsedGap() {
            return withCompactAdvancedOptionalCanvasLayout(this, () => originalArrange.call(this));
        };
    }
}


function setAdvancedOptionalInputVisible(node, input, visible) {
    if (!node || !input) return false;
    if (!Object.prototype.hasOwnProperty.call(input, "__h3AdvancedOrigHidden")) {
        input.__h3AdvancedOrigHidden = Boolean(input.hidden);
        input.__h3AdvancedOrigVisible = input.visible;
        input.__h3AdvancedOrigStateHidden = input._state?.hidden;
        input.__h3AdvancedOrigStateVisible = input._state?.visible;
    }
    const hidden = !visible;
    const changed = Boolean(input.hidden) !== hidden || input.visible !== visible;
    if (!changed) return false;
    // Keep the slot object and its index intact so links and saved slot ids stay valid.
    input.hidden = hidden;
    input.visible = visible;
    if (input._state) {
        input._state.hidden = hidden;
        input._state.visible = visible;
    }
    node._inputSlotsDirty = true;
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
    return true;
}

function syncAdvancedOptionalInputs(node) {
    const toggle = getWidget(node, "show_advanced_inputs");
    if (!toggle) return false;
    installAdvancedOptionalCanvasSlotFilter(node);
    const hasConnection = ADVANCED_OPTIONAL_INPUT_NAMES.some(
        (name) => advancedOptionalInputIsConnected(node, name),
    );
    if (hasConnection && !asBoolean(toggle.value, false)) {
        setWidgetValue(node, "show_advanced_inputs", true);
        node.graph?.change?.();
    }
    const visible = asBoolean(getWidgetValue(node, "show_advanced_inputs", false), false);
    let changed = false;
    for (const name of ADVANCED_OPTIONAL_INPUT_NAMES) {
        const input = (node.inputs || []).find((slot) => String(slot?.name || "") === name);
        changed = setAdvancedOptionalInputVisible(node, input, visible) || changed;
    }
    if (changed) {
        restoreWidgetInputContracts(node);
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }
    // input.hidden alone is ignored by both renderers. Keep the real rows/slots
    // in sync without changing input objects or their saved indexes.
    scheduleAdvancedOptionalDomSync(node);
    return changed;
}

function syncSegmentSummary(node) {
    if (!isSegmentMode(node)) return false;
    const localSecondsSpec = String(getWidgetValue(node, "segment_seconds", "") || "");
    const linkedSeconds = linkedInputValue(node, "segment_seconds");
    const secondsSpec = String(linkedSeconds.found ? linkedSeconds.value ?? "" : localSecondsSpec);
    const parts = secondsSpec.replace(/\uff0c/g, ",").split(",").map((item) => item.trim()).filter(Boolean);
    const total = parts.reduce((sum, item) => {
        const value = Number.parseFloat(item);
        return Number.isFinite(value) ? sum + value : sum;
    }, 0);
    const seconds = getWidget(node, "seconds");
    const segmentSecondsInput = node?.inputs?.find((input) => String(input?.name || "") === "segment_seconds");
    const totalSecondsInput = node?.inputs?.find((input) => String(input?.name || "") === "seconds");
    // An external segment-duration source is authoritative when its current
    // widget value is readable. If a source does not expose a frontend value
    // (for example a pass-through Set/Get node), keep the existing summary
    // instead of replacing it with the stale local fallback.
    const canSyncFromLinkedSpec = segmentSecondsInput?.link == null || linkedSeconds.found;
    if (seconds && total > 0 && canSyncFromLinkedSpec && totalSecondsInput?.link == null) {
        seconds.value = Math.round(total * 10) / 10;
        if (seconds._state) seconds._state.value = seconds.value;
    }
    const segmentSeconds = getWidget(node, "segment_seconds");
    if (segmentSeconds) segmentSeconds.label = TEXT.segmentSecondsHint && parts.length ? TEXT.segmentSeconds : TEXT.segmentSeconds;
    return true;
}

function promptTextForOptimizer(node) {
    const doc = node?.properties?.[PROMPT_DOC_PROP];
    if (Array.isArray(doc?.parts)) {
        return promptDocTextFromParts(doc.parts);
    }
    return String(getWidget(node, "prompt")?.value || "");
}

function contextFrameGrid(node) {
    const mode = canonicalOption("continuity_mode", getWidgetValue(node, "continuity_mode", CONTINUITY_LATENT));
    return AV_CONTINUITY_MODES.has(mode) ? AV_CONTEXT_FRAME_GRID : GUIDE_CONTEXT_FRAME_GRID;
}

function syncContextLengthWidget(node) {
    const widget = getWidget(node, "context_length");
    if (!widget || (!isSegmentMode(node) && !isSelectedVideoContextSegmented(node))) return false;
    const grid = contextFrameGrid(node);
    widget.options ||= {};
    widget.options.min = grid[0];
    widget.options.max = grid[grid.length - 1];
    widget.options.step = grid.length > 1 ? grid[1] - grid[0] : 1;
    const current = Number(widget.value);
    const value = Number.isFinite(current)
        ? grid.reduce((best, candidate) => Math.abs(candidate - current) < Math.abs(best - current) ? candidate : best, grid[0])
        : grid[0];
    const changed = current !== value;
    if (changed) {
        widget.value = value;
        if (widget._state) widget._state.value = value;
    }
    return changed;
}

function repairLegacyDigitalHumanRifeValues(node, info = null) {
    if (!node || !getWidget(node, "digital_human_rife")) return false;
    const named = info?.widgets_values_named && typeof info.widgets_values_named === "object"
        ? info.widgets_values_named
        : {};
    const read = (name) => Object.prototype.hasOwnProperty.call(named, name)
        ? named[name]
        : getWidgetValue(node, name, "");
    const modelWidget = getWidget(node, "digital_human_rife_model");
    const modelOptions = Array.isArray(modelWidget?.options?.values)
        ? modelWidget.options.values.map(String)
        : [];
    const preferredModel = modelOptions.includes("rife47.pth")
        ? "rife47.pth"
        : (modelOptions[0] || "rife47.pth");
    const requestedModel = String(read("digital_human_rife_model") ?? "").trim();
    const model = modelOptions.length === 0 || modelOptions.includes(requestedModel)
        ? (requestedModel || preferredModel)
        : preferredModel;
    const boundedInteger = (raw, fallback, min, max) => {
        if (typeof raw === "boolean") return fallback;
        const parsed = Number.parseInt(String(raw ?? ""), 10);
        return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
    };
    const multiplier = boundedInteger(read("digital_human_rife_multiplier"), 4, 2, 8);
    const clearCache = boundedInteger(read("digital_human_rife_clear_cache"), 10, 1, 1000);
    let changed = false;
    if (String(getWidgetValue(node, "digital_human_rife_model", "")) !== model) {
        changed = setWidgetValue(node, "digital_human_rife_model", model) || changed;
    }
    if (Number(getWidgetValue(node, "digital_human_rife_multiplier", 0)) !== multiplier) {
        changed = setWidgetValue(node, "digital_human_rife_multiplier", multiplier) || changed;
    }
    if (Number(getWidgetValue(node, "digital_human_rife_clear_cache", 0)) !== clearCache) {
        changed = setWidgetValue(node, "digital_human_rife_clear_cache", clearCache) || changed;
    }
    if (changed) {
        if (!node.__h3LegacyRifeRepairLogged) {
            node.__h3LegacyRifeRepairLogged = true;
            console.warn(
                "[AICG3D] 已修复旧工作流中的数字人 RIFE 控件值",
                { model, multiplier, clearCache },
            );
        }
        node._widgetSlotsDirty = true;
        refreshVueNodeWidgets(node);
        node.setDirtyCanvas?.(true, true);
    }
    return changed;
}

function syncDigitalHumanRifeWidgets(node, { adjustHeight = true } = {}) {
    if (!nodeMatchesClass(node, NODE_CLASS, TEXT.mainTitle, "__h3EasyNodeInstalled")) return false;
    const digitalHuman = canonicalOption(
        "mode",
        getWidgetValue(node, "mode", MODE_IMAGE),
    ) === MODE_DIGITAL_HUMAN;
    const enabled = digitalHuman && asBoolean(getWidgetValue(node, "digital_human_rife", false));
    return [
        setConditionalWidgetVisible(node, getWidget(node, "digital_human_rife"), digitalHuman, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "digital_human_rife_model"), enabled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "digital_human_rife_multiplier"), enabled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "digital_human_rife_fast_mode"), enabled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "digital_human_rife_ensemble"), enabled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "digital_human_rife_clear_cache"), enabled, { adjustHeight }),
    ].some(Boolean);
}

function syncModeWidgets(node, { adjustHeight = true } = {}) {
    const advanced = isAdvancedEnabled(node);
    const activeMode = generationMode(node);
    const contextOptimizerMode = canonicalOption(
        "context_prompt_optimizer_mode",
        getWidgetValue(node, "context_prompt_optimizer_mode", "whole_sequence"),
    );
    const contextNode = isContextSegmentsNode(node);
    const selectedVideoContext = isSelectedVideoContextNode(node);
    if (selectedVideoContext && isSimpleSwapContextNode(node)) {
        syncSimpleSwapSettings(node);
        orderSimpleSwapWidgets(node);
        const allowed = new Set([
            "replacement_target",
            "h3_prompt_mentions",
            "replacement_total_seconds",
            "segment_seconds",
            "output_resolution",
            "output_aspect_ratio",
            "prompt_optimizer_settings",
        ]);
        const target = getWidget(node, "replacement_target");
        if (target) {
            target.options ||= {};
            target.options.values = [TEXT.replacementMulti];
            target.value = TEXT.replacementMulti;
        }
        const changed = (node.widgets || [])
            .filter((widget) => widget && typeof widget.name === "string")
            .map((widget) => setConditionalWidgetVisible(node, widget, allowed.has(widget.name), { adjustHeight }))
            .some(Boolean);
        restoreWidgetInputContracts(node);
        if (changed) {
            refreshVueNodeWidgets(node);
            node._widgetSlotsDirty = true;
            node.setDirtyCanvas?.(true, true);
            app.graph?.setDirtyCanvas?.(true, true);
        }
        return changed;
    }
    const selectedSegmentMode = canonicalOption(
        "selected_video_segment_mode",
        getWidgetValue(node, "segment_mode", SELECTED_VIDEO_SEGMENT_WHOLE),
    );
    const selectedVideoSegmented = selectedVideoContext && selectedSegmentMode !== SELECTED_VIDEO_SEGMENT_WHOLE;
    // 「原片参考强度 / 锁脸」只在「换人模式=开」这条（从空潜变量重画）通路上有用。
    const selectedVideoSwapMode = selectedVideoContext && asBoolean(getWidgetValue(node, "video_reference", true));
    // Auto cuts: with "seconds per segment" enabled the backend derives every
    // cut point, so the manual cut row disappears.
    const selectedVideoAutoCuts = selectedVideoContext
        && selectedSegmentMode !== SELECTED_VIDEO_SEGMENT_WHOLE
        && asBoolean(getWidgetValue(node, "auto_cuts", true));
    const segmentContextNode = contextNode || selectedVideoSegmented;
    const mediaSourceChanged = syncTextOnlyMediaSource(node);
    const changed = [
        mediaSourceChanged,
        syncContextLengthWidget(node),
        syncDigitalHumanRifeWidgets(node, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "mode"), !contextNode, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "audio_mode"), contextNode, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "fps"), advanced && !segmentContextNode, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "keyframe_role"), advanced && activeMode === MODE_IMAGE && !segmentContextNode, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "ref_image_size"), advanced && (REFERENCE_MODES.has(activeMode) || KEYFRAME_MODES.has(activeMode)), { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "reference_mention_mode"), advanced && REFERENCE_MODES.has(activeMode), { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "aspect_ratio"), !isCustomResolution(node), { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "width"), isCustomResolution(node), { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "height"), isCustomResolution(node), { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "prompt_optimizer_settings"), advanced, { adjustHeight }),
        // “提示词方案”不再作为节点上的可见设置项，保留输入是为了兼容已保存的
        // 工作流与 AICG3D 预设（预设仍可直接写入该字段）。
        setConditionalWidgetVisible(node, getWidget(node, "prompt_optimizer_scene_guide"), false, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "context_prompt_optimizer_mode"), segmentContextNode && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "context_prompt_optimizer_concurrency"), segmentContextNode && advanced && contextOptimizerMode === "per_segment", { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "segment_seconds"), isSegmentMode(node) || selectedVideoAutoCuts, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "context_length"), segmentContextNode, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "continuity_mode"), segmentContextNode, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "segment_mode"), selectedVideoContext, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "auto_cuts"), selectedVideoContext, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "snap_to_latent_grid"), selectedVideoAutoCuts, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "max_segments"), selectedVideoAutoCuts, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "video_reference"), selectedVideoContext, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "replacement_target"), false, { adjustHeight }),
        // 换人模式关掉时，这两行不起作用，直接收起来，节点看着就简单。 
        setConditionalWidgetVisible(node, getWidget(node, "source_reference_scale"), selectedVideoSwapMode, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "face_anchor"), selectedVideoContext, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "segment_cuts"), selectedVideoContext && !selectedVideoAutoCuts && selectedSegmentMode !== SELECTED_VIDEO_SEGMENT_WHOLE, { adjustHeight }),
    ].some(Boolean);
    if (!isSegmentMode(node)) {
        const segmentSeconds = getWidget(node, "segment_seconds");
        if (segmentSeconds) segmentSeconds.label = TEXT.segmentSeconds;
    } else {
        syncSegmentSummary(node);
    }
    const cuts = getWidget(node, "segment_cuts");
    if (cuts && selectedVideoContext) {
        cuts.label = selectedSegmentMode === SELECTED_VIDEO_SEGMENT_FRAME_CUTS
            ? TEXT.selectedVideoFrameCuts
            : TEXT.selectedVideoTimeCuts;
    }
    restoreWidgetInputContracts(node);
    if (changed) {
        refreshVueNodeWidgets(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }
    return changed;
}

function syncSegmentRefineWidgets(node, { adjustHeight = true } = {}) {
    if (!isSegmentRefineNode(node)) return false;
    // Combo widgets expose their localized display label as .value. Convert
    // it back to the stable enum before deciding which parameter rows to show.
    const refineMode = canonicalOption("refine_mode", getWidgetValue(node, "refine_mode", "pixel_resize"));
    const refineExecution = canonicalOption("refine_execution", getWidgetValue(node, "refine_execution", "whole_segment"));
    const tiled = refineExecution === "tiled_low_vram";
    const changed = [
        setConditionalWidgetVisible(node, getWidget(node, "target_width"), refineMode === "pixel_resize", { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "target_height"), refineMode === "pixel_resize", { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "latent_upscale_model"), refineMode === "latent_upscale", { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "latent_upscale_scale"), refineMode === "latent_upscale", { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "latent_upscale_device"), refineMode === "latent_upscale", { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "latent_upscale_precision"), refineMode === "latent_upscale", { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_width"), tiled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_height"), tiled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_overlap"), tiled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_fade"), tiled, { adjustHeight }),
    ].some(Boolean);
    if (changed) {
        refreshVueNodeWidgets(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }
    return changed;
}

function syncRenderPassWidgets(node, { adjustHeight = true } = {}) {
    // 一采节点只有采样预览一个联动控件，二采放大节点还多一组分块参数。
    if (!isRenderPass1Node(node) && !isRenderPass2Node(node)) return false;
    // 分块参数只在开了「二采分块采样」时才露出来，平时把面板收干净。
    const tiled = String(getWidgetValue(node, "tiled_sampling", "") || "").trim() === "\u5f00";
    // 预览间隔同理：只有开了采样预览才有意义。
    const previewOn = String(getWidgetValue(node, "sample_preview", "") || "").trim() === "\u5f00";
    const pass2 = isRenderPass2Node(node);
    const upscaleMode = String(getWidgetValue(node, "upscale_mode", "") || "");
    const targetSize = pass2 && upscaleMode.includes("\u76ee\u6807\u5206\u8fa8\u7387");
    const repairOnly = pass2 && upscaleMode.includes("\u4ec5\u91c7\u6837\u4fee\u590d");
    const scaleByFactor = pass2 && !targetSize && !repairOnly;
    const repairEngine = String(getWidgetValue(node, "repair_engine", "") || "");
    const repairSeedVR2 = pass2 && repairEngine.includes("SeedVR2");
    const repairRtx = pass2 && repairEngine.includes("RTX VSR");
    const repairVosr2 = pass2 && repairEngine.includes("VOSR2");
    const repairActive = repairSeedVR2 || repairRtx || repairVosr2;
    const changed = [
        setConditionalWidgetVisible(node, getWidget(node, "tile_width"), tiled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_height"), tiled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_overlap"), tiled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_fade"), tiled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "preview_interval"), previewOn, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscale_scale"), scaleByFactor, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "target_width"), targetSize, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "target_height"), targetSize, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "latent_upscale_model"), !repairOnly, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscale_device"), !repairOnly, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscale_precision"), !repairOnly, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscale_chunking"), !repairOnly, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_model"), repairSeedVR2 || repairVosr2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_scale"), repairActive, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_batch_size"), repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_temporal_overlap"), repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_color_correction"), repairSeedVR2 || repairVosr2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_quality"), repairRtx, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_device"), repairSeedVR2 || repairVosr2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_blocks_to_swap"), repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_offload_device"), repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_vae_tiling"), repairSeedVR2, { adjustHeight }),
    ].some(Boolean);
    if (changed) {
        refreshVueNodeWidgets(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }
    return changed;
}

function syncAdvancedRenderSecondPassWidgets(node, { adjustHeight = true } = {}) {
    const enabled = asBoolean(getWidgetValue(node, "digital_human_selflift", false));
    const names = [
        "digital_human_upscale_scale",
        "digital_human_cfg",
        "digital_human_transition_step",
        "digital_human_lowres_scale",
        "digital_human_upscaler_model",
        "digital_human_refiner_lora",
    ];
    const changed = names
        .map((name) => setConditionalWidgetVisible(node, getWidget(node, name), enabled, { adjustHeight }))
        .some(Boolean);
    const relayEnabled = asBoolean(getWidgetValue(node, "relay_vsr_enabled", false));
    const relayChanged = [
        setConditionalWidgetVisible(node, getWidget(node, "relay_vsr_enabled"), true, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_vsr_model"), relayEnabled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_vsr_vae"), relayEnabled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_vsr_detail"), relayEnabled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_lock_source_exposure"), relayEnabled, { adjustHeight }),
    ].some(Boolean);
    // 内置自定义 Sigmas：开关本身常驻一行，升格码文本框和步数跟着开关折叠，
    // 这样不输入的时候只占一行，不把节点撑长。
    const customSigmasEnabled = asBoolean(getWidgetValue(node, "custom_sigmas_enabled", false));
    const customSigmasChanged = [
        setConditionalWidgetVisible(node, getWidget(node, "custom_sigmas_enabled"), true, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "custom_sigmas_string"), customSigmasEnabled, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "custom_sigmas_steps"), customSigmasEnabled, { adjustHeight }),
    ].some(Boolean);
    if (changed || relayChanged || customSigmasChanged) {
        refreshVueNodeWidgets(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }
    return changed || relayChanged;
}

function syncFinalUpscaleWidgets(node, { adjustHeight = true } = {}) {
    if (!isFinalUpscaleNode(node)) return false;
    const compact = isFinalUpscalePackedNode(node) || isFinalSequenceUpscaleNode(node);
    const secondPass = asBoolean(getWidgetValue(node, "second_pass", true));
    const advanced = !compact || asBoolean(getWidgetValue(node, "show_advanced_settings", false));
    const upscaleMode = String(getWidgetValue(node, "upscale_mode", "按倍数放大") || "");
    const repairEngine = String(getWidgetValue(node, "repair_engine", "关闭（仅 H3 二采）") || "");
    const tiled = String(getWidgetValue(node, "tiled_sampling", "关") || "").trim() === "开";
    const previewOn = String(getWidgetValue(node, "sample_preview", "关") || "").trim() === "开";
    const relayOn = asBoolean(getWidgetValue(node, "relay_vsr_enabled", false));
    const repairSeedVR2 = repairEngine.includes("SeedVR2");
    const repairRtx = repairEngine.includes("RTX VSR");
    const repairVosr2 = repairEngine.includes("VOSR2");
    const repairActive = repairSeedVR2 || repairRtx || repairVosr2;
    const targetSize = secondPass && upscaleMode.includes("目标分辨率");
    const repairOnly = secondPass && upscaleMode.includes("仅采样修复");
    const scaleByFactor = secondPass && !targetSize && !repairOnly;
    const windowSettings = secondPass || repairActive;
    const advancedWindowSettings = advanced && windowSettings;
    const changed = [
        setConditionalWidgetVisible(node, getWidget(node, "show_advanced_settings"), compact, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "refiner_lora"), compact && secondPass, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "latent_upscale_model"), secondPass && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscale_mode"), secondPass, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscale_scale"), scaleByFactor, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "target_width"), targetSize, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "target_height"), targetSize, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscale_device"), secondPass && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscale_precision"), secondPass && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "sampler_name"), secondPass, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "scheduler"), secondPass, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "steps"), secondPass, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "second_pass_denoise"), secondPass, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "second_pass_seed"), secondPass, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tiled_sampling"), secondPass && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_width"), secondPass && tiled && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_height"), secondPass && tiled && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_overlap"), secondPass && tiled && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "tile_fade"), secondPass && tiled && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "max_window_frames"), advancedWindowSettings, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "window_overlap_frames"), advancedWindowSettings, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "sample_preview"), secondPass && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "preview_interval"), secondPass && previewOn && advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_vsr_enabled"), true, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_vsr_model"), relayOn, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_vsr_vae"), relayOn, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_vsr_detail"), relayOn, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "relay_lock_source_exposure"), relayOn, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_engine"), advanced || repairActive, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_model"), advanced && (repairSeedVR2 || repairVosr2), { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_scale"), advanced && repairActive, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_batch_size"), advanced && repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_temporal_overlap"), advanced && repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_color_correction"), advanced && (repairSeedVR2 || repairVosr2), { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_quality"), advanced && repairRtx, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_device"), advanced && (repairSeedVR2 || repairVosr2), { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_blocks_to_swap"), advanced && repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_offload_device"), advanced && repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "repair_vae_tiling"), advanced && repairSeedVR2, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "lock_source_exposure"), windowSettings, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "cleanup_after_run"), advanced, { adjustHeight }),
    ].some(Boolean);
    if (changed) {
        refreshVueNodeWidgets(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }
    return changed;
}

function finalSequenceManualDrawEnabled(node) {
    return node?.properties?.[FINAL_SEQUENCE_MANUAL_DRAW_PROP] === true;
}

function refreshFinalSequenceComposeControls(node) {
    const controls = node?.__h3FinalSequenceComposeControls;
    if (!controls) return;
    const manual = finalSequenceManualDrawEnabled(node);
    controls.fullAuto.setAttribute("aria-pressed", manual ? "false" : "true");
    controls.manual.setAttribute("aria-pressed", manual ? "true" : "false");
    controls.confirm.hidden = !manual;
    controls.confirm.disabled = sequenceCombineInFlight;
    controls.confirm.textContent = sequenceCombineInFlight
        ? (ZH_BROWSER ? "合成中" : "Composing")
        : TEXT.finalSequenceConfirmCompose;
    controls.row.classList.toggle("is-manual", manual);
}

function installFinalSequenceComposeControls(node) {
    if (!isFinalSequenceUpscaleNode(node) || node.__h3FinalSequenceComposeControls) return false;
    if (typeof node.addDOMWidget !== "function" || typeof document === "undefined" || !document.head) {
        return false;
    }

    let style = document.getElementById("h3-final-sequence-compose-styles");
    if (!style) {
        style = document.createElement("style");
        style.id = "h3-final-sequence-compose-styles";
        style.textContent = `
          .h3-final-sequence-compose{display:grid;grid-template-columns:minmax(0,1fr) minmax(104px,auto);align-items:center;gap:8px;width:100%;height:30px;min-height:30px;max-height:30px;box-sizing:border-box;padding:2px 6px;border:1px solid #354255;border-radius:6px;background:#1d2531;color:#e7eef8;}
          .h3-final-sequence-mode{display:inline-grid;grid-template-columns:auto auto;gap:3px;min-width:0;justify-self:start;}
          .h3-final-sequence-mode button{height:24px;padding:0 10px;border:1px solid #46566d;border-radius:5px;background:#273244;color:#c8d4e5;font-size:11px;line-height:1;white-space:nowrap;cursor:pointer;}
          .h3-final-sequence-mode button[aria-pressed="true"]{border-color:#4f8cff;background:#284a7c;color:#f2f7ff;font-weight:600;}
          .h3-final-sequence-compose-confirm{height:24px;min-width:96px;padding:0 9px;border:1px solid #4f8cff;border-radius:6px;background:#284a7c;color:#f2f7ff;font-size:11px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;}
          .h3-final-sequence-compose-confirm[hidden]{display:none!important;}
          .h3-final-sequence-compose-confirm:disabled{opacity:.55;cursor:default;}
        `;
        document.head.append(style);
    }

    const row = document.createElement("div");
    row.className = "h3-final-sequence-compose";
    row.addEventListener("pointerdown", (event) => event.stopPropagation());

    const modeGroup = document.createElement("div");
    modeGroup.className = "h3-final-sequence-mode";
    modeGroup.setAttribute("role", "group");
    const fullAuto = document.createElement("button");
    fullAuto.type = "button";
    fullAuto.textContent = TEXT.finalSequenceFullAuto;
    fullAuto.title = ZH_BROWSER
        ? "运行一次即可生成全部段落并自动完成最终合成。"
        : "One run generates every segment and composes the final film automatically.";
    const manual = document.createElement("button");
    manual.type = "button";
    manual.textContent = TEXT.finalSequenceManualDraw;
    manual.title = ZH_BROWSER
        ? "本次只生成段落；抽卡满意后点“确认合成”。"
        : "Generate segments first, then click Compose now after redraws are final.";
    modeGroup.append(fullAuto, manual);

    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "h3-final-sequence-compose-confirm";
    confirm.title = ZH_BROWSER
        ? "只拼接当前缓存中的段落，不重新生成已经完成的视频。"
        : "Compose the cached segments without regenerating finished video.";

    row.append(modeGroup, confirm);
    const domWidget = node.addDOMWidget(
        "h3_final_sequence_compose_mode",
        "h3_final_sequence_compose_mode",
        row,
        {
            serialize: false,
            margin: 0,
            getMinHeight: () => 30,
            getMaxHeight: () => 30,
            getHeight: () => 30,
        },
    );
    if (!domWidget) return false;
    domWidget.serialize = false;
    setWidgetOption(domWidget, "serialize", false);
    node.__h3FinalSequenceComposeControls = { row, fullAuto, manual, confirm, widget: domWidget };

    const setManualMode = (enabled) => {
        node.properties ||= {};
        node.properties[FINAL_SEQUENCE_MANUAL_DRAW_PROP] = Boolean(enabled);
        refreshFinalSequenceComposeControls(node);
        node.graph?.change?.();
        node.setDirtyCanvas?.(true, true);
    };
    fullAuto.addEventListener("click", () => setManualMode(false));
    manual.addEventListener("click", () => setManualMode(true));
    confirm.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void composeSequenceCachedFinal(node);
    });

    const currentIndex = node.widgets?.indexOf(domWidget) ?? -1;
    if (currentIndex >= 0) {
        node.widgets.splice(currentIndex, 1);
        node.widgets.splice(0, 0, domWidget);
        if (Array.isArray(node._widgets)) {
            const rawIndex = node._widgets.indexOf(domWidget);
            if (rawIndex >= 0) {
                node._widgets.splice(rawIndex, 1);
                node._widgets.splice(0, 0, domWidget);
            }
        }
        node._widgetSlotsDirty = true;
    }
    refreshFinalSequenceComposeControls(node);
    return true;
}

function installFinalUpscaleNode(nodeType, nodeData) {
    const className = h3ClassName(nodeData?.name);
    const packed = className === FINAL_UPSCALE_PACKED_CLASS;
    const combined = className === FINAL_SEQUENCE_UPSCALE_CLASS;
    if (className !== FINAL_UPSCALE_CLASS && !packed && !combined) return;
    if (nodeType.prototype.__h3FinalUpscaleNodeInstalled) return;
    nodeType.prototype.__h3FinalUpscaleNodeInstalled = true;
    if (packed) nodeType.prototype.__h3FinalUpscalePackedNodeInstalled = true;
    if (combined) nodeType.prototype.__h3FinalSequenceUpscaleNodeInstalled = true;
    const setup = (node, adjustHeight = true) => {
        if (!node) return;
        const localized = localizeFinalUpscaleWidgets(node);
        if (combined) installFinalSequenceComposeControls(node);
        if (combined) refreshFinalSequenceComposeControls(node);
        for (const name of ["second_pass", "show_advanced_settings", "upscale_mode", "repair_engine", "tiled_sampling", "sample_preview", "relay_vsr_enabled"]) {
            const widget = getWidget(node, name);
            if (!widget || widget.__h3FinalUpscaleSyncBound) continue;
            widget.__h3FinalUpscaleSyncBound = true;
            const originalCallback = widget.callback;
            widget.callback = (value) => {
                originalCallback?.call(widget, value);
                syncFinalUpscaleWidgets(node);
                node.setDirtyCanvas?.(true, true);
            };
        }
        syncFinalUpscaleWidgets(node, { adjustHeight });
        return localized;
    };
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3FinalUpscale() {
        const result = originalCreated?.apply(this, arguments);
        setup(this, false);
        if (packed || combined) {
            // Python exposes every control as a linkable slot contract. ComfyUI
            // keeps widget-backed slots invisible, but its first size estimate still
            // counts them. Size this leaf once after folding, so a newly inserted
            // node starts compact without reacting to later parameter changes.
            const computed = this.computeSize?.();
            const height = Number(computed?.[1]);
            const width = Math.max(360, Number(computed?.[0]) || 0, Number(this.size?.[0]) || 0);
            if (Number.isFinite(height) && height > 0) this.setSize?.([width, height]);
        }
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3FinalUpscale(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this, false);
        return result;
    };
}

function syncSelfLiftWidgets(node, { adjustHeight = true } = {}) {
    const advanced = asBoolean(getWidgetValue(node, "advanced", false));
    const changed = [
        setConditionalWidgetVisible(node, getWidget(node, "cfg"), advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "rho"), advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "w_min"), advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "w_max"), advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscaler_device"), advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscaler_precision"), advanced, { adjustHeight }),
        setConditionalWidgetVisible(node, getWidget(node, "upscaler_chunking"), advanced, { adjustHeight }),
    ].some(Boolean);
    if (changed) {
        refreshVueNodeWidgets(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }
    return changed;
}

function repairNodeLayout(node) {
    if (!node) return;
    const run = () => {
        restoreWidgetInputContracts(node);
        refreshVueNodeWidgets(node);
        restoreWidgetInputContracts(node);
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
}

function syncPromptViewButton(node) {
    const button = node?.__h3PromptViewButton;
    if (!button) return;
    const raw = isRawPromptMode(node);
    const label = raw ? TEXT.showStructuredPrompt : TEXT.showRawPrompt;
    button.textContent = raw ? "@" : "</>";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", raw ? "true" : "false");
    // The icon already communicates the current view. Keep the button's
    // visual treatment identical in both modes instead of adding a colored
    // active border in raw-prompt mode.
    button.classList.remove("is-active");
}

function togglePromptView(node) {
    const editor = node?.__h3Editor;
    if (!editor) return;
    const raw = isRawPromptMode(node);
    if (!raw) syncPromptFromEditor(node, false);
    else if (node.__h3RawPromptNeedsSync) syncPromptFromEditor(node, false);
    setPromptViewMode(node, raw ? PROMPT_VIEW_STRUCTURED : PROMPT_VIEW_RAW);
    node.__h3RawPromptNeedsSync = false;
    renderEditorFromNode(node, true);
    syncEditorMode(node);
    editor.focus({ preventScroll: true });
    setEditorCaretAtEnd(editor);
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
}

function normalizePromptOptimizerSettings(value) {
    const source = value && typeof value === "object" ? value : {};
    const requestedFormat = String(source.api_format || "openai").toLowerCase();
    const apiFormat = ["openai", "responses", "gemini", "ollama"].includes(requestedFormat) ? requestedFormat : "openai";
    const engine = String(source.mode || PROMPT_OPTIMIZER_ENGINE_API).toLowerCase();
    const requestedLanguage = String(source.language || "en").toLowerCase();
    const language = ["en", "zh"].includes(requestedLanguage) ? requestedLanguage : "en";
    const rawGuideMap = source.prompt_guide_by_language && typeof source.prompt_guide_by_language === "object"
        ? source.prompt_guide_by_language
        : {};
    const promptGuideByLanguage = {};
    for (const key of ["en", "zh"]) {
        const rawGuide = String(rawGuideMap[key] || "").trim();
        if (rawGuide) promptGuideByLanguage[key] = canonicalPromptGuideForLanguage(rawGuide, key);
    }
    const requestedOutputLanguage = String(source.output_language || "").toLowerCase();
    const outputLanguage = ["english", "en"].includes(requestedOutputLanguage) ? "English" : "\u4e2d\u6587";
    const localDevice = String(source.local_device || "cuda").toLowerCase();
    return {
        mode: engine === PROMPT_OPTIMIZER_ENGINE_LOCAL ? PROMPT_OPTIMIZER_ENGINE_LOCAL : PROMPT_OPTIMIZER_ENGINE_API,
        api_format: apiFormat,
        api_url: String(source.api_url || "").trim(),
        api_key: String(source.api_key || ""),
        has_api_key: asBoolean(source.has_api_key, false),
        model: String(source.model || "").trim(),
        language,
        prompt_guide_by_language: promptGuideByLanguage,
        read_media: asBoolean(source.read_media, false),
        output_language: outputLanguage,
        local_model: String(source.local_model || "").trim(),
        local_mmproj: String(source.local_mmproj || "").trim(),
        local_device: localDevice === "cpu" ? "cpu" : "cuda",
        optimize_on_run: asBoolean(source.optimize_on_run, false),
        unload_ollama_after_optimize: asBoolean(source.unload_ollama_after_optimize, true),
    };
}

function promptOptimizerNodes() {
    return (app.graph?._nodes || []).filter((node) => isTarget(node));
}

function syncPromptOptimizerNodes() {
    for (const node of promptOptimizerNodes()) syncPromptOptimizerButton(node);
}

async function loadPromptOptimizerSettings({ force = false } = {}) {
    if (promptOptimizerSettingsPromise && !force) return promptOptimizerSettingsPromise;
    if (promptOptimizerSettingsLoaded && !force) return promptOptimizerSettingsCache;
    promptOptimizerSettingsPromise = (async () => {
        const response = await api.fetchApi(PROMPT_OPTIMIZER_SETTINGS_ENDPOINT);
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data?.ok) throw new Error(data?.error || `HTTP ${response.status}`);
        promptOptimizerSettingsCache = normalizePromptOptimizerSettings(data.settings);
        promptOptimizerSettingsLoaded = true;
        syncPromptOptimizerNodes();
        return promptOptimizerSettingsCache;
    })().finally(() => {
        promptOptimizerSettingsPromise = null;
    });
    return promptOptimizerSettingsPromise;
}

async function loadPromptOptimizerLocalModels({ force = false } = {}) {
    if (promptOptimizerLocalModelsPromise && !force) return promptOptimizerLocalModelsPromise;
    if (promptOptimizerLocalModelsCache && !force) return promptOptimizerLocalModelsCache;
    promptOptimizerLocalModelsPromise = (async () => {
        const response = await api.fetchApi(PROMPT_OPTIMIZER_LOCAL_MODELS_ENDPOINT);
        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data?.ok) throw new Error(data?.error || `HTTP ${response.status}`);
        promptOptimizerLocalModelsCache = {
            models: Array.isArray(data.models) ? data.models : [],
            mmprojFiles: Array.isArray(data.mmproj_files) ? data.mmproj_files : [],
            missingDependencies: Array.isArray(data.missing_dependencies) ? data.missing_dependencies : [],
        };
        return promptOptimizerLocalModelsCache;
    })().finally(() => {
        promptOptimizerLocalModelsPromise = null;
    });
    return promptOptimizerLocalModelsPromise;
}

async function savePromptOptimizerSettings(value, options = {}) {
    const settings = normalizePromptOptimizerSettings(value);
    if (options.keepApiKey && !settings.api_key.trim()) settings.keep_api_key = true;
    if (options.clearApiKey) settings.clear_api_key = true;
    const response = await api.fetchApi(PROMPT_OPTIMIZER_SETTINGS_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.ok) throw new Error(data?.error || `HTTP ${response.status}`);
    promptOptimizerSettingsCache = normalizePromptOptimizerSettings(data.settings || settings);
    promptOptimizerSettingsLoaded = true;
    syncPromptOptimizerNodes();
    return promptOptimizerSettingsCache;
}

function setPromptOptimizerSettingsToggle(node, enabled) {
    const widget = getWidget(node, "prompt_optimizer_settings");
    if (!widget) return;
    const value = Boolean(enabled);
    widget.value = value;
    if (widget._state) widget._state.value = value;
    node?.setDirtyCanvas?.(true, true);
    // Nodes 2.0 的开关只在 widget 列表刷新后重绘，而刷新不能发生在组件自身
    // 的点击回调里，因此延后一帧执行。
    const refresh = () => refreshVueNodeWidgets(node);
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(refresh);
    else refresh();
}

function resetPromptOptimizerSettingsToggle(node) {
    setPromptOptimizerSettingsToggle(node, false);
}

function makePromptOptimizerSettingsRow(labelText, control) {
    const row = document.createElement("div");
    row.className = "h3-optimizer-settings-row";
    const label = document.createElement("span");
    label.className = "h3-optimizer-settings-label";
    label.textContent = labelText;
    control.setAttribute?.("aria-label", labelText);
    row.append(label, control);
    return row;
}

function makePromptOptimizerSettingsPair(leftLabel, leftControl, rightLabel, rightControl) {
    const pair = document.createElement("div");
    pair.className = "h3-optimizer-settings-pair";
    pair.append(
        makePromptOptimizerSettingsRow(leftLabel, leftControl),
        makePromptOptimizerSettingsRow(rightLabel, rightControl),
    );
    return pair;
}

function makePromptOptimizerSelect(initialValue, definitionName = "prompt_optimizer_api_format", initialDefinition = null) {
    const root = document.createElement("div");
    root.className = "h3-optimizer-settings-select-wrap";
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "h3-optimizer-settings-control h3-optimizer-settings-select";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    const valueLabel = document.createElement("span");
    valueLabel.className = "h3-optimizer-settings-select-value";
    const chevron = document.createElement("span");
    chevron.className = "h3-optimizer-settings-select-chevron";
    const menu = document.createElement("div");
    menu.className = "h3-optimizer-settings-select-menu";
    menu.setAttribute("role", "listbox");
    menu.hidden = true;
    let options = Object.entries(initialDefinition || OPTION_DEFS[definitionName] || {}).map(([value, label]) => ({ value, label }));
    trigger.value = options.some((item) => item.value === initialValue) ? initialValue : options[0]?.value || "";
    let activeIndex = Math.max(0, options.findIndex((item) => item.value === trigger.value));

    const close = () => {
        menu.hidden = true;
        trigger.setAttribute("aria-expanded", "false");
        trigger.classList.remove("is-open");
    };
    const render = () => {
        const current = options.find((item) => item.value === trigger.value) || options[0];
        valueLabel.textContent = current?.label || "";
        for (const option of menu.querySelectorAll(".h3-optimizer-settings-select-option")) {
            const selected = option.dataset.value === trigger.value;
            option.classList.toggle("is-selected", selected);
            option.setAttribute("aria-selected", selected ? "true" : "false");
        }
    };
    const choose = (value) => {
        const nextIndex = options.findIndex((item) => item.value === value);
        if (nextIndex < 0) return;
        trigger.value = value;
        activeIndex = nextIndex;
        render();
        close();
        root.dispatchEvent(new Event("change"));
        trigger.focus();
    };
    const rebuildOptions = () => {
        menu.replaceChildren();
        options.forEach((item, index) => {
            const option = document.createElement("button");
            option.type = "button";
            option.className = "h3-optimizer-settings-select-option";
            option.dataset.value = item.value;
            option.setAttribute("role", "option");
            option.textContent = item.label;
            option.addEventListener("click", () => choose(item.value));
            option.addEventListener("pointerenter", () => { activeIndex = index; });
            menu.append(option);
        });
    };
    trigger.append(valueLabel, chevron);
    root.append(trigger, menu);
    trigger.addEventListener("click", () => {
        const opening = menu.hidden;
        if (opening) {
            menu.hidden = false;
            trigger.setAttribute("aria-expanded", "true");
            trigger.classList.add("is-open");
        } else close();
    });
    trigger.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            close();
            return;
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (menu.hidden) {
                menu.hidden = false;
                trigger.setAttribute("aria-expanded", "true");
                trigger.classList.add("is-open");
            }
            activeIndex = (activeIndex + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
            choose(options[activeIndex].value);
        }
        if ((event.key === "Enter" || event.key === " ") && !menu.hidden) {
            event.preventDefault();
            choose(options[activeIndex].value);
        }
    });
    Object.defineProperty(root, "value", {
        configurable: true,
        get: () => trigger.value,
        set: (value) => {
            if (options.some((item) => item.value === value)) {
                trigger.value = value;
                activeIndex = options.findIndex((item) => item.value === value);
                render();
            }
        },
    });
    root.setOptions = (definition, preferred) => {
        options = Object.entries(definition || {}).map(([value, label]) => ({ value, label }));
        const preferredValue = options.some((item) => item.value === trigger.value)
            ? trigger.value
            : (options.some((item) => item.value === preferred) ? preferred : options[0]?.value || "");
        trigger.value = preferredValue;
        activeIndex = Math.max(0, options.findIndex((item) => item.value === trigger.value));
        rebuildOptions();
        render();
    };
    root.focus = () => trigger.focus();
    root.__h3CloseMenu = close;
    rebuildOptions();
    render();
    return root;
}

function makePromptOptimizerChoice(initialValue, optionDef, ariaLabel) {
    const root = document.createElement("div");
    root.className = "h3-optimizer-settings-choice";
    root.setAttribute("role", "radiogroup");
    if (ariaLabel) root.setAttribute("aria-label", ariaLabel);
    const entries = Object.entries(optionDef || {});
    const values = entries.map(([value]) => value);
    const buttons = [];
    let current = values.includes(initialValue) ? initialValue : values[0] || "";
    const render = () => {
        for (const button of buttons) {
            const selected = button.dataset.value === current;
            button.classList.toggle("is-selected", selected);
            button.setAttribute("aria-checked", selected ? "true" : "false");
        }
    };
    for (const [value, label] of entries) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "h3-optimizer-settings-choice-option";
        button.dataset.value = value;
        button.setAttribute("role", "radio");
        button.textContent = label;
        button.addEventListener("click", () => {
            current = value;
            render();
            root.dispatchEvent(new Event("change"));
        });
        buttons.push(button);
        root.append(button);
    }
    Object.defineProperty(root, "value", {
        configurable: true,
        get: () => current,
        set: (value) => {
            if (values.includes(value)) {
                current = value;
                render();
            }
        },
    });
    render();
    return root;
}

function makePromptOptimizerSwitch(initialValue) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "h3-optimizer-settings-switch";
    toggle.role = "switch";
    toggle.checked = Boolean(initialValue);
    const track = document.createElement("span");
    track.className = "h3-optimizer-settings-switch-track";
    const thumb = document.createElement("span");
    thumb.className = "h3-optimizer-settings-switch-thumb";
    track.append(thumb);
    toggle.append(track);
    const render = () => {
        toggle.setAttribute("aria-checked", toggle.checked ? "true" : "false");
        toggle.classList.toggle("is-on", toggle.checked);
    };
    toggle.addEventListener("click", () => {
        toggle.checked = !toggle.checked;
        render();
    });
    render();
    return toggle;
}

async function openPromptOptimizerSettings(node) {
    const openModal = promptOptimizerSettingsModal;
    if (openModal?.dialog?.isConnected) {
        openModal.dialog.querySelector?.("input, button")?.focus?.();
        return;
    }
    // 弹窗可能已被外部移除（切换工作流、刷新界面等）。残留的单例状态会让后续
    // 点击直接提前返回，表现为“提示词优化设置打不开”，所以先清理再重建。
    if (openModal) {
        openModal.overlay?.remove?.();
        promptOptimizerSettingsModal = null;
    }
    if (promptOptimizerSettingsOpening) {
        await promptOptimizerSettingsOpening.catch(() => {});
        return;
    }
    promptOptimizerSettingsOpening = (async () => {
        // 读取设置失败或后端响应过慢时同样要弹出面板，否则点击开关看起来毫无反应。
        const loading = loadPromptOptimizerSettings().catch((error) => {
            notifyPromptOptimizer(error?.message || TEXT.settingsLoadFailed);
        });
        await Promise.race([loading, new Promise((resolve) => setTimeout(resolve, 2500))]);
        try {
            buildPromptOptimizerSettingsDialog(node);
        } catch (error) {
            promptOptimizerSettingsModal = null;
            document.querySelector(".h3-optimizer-settings-overlay")?.remove?.();
            notifyPromptOptimizer(error?.message || TEXT.settingsLoadFailed);
        }
    })();
    try {
        await promptOptimizerSettingsOpening;
    } finally {
        promptOptimizerSettingsOpening = null;
    }
}

/* 面板刚打开的这一小段时间里，受控开关组件重绘时可能回传旧值，忽略这种“假关闭”。 */
function promptOptimizerSettingsJustOpened() {
    return Boolean(
        promptOptimizerSettingsModal?.dialog?.isConnected
        && promptOptimizerSettingsOpenedAt
        && Date.now() - promptOptimizerSettingsOpenedAt < 400
    );
}

/* Nodes 2.0 下这一行由 Vue 组件渲染，元素会在重绘时被替换、widget.callback 也不保证被调用，
   因此在 DOM 上补一层兜底：点击开关或它所在的那一行都直接打开设置面板。 */
const PROMPT_OPTIMIZER_TOGGLE_SELECTOR = '[aria-label="prompt_optimizer_settings"]';
const PROMPT_OPTIMIZER_UI_BUILD = "按钮是入口非开关";
let promptOptimizerToggleBridgeAt = 0;

function promptOptimizerLabelTexts() {
    return [
        TEXT.promptOptimizerSettings,
        "打开提示词优化设置",
        "Optimizer settings",
    ].map((item) => String(item || "").trim()).filter(Boolean);
}

function isPromptOptimizerRowLabel(element) {
    const text = String(element?.textContent || "").trim();
    if (!text) return false;
    return promptOptimizerLabelTexts().some((label) => text === label || text.startsWith(label));
}

function promptOptimizerGraphNodes() {
    const graph = globalThis.app?.graph;
    return (graph?._nodes || graph?.nodes || []).filter(
        (item) => item && getWidget(item, "prompt_optimizer_settings")
    );
}

function promptOptimizerNodeFromElement(element) {
    const graph = globalThis.app?.graph;
    const rawId = element?.closest?.("[data-node-id]")?.getAttribute?.("data-node-id");
    if (rawId) {
        const numeric = Number(rawId);
        const byId = Number.isFinite(numeric) ? graph?.getNodeById?.(numeric) : null;
        const direct = byId?.widgets
            ? byId
            : graph?._nodes_by_id?.[rawId]
                || (graph?.nodes || []).find((item) => String(item?.id) === String(rawId));
        if (direct) return direct;
    }
    // 兜底：节点 DOM 不一定挂在 data-node-id 里，按节点根元素归属再找一次。
    const candidates = promptOptimizerGraphNodes();
    if (candidates.length === 1) return candidates[0];
    for (const node of candidates) {
        const root = document.querySelector(`[data-node-id="${node.id}"]`);
        if (root?.contains?.(element)) return node;
    }
    const selected = globalThis.app?.canvas?.selected_nodes || {};
    return candidates.find((node) => selected[node.id] || selected[String(node.id)])
        || candidates[0]
        || null;
}

function promptOptimizerToggleChecked(toggle, node) {
    if (toggle?.getAttribute?.("aria-checked") === "true") return true;
    if (toggle?.dataset?.state === "checked") return true;
    return asBoolean(getWidget(node, "prompt_optimizer_settings")?.value, false);
}

function promptOptimizerToggleIn(element) {
    if (!element?.querySelector) return null;
    return element.querySelector(PROMPT_OPTIMIZER_TOGGLE_SELECTOR)
        || element.querySelector('[role="switch"], [aria-checked], [data-state]');
}

function resolvePromptOptimizerToggleHit(target) {
    if (!target?.closest) return null;
    const toggle = target.closest(PROMPT_OPTIMIZER_TOGGLE_SELECTOR);
    if (toggle) {
        const row = toggle.closest('[data-testid="node-widget"]') || toggle.parentElement || toggle;
        return { row, toggle };
    }
    // 紧凑/折叠显示时控件位置会变，退化为“文字 + 开关”识别整行。
    let element = target;
    for (let depth = 0; element && depth < 8; depth += 1, element = element.parentElement) {
        if (element.hasAttribute?.("data-node-id")) break;
        if (!isPromptOptimizerRowLabel(element)) continue;
        const switchEl = promptOptimizerToggleIn(element);
        if (switchEl || element.children.length <= 3) return { row: element, toggle: switchEl };
    }
    return null;
}

function configurePromptOptimizerEntryWidget(node) {
    const widget = getWidget(node, "prompt_optimizer_settings");
    if (!widget) return false;
    if (!Object.prototype.hasOwnProperty.call(widget, "__h3OptimizerEntryOriginalType")) {
        widget.__h3OptimizerEntryOriginalType = widget.type || "toggle";
        widget.__h3OptimizerEntryOriginalLabel = widget.label;
    }
    if (isVueNodesMode()) {
        widget.type = widget.__h3OptimizerEntryOriginalType || "toggle";
        widget.label = widget.__h3OptimizerEntryOriginalLabel
            || `${TEXT.promptOptimizerSettings} · ${PROMPT_OPTIMIZER_UI_BUILD}`;
    } else {
        // 经典画布不会为 toggle 生成 DOM 行，现有 DOM 点击桥接抓不到它。
        widget.type = "button";
        widget.label = "打开提示词优化设置";
    }
    bindPromptOptimizerWidgetCallbacks(node);
    node.setDirtyCanvas?.(true, true);
    return true;
}

function handlePromptOptimizerToggleDomEvent(event) {
    const hit = resolvePromptOptimizerToggleHit(event?.target);
    if (!hit) return;
    const node = promptOptimizerNodeFromElement(hit.row);
    if (!node || !getWidget(node, "prompt_optimizer_settings")) return;
    if (promptOptimizerSettingsModal?.dialog?.isConnected) {
        if (promptOptimizerToggleChecked(hit.toggle, node)) promptOptimizerSettingsModal?.close?.();
        else openPromptOptimizerSettings(node);
        return;
    }
    setPromptOptimizerSettingsToggle(node, true);
    openPromptOptimizerSettings(node);
    // 点了却打不开时给个可见提示，用来区分“前端还在跑旧代码”和“面板被别的层挡住”。
    setTimeout(() => {
        if (!promptOptimizerSettingsModal?.dialog?.isConnected) {
            notifyPromptOptimizer(`${TEXT.promptOptimizerSettings} 面板未打开（UI ${PROMPT_OPTIMIZER_UI_BUILD}）`);
        }
    }, 1800);
}

function installPromptOptimizerToggleDomBridge() {
    if (globalThis.__aicg3dH3OptimizerToggleBridgeInstalled) return;
    globalThis.__aicg3dH3OptimizerToggleBridgeInstalled = true;
    const handler = (event) => {
        // 同一次点击会依次产生 pointerdown / click，只处理第一次。
        const now = Date.now();
        if (now - promptOptimizerToggleBridgeAt < 350) return;
        try {
            if (!resolvePromptOptimizerToggleHit(event?.target)) return;
            promptOptimizerToggleBridgeAt = now;
            handlePromptOptimizerToggleDomEvent(event);
        } catch { /* 兜底监听不能影响正常点击 */ }
    };
    document.addEventListener("pointerdown", handler, true);
    document.addEventListener("click", handler, true);
}

function buildPromptOptimizerSettingsDialog(node) {
    const overlay = document.createElement("dialog");
    overlay.className = "h3-optimizer-settings-overlay";
    const dialog = document.createElement("section");
    dialog.className = "h3-optimizer-settings-dialog";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", TEXT.optimizerSettings);
    const header = document.createElement("div");
    header.className = "h3-optimizer-settings-header";
    const title = document.createElement("div");
    title.className = "h3-optimizer-settings-title";
    title.textContent = TEXT.optimizerSettings;
    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "h3-optimizer-settings-close";
    closeButton.textContent = "\u00d7";
    closeButton.title = TEXT.settingsClose;
    closeButton.setAttribute("aria-label", TEXT.settingsClose);
    const headerActions = document.createElement("div");
    headerActions.className = "h3-optimizer-settings-header-actions";
    header.append(title, headerActions);

    const form = document.createElement("form");
    form.id = "h3-optimizer-settings-form";
    form.className = "h3-optimizer-settings-form";
    const engineSelect = makePromptOptimizerSelect(
        promptOptimizerSettingsCache.mode,
        "prompt_optimizer_mode"
    );
    const apiFormat = makePromptOptimizerSelect(promptOptimizerSettingsCache.api_format);
    const promptLanguage = makePromptOptimizerSelect(
        promptOptimizerSettingsCache.language,
        "prompt_optimizer_language",
    );
    const selectedGuides = { ...(promptOptimizerSettingsCache.prompt_guide_by_language || {}) };
    const initialPromptLanguage = promptGuideLanguage(promptLanguage.value);
    const initialPromptGuide = canonicalPromptGuideForLanguage(
        selectedGuides[initialPromptLanguage]
            || getWidgetValue(node, "prompt_optimizer_scene_guide", "none"),
        initialPromptLanguage,
    );
    const promptGuide = makePromptOptimizerSelect(
        initialPromptGuide,
        "prompt_optimizer_language",
        promptGuideOptionsForLanguage(initialPromptLanguage),
    );
    let activePromptLanguage = initialPromptLanguage;
    const syncPromptGuideOptions = () => {
        selectedGuides[activePromptLanguage] = canonicalPromptGuideForLanguage(promptGuide.value, activePromptLanguage);
        activePromptLanguage = promptGuideLanguage(promptLanguage.value);
        promptGuide.setOptions(promptGuideOptionsForLanguage(activePromptLanguage));
        promptGuide.value = canonicalPromptGuideForLanguage(selectedGuides[activePromptLanguage] || "none", activePromptLanguage);
    };
    promptLanguage.addEventListener("change", syncPromptGuideOptions);
    const apiUrl = document.createElement("input");
    apiUrl.className = "h3-optimizer-settings-control";
    apiUrl.type = "text";
    apiUrl.autocomplete = "url";
    apiUrl.placeholder = "https://...";
    apiUrl.value = promptOptimizerSettingsCache.api_url;
    const apiKey = document.createElement("input");
    apiKey.className = "h3-optimizer-settings-control";
    apiKey.type = "password";
    apiKey.autocomplete = "off";
    apiKey.spellcheck = false;
    apiKey.value = "";
    apiKey.placeholder = promptOptimizerSettingsCache.has_api_key
        ? (ZH_BROWSER ? "已保存，留空保持不变" : "Saved; leave blank to keep it")
        : (ZH_BROWSER ? "输入 API Key" : "Enter API key");
    const model = document.createElement("input");
    model.className = "h3-optimizer-settings-control";
    model.type = "text";
    model.autocomplete = "off";
    model.value = promptOptimizerSettingsCache.model;
    const apiKeyClear = document.createElement("input");
    apiKeyClear.type = "checkbox";
    apiKeyClear.disabled = !promptOptimizerSettingsCache.has_api_key;
    const apiKeyClearLabel = document.createElement("label");
    apiKeyClearLabel.className = "h3-optimizer-settings-check";
    apiKeyClearLabel.append(apiKeyClear, document.createTextNode(ZH_BROWSER ? " 清除已保存的 API Key" : " Clear saved API key"));
    const apiFormatRow = makePromptOptimizerSettingsRow(TEXT.apiFormat, apiFormat);
    const apiUrlRow = makePromptOptimizerSettingsRow(TEXT.apiUrl, apiUrl);
    const apiKeyRow = makePromptOptimizerSettingsRow(TEXT.apiKey, apiKey);
    const apiKeyClearRow = makePromptOptimizerSettingsRow("", apiKeyClearLabel);
    const modelRow = makePromptOptimizerSettingsRow(TEXT.apiModel, model);

    const localModelSelect = makePromptOptimizerSelect(
        promptOptimizerSettingsCache.local_model,
        null,
        { "": TEXT.localModelLoading }
    );
    const mmprojSelect = makePromptOptimizerSelect(promptOptimizerSettingsCache.local_mmproj, null, {});
    const localModelRow = makePromptOptimizerSettingsRow(TEXT.localModel, localModelSelect);
    const mmprojRow = makePromptOptimizerSettingsRow(TEXT.localMmproj, mmprojSelect);
    const localDevice = makePromptOptimizerChoice(
        promptOptimizerSettingsCache.local_device,
        OPTION_DEFS.prompt_optimizer_local_device,
        TEXT.localDevice
    );
    const localDeviceRow = makePromptOptimizerSettingsRow(TEXT.localDevice, localDevice);
    const localDeps = document.createElement("div");
    localDeps.className = "h3-optimizer-settings-note";
    localDeps.hidden = true;
    let localModels = [];
    let localMmprojFiles = [];
    const outputLanguage = makePromptOptimizerChoice(
        promptOptimizerSettingsCache.output_language,
        OPTION_DEFS.prompt_optimizer_output_language,
        TEXT.outputLanguage
    );
    const outputLanguageRow = makePromptOptimizerSettingsRow(TEXT.outputLanguage, outputLanguage);

    const syncMmprojRow = () => {
        const selected = localModels.find((item) => String(item?.relative_path || "") === localModelSelect.value);
        const candidates = Array.isArray(selected?.mmproj_candidates) ? selected.mmproj_candidates : [];
        const local = engineSelect.value === PROMPT_OPTIMIZER_ENGINE_LOCAL;
        mmprojRow.hidden = !local || String(selected?.format || "") !== "gguf";
        if (mmprojRow.hidden) return;
        const defs = {};
        defs[""] = candidates.length ? TEXT.localMmprojAuto : TEXT.localMmprojAutoMissing;
        for (const candidate of candidates) defs[String(candidate)] = `\u2605 ${String(candidate)}`;
        for (const file of localMmprojFiles) {
            const key = String(file || "");
            if (key && !(key in defs)) defs[key] = key;
        }
        mmprojSelect.setOptions(defs, promptOptimizerSettingsCache.local_mmproj);
    };
    const applyLocalModels = (payload) => {
        localModels = Array.isArray(payload?.models) ? payload.models : [];
        localMmprojFiles = Array.isArray(payload?.mmprojFiles) ? payload.mmprojFiles : [];
        const defs = {};
        for (const item of localModels) {
            const value = String(item?.relative_path || item?.name || "");
            if (value) defs[value] = `${String(item?.name || value)}${item?.format === "gguf" ? " \u00b7 GGUF" : ""}`;
        }
        if (!localModels.length) defs[""] = TEXT.localModelEmpty;
        localModelSelect.setOptions(defs, promptOptimizerSettingsCache.local_model);
        const missing = Array.isArray(payload?.missingDependencies) ? payload.missingDependencies : [];
        localDeps.dataset.missing = missing.length ? "1" : "0";
        localDeps.textContent = missing.length ? `${TEXT.localDepsMissing}${missing.join(", ")}` : "";
        localDeps.dataset.missing = missing.length ? "1" : "0";
        syncEngineVisibility();
    };
    localModelSelect.addEventListener("change", syncMmprojRow);
    loadPromptOptimizerLocalModels()
        .then(applyLocalModels)
        .catch(() => {
            localModelSelect.setOptions({ "": TEXT.localModelFailed }, "");
            mmprojRow.hidden = true;
        });

    const readMediaLabel = document.createElement("div");
    readMediaLabel.className = "h3-optimizer-settings-check";
    const readMedia = makePromptOptimizerSwitch(promptOptimizerSettingsCache.read_media);
    readMedia.setAttribute("aria-label", TEXT.readMedia);
    const readMediaText = document.createElement("span");
    readMediaText.textContent = TEXT.readMedia;
    readMediaLabel.append(readMediaText, readMedia);
    const optimizeOnRunLabel = document.createElement("div");
    optimizeOnRunLabel.className = "h3-optimizer-settings-check";
    const optimizeOnRun = makePromptOptimizerSwitch(promptOptimizerSettingsCache.optimize_on_run);
    optimizeOnRun.setAttribute("aria-label", TEXT.optimizeOnRun);
    const optimizeOnRunText = document.createElement("span");
    optimizeOnRunText.textContent = TEXT.optimizeOnRun;
    optimizeOnRunLabel.append(optimizeOnRunText, optimizeOnRun);
    const ollamaUnloadLabel = document.createElement("div");
    ollamaUnloadLabel.className = "h3-optimizer-settings-check";
    const ollamaUnload = makePromptOptimizerSwitch(promptOptimizerSettingsCache.unload_ollama_after_optimize);
    ollamaUnload.setAttribute("aria-label", TEXT.unloadOllamaAfterOptimize);
    const ollamaUnloadText = document.createElement("span");
    ollamaUnloadText.textContent = TEXT.unloadOllamaAfterOptimize;
    ollamaUnloadLabel.append(ollamaUnloadText, ollamaUnload);
    const syncEngineVisibility = () => {
        const local = engineSelect.value === PROMPT_OPTIMIZER_ENGINE_LOCAL;
        apiFormatRow.hidden = local;
        apiUrlRow.hidden = local;
        apiKeyRow.hidden = local;
        apiKeyClearRow.hidden = local || !promptOptimizerSettingsCache.has_api_key;
        modelRow.hidden = local;
        localModelRow.hidden = !local;
        localDeviceRow.hidden = !local;
        localDeps.hidden = !local || localDeps.dataset.missing !== "1";
        ollamaUnloadLabel.hidden = local ? false : apiFormat.value !== "ollama";
        syncMmprojRow();
    };
    apiFormat.addEventListener("change", syncEngineVisibility);
    engineSelect.addEventListener("change", syncEngineVisibility);
    syncEngineVisibility();
    form.append(
        makePromptOptimizerSettingsPair(TEXT.promptLanguage, promptLanguage, TEXT.promptGuide, promptGuide),
        makePromptOptimizerSettingsRow(TEXT.optimizerEngine, engineSelect),
        apiFormatRow,
        apiUrlRow,
        apiKeyRow,
        apiKeyClearRow,
        modelRow,
        localModelRow,
        mmprojRow,
        localDeviceRow,
        localDeps,
        outputLanguageRow,
        readMediaLabel,
        optimizeOnRunLabel,
        ollamaUnloadLabel,
    );

    const error = document.createElement("div");
    error.className = "h3-optimizer-settings-error";
    error.hidden = true;
    const saveButton = document.createElement("button");
    saveButton.type = "submit";
    saveButton.className = "h3-optimizer-settings-button is-header";
    saveButton.setAttribute("form", form.id);
    saveButton.textContent = TEXT.settingsSave;
    headerActions.append(saveButton, closeButton);
    dialog.append(header, form, error);
    overlay.append(dialog);
    document.body.append(overlay);
    if (typeof overlay.showModal === "function") {
        try {
            overlay.showModal();
        } catch { /* 退化成普通浮层 */ }
    }

    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        document.removeEventListener("keydown", onKeyDown, true);
        overlay.remove();
        promptOptimizerSettingsModal = null;
        promptOptimizerSettingsOpenedAt = 0;
        resetPromptOptimizerSettingsToggle(node);
    };
    const onKeyDown = (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            close();
        }
    };
    promptOptimizerSettingsModal = { dialog, close, overlay };
    promptOptimizerSettingsOpenedAt = Date.now();
    document.addEventListener("keydown", onKeyDown, true);
    overlay.addEventListener("cancel", (event) => {
        event.preventDefault();
        close();
    });
    overlay.addEventListener("pointerdown", (event) => {
        for (const select of [engineSelect, apiFormat, localModelSelect, mmprojSelect]) {
            if (!select.contains?.(event.target)) select.__h3CloseMenu?.();
        }
        if (event.target === overlay) close();
    });
    closeButton.addEventListener("click", close);
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (saveButton.disabled) return;
        saveButton.disabled = true;
        error.hidden = true;
        try {
            const selectedLanguage = promptGuideLanguage(promptLanguage.value);
            selectedGuides[selectedLanguage] = canonicalPromptGuideForLanguage(promptGuide.value, selectedLanguage);
            await savePromptOptimizerSettings({
                mode: engineSelect.value,
                api_format: apiFormat.value,
                api_url: apiUrl.value,
                api_key: apiKey.value,
                model: model.value,
                language: promptLanguage.value,
                prompt_guide_by_language: selectedGuides,
                read_media: readMedia.checked,
                output_language: outputLanguage.value,
                local_model: localModelSelect.value,
                local_mmproj: mmprojSelect.value,
                local_device: localDevice.value,
                optimize_on_run: optimizeOnRun.checked,
                unload_ollama_after_optimize: ollamaUnload.checked,
            }, {
                keepApiKey: !apiKey.value.trim() && promptOptimizerSettingsCache.has_api_key && !apiKeyClear.checked,
                clearApiKey: apiKeyClear.checked,
            });
            notifyPromptOptimizer(TEXT.settingsSaved, "success");
            close();
        } catch (saveError) {
            error.textContent = String(saveError?.message || saveError || TEXT.optimizerFailed);
            error.hidden = false;
            saveButton.disabled = false;
        }
    });
    apiFormat.focus();
}

function promptOptimizerState(node) {
    return {
        ...promptOptimizerSettingsCache,
        scene_guide: promptOptimizerGuideForNode(node),
    };
}

function promptOptimizerApiKeyRequired(apiFormat) {
    return String(apiFormat || "openai").trim().toLowerCase() === "gemini";
}

function promptOptimizerConfigured(state) {
    if (String(state?.mode || PROMPT_OPTIMIZER_ENGINE_API) === PROMPT_OPTIMIZER_ENGINE_LOCAL) {
        return Boolean(String(state?.local_model || "").trim());
    }
    return Boolean(
        state?.api_url?.trim()
        && state?.model?.trim()
        && (state?.api_key?.trim() || !promptOptimizerApiKeyRequired(state?.api_format))
    );
}

function splitContextPromptSegments(value) {
    const normalized = String(value || "")
        .replace(/\r\n?/g, "\n")
        .replace(/[\u2028\u2029]/g, "\n")
        .replace(/[\ufeff\u200b\u200c\u200d\u2060]/g, "");
    return normalized
        .split(/^\s*\\?\s*-{3,}\s*\\?\s*$/m)
        .map((part) => part.trim())
        .filter(Boolean);
}

function contextSegmentDurations(node, count) {
    const raw = String(getWidgetValue(node, "segment_seconds", "") || "")
        .replace(/\uff0c/g, ",");
    const values = raw.split(",")
        .map((item) => Number.parseFloat(item.trim()))
        .filter((item) => Number.isFinite(item) && item > 0);
    if (values.length === count) return values;
    const fallback = Number(getWidgetValue(node, "seconds", 5)) || 5;
    return Array.from({ length: count }, () => fallback);
}

async function requestPromptOptimization(payload, signal) {
    const response = await api.fetchApi("/aicg3d/h3easy/prompt-optimize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.ok) throw new Error(data?.error || `HTTP ${response.status}`);
    return data;
}

async function optimizeContextSegmentsIndividually({ node, sourcePrompt, commonPayload, concurrency, signal, requestId }) {
    const segments = splitContextPromptSegments(sourcePrompt);
    if (segments.length < 2) return null;
    const durations = contextSegmentDurations(node, segments.length);
    const results = Array.from({ length: segments.length }, () => "");
    let nextIndex = 0;
    let completed = 0;
    const workerCount = Math.max(1, Math.min(20, Number(concurrency) || 3, segments.length));
    setPromptOptimizerStatus(node, "loading", { completed: 0, total: segments.length });

    const worker = async () => {
        while (true) {
            if (signal.aborted || node.__h3OptimizerRequestId !== requestId) return;
            const index = nextIndex++;
            if (index >= segments.length) return;
            const data = await requestPromptOptimization({
                ...commonPayload,
                resources: filterOptimizerResources(commonPayload.resources || [], segments[index]),
                prompt: segments[index],
                seconds: durations[index],
                segment_index: index,
                segment_count: segments.length,
                previous_prompts: segments.slice(0, index),
                optimizer_mode: "per_segment",
            }, signal);
            results[index] = String(data.prompt || "").trim();
            completed += 1;
            setPromptOptimizerStatus(node, "loading", { completed, total: segments.length });
        }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (results.some((part) => !part)) throw new Error("One or more context segments returned an empty result");
    return results.join("\n\n---\n\n");
}

function notifyPromptOptimizer(message, severity = "error") {
    const detail = String(message || "");
    const toast = app.extensionManager?.toast;
    if (toast?.add) {
        toast.add({ severity, summary: severity === "error" ? TEXT.optimizerFailed : TEXT.optimizerSettings, detail, life: 6000 });
        return;
    }
    globalThis.alert?.(detail);
}

function disconnectSequencePromptInputForEdit(node) {
    if (!isSequenceSegmentNode(node) || !promptInputIsConnected(node)) return false;
    const input = promptInputSlot(node);
    const index = Array.isArray(node.inputs) ? node.inputs.indexOf(input) : -1;
    if (index < 0) return false;
    const linkId = input?.link;
    try { node.disconnectInput?.(index); } catch (error) { /* compatibility */ }
    if (input && input.link === linkId) input.link = null;
    node.graph?.change?.();
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
    syncPromptExternalConnectionState(node);
    return true;
}

function syncPromptExternalConnectionState(node) {
    const connected = promptInputIsConnected(node);
    const sequenceLinked = connected && isSequenceSegmentNode(node);
    const locked = connected && !sequenceLinked;
    node.__h3PromptExternalConnected = connected;
    node.__h3PromptExternalEditable = sequenceLinked;
    const editor = node?.__h3Editor;
    const wrap = node?.__h3EditorWrap;
    if (editor) {
        editor.contentEditable = locked ? "false" : "true";
        editor.setAttribute("aria-readonly", locked ? "true" : "false");
        editor.title = locked ? TEXT.promptExternalConnected : sequenceLinked ? TEXT.promptExternalEditableHint : "";
        editor.classList.toggle("is-external", locked);
        editor.tabIndex = locked ? -1 : 0;
        if (locked) {
            closeMentionMenu(node);
            if (document.activeElement === editor) editor.blur();
        }
    }
    wrap?.classList?.toggle("is-external", locked);
    syncPromptOptimizerButton(node);
}

function clearPromptOptimizerStatusTimers(node) {
    if (!node) return;
    if (node.__h3OptimizerStatusTimer) clearInterval(node.__h3OptimizerStatusTimer);
    if (node.__h3OptimizerStatusHideTimer) clearTimeout(node.__h3OptimizerStatusHideTimer);
    node.__h3OptimizerStatusTimer = null;
    node.__h3OptimizerStatusHideTimer = null;
}

function cancelPromptOptimization(node) {
    if (!node?.__h3OptimizerPending) return;
    node.__h3OptimizerRequestId = null;
    node.__h3OptimizerAbortController?.abort?.();
    node.__h3OptimizerAbortController = null;
    node.__h3OptimizerPending = false;
    setPromptOptimizerStatus(node, "idle");
    syncPromptOptimizerButton(node);
}

function setPromptOptimizerStatus(node, state = "idle", progress = null) {
    if (!node) return;
    clearPromptOptimizerStatusTimers(node);
    node.__h3OptimizerStatus = state;
    if (state !== "loading" || progress == null) node.__h3OptimizerProgress = null;
    const status = node.__h3PromptOptimizerStatus;
    const label = node.__h3PromptOptimizerStatusText;
    if (!status || !label) return;
    const loading = state === "loading";
    status.hidden = !loading;
    status.className = `h3-prompt-editor-status${loading ? " is-loading" : ""}`;
    if (!loading) {
        label.textContent = "";
        return;
    }
    const startedAt = Number(node.__h3OptimizerStartedAt) || (globalThis.performance?.now?.() || Date.now());
    node.__h3OptimizerStartedAt = startedAt;
    if (progress && Number.isFinite(Number(progress.total))) {
        node.__h3OptimizerProgress = {
            completed: Math.max(0, Math.min(Number(progress.total), Number(progress.completed) || 0)),
            total: Math.max(1, Number(progress.total)),
        };
    }
    const update = () => {
        const elapsed = Math.max(0, Math.floor(((globalThis.performance?.now?.() || Date.now()) - startedAt) / 1000));
        const current = node.__h3OptimizerProgress;
        const progressText = current ? ` ${current.completed}/${current.total}` : "";
        label.textContent = elapsed > 1
            ? `${TEXT.optimizerRunning}${progressText} \u00b7 ${elapsed}s`
            : `${TEXT.optimizerRunning}${progressText}...`;
    };
    update();
    node.__h3OptimizerStatusTimer = setInterval(update, 1000);
}

function syncPromptOptimizerButton(node) {
    const button = node?.__h3PromptOptimizeButton;
    if (!button) return;
    const state = promptOptimizerState(node);
    const configured = promptOptimizerConfigured(state);
    const connected = promptInputIsConnected(node);
    const sequenceLinked = connected && isSequenceSegmentNode(node);
    const external = connected && !sequenceLinked;
    const pending = Boolean(node.__h3OptimizerPending);
    const locked = external || pending;
    button.title = external ? TEXT.promptExternalConnected : TEXT.optimizePrompt;
    button.setAttribute("aria-label", button.title);
    button.classList.toggle("is-configured", configured);
    button.classList.toggle("is-loading", pending);
    button.classList.toggle("is-external", external);
    button.setAttribute("aria-disabled", external ? "true" : "false");
    button.disabled = pending || external;
    const editor = node?.__h3Editor;
    const wrap = node?.__h3EditorWrap;
    if (editor) {
        editor.contentEditable = locked ? "false" : "true";
        editor.setAttribute("aria-readonly", locked ? "true" : "false");
        editor.setAttribute("aria-busy", pending ? "true" : "false");
        editor.tabIndex = locked ? -1 : 0;
        editor.title = external
            ? TEXT.promptExternalConnected
            : sequenceLinked
                ? TEXT.promptExternalEditableHint
                : pending
                    ? TEXT.optimizerRunning
                    : "";
        editor.classList.toggle("is-loading", pending);
    }
    wrap?.classList?.toggle("is-loading", pending);
    if (pending) closeMentionMenu(node);
}

function sourceAssetDescriptor(node, mediaType) {
    if (!node) return null;
    const preferred = {
        image: ["image", "filename", "file"],
        video: ["video", "file", "filename", "video_file", "videofile"],
        audio: ["audio", "file", "filename", "audio_file", "audiofile"],
    }[mediaType] || ["file", "filename"];
    const preferredSet = new Set(preferred);
    const widgets = Array.isArray(node.widgets) ? node.widgets : [];
    const ordered = [...widgets.filter((widget) => preferredSet.has(String(widget?.name || "").toLowerCase())), ...widgets];
    for (const widget of ordered) {
        const value = widget?.value;
        const filename = typeof value === "object" ? String(value?.filename || value?.name || "") : String(value || "");
        if (!filename || /^data:|^blob:|^https?:/i.test(filename)) continue;
        if (!preferredSet.has(String(widget?.name || "").toLowerCase()) && !/\.(png|jpe?g|webp|gif|bmp|mp4|webm|mov|mkv|avi|m4v|mp3|wav|flac|ogg|m4a|aac)$/i.test(filename)) continue;
        return {
            filename,
            subfolder: typeof value === "object" ? String(value?.subfolder || "") : "",
            storage: typeof value === "object" ? String(value?.type || "input") : "input",
        };
    }
    return null;
}

/** 把 <Picture 3> / <Video 1> / <Audio 2> 之类的标签规范化，便于比对。 */
function normalizeMediaTag(value) {
    const match = /^<\s*(picture|video|audio)\s+(\d+)\s*>$/i.exec(String(value || "").trim());
    return match ? `<${match[1].toLowerCase()} ${Number(match[2])}>` : String(value || "").trim().toLowerCase();
}

/** 提示词里实际写到的素材标签集合。 */
function referencedMediaTags(text) {
    const tags = new Set();
    const pattern = /<\s*(picture|video|audio)\s+(\d+)\s*>/gi;
    let match = pattern.exec(String(text || ""));
    while (match) {
        tags.add(normalizeMediaTag(match[0]));
        match = pattern.exec(String(text || ""));
    }
    return tags;
}

/**
 * AICG3D资源库里挂着多少素材，就只把提示词真正引用到的那些交给优化器。
 * 例如 7 张图里只写了 <Picture 1> 与 <Picture 4>，其余图片不参与请求，
 * 模型就不会把它们统统写进 subject_definitions / retention_analysis。
 * 提示词完全没有引用时保持原行为（全部下发）。
 */
function filterOptimizerResources(resources, prompt) {
    const referenced = referencedMediaTags(prompt);
    if (!referenced.size) return resources;
    const kept = resources.filter((item) => referenced.has(normalizeMediaTag(item?.tag)));
    return kept.length ? kept : resources;
}

function promptOptimizerResources(node) {
    const native = getNativeMediaBridgeLink(node);
    const loader = native ? app.graph?.getNodeById?.(Number(native.source_id)) : null;
    if (loader && isMediaLoader(loader)) {
        return mediaLoaderMentionOptions(loader, node).map((option) => ({
            type: option.type,
            tag: option.tag,
            name: option.filename,
            asset: { filename: option.filename, subfolder: "", storage: "input" },
        }));
    }
    const counts = { image: 0, video: 0, audio: 0 };
    return normalizeLinks(node).map((link) => {
        const type = String(link.media_type || "image").toLowerCase();
        counts[type] = (counts[type] || 0) + 1;
        const ordinal = counts[type];
        const source = app.graph?.getNodeById?.(Number(link.source_id));
        return {
            type,
            tag: promptMentionTag(type, ordinal),
            name: sourceFilename(source, type) || sourceLabel(source),
            asset: sourceAssetDescriptor(source, type),
        };
    });
}

function clearAutomaticPromptMarker(node) {
    if (!node?.properties || !Object.prototype.hasOwnProperty.call(node.properties, PROMPT_AUTO_MARKER_PROP)) return false;
    delete node.properties[PROMPT_AUTO_MARKER_PROP];
    return true;
}

function holdSequenceSegmentSize(node, size) {
    if (!isSequenceSegmentNode(node) || !Array.isArray(size) || size.length < 2 || !Array.isArray(node.size)) return;
    const target = [Number(size[0]), Number(size[1])];
    if (!target.every(Number.isFinite)) return;
    const restore = () => {
        if (!node.graph || !Array.isArray(node.size)) return;
        const changed = Math.abs((Number(node.size[0]) || 0) - target[0]) > 0.5
            || Math.abs((Number(node.size[1]) || 0) - target[1]) > 0.5;
        if (changed) setNodeSizeExact(node, target);
        node.__h3EditorStableSize = [...target];
    };
    restore();
    if (typeof queueMicrotask === "function") queueMicrotask(restore);
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => requestAnimationFrame(restore));
    for (const delay of [0, 60, 180]) setTimeout(restore, delay);
}

function setPromptFromOptimizedText(node, value, { preserveAutoMarker = false, notifyGraphChange = true, preserveNodeSize = false } = {}) {
    const pinnedSize = isSequenceSegmentNode(node) && Array.isArray(node.size) ? [...node.size] : null;
    const text = String(value || "").replace(/^```(?:text)?\s*/i, "").replace(/\s*```$/, "").trim();
    const doc = { version: 1, text, parts: promptPartsFromText(node, text) };
    const widget = getWidget(node, "prompt");
    node.properties ||= {};
    if (!preserveAutoMarker) clearAutomaticPromptMarker(node);
    node.properties[PROMPT_DOC_PROP] = doc;
    if (widget) {
        widget.value = doc.text;
        if (widget._state) widget._state.value = doc.text;
    }
    node.__h3RawPromptNeedsSync = false;
    renderEditorFromNode(node, true);
    syncPromptFromEditor(node, false);
    pushPromptHistory(node);
    holdSequenceSegmentSize(node, pinnedSize);
    if (preserveNodeSize) applyPromptEditorWidgetHeight(node);
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    if (notifyGraphChange) app.graph?.change?.();
}

function promptOptimizerUiValue(message, name) {
    const output = message?.output && typeof message.output === "object" ? message.output : message;
    const value = output?.[name];
    return Array.isArray(value) ? value[0] : value;
}

function applyRuntimePromptOptimization(node, message) {
    if (!node || promptInputIsConnected(node)) return;
    const prompt = String(promptOptimizerUiValue(message, "auto_optimized_prompt") || "").trim();
    const markerValue = promptOptimizerUiValue(message, "auto_optimization_marker");
    if (!prompt || markerValue == null) return;

    let marker;
    try {
        marker = typeof markerValue === "string" ? JSON.parse(markerValue) : markerValue;
    } catch {
        return;
    }
    if (!marker || typeof marker !== "object") return;

    const currentPrompt = promptTextForOptimizer(node);
    const currentMarker = node.properties?.[PROMPT_AUTO_MARKER_PROP];
    if (currentPrompt === prompt && JSON.stringify(currentMarker || {}) === JSON.stringify(marker)) return;

    if (node.__h3Editor) syncPromptFromEditor(node, false);
    pushPromptHistory(node);
    setPromptFromOptimizedText(node, prompt, { preserveAutoMarker: true, notifyGraphChange: false });
    node.properties ||= {};
    node.properties[PROMPT_AUTO_MARKER_PROP] = marker;
    node.__h3OptimizerSourcePrompt = null;
    node.__h3OptimizerLastResult = null;
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
}

async function optimizePromptFromEditor(node) {
    if (!node || node.__h3OptimizerPending || (promptInputIsConnected(node) && !isSequenceSegmentNode(node))) return;
    disconnectSequencePromptInputForEdit(node);
    syncPromptFromEditor(node, false);
    pushPromptHistory(node);
    try {
        await loadPromptOptimizerSettings();
    } catch (error) {
        notifyPromptOptimizer(error?.message || TEXT.settingsLoadFailed);
        return;
    }
    const state = promptOptimizerState(node);
    if (!promptOptimizerConfigured(state)) {
        notifyPromptOptimizer(
            String(state?.mode || PROMPT_OPTIMIZER_ENGINE_API) === PROMPT_OPTIMIZER_ENGINE_LOCAL
                ? TEXT.optimizerMissingLocal
                : TEXT.optimizerMissing
        );
        // 还没配好就别让人干瞪眼：顺手把设置面板打开，模型 / API 就在里面填。
        openPromptOptimizerSettings(node);
        return;
    }
    const currentPrompt = promptTextForOptimizer(node);
    const sourcePrompt = node.__h3OptimizerLastResult === currentPrompt && node.__h3OptimizerSourcePrompt != null
        ? node.__h3OptimizerSourcePrompt
        : currentPrompt;
    if (!sourcePrompt.trim()) return;
    const resources = filterOptimizerResources(promptOptimizerResources(node), sourcePrompt);
    const mediaCounts = { image: 0, video: 0, audio: 0 };
    resources.forEach((item) => { mediaCounts[item.type] = (mediaCounts[item.type] || 0) + 1; });
    const requestMode = canonicalOption("mode", getWidgetValue(node, "mode", MODE_IMAGE));
    const segmentMode = requestMode === MODE_SEGMENTS;
    const requestId = Symbol("h3-prompt-optimizer");
    const abortController = new AbortController();
    node.__h3OptimizerRequestId = requestId;
    node.__h3OptimizerAbortController = abortController;
    node.__h3OptimizerPending = true;
    node.__h3OptimizerStartedAt = globalThis.performance?.now?.() || Date.now();
    setPromptOptimizerStatus(node, "loading");
    syncPromptOptimizerButton(node);
    try {
        const optimizerMode = segmentMode
            ? canonicalOption("context_prompt_optimizer_mode", getWidgetValue(node, "context_prompt_optimizer_mode", "whole_sequence"))
            : "whole_sequence";
        const commonPayload = {
            prompt: sourcePrompt,
            scene_guide: state.scene_guide,
            prompt_optimizer_language: state.language,
            mode: requestMode,
            audio_mode: segmentMode
                ? canonicalOption("audio_mode", getWidgetValue(node, "audio_mode", CONTEXT_AUDIO_GENERATED))
                : "",
            seconds: segmentMode
                ? Number(getWidgetValue(node, "seconds", 5)) || 5
                : Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Number(getWidgetValue(node, "seconds", 5)) || 5)),
            segment_seconds: segmentMode ? String(getWidgetValue(node, "segment_seconds", "") || "") : "",
            media_counts: mediaCounts,
            resources,
            optimizer_mode: optimizerMode,
        };
        let optimizedPrompt = "";
        const sourceSegments = segmentMode ? splitContextPromptSegments(sourcePrompt) : [];
        if (segmentMode && optimizerMode === "per_segment" && sourceSegments.length >= 2) {
            optimizedPrompt = await optimizeContextSegmentsIndividually({
                node,
                sourcePrompt,
                commonPayload,
                concurrency: getWidgetValue(node, "context_prompt_optimizer_concurrency", 3),
                signal: abortController.signal,
                requestId,
            });
        } else {
            const data = await requestPromptOptimization(commonPayload, abortController.signal);
            optimizedPrompt = String(data.prompt || "");
        }
        if (node.__h3OptimizerRequestId !== requestId) return;
        node.__h3OptimizerSourcePrompt = sourcePrompt;
        node.__h3OptimizerLastResult = optimizedPrompt;
        setPromptFromOptimizedText(node, node.__h3OptimizerLastResult);
        setPromptOptimizerStatus(node, "success");
        playOptimizerDoneSound();
    } catch (error) {
        if (abortController.signal.aborted || node.__h3OptimizerRequestId !== requestId || error?.name === "AbortError") return;
        setPromptOptimizerStatus(node, "error");
        notifyPromptOptimizer(error?.message || error);
    } finally {
        if (node.__h3OptimizerRequestId === requestId) {
            node.__h3OptimizerRequestId = null;
            node.__h3OptimizerAbortController = null;
            node.__h3OptimizerPending = false;
            syncPromptOptimizerButton(node);
        }
    }
}

function syncEditorMode(node) {
    syncModeWidgets(node, { adjustHeight: false });
    const widget = getWidget(node, "prompt");
    const editor = node.__h3Editor;
    const wrap = node.__h3EditorWrap;
    const domWidget = node.__h3DomWidget;
    if (!widget || !editor || !wrap || !domWidget) return;
    syncPromptExternalConnectionState(node);
    const mediaMentions = canUseMediaMentions(node);
    const raw = isRawPromptMode(node);
    hideOriginalPromptWidget(widget);
    setWidgetOption(domWidget, "canvasOnly", false);
    showDomEditorWidget(domWidget);
    editor.style.display = "block";
    // 外层容器必须是 flex 列：提示词框靠 flex:1 撑满，工具栏固定在底部一行。
    // 之前写成 block，编辑器只按内容占高，所以拉大节点时提示词框不会跟着变高。
    wrap.style.display = "flex";
    editor.dataset.placeholder = raw ? TEXT.rawPromptPlaceholder : mediaMentions ? TEXT.referencePromptPlaceholder : TEXT.promptPlaceholder;
    editor.classList.toggle("is-raw", raw);
    wrap.classList.toggle("is-raw", raw);
    syncPromptViewButton(node);
    applyNativeEditorTheme(wrap);
    if (!mediaMentions || raw) closeMentionMenu(node);
    bindPromptSlotToEditorWidget(node);
}

function handleMentionMenuKeydown(node, event) {
    const state = node?.__h3MentionMenu;
    if (!state) return false;
    if (event.key === "Escape") {
        closeMentionMenu(node);
        return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (state.options.length) {
            const delta = event.key === "ArrowDown" ? 1 : -1;
            state.activeIndex = (state.activeIndex + delta + state.options.length) % state.options.length;
            renderMentionMenu(node);
            state.element.querySelector(".is-active")?.scrollIntoView?.({ block: "nearest" });
        }
        return true;
    }
    if (event.key === "Enter" || event.key === "Tab") {
        const option = state.options[state.activeIndex];
        if (option) chooseMention(node, option);
        return Boolean(option);
    }
    return false;
}

function stripCaretSentinels(value) {
    return String(value ?? "").replaceAll(CARET_SENTINEL, "");
}

function makeCaretSentinel() {
    return document.createTextNode(CARET_SENTINEL);
}

function isCaretSentinelText(node) {
    return node?.nodeType === Node.TEXT_NODE && String(node.textContent || "").includes(CARET_SENTINEL);
}

function isOnlyCaretSentinelText(node) {
    return node?.nodeType === Node.TEXT_NODE && stripCaretSentinels(node.textContent) === "";
}

function isIgnorableTextNode(node) {
    return node?.nodeType === Node.TEXT_NODE && stripCaretSentinels(node.textContent).trim() === "";
}

function isMentionChip(node) {
    return node?.nodeType === Node.ELEMENT_NODE && node.classList?.contains("h3-mention-chip");
}

function deepestLeaf(node, direction) {
    let current = node;
    if (isMentionChip(current) || isDialogueBlock(current)) return current;
    while (current?.childNodes?.length) {
        if (isMentionChip(current) || isDialogueBlock(current) || current.contentEditable === "false") return current;
        current = direction === "backward"
            ? current.childNodes[current.childNodes.length - 1]
            : current.childNodes[0];
    }
    return current;
}

function adjacentLeaf(node, root, direction) {
    if (!node || node === root) return null;
    let current = node;
    while (current && current !== root) {
        const sibling = direction === "backward" ? current.previousSibling : current.nextSibling;
        if (sibling) return deepestLeaf(sibling, direction);
        current = current.parentNode;
    }
    return null;
}

function getAdjacentLeafFromCaret(range, root, direction) {
    const container = range.startContainer;
    const offset = range.startOffset;
    if (container.nodeType === Node.TEXT_NODE) {
        if (direction === "backward" && offset > 0) return null;
        if (direction === "forward" && offset < container.textContent.length) return null;
        return adjacentLeaf(container, root, direction);
    }
    if (container.nodeType === Node.ELEMENT_NODE) {
        if (direction === "backward") {
            if (offset > 0) return deepestLeaf(container.childNodes[offset - 1], "backward");
            return adjacentLeaf(container, root, "backward");
        }
        if (offset < container.childNodes.length) return deepestLeaf(container.childNodes[offset], "forward");
        return adjacentLeaf(container, root, "forward");
    }
    return null;
}

function findChipAcrossWhitespace(start, root, direction) {
    let current = start;
    const skipped = [];
    while (current) {
        if (isMentionChip(current)) return { chip: current, skipped };
        if (isIgnorableTextNode(current)) {
            skipped.push(current);
            current = adjacentLeaf(current, root, direction);
            continue;
        }
        if (current.nodeType === Node.ELEMENT_NODE && current.tagName === "BR") return null;
        return null;
    }
    return null;
}

function findLineBreakAcrossWhitespace(start, root, direction) {
    let current = start;
    const skipped = [];
    while (current) {
        if (current.nodeType === Node.ELEMENT_NODE && current.tagName === "BR") {
            return { breakNode: current, skipped };
        }
        if (isIgnorableTextNode(current)) {
            skipped.push(current);
            current = adjacentLeaf(current, root, direction);
            continue;
        }
        return null;
    }
    return null;
}

function setCaretAtNode(node, offset = 0) {
    const selection = window.getSelection?.();
    if (!selection || !node) return;
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function getDeletionScanStart(range, editor, direction) {
    let spacer = null;
    let start = null;
    const container = range.startContainer;
    const offset = range.startOffset;
    if (container.nodeType === Node.TEXT_NODE) {
        const text = container.textContent || "";
        if (direction === "backward") {
            const before = text.slice(0, offset);
            if (before && stripCaretSentinels(before).trim() !== "") return null;
            spacer = before ? container : null;
            start = before ? adjacentLeaf(container, editor, "backward") : getAdjacentLeafFromCaret(range, editor, "backward");
        } else {
            const after = text.slice(offset);
            if (after && stripCaretSentinels(after).trim() !== "") return null;
            spacer = after ? container : null;
            start = after ? adjacentLeaf(container, editor, "forward") : getAdjacentLeafFromCaret(range, editor, "forward");
        }
    } else {
        start = getAdjacentLeafFromCaret(range, editor, direction);
    }
    return { start, spacer, container, offset };
}

function removeSpacerText(spacer, offset, direction) {
    if (spacer?.nodeType !== Node.TEXT_NODE) return;
    if (direction === "backward") spacer.deleteData(0, offset);
    else spacer.deleteData(offset, spacer.textContent.length - offset);
    if (!spacer.textContent) spacer.remove();
}

function deleteLastVisibleChar(textNode) {
    const text = String(textNode?.textContent || "");
    let cursor = 0;
    let last = null;
    for (const char of Array.from(text)) {
        const length = char.length;
        if (char !== CARET_SENTINEL) last = { index: cursor, length };
        cursor += length;
    }
    if (!last) return false;
    textNode.deleteData(last.index, last.length);
    if (!textNode.textContent) textNode.remove();
    return true;
}

function deletePreviousVisibleCharBeforeOffset(textNode, offset) {
    if (textNode?.nodeType !== Node.TEXT_NODE) return false;
    const text = String(textNode.textContent || "");
    const limit = Math.max(0, Math.min(Number(offset) || 0, text.length));
    let cursor = 0;
    let target = null;
    for (const char of Array.from(text)) {
        const length = char.length;
        const next = cursor + length;
        if (next > limit) break;
        if (char !== CARET_SENTINEL) target = { index: cursor, length };
        cursor = next;
    }
    if (!target) return false;
    textNode.deleteData(target.index, target.length);
    setCaretAtNode(textNode, target.index);
    return true;
}

function getOrInsertCaretSentinel(chip, side) {
    if (!chip?.parentNode) return null;
    const sibling = side === "before" ? chip.previousSibling : chip.nextSibling;
    if (isCaretSentinelText(sibling)) return sibling;
    const marker = makeCaretSentinel();
    chip.parentNode.insertBefore(marker, side === "before" ? chip : chip.nextSibling);
    return marker;
}

function removeMentionChip(chip, direction = "backward") {
    if (!chip?.parentNode) return null;
    const marker = makeCaretSentinel();
    chip.parentNode.insertBefore(marker, direction === "backward" ? chip : chip.nextSibling);
    chip.remove();
    return marker;
}

function findPreviousContentFromSentinel(marker, editor) {
    let current = adjacentLeaf(marker, editor, "backward");
    const skipped = [];
    while (current) {
        if (isOnlyCaretSentinelText(current)) {
            skipped.push(current);
            current = adjacentLeaf(current, editor, "backward");
            continue;
        }
        return { node: current, skipped };
    }
    return { node: null, skipped };
}

function removeEmptyCaretMarker(marker) {
    if (isOnlyCaretSentinelText(marker)) marker.remove?.();
}

function placeCaretAfterPreviousContent(marker, editor) {
    const previous = findPreviousContentFromSentinel(marker, editor);
    if (previous.node?.nodeType === Node.TEXT_NODE) {
        setCaretAtNode(previous.node, previous.node.textContent.length);
        removeEmptyCaretMarker(marker);
        return true;
    }
    if (isMentionChip(previous.node)) {
        const afterMarker = getOrInsertCaretSentinel(previous.node, "after");
        setCaretAtNode(afterMarker, afterMarker.textContent.length);
        if (afterMarker !== marker) removeEmptyCaretMarker(marker);
        return true;
    }
    setCaretAtNode(marker, marker.textContent.length);
    return false;
}

function isSentinelBeforeChip(marker, editor) {
    const next = adjacentLeaf(marker, editor, "forward");
    return Boolean(findChipAcrossWhitespace(next, editor, "forward")?.chip);
}

function backspaceBeforeChip(editor, node) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    const marker = range.startContainer;
    if (!editor.contains(marker) || !isCaretSentinelText(marker) || !isSentinelBeforeChip(marker, editor)) return false;
    if (deletePreviousVisibleCharBeforeOffset(marker, range.startOffset)) return true;
    const previous = findPreviousContentFromSentinel(marker, editor);
    if (!previous.node) {
        if (isSentinelBeforeChip(marker, editor)) setCaretAtNode(marker, marker.textContent.length);
        else if (marker.textContent === CARET_SENTINEL) marker.remove();
        closeMentionMenu(node);
        return true;
    }
    if (previous.node.nodeType === Node.TEXT_NODE) deleteLastVisibleChar(previous.node);
    else if (isMentionChip(previous.node)) previous.node.remove();
    else if (previous.node.nodeType === Node.ELEMENT_NODE && previous.node.tagName === "BR") previous.node.remove();
    else return false;
    for (const item of previous.skipped) item.remove?.();
    setCaretAtNode(marker, marker.textContent.length);
    closeMentionMenu(node);
    return true;
}

function backspaceAtLooseSentinel(editor, node) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    const marker = range.startContainer;
    if (!editor.contains(marker) || !isCaretSentinelText(marker) || isSentinelBeforeChip(marker, editor)) return false;
    if (deletePreviousVisibleCharBeforeOffset(marker, range.startOffset)) return true;
    const previous = findPreviousContentFromSentinel(marker, editor);
    if (!previous.node || (previous.node.nodeType === Node.ELEMENT_NODE && previous.node.tagName === "BR")) return false;
    if (previous.node.nodeType === Node.TEXT_NODE) deleteLastVisibleChar(previous.node);
    else if (isMentionChip(previous.node)) previous.node.remove();
    else return false;
    for (const item of previous.skipped) item.remove?.();
    setCaretAtNode(marker, marker.textContent.length);
    closeMentionMenu(node);
    return true;
}

function deleteLineBreakNearCaret(editor, node, direction) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.startContainer)) return false;
    const scan = getDeletionScanStart(range, editor, direction);
    if (!scan) return false;
    const found = findLineBreakAcrossWhitespace(scan.start, editor, direction);
    if (!found?.breakNode) return false;
    const marker = makeCaretSentinel();
    found.breakNode.parentNode?.insertBefore(marker, found.breakNode);
    found.breakNode.remove();
    for (const item of found.skipped) item.remove?.();
    removeSpacerText(scan.spacer, scan.offset, direction);
    placeCaretAfterPreviousContent(marker, editor);
    closeMentionMenu(node);
    return true;
}

function blockNativeSentinelDeletion(editor) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    const marker = range.startContainer;
    if (!editor.contains(marker) || !isCaretSentinelText(marker)) return false;
    if (stripCaretSentinels(marker.textContent || "") !== "") return false;
    const previous = adjacentLeaf(marker, editor, "backward");
    const next = adjacentLeaf(marker, editor, "forward");
    return Boolean(
        findChipAcrossWhitespace(previous, editor, "backward")?.chip
        || findChipAcrossWhitespace(next, editor, "forward")?.chip
    );
}

function deleteChipNearCaret(editor, node, direction) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    const editorNode = range.startContainer;
    if (!editor.contains(editorNode)) return false;
    const directChip = editorNode.nodeType === Node.ELEMENT_NODE
        ? editorNode.closest?.(".h3-mention-chip")
        : editorNode.parentElement?.closest?.(".h3-mention-chip");
    if (directChip && editor.contains(directChip)) {
        const marker = removeMentionChip(directChip, direction);
        setCaretAtNode(marker, marker.textContent.length);
        closeMentionMenu(node);
        return true;
    }
    const scan = getDeletionScanStart(range, editor, direction);
    if (!scan) return false;
    const found = findChipAcrossWhitespace(scan.start, editor, direction);
    if (!found?.chip) return false;
    const marker = removeMentionChip(found.chip, direction);
    for (const item of found.skipped) item.remove?.();
    removeSpacerText(scan.spacer, scan.offset, direction);
    setCaretAtNode(marker, marker.textContent.length);
    closeMentionMenu(node);
    return true;
}

function insertEditorLineBreak(editor) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount) return false;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return false;
    range.deleteContents();
    const br = document.createElement("br");
    const marker = document.createTextNode("\u200B");
    const fragment = document.createDocumentFragment();
    fragment.append(br, marker);
    range.insertNode(fragment);
    const caret = document.createRange();
    caret.setStart(marker, marker.textContent.length);
    caret.collapse(true);
    selection.removeAllRanges();
    selection.addRange(caret);
    return true;
}

function insertPlainText(editor, text) {
    if (document.execCommand?.("insertText", false, text)) return;
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
}

function pastedMentionCandidates(node) {
    if (!canUseMediaMentions(node)) return [];
    const labels = {
        image: ["\u56fe\u7247", "Image", "image", "Picture", "picture"],
        video: ["\u89c6\u9891", "Video", "video"],
        audio: ["\u97f3\u9891", "Audio", "audio"],
    };
    const candidates = [];
    const seen = new Set();
    for (const option of mentionOptions(node)) {
        const aliases = new Set();
        if (option.fullLabel) aliases.add(`@${option.fullLabel}`);
        if (option.token) aliases.add(option.token);
        for (const prefix of labels[option.type] || []) {
            aliases.add(`@${prefix}${option.ordinal}`);
            aliases.add(`@${prefix} ${option.ordinal}`);
        }
        for (const raw of aliases) {
            const value = String(raw || "");
            const key = value.toLocaleLowerCase();
            if (!value || seen.has(key)) continue;
            seen.add(key);
            candidates.push({ raw: value, option });
        }
    }
    return candidates.sort((left, right) => right.raw.length - left.raw.length);
}

function pastedOfficialMediaTagMatch(node, value, cursor) {
    if (!canUseMediaMentions(node)) return null;
    const match = String(value || "").slice(cursor).match(/^<\s*(picture|video|audio)\s*(\d+)\s*>/i);
    if (!match) return null;
    const type = match[1].toLowerCase() === "picture" ? "image" : match[1].toLowerCase();
    const ordinal = Number(match[2]);
    if (!Number.isFinite(ordinal) || ordinal <= 0) return null;
    const live = mentionOptions(node);
    const resolved = live.find((option) => option.type === type && Number(option.ordinal) === ordinal);
    const tag = type === "image" ? `<Picture ${ordinal}>` : type === "video" ? `<Video ${ordinal}>` : `<Audio ${ordinal}>`;
    const fallbackLabel = `${LABELS[type] || type}${ordinal}`;
    return {
        raw: match[0],
        option: resolved || {
            type,
            tag,
            token: `@${fallbackLabel}`,
            label: fallbackLabel,
            fullLabel: fallbackLabel,
            ordinal,
            referenceMode: referenceMentionMode(node),
            sourceId: null,
            sourceSlot: 0,
            previewUrl: "",
            unresolved: true,
            pending: true,
        },
    };
}

function appendPastedText(fragment, text) {
    let last = null;
    String(text || "").split("\n").forEach((part, index) => {
        if (index) {
            last = document.createElement("br");
            fragment.append(last);
        }
        if (part) {
            last = document.createTextNode(part);
            fragment.append(last);
        }
    });
    return last;
}

function insertTextWithMentionChips(node, editor, text) {
    const selection = window.getSelection?.();
    if (!selection || !selection.rangeCount || !editor.contains(selection.anchorNode)) return false;
    const range = selection.getRangeAt(0);
    const value = String(text || "");
    if (!value) return false;
    const candidates = pastedMentionCandidates(node);
    range.deleteContents();
    const fragment = document.createDocumentFragment();
    let plainStart = 0;
    let cursor = 0;
    while (cursor < value.length) {
        const match = pastedOfficialMediaTagMatch(node, value, cursor)
            || candidates.find((candidate) => value.slice(cursor, cursor + candidate.raw.length).toLocaleLowerCase() === candidate.raw.toLocaleLowerCase());
        if (!match) {
            cursor += 1;
            continue;
        }
        if (plainStart < cursor) appendPastedText(fragment, value.slice(plainStart, cursor));
        fragment.append(document.createTextNode(CARET_SENTINEL));
        fragment.append(makeMentionChip(match.option));
        fragment.append(document.createTextNode(CARET_SENTINEL));
        cursor += match.raw.length;
        plainStart = cursor;
    }
    if (plainStart < value.length) appendPastedText(fragment, value.slice(plainStart));
    const caretMarker = document.createTextNode(CARET_SENTINEL);
    fragment.append(caretMarker);
    range.insertNode(fragment);
    const caret = document.createRange();
    caret.setStart(caretMarker, caretMarker.textContent.length);
    caret.collapse(true);
    selection.removeAllRanges();
    selection.addRange(caret);
    return true;
}

function ensurePromptEditor(node) {
    if (isSimpleSwapContextNode(node) && selectedReplacementTarget(node) !== REPLACEMENT_MULTI) {
        disableSimpleSwapPromptEditor(node);
        return;
    }
    if (node.__h3Editor) {
        preparePromptEditorForUndo(node.__h3Editor);
        return;
    }
    if (typeof document === "undefined" || typeof node.addDOMWidget !== "function") return;
    // A workflow tab can deactivate and reactivate the same node instance.
    // `onRemoved` clears the DOM editor, but older builds left its DOM widget
    // in `node.widgets`. Adding another one on every activation makes ComfyUI
    // allocate the editor row repeatedly and the node grows on each tab switch.
    removePromptEditorWidgets(node);
    ensurePromptUndoRedoShield();
    const widget = getWidget(node, "prompt");
    if (!widget) return;
    hideOriginalPromptWidget(widget);
    const wrap = document.createElement("div");
    wrap.className = "h3-prompt-editor-wrap";
    wrap.style.minHeight = "0px";
    applyNativeEditorTheme(wrap);
    const editor = document.createElement("div");
    editor.className = "comfy-multiline-input h3-prompt-editor";
    editor.contentEditable = "true";
    preparePromptEditorForUndo(editor);
    editor.__h3PromptNode = node;
    editor.tabIndex = 0;
    editor.setAttribute("role", "textbox");
    editor.setAttribute("aria-label", "prompt");
    editor.dataset.placeholder = canUseMediaMentions(node) ? TEXT.referencePromptPlaceholder : TEXT.promptPlaceholder;
    editor.spellcheck = false;
    const editorTools = document.createElement("div");
    editorTools.className = "h3-prompt-editor-tools";
    const optimizerStatus = document.createElement("div");
    optimizerStatus.className = "h3-prompt-editor-status";
    optimizerStatus.hidden = true;
    optimizerStatus.setAttribute("role", "status");
    optimizerStatus.setAttribute("aria-live", "polite");
    const optimizerStatusSpinner = document.createElement("span");
    optimizerStatusSpinner.className = "h3-prompt-editor-status-spinner";
    const optimizerStatusText = document.createElement("span");
    optimizerStatusText.className = "h3-prompt-editor-status-text";
    const optimizerCancelButton = document.createElement("button");
    optimizerCancelButton.type = "button";
    optimizerCancelButton.className = "h3-prompt-editor-status-cancel";
    optimizerCancelButton.textContent = "\u25a0";
    optimizerCancelButton.title = TEXT.optimizerCancel;
    optimizerCancelButton.setAttribute("aria-label", TEXT.optimizerCancel);
    optimizerCancelButton.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    optimizerCancelButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        cancelPromptOptimization(node);
    });
    optimizerStatus.append(optimizerStatusSpinner, optimizerStatusText, optimizerCancelButton);
    const viewButton = document.createElement("button");
    viewButton.type = "button";
    viewButton.className = "h3-prompt-editor-tool h3-prompt-editor-view-toggle";
    viewButton.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    viewButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        togglePromptView(node);
    });
    const optimizeButton = document.createElement("button");
    optimizeButton.type = "button";
    optimizeButton.className = "h3-prompt-editor-tool h3-prompt-editor-optimize";
    optimizeButton.textContent = "\u2726";
    optimizeButton.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    optimizeButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        optimizePromptFromEditor(node);
    });
    // AICG3D：提示词编辑器里的技能库入口。素材库按钮已按需求移除，
    // 单击素材加载器缩略图插入 @ 引用的入口保持不变。
    const tools = [];
    if (canUseMediaMentions(node)) {
        const skillButton = document.createElement("button");
        skillButton.type = "button";
        skillButton.className = "h3-prompt-editor-tool aicg3d-tool aicg3d-tool-skills";
        skillButton.textContent = "\u25C6";
        skillButton.title = TEXT.aicg3dSkills;
        skillButton.setAttribute("aria-label", TEXT.aicg3dSkills);
        skillButton.addEventListener("pointerdown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        skillButton.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            globalThis.AICG3D?.openSkillPalette?.(node, skillButton);
        });
        tools.push(skillButton);
    }
    editorTools.append(...tools, optimizeButton, viewButton);
    editor.addEventListener("beforeinput", (event) => {
        disconnectSequencePromptInputForEdit(node);
        if (isRawPromptMode(node)) {
            node.__h3DialogueHashHandled = false;
            return;
        }
        if (node.__h3DialogueHashHandled) {
            node.__h3DialogueHashHandled = false;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            return;
        }
        if (event.inputType === "insertText" && event.data === "#" && insertDialogueBlockAtSelection(node, editor)) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            syncPromptFromEditor(node);
            pushPromptHistory(node);
            return;
        }
        if (event.inputType === "insertText" && event.data === "~" && insertSegmentDividerAtSelection(node, editor)) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            syncPromptFromEditor(node);
            pushPromptHistory(node);
            return;
        }
        if (canUseMediaMentions(node) && event.data === "@") setTimeout(() => syncMentionMenuToCaret(node, editor), 0);
    });
    editor.addEventListener("input", (event) => {
        disconnectSequencePromptInputForEdit(node);
        const raw = isRawPromptMode(node);
        if (raw) node.__h3RawPromptNeedsSync = true;
        syncPromptFromEditor(node);
        if (event?.isComposing || event?.inputType === "insertCompositionText" || node.__h3PromptComposing) {
            if (!raw) syncMentionMenuToCaret(node, editor);
            return;
        }
        pushPromptHistory(node);
        if (raw) {
            closeMentionMenu(node);
            return;
        }
        syncMentionMenuToCaret(node, editor);
    });
    editor.addEventListener("compositionstart", () => {
        disconnectSequencePromptInputForEdit(node);
        node.__h3PromptComposing = true;
    });
    editor.addEventListener("compositionend", () => {
        node.__h3PromptComposing = false;
        if (isRawPromptMode(node)) node.__h3RawPromptNeedsSync = true;
        syncPromptFromEditor(node);
        pushPromptHistory(node);
    });
    editor.addEventListener("focus", () => {
        activePromptNode = node;
        applyNativeEditorTheme(wrap);
        // Focusing the editor must not open the picker by itself. It should only
        // appear when the caret is actually inside a freshly typed @ query.
        if (isRawPromptMode(node)) closeMentionMenu(node);
        else syncMentionMenuToCaret(node, editor);
    });
    editor.addEventListener("pointerdown", () => {
        activePromptNode = node;
    }, true);
    // 光标每次落下 / 移动都留一份记录，点素材库时才有落点可回。
    for (const caretEvent of ["mouseup", "keyup", "input"]) {
        editor.addEventListener(
            caretEvent,
            () => rememberPromptCaret(node, currentCaretRange(editor)),
            true,
        );
    }
    editor.addEventListener("keyup", (event) => {
        if (isRawPromptMode(node) || !canUseMediaMentions(node) || ["ArrowUp", "ArrowDown", "Enter", "Escape", "Tab"].includes(event.key)) return;
        syncMentionMenuToCaret(node, editor);
        event.stopPropagation();
    });
    editor.addEventListener("keydown", (event) => {
        if (isPromptUndoRedoEvent(event)) {
            handlePromptHistoryKeydown(node, event);
        }
    }, true);
    editor.addEventListener("keydown", (event) => {
        const key = String(event.key || "").toLowerCase();
        if ((event.ctrlKey || event.metaKey) && key === "s") {
            syncPromptFromEditor(node);
            event.preventDefault();
            return;
        }
        const raw = isRawPromptMode(node);
        if (raw) closeMentionMenu(node);
        if (!raw && handleMentionMenuKeydown(node, event)) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        if (!raw && event.key === "#" && !event.ctrlKey && !event.metaKey && !event.altKey && insertDialogueBlockAtSelection(node, editor)) {
            event.preventDefault();
            event.stopPropagation();
            node.__h3DialogueHashHandled = true;
            setTimeout(() => { node.__h3DialogueHashHandled = false; }, 0);
            syncPromptFromEditor(node);
            pushPromptHistory(node);
            return;
        }
        if (!raw && event.key === "~" && !event.ctrlKey && !event.metaKey && !event.altKey && insertSegmentDividerAtSelection(node, editor)) {
            event.preventDefault();
            event.stopPropagation();
            node.__h3DialogueHashHandled = true;
            setTimeout(() => { node.__h3DialogueHashHandled = false; }, 0);
            syncPromptFromEditor(node);
            pushPromptHistory(node);
            return;
        }
        const dialogue = dialogueBlockAtSelection(editor);
        if (event.key === "Enter" && dialogue && !event.shiftKey) {
            event.preventDefault();
            event.stopPropagation();
            exitDialogueBlock(node, editor, dialogue);
            syncPromptFromEditor(node);
            pushPromptHistory(node);
            return;
        }
        if (event.key === "Enter" && dialogue && event.shiftKey && insertEditorLineBreak(editor)) {
            event.preventDefault();
            event.stopPropagation();
            syncPromptFromEditor(node);
            pushPromptHistory(node);
            return;
        }
        if (event.key === "Backspace" && (
            backspaceDialogueBoundary(editor, node)
            || deleteLineBreakNearCaret(editor, node, "backward")
            || deleteChipNearCaret(editor, node, "backward")
            || backspaceBeforeChip(editor, node)
            || backspaceAtLooseSentinel(editor, node)
            || blockNativeSentinelDeletion(editor)
        )) {
            event.preventDefault();
            syncPromptFromEditor(node);
            pushPromptHistory(node);
        } else if (event.key === "Delete" && deleteChipNearCaret(editor, node, "forward")) {
            event.preventDefault();
            syncPromptFromEditor(node);
            pushPromptHistory(node);
        } else if (event.key === "Enter" && insertEditorLineBreak(editor)) {
            event.preventDefault();
            closeMentionMenu(node);
            syncPromptFromEditor(node);
            pushPromptHistory(node);
        } else if (event.key === "Escape") {
            closeMentionMenu(node);
        }
        event.stopPropagation();
    });
    editor.addEventListener("paste", (event) => {
        disconnectSequencePromptInputForEdit(node);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        const text = event.clipboardData?.getData("text/plain") || "";
        if (isRawPromptMode(node)) {
            insertPlainText(editor, text);
            node.__h3RawPromptNeedsSync = true;
            syncPromptFromEditor(node);
            pushPromptHistory(node);
            return;
        }
        insertTextWithMentionChips(node, editor, text);
        syncPromptFromEditor(node);
        pushPromptHistory(node);
        syncMentionMenuToCaret(node, editor);
    });
    editor.addEventListener("blur", () => {
        syncPromptFromEditor(node);
        setTimeout(() => {
            if (!node.__h3MentionMenu?.element?.matches?.(":hover")) closeMentionMenu(node);
        }, 160);
    });
    wrap.addEventListener("pointerdown", (event) => {
        event.stopPropagation();
        if (!event.target?.closest?.(".h3-mention-chip")) closeMentionMenu(node);
    });
    const wheelHandler = (event) => {
        const editorFocused = document.activeElement === editor;
        const horizontal = Math.abs(event.deltaX || 0) > Math.abs(event.deltaY || 0);
        const maxScrollTop = Math.max(0, editor.scrollHeight - editor.clientHeight);
        const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 16;
        const deltaY = event.deltaMode === 1
            ? event.deltaY * lineHeight
            : event.deltaMode === 2
                ? event.deltaY * editor.clientHeight
                : event.deltaY;
        if (!editorFocused) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            app.canvas?.processMouseWheel?.(event);
            return;
        }
        if (!event.ctrlKey && !horizontal && maxScrollTop > 0 && deltaY) {
            const next = Math.max(0, Math.min(maxScrollTop, editor.scrollTop + deltaY));
            if (next !== editor.scrollTop) {
                editor.scrollTop = next;
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
                return;
            }
        }
        if (!event.ctrlKey && !horizontal && maxScrollTop > 0) {
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        app.canvas?.processMouseWheel?.(event);
    };
    editor.addEventListener("wheel", wheelHandler, { passive: false, capture: true });
    wrap.addEventListener("wheel", wheelHandler, { passive: false });
    // 工具栏不再浮在提示词框里，而是单独占下面一行：提示词框整块留给文字，
    // 优化状态和按钮各归各位，不用再给悬浮条留底部内边距。
    const editorFooter = document.createElement("div");
    editorFooter.className = "h3-prompt-editor-footer";
    editorFooter.append(optimizerStatus, editorTools);
    wrap.append(editor, editorFooter);
    node.__h3Editor = editor;
    node.__h3EditorWrap = wrap;
    node.__h3PromptEditorTools = editorTools;
    node.__h3PromptViewButton = viewButton;
    node.__h3PromptOptimizeButton = optimizeButton;
    node.__h3PromptOptimizerStatus = optimizerStatus;
    node.__h3PromptOptimizerStatusText = optimizerStatusText;
    syncPromptExternalConnectionState(node);
    renderEditorFromNode(node);
    syncPromptOptimizerButton(node);
    resetPromptHistory(node);
    const domWidget = node.addDOMWidget("h3_prompt_mentions", "h3_prompt_mentions", wrap, {
        getValue: () => String(getWidget(node, "prompt")?.value || ""),
        setValue: (value) => {
            const promptWidget = getWidget(node, "prompt");
            if (promptWidget) promptWidget.value = String(value || "");
            renderEditorFromNode(node);
        },
        margin: 10,
        serialize: false,
        getMinHeight: () => PROMPT_EDITOR_MIN_HEIGHT,
        afterResize: () => {
            applyNativeEditorTheme(wrap);
            applyPromptEditorWidgetHeight(node);
            node._widgetSlotsDirty = true;
            node.setDirtyCanvas?.(true, true);
        },
        onDraw: () => {
            applyNativeEditorTheme(wrap);
            // Nodes 2.0 下前端会按默认高度重算这一行，这里持续只补不回缩。
            applyPromptEditorWidgetHeight(node);
        },
    });
    if (!domWidget) {
        restoreOriginalPromptWidget(widget);
        wrap.remove();
        node.__h3Editor = null;
        node.__h3EditorWrap = null;
        node.__h3PromptEditorTools = null;
        node.__h3PromptViewButton = null;
        node.__h3PromptOptimizeButton = null;
        return;
    }
    node.__h3DomWidget = domWidget;
    domWidget.serialize = false;
    setWidgetOption(domWidget, "serialize", false);
    setWidgetOption(domWidget, "canvasOnly", false);
    domWidget.__h3EditorType = domWidget.type;
    // 高度一律走 computedHeight / computeLayoutSize；留着 computeSize 的话
    // 经典布局会按一行高（computeSize()[1] + 4）来分配。
    domWidget.__h3EditorComputeSize = null;
    try {
        delete domWidget.computeSize;
    } catch {
        domWidget.computeSize = undefined;
    }
    const domIndex = node.widgets?.indexOf(domWidget) ?? -1;
    const promptIndex = node.widgets?.indexOf(widget) ?? -1;
    if (domIndex >= 0 && promptIndex >= 0 && domIndex !== promptIndex + 1) {
        node.widgets.splice(domIndex, 1);
        const nextPromptIndex = node.widgets.indexOf(widget);
        node.widgets.splice(nextPromptIndex + 1, 0, domWidget);
    }
    bindPromptSlotToEditorWidget(node);
    syncEditorMode(node);
    keepPromptEditorWidgetHeight(node);
    repairNodeLayout(node);
}

function installPromptEditorSoon(node) {
    if (isSimpleSwapContextNode(node) && selectedReplacementTarget(node) !== REPLACEMENT_MULTI) {
        disableSimpleSwapPromptEditor(node);
        return;
    }
    if (!node || node.__h3PromptInstallPending || node.__h3PromptInstallRetry || node.__h3Editor) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (now < (Number(node.__h3PromptInstallNextAt) || 0)) return;
    node.__h3PromptInstallPending = true;
    const run = () => {
        node.__h3PromptInstallPending = false;
        ensurePromptEditor(node);
        if (node.__h3Editor) {
            if (restorePromptEditorStableSize(node)) repairNodeLayout(node);
            node.__h3PromptInstallAttempts = 0;
            node.__h3PromptInstallNextAt = 0;
            return;
        }
        const attempts = Math.min(8, (Number(node.__h3PromptInstallAttempts) || 0) + 1);
        const delay = Math.min(2000, 120 * (2 ** Math.min(attempts - 1, 4)));
        node.__h3PromptInstallAttempts = attempts;
        node.__h3PromptInstallNextAt = (typeof performance !== "undefined" ? performance.now() : Date.now()) + delay;
        node.__h3PromptInstallRetry = setTimeout(() => {
            node.__h3PromptInstallRetry = null;
            installPromptEditorSoon(node);
        }, delay);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
}

function removePromptEditorWidgets(node) {
    if (!Array.isArray(node?.widgets)) return false;
    const stale = node.widgets.filter((widget) =>
        widget === node.__h3DomWidget || String(widget?.name || "") === "h3_prompt_mentions"
    );
    if (!stale.length) return false;
    for (const widget of stale) {
        try { widget.element?.remove?.(); } catch { /* Already detached. */ }
    }
    unbindPromptSlotFromEditorWidget(node);
    const next = node.widgets.filter((widget) => !stale.includes(widget));
    node.widgets = next;
    if (Array.isArray(node._widgets)) node._widgets = next;
    node.__h3DomWidget = null;
    node._widgetSlotsDirty = true;
    refreshVueNodeWidgets(node);
    return true;
}

/* 提示词编辑器的高度：
   Nodes 2.0（Vue 节点）渲染 DOM 控件时直接读 domWidget.computedHeight，读不到就退回
   50px（再扣掉上下 margin，看上去只有一行高），所以 options.getMinHeight 在那里不起作用。
   这里把高度显式写进 computedHeight，经典画布布局则交给 computeLayoutSize。 */
function applyPromptEditorWidgetHeight(node, widget = node?.__h3DomWidget) {
    if (!node || !widget) return false;
    let changed = false;
    if (!(Number(widget.computedHeight) >= PROMPT_EDITOR_MIN_HEIGHT)) {
        widget.computedHeight = PROMPT_EDITOR_MIN_HEIGHT;
        changed = true;
    }
    widget.options ||= {};
    if (typeof widget.options.getMinHeight !== "function") {
        widget.options.getMinHeight = () => PROMPT_EDITOR_MIN_HEIGHT;
        changed = true;
    }
    if (widget.__h3EditorLayoutHeight !== PROMPT_EDITOR_MIN_HEIGHT) {
        widget.__h3EditorLayoutHeight = PROMPT_EDITOR_MIN_HEIGHT;
        widget.computeLayoutSize = () => ({ minHeight: PROMPT_EDITOR_MIN_HEIGHT, maxHeight: undefined, minWidth: 0 });
        changed = true;
    }
    if (changed) node.setDirtyCanvas?.(true, true);
    return changed;
}

/* 编辑器变高后，节点自身也要留够位置，否则下面几行会被挤出节点边框。 */
function growNodeForPromptEditor(node) {
    if (isSequenceSegmentNode(node)) return false;
    const domWidget = node?.__h3DomWidget;
    if (!domWidget || !Array.isArray(node?.size) || typeof node?.computeSize !== "function") return false;
    let measured = null;
    const wasHidden = domWidget.hidden;
    const wasType = domWidget.type;
    try {
        domWidget.hidden = true;
        domWidget.type = "hidden";
        measured = node.computeSize();
    } catch {
        measured = null;
    } finally {
        domWidget.hidden = wasHidden;
        domWidget.type = wasType;
    }
    const fixedHeight = Number(measured?.[1]);
    if (!Number.isFinite(fixedHeight)) return false;
    const needed = Math.ceil(fixedHeight + PROMPT_EDITOR_MIN_HEIGHT + 4);
    const currentHeight = Number(node.size[1]) || 0;
    if (currentHeight + 1 >= needed) return false;
    return setNodeSizeExact(node, [Number(node.size[0]) || 320, needed]);
}

/* 装载后有几次前端布局会把高度重置回默认值，这里补一段时间，只补不回缩。 */
function keepPromptEditorWidgetHeight(node) {
    const widget = node?.__h3DomWidget;
    if (!widget) return;
    applyPromptEditorWidgetHeight(node, widget);
    growNodeForPromptEditor(node);
    if (node.__h3PromptHeightTimer) clearTimeout(node.__h3PromptHeightTimer);
    let ticks = 8;
    const tick = () => {
        node.__h3PromptHeightTimer = null;
        if (!node.__h3DomWidget || node.__h3DomWidget !== widget) return;
        applyPromptEditorWidgetHeight(node, widget);
        growNodeForPromptEditor(node);
        if (ticks-- > 0) node.__h3PromptHeightTimer = setTimeout(tick, 250);
    };
    node.__h3PromptHeightTimer = setTimeout(tick, 250);
}

/* 只校正编辑器高度并补足节点最小高度，不调用 computeSize 回写整个节点尺寸。
   批量填词、素材刷新都会走这里，用户手动放大过的节点不会再被缩回去。 */
function refreshPromptNodeLayout(node) {
    if (!node?.__h3Editor) return false;
    if (Array.isArray(node.size)) node.__h3EditorStableSize = [...node.size];
    const widgetChanged = applyPromptEditorWidgetHeight(node);
    const grew = growNodeForPromptEditor(node);
    if (widgetChanged || grew) refreshVueNodeWidgets(node);
    return true;
}

function updatePromptEditor(node) {
    if (!node.__h3Editor) {
        installPromptEditorSoon(node);
        return;
    }
    const editor = node.__h3Editor;
    if (!editor) return;
    preparePromptEditorForUndo(editor);
    syncEditorMode(node);
}

function isTransportInputName(name) {
    const value = String(name || "");
    return /^media_[0-9]+$/i.test(value)
        || /^media_type_[0-9]+$/i.test(value)
        || value === "prompt_optimizer_resources"
        || value === "prompt_optimizer_marker"
        || value === "prompt_optimizer_prompt_connected";
}

function removeInputSlot(node, index) {
    const input = node?.inputs?.[index];
    if (!input) return false;
    if (input.link != null) {
        try {
            node.disconnectInput?.(index);
        } catch {
            // Ignore and fall through to hard removal.
        }
        if (input.link != null) {
            try {
                node.graph?.removeLink?.(input.link);
            } catch {
                // Ignore - the slot is going away either way.
            }
            input.link = null;
        }
    }
    if (typeof node.removeInput === "function") node.removeInput(index);
    else node.inputs.splice(index, 1);
    return true;
}

function pruneTransportInputs(nodeData) {
    const sections = [nodeData?.input?.required, nodeData?.input?.optional];
    let changed = false;
    for (const section of sections) {
        if (!section || typeof section !== "object") continue;
        for (const name of Object.keys(section)) {
            if (!isTransportInputName(name)) continue;
            delete section[name];
            changed = true;
        }
    }
    for (const section of [nodeData?.input_order?.required, nodeData?.input_order?.optional]) {
        if (!Array.isArray(section)) continue;
        const filtered = section.filter((name) => !isTransportInputName(name));
        if (filtered.length !== section.length) {
            section.splice(0, section.length, ...filtered);
            changed = true;
        }
    }
    if (Array.isArray(nodeData?.inputs)) {
        const nextInputs = nodeData.inputs.filter((input) => !isTransportInputName(input?.name));
        if (nextInputs.length !== nodeData.inputs.length) {
            nodeData.inputs = nextInputs;
            changed = true;
        }
    }
    return changed;
}

function pruneTransportInputsFromNode(node, { requestLayout = true, force = false } = {}) {
    if (!node || (!force && !isTarget(node))) return false;
    let changed = false;
    if (Array.isArray(node.inputs)) {
        for (let index = node.inputs.length - 1; index >= 0; index -= 1) {
            const input = node.inputs[index];
            const name = String(input?.name || "");
            if (!isTransportInputName(name)) continue;
            if (/^media_\d+$/i.test(name) && input.link != null) {
                convertNativeMediaConnection(node, index);
            }
            removeInputSlot(node, index);
            changed = true;
        }
    }
    if (Array.isArray(node.widgets)) {
        const stale = node.widgets.filter((widget) => /^media_type_\d+$/i.test(String(widget?.name || "")));
        if (stale.length) {
            for (const widget of stale) {
                try { widget.element?.remove?.(); } catch { /* Already detached. */ }
            }
            node.widgets = node.widgets.filter((widget) => !stale.includes(widget));
            if (Array.isArray(node._widgets)) {
                node._widgets = node._widgets.filter((widget) => !stale.includes(widget));
            }
            refreshVueNodeWidgets(node);
            changed = true;
        }
    }
    reindexNativeInputLinks(node);
    if (changed) {
        node._widgetSlotsDirty = true;
        app.graph?.change?.();
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
        if (requestLayout) repairNodeLayout(node);
    }
    return changed;
}

function setConfiguredWidgetValue(node, name, value) {
    const widget = getWidget(node, name);
    if (!widget || value === undefined) return;
    widget.value = value;
    if (widget._state) widget._state.value = value;
}

function bindPromptOptimizerWidgetCallbacks(node) {
    const names = [
        "prompt_optimizer_settings",
        "prompt_optimizer_scene_guide",
        "context_prompt_optimizer_mode",
        "context_prompt_optimizer_concurrency",
    ];
    for (const name of names) {
        const widget = getWidget(node, name);
        if (!widget || widget.__h3PromptOptimizerCallbackBound) continue;
        widget.__h3PromptOptimizerCallbackBound = true;
        const original = widget.callback;
        widget.callback = (value) => {
            if (name === "prompt_optimizer_settings") {
                if (widget.type === "button") {
                    openPromptOptimizerSettings(node);
                    return;
                }
                // 开关即入口：打开时保持选中作为反馈，关闭时收起设置面板。
                const wantsOpen = asBoolean(value, false);
                if (!wantsOpen && promptOptimizerSettingsJustOpened()) {
                    // 组件重绘可能回传旧值，忽略这次关闭，避免面板刚打开就被收起。
                    setPromptOptimizerSettingsToggle(node, true);
                    return;
                }
                setPromptOptimizerSettingsToggle(node, wantsOpen);
                if (wantsOpen) openPromptOptimizerSettings(node);
                else promptOptimizerSettingsModal?.close?.();
                node.setDirtyCanvas?.(true, true);
                return;
            }
            original?.call(widget, value);
            if (name === "prompt_optimizer_scene_guide") widget.value = ZH_BROWSER
                ? (PROMPT_GUIDES.find((item) => item.value === canonicalPromptGuide(value))?.zh || value)
                : (PROMPT_GUIDES.find((item) => item.value === canonicalPromptGuide(value))?.en || value);
            if (name === "context_prompt_optimizer_mode") {
                widget.value = OPTION_DEFS.context_prompt_optimizer_mode[
                    canonicalOption(name, value)
                ] || widget.value;
                syncModeWidgets(node);
                repairNodeLayout(node);
            }
            syncPromptOptimizerButton(node);
            node.setDirtyCanvas?.(true, true);
            app.graph?.change?.();
        };
    }
}

/* === h3-widget-values-reconcile:start === */
/* 存档值按「控件名」纠偏。
   ComfyUI 前端保存时用 widget 的原始下标写 widgets_values（中间夹着 serialize:false 的
   DOM 控件就留下空洞），还原时却只按顺序数可序列化控件 —— 两套算法不一致；再加上控件
   列表本身增删 / 换序（比如二采拆成一采 + 二采），旧存档就会整体串位：采样器拿到上一个
   节点的种子、调度器拿到 control_after_generate 的 "fixed"，节点直接变红。
   这里用存档自带的 widgets_values_named 校验位置数据，对不上就改按控件名还原，并把
   位置数组重排成没有空洞的版本，让后面的迁移逻辑继续按位置读数时也不会再串位。 */
function h3SerializableWidgets(node) {
    const widgets = [];
    for (const widget of node?.widgets || []) {
        if (!widget || widget.serialize === false) continue;
        widgets.push(widget);
    }
    return widgets;
}

function h3WidgetValuesMatch(left, right) {
    if (left === right) return true;
    // 空洞（null）必须当成不一致，它正是错位的源头。
    if (left === null || left === undefined || right === null || right === undefined) return false;
    if (typeof left === "object" || typeof right === "object") {
        try {
            return JSON.stringify(left) === JSON.stringify(right);
        } catch {
            return false;
        }
    }
    return String(left) === String(right);
}

function h3ApplyWidgetValue(widget, value) {
    widget.value = value;
    if (widget._state) widget._state.value = value;
}

function reconcileWidgetValuesByName(node, info) {
    if (!node || !info || typeof info !== "object") return false;
    const named = info.widgets_values_named;
    if (!named || typeof named !== "object" || Array.isArray(named)) return false;
    const widgets = h3SerializableWidgets(node);
    if (!widgets.length) return false;
    const stored = Array.isArray(info.widgets_values) ? info.widgets_values : [];

    // Advanced renderer 1.1.x stored the tail as [sample_preview, refiner_lora].
    // Repair that tail before the generic name comparison below, otherwise the
    // old LoRA filename is compared with the new Boolean toggle at the same index
    // and the dense rebuild writes the filename into show_advanced_inputs.
    const nodeClassName = String(node.type || node.comfyClass || "");
    const hasAdvancedToggle = Object.prototype.hasOwnProperty.call(named, "show_advanced_inputs");
    const isPreviewValue = (value) => typeof value === "boolean"
        || ["开", "关", "true", "false"].includes(String(value ?? "").trim().toLowerCase());
    if (nodeClassName === "AICG3D_H3RenderAdvancedWithModel" && !hasAdvancedToggle && stored.length >= 2) {
        const last = stored.length - 1;
        if (isPreviewValue(stored[last - 1]) && typeof stored[last] === "string") {
            const previewValue = stored[last - 1];
            const refinerValue = stored[last];
            stored.splice(last - 1, 2, refinerValue, false, previewValue);
            info.widgets_values = stored;
            named.digital_human_refiner_lora = refinerValue;
            named.show_advanced_inputs = false;
            named.sample_preview = previewValue;
            // ComfyUI loads widget values before onConfigure. The legacy tail order
            // can therefore put the LoRA filename directly into the Boolean toggle,
            // so re-apply the migrated named values and rebuild the dense archive.
            const dense = widgets.map((widget) => {
                const name = String(widget.name ?? "");
                const value = Object.prototype.hasOwnProperty.call(named, name)
                    ? named[name]
                    : widget.value;
                h3ApplyWidgetValue(widget, value);
                return value ?? null;
            });
            info.widgets_values = dense;
            info.__h3WidgetValuesReconciled = true;
            node._widgetSlotsDirty = true;
            return true;
        }
    }

    // 先按前端 configure() 的规则回放一次：位置数据跟控件名数据对得上就什么都不做。
    let compared = 0;
    let drifted = false;
    for (let index = 0; index < widgets.length && !drifted; index += 1) {
        const name = String(widgets[index].name ?? "");
        if (!name || !Object.prototype.hasOwnProperty.call(named, name)) continue;
        compared += 1;
        if (!h3WidgetValuesMatch(index < stored.length ? stored[index] : undefined, named[name])) {
            drifted = true;
        }
    }
    if (!drifted || !compared) return false;

    const dense = [];
    let repaired = 0;
    for (let index = 0; index < widgets.length; index += 1) {
        const widget = widgets[index];
        const name = String(widget.name ?? "");
        if (!name || !Object.prototype.hasOwnProperty.call(named, name)) {
            // 存档里没有这个名字：控件是后加的，用它自己的默认值，别再被错位值污染一次。
            dense.push(widget.value ?? null);
            continue;
        }
        // 命名值是空（""/null）而位置值非空时保留位置值：这种不一致多半来自旧存档或
        // 外部脚本改写，把看得见的那份数据丢掉比留着更糟（比如素材加载器里的素材）。
        const namedValue = named[name];
        const archived = index < stored.length ? stored[index] : undefined;
        const emptyNamed = namedValue === "" || namedValue === null || namedValue === undefined;
        const emptyArchived = archived === "" || archived === null || archived === undefined;
        const value = emptyNamed && !emptyArchived ? widget.value : namedValue;
        h3ApplyWidgetValue(widget, value);
        dense.push(value ?? null);
        repaired += 1;
    }
    if (!repaired) return false;
    info.widgets_values = dense;
    info.__h3WidgetValuesReconciled = true;
    node._widgetSlotsDirty = true;
    return true;
}

/* 所有 AICG3D_H3* 节点共用。故意在 beforeRegisterNodeDef 的最后安装，这样它是最外层
   钩子：其它节点的迁移 / 布局逻辑跑之前，控件值已经按名字摆正了。 */
function installWidgetValueReconcileNode(nodeType, nodeData) {
    if (!nodeType?.prototype || !isOwnH3NodeData(nodeData)) return;
    if (nodeType.prototype.__h3WidgetValuesReconcileInstalled) return;
    nodeType.prototype.__h3WidgetValuesReconcileInstalled = true;
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3WidgetValues(info) {
        try {
            reconcileWidgetValuesByName(this, info);
        } catch (error) {
            console.error("[AICG3D] widget values reconcile failed", error);
        }
        return originalConfigure?.apply(this, arguments);
    };
}
/* === h3-widget-values-reconcile:end === */

function repairConfiguredWidgetValues(node, info) {
    // The advanced renderer has a named schema and dedicated migrations. Applying
    // the generic H3 loader defaults here would replace its archive with unrelated
    // base-node fields after the dedicated migration has already completed.
    if (String(node?.type || node?.comfyClass || "") === "AICG3D_H3RenderAdvancedWithModel") return;
    const raw = Array.isArray(info?.widgets_values) ? [...info.widgets_values] : [];
    if (!raw.length) return;

    const defaults = {
        mode: MODE_IMAGE,
        prompt: "",
        resolution: "480P",
        aspect_ratio: "16:9",
        width: 1344,
        height: 768,
        seconds: 5,
        advanced: false,
        fps: 24,
        keyframe_role: KEYFRAME_FIRST,
        ref_image_size: REF_IMAGE_1K,
        reference_mention_mode: "index",
        prompt_optimizer_settings: false,
        prompt_optimizer_scene_guide: "none",
    };
    const names = Object.keys(defaults);
    const contextSegments = isContextSegmentsNode(node);
    if (isSelectedVideoContextNode(node)) {
        const selectedDefaults = {
            mode: MODE_IMAGE,
            prompt: "",
            advanced: false,
            keyframe_role: KEYFRAME_FIRST,
            ref_image_size: REF_IMAGE_1K,
            reference_mention_mode: "index",
            prompt_optimizer_settings: false,
            prompt_optimizer_scene_guide: "none",
            segment_mode: SELECTED_VIDEO_SEGMENT_WHOLE,
            segment_cuts: "",
            context_length: GUIDE_CONTEXT_FRAME_GRID[0],
            continuity_mode: CONTINUITY_LATENT,
            context_prompt_optimizer_mode: "whole_sequence",
            context_prompt_optimizer_concurrency: 3,
            replacement_target: REPLACEMENT_CUSTOM,
            replacement_total_seconds: 0,
            replacement_description: "",
        };

        // Current selected-video schema is:
        // mode, prompt, segment_mode, segment_cuts, context_length,
        // continuity_mode, advanced, then the advanced controls.
        //
        // Some ComfyUI workflow snapshots contain an extra null placeholder
        // after the prompt, producing:
        // mode, prompt, null, segment_mode, segment_cuts, ...
        // The generic Easy/context migration handles this case, but the
        // selected-video node used to read raw positions directly. That made
        // every field after the placeholder shift, with segment_mode falling
        // back to whole_video and the stale mode label landing in segment_cuts.
        const values = [...raw];
        if (values.length < 14) return;

        const named = info?.widgets_values_named && typeof info.widgets_values_named === "object"
            ? info.widgets_values_named
            : {};

        const isSelectedSegmentMode = (value) => Object.prototype.hasOwnProperty.call(
            OPTION_DEFS.selected_video_segment_mode,
            canonicalOption("selected_video_segment_mode", value),
        );
        const placeholderAfterPrompt = values.length > 3
            && (values[2] == null || String(values[2]).trim() === "")
            && isSelectedSegmentMode(values[3]);
        if (placeholderAfterPrompt) values.splice(2, 1);

        const namedValue = (name) => named[name];
        const optionValue = (widgetName, optionName, positional, fallback) => {
            const normalize = (value) => canonicalOption(optionName, value);
            const positionalValue = normalize(positional);
            if (Object.prototype.hasOwnProperty.call(OPTION_DEFS[optionName], positionalValue)) {
                return positionalValue;
            }
            const namedNormalized = normalize(namedValue(widgetName));
            if (Object.prototype.hasOwnProperty.call(OPTION_DEFS[optionName], namedNormalized)) {
                return namedNormalized;
            }
            return fallback;
        };
        const stringValue = (name, positional, fallback) => {
            if (typeof positional === "string") return positional;
            return typeof namedValue(name) === "string" ? namedValue(name) : fallback;
        };
        const strictBoolean = (value) => {
            if (typeof value === "boolean") return value;
            if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
            if (typeof value !== "string") return null;
            const normalized = value.trim().toLowerCase();
            if (["1", "true", "on", "yes"].includes(normalized)) return true;
            if (["0", "false", "off", "no", ""].includes(normalized)) return false;
            return null;
        };
        const booleanValue = (name, positional, fallback) => {
            const parsed = strictBoolean(positional);
            if (parsed !== null) return parsed;
            const namedParsed = strictBoolean(namedValue(name));
            return namedParsed === null ? fallback : namedParsed;
        };
        const numberValue = (name, positional, fallback) => {
            const parsed = Number(positional);
            if (Number.isFinite(parsed)) return parsed;
            const namedParsed = Number(namedValue(name));
            return Number.isFinite(namedParsed) ? namedParsed : fallback;
        };

        const selectedMode = optionValue("mode", "mode", values[0], selectedDefaults.mode);
        const selectedSegmentMode = optionValue(
            "segment_mode",
            "selected_video_segment_mode",
            values[2],
            selectedDefaults.segment_mode,
        );
        const selectedContinuityMode = optionValue(
            "continuity_mode",
            "continuity_mode",
            values[5],
            selectedDefaults.continuity_mode,
        );
        const normalizedContinuityMode = Object.prototype.hasOwnProperty.call(OPTION_DEFS.continuity_mode, selectedContinuityMode)
            ? selectedContinuityMode
            : selectedDefaults.continuity_mode;
        const selectedContextGrid = AV_CONTINUITY_MODES.has(normalizedContinuityMode)
            ? AV_CONTEXT_FRAME_GRID
            : GUIDE_CONTEXT_FRAME_GRID;
        const rawContextLength = numberValue("context_length", values[4], selectedDefaults.context_length);
        const normalizedContextLength = Number.isFinite(rawContextLength)
            ? selectedContextGrid.reduce(
                (best, candidate) => Math.abs(candidate - rawContextLength) < Math.abs(best - rawContextLength) ? candidate : best,
                selectedContextGrid[0],
            )
            : selectedContextGrid[0];
        const selectedValues = {
            mode: Object.prototype.hasOwnProperty.call(OPTION_DEFS.mode, selectedMode)
                ? selectedMode : selectedDefaults.mode,
            prompt: stringValue("prompt", values[1], selectedDefaults.prompt),
            keyframe_role: optionValue("keyframe_role", "keyframe_role", values[7], selectedDefaults.keyframe_role),
            ref_image_size: optionValue("ref_image_size", "ref_image_size", values[8], selectedDefaults.ref_image_size),
            reference_mention_mode: optionValue("reference_mention_mode", "reference_mention_mode", values[9], selectedDefaults.reference_mention_mode),
            prompt_optimizer_settings: booleanValue("prompt_optimizer_settings", values[10], false),
            prompt_optimizer_scene_guide: canonicalPromptGuide(
                stringValue("prompt_optimizer_scene_guide", values[11], selectedDefaults.prompt_optimizer_scene_guide),
            ),
            segment_mode: selectedSegmentMode,
            segment_cuts: stringValue("segment_cuts", values[3], selectedDefaults.segment_cuts),
            context_length: normalizedContextLength,
            continuity_mode: normalizedContinuityMode,
            context_prompt_optimizer_mode: optionValue(
                "context_prompt_optimizer_mode",
                "context_prompt_optimizer_mode",
                values[12],
                selectedDefaults.context_prompt_optimizer_mode,
            ),
            context_prompt_optimizer_concurrency: Math.max(
                1,
                Math.min(20, numberValue(
                    "context_prompt_optimizer_concurrency",
                    values[13],
                    selectedDefaults.context_prompt_optimizer_concurrency,
                )),
            ),
            advanced: booleanValue("advanced", values[6], selectedDefaults.advanced),
            // 后补的控件（自动切点那一组 + 输出画布 + 收尾清理）也要跟着一起摆正，
            // 否则每次载入都会把它们退回默认值，用户改过的设置等于白改。
            auto_cuts: booleanValue("auto_cuts", values[14], true),
            segment_seconds: numberValue("segment_seconds", values[15], 5),
            snap_to_latent_grid: booleanValue("snap_to_latent_grid", values[16], true),
            max_segments: numberValue("max_segments", values[17], 120),
            video_reference: booleanValue("video_reference", values[18], true),
            output_resolution: stringValue("output_resolution", values[19], SELECTED_VIDEO_CANVAS_FOLLOW),
            output_aspect_ratio: stringValue("output_aspect_ratio", values[20], SELECTED_VIDEO_CANVAS_FOLLOW),
            cleanup_after_run: stringValue("cleanup_after_run", values[21], SELECTED_VIDEO_CLEANUP_DEFAULT),
            source_reference_scale: (() => {
                // 旧存档（带「宽/高」两格）会位置错一行，这里只在合理区间内采信位置值。
                const namedScale = Number(namedValue("source_reference_scale"));
                if (Number.isFinite(namedScale)) return Math.max(0, Math.min(1, namedScale));
                const positionalScale = Number(values[22]);
                return Number.isFinite(positionalScale) && positionalScale <= 1 ? Math.max(0, positionalScale) : 0.34;
            })(),
            face_anchor: booleanValue("face_anchor", values[23], true),
            replacement_target: optionValue(
                "replacement_target",
                "replacement_target",
                values[24],
                selectedDefaults.replacement_target,
            ),
            replacement_total_seconds: Math.max(0, numberValue(
                "replacement_total_seconds",
                values[25],
                selectedDefaults.replacement_total_seconds,
            )),
            replacement_description: stringValue(
                "replacement_description",
                values[26],
                selectedDefaults.replacement_description,
            ),
        };
        // A whole-video snapshot can carry the old localized mode label in
        // the cut-point slot. It is not a valid cut list and must not reappear
        // when the user later switches to time/frame splitting.
        if (selectedValues.segment_mode === SELECTED_VIDEO_SEGMENT_WHOLE
            || isSelectedSegmentMode(selectedValues.segment_cuts)) {
            selectedValues.segment_cuts = selectedDefaults.segment_cuts;
        }
        for (const name of Object.keys(selectedValues)) setConfiguredWidgetValue(node, name, selectedValues[name]);
        info.widgets_values = [
            selectedValues.mode,
            selectedValues.prompt,
            selectedValues.segment_mode,
            selectedValues.segment_cuts,
            selectedValues.context_length,
            selectedValues.continuity_mode,
            selectedValues.advanced,
            selectedValues.keyframe_role,
            selectedValues.ref_image_size,
            selectedValues.reference_mention_mode,
            selectedValues.prompt_optimizer_settings,
            selectedValues.prompt_optimizer_scene_guide,
            selectedValues.context_prompt_optimizer_mode,
            selectedValues.context_prompt_optimizer_concurrency,
            selectedValues.auto_cuts,
            selectedValues.segment_seconds,
            selectedValues.snap_to_latent_grid,
            selectedValues.max_segments,
            selectedValues.video_reference,
            selectedValues.output_resolution,
            selectedValues.output_aspect_ratio,
            selectedValues.cleanup_after_run,
            selectedValues.source_reference_scale,
            selectedValues.face_anchor,
            selectedValues.replacement_target,
            selectedValues.replacement_total_seconds,
            selectedValues.replacement_description,
        ];
        info.widgets_values_named = {
            ...(info.widgets_values_named && typeof info.widgets_values_named === "object" ? info.widgets_values_named : {}),
            ...selectedValues,
        };
        return;
    }
    const values = raw;
    // Context workflows saved before the audio-mode row existed have the
    // prompt directly after mode. Normalize that in-memory before restoring
    // the named widgets so the current workflow files remain usable.
    if (contextSegments && !Object.prototype.hasOwnProperty.call(OPTION_DEFS.audio_mode, canonicalOption("audio_mode", values[1]))) {
        values.splice(1, 0, CONTEXT_AUDIO_GENERATED);
    }
    // Some ComfyUI workflow versions serialize an extra null placeholder
    // after the prompt widget. Remove it before restoring the named rows so
    // resolution, dimensions, duration, and the advanced values stay aligned.
    const resolutionAt = canonicalOption("resolution", values[contextSegments ? 3 : 2]);
    const nextResolution = canonicalOption("resolution", values[contextSegments ? 4 : 3]);
    const hasResolution = Object.prototype.hasOwnProperty.call(OPTION_DEFS.resolution, resolutionAt);
    const hasShiftedResolution = Object.prototype.hasOwnProperty.call(OPTION_DEFS.resolution, nextResolution);
    if (!hasResolution && hasShiftedResolution) values.splice(2, 1);

    const modeIndex = 0;
    const audioModeIndex = contextSegments ? 1 : -1;
    const promptIndex = contextSegments ? 2 : 1;
    const resolutionIndex = contextSegments ? 3 : 2;
    const aspectRatioIndex = contextSegments ? 4 : 3;
    const widthIndex = contextSegments ? 5 : 4;
    const heightIndex = contextSegments ? 6 : 5;
    const secondsIndex = contextSegments ? 7 : 6;
    const segmentSecondsIndex = contextSegments ? 8 : -1;
    const contextLengthIndex = contextSegments ? 9 : -1;
    const continuityModeIndex = contextSegments ? 10 : -1;
    const advancedIndex = contextSegments ? 11 : 7;
    const fpsIndex = contextSegments ? 12 : 8;
    const keyframeRoleIndex = contextSegments ? 13 : 9;
    const refImageSizeIndex = contextSegments ? 14 : 10;
    const referenceMentionModeIndex = contextSegments ? 15 : 11;
    const promptOptimizerSceneGuideIndex = contextSegments ? 17 : 13;
    const contextOptimizerModeIndex = contextSegments ? 18 : -1;
    const contextOptimizerConcurrencyIndex = contextSegments ? 19 : -1;
    const normalized = {
        mode: Object.prototype.hasOwnProperty.call(OPTION_DEFS.mode, canonicalOption("mode", values[modeIndex]))
            ? canonicalOption("mode", values[modeIndex]) : defaults.mode,
        audio_mode: Object.prototype.hasOwnProperty.call(OPTION_DEFS.audio_mode, canonicalOption("audio_mode", values[audioModeIndex]))
            ? canonicalOption("audio_mode", values[audioModeIndex]) : CONTEXT_AUDIO_GENERATED,
        prompt: typeof values[promptIndex] === "string" ? values[promptIndex] : defaults.prompt,
        resolution: Object.prototype.hasOwnProperty.call(OPTION_DEFS.resolution, canonicalOption("resolution", values[resolutionIndex]))
            ? canonicalOption("resolution", values[resolutionIndex]) : defaults.resolution,
        aspect_ratio: Object.prototype.hasOwnProperty.call(OPTION_DEFS.aspect_ratio, canonicalOption("aspect_ratio", values[aspectRatioIndex]))
            ? canonicalOption("aspect_ratio", values[aspectRatioIndex]) : defaults.aspect_ratio,
        width: Number.isFinite(Number(values[widthIndex])) ? Number(values[widthIndex]) : defaults.width,
        height: Number.isFinite(Number(values[heightIndex])) ? Number(values[heightIndex]) : defaults.height,
        seconds: Number.isFinite(Number(values[secondsIndex]))
            ? Math.min(contextSegments ? MAX_SECONDS * SEGMENT_MAX_COUNT : MAX_SECONDS, Math.max(MIN_SECONDS, Number(values[secondsIndex])))
            : defaults.seconds,
        advanced: asBoolean(values[advancedIndex], defaults.advanced),
        fps: Number.isFinite(Number(values[fpsIndex])) ? Number(values[fpsIndex]) : defaults.fps,
        keyframe_role: Object.prototype.hasOwnProperty.call(OPTION_DEFS.keyframe_role, canonicalOption("keyframe_role", values[keyframeRoleIndex]))
            ? canonicalOption("keyframe_role", values[keyframeRoleIndex]) : defaults.keyframe_role,
        ref_image_size: Object.prototype.hasOwnProperty.call(OPTION_DEFS.ref_image_size, canonicalOption("ref_image_size", values[refImageSizeIndex]))
            ? canonicalOption("ref_image_size", values[refImageSizeIndex]) : defaults.ref_image_size,
        reference_mention_mode: Object.prototype.hasOwnProperty.call(OPTION_DEFS.reference_mention_mode, canonicalOption("reference_mention_mode", values[referenceMentionModeIndex]))
            ? canonicalOption("reference_mention_mode", values[referenceMentionModeIndex]) : defaults.reference_mention_mode,
        continuity_mode: Object.prototype.hasOwnProperty.call(OPTION_DEFS.continuity_mode, canonicalOption("continuity_mode", values[continuityModeIndex]))
            ? canonicalOption("continuity_mode", values[continuityModeIndex]) : CONTINUITY_LATENT,
        prompt_optimizer_settings: false,
        prompt_optimizer_scene_guide: canonicalPromptGuide(values[promptOptimizerSceneGuideIndex] || defaults.prompt_optimizer_scene_guide),
        context_prompt_optimizer_mode: canonicalOption(
            "context_prompt_optimizer_mode",
            values[contextOptimizerModeIndex] || "whole_sequence",
        ),
        context_prompt_optimizer_concurrency: Math.max(
            1,
            Math.min(20, Number(values[contextOptimizerConcurrencyIndex]) || 3),
        ),
    };
    const segmentSeconds = contextSegments && typeof values[segmentSecondsIndex] === "string"
        ? values[segmentSecondsIndex] : "";
    const contextGrid = contextSegments && AV_CONTINUITY_MODES.has(normalized.continuity_mode)
        ? AV_CONTEXT_FRAME_GRID : GUIDE_CONTEXT_FRAME_GRID;
    const contextLength = contextSegments && Number.isFinite(Number(values[contextLengthIndex]))
        ? contextGrid.reduce((best, candidate) => Math.abs(candidate - Number(values[contextLengthIndex])) < Math.abs(best - Number(values[contextLengthIndex])) ? candidate : best, contextGrid[0])
        : contextGrid[0];
    for (const name of names) setConfiguredWidgetValue(node, name, normalized[name]);
    if (contextSegments) {
        setConfiguredWidgetValue(node, "audio_mode", normalized.audio_mode);
        setConfiguredWidgetValue(node, "segment_seconds", segmentSeconds);
        setConfiguredWidgetValue(node, "context_length", contextLength);
        setConfiguredWidgetValue(node, "continuity_mode", normalized.continuity_mode);
        setConfiguredWidgetValue(node, "context_prompt_optimizer_mode", normalized.context_prompt_optimizer_mode);
        setConfiguredWidgetValue(node, "context_prompt_optimizer_concurrency", normalized.context_prompt_optimizer_concurrency);
        info.widgets_values = [
            normalized.mode,
            normalized.audio_mode,
            normalized.prompt,
            normalized.resolution,
            normalized.aspect_ratio,
            normalized.width,
            normalized.height,
            normalized.seconds,
            segmentSeconds,
            contextLength,
            normalized.continuity_mode,
            normalized.advanced,
            normalized.fps,
            normalized.keyframe_role,
            normalized.ref_image_size,
            normalized.reference_mention_mode,
            normalized.prompt_optimizer_settings,
            normalized.prompt_optimizer_scene_guide,
            normalized.context_prompt_optimizer_mode,
            normalized.context_prompt_optimizer_concurrency,
        ];
    } else {
        info.widgets_values = names.map((name) => normalized[name]);
    }
}

/* 「视频段落」「全局设置」不在 localizeNodeInstance 的主节点分支里，这里单独补中文控件标签。
   选项值本身就是 Python 侧定义好的中文 / 预设串，所以不再走 localizeComboWidget。 */
function localizeSequenceWidgets(node, labels) {
    if (!node) return;
    for (const widget of node.widgets || []) {
        if (widget && labels[widget.name]) widget.label = labels[widget.name];
    }
}

const SEQUENCE_GLOBAL_WIDGET_LABELS = {
    resolution: TEXT.resolution,
    aspect_ratio: TEXT.aspectRatio,
    fps: TEXT.fps,
    handoff_frames: TEXT.handoffFrames,
    handoff_mode: TEXT.handoffMode,
    ref_image_size: TEXT.refImageSize,
    sampler_name: TEXT.samplerName,
    scheduler: TEXT.schedulerLabel,
    steps: TEXT.stepsLabel,
    denoise: TEXT.denoiseLabel,
    vram_policy: TEXT.vramPolicy,
    sample_preview: TEXT.samplePreviewLabel,
    preview_interval: TEXT.previewIntervalLabel,
    audio_mode: TEXT.audioMode,
    vram_tier: TEXT.vramTier,
    exposure_lock: "跨段曝光锁定",
    keep_full: "保完整（工作台）",
    segment_output_directory: "分段视频保存路径",
    segment_cleanup_policy: "合成后清理分段",
    soundtrack_override: "共享音轨贴轨",
    // 提示词优化的模型设置只在「全局设置」上留一个入口：段落提示词框里的 ✦ 用的就是这份设置。
    prompt_optimizer_settings: `${TEXT.promptOptimizerSettings} · ${PROMPT_OPTIMIZER_UI_BUILD}`,
};

const SEQUENCE_SEGMENT_WIDGET_LABELS = {
    prompt: TEXT.prompt,
    seconds: TEXT.seconds,
    seed: TEXT.seedLabel,
    guide_frame_idx: TEXT.guideFrameLabel,
};

function isSequenceMediaState(value) {
    let source = value;
    if (typeof source === "string") {
        const text = source.trim();
        if (!text.startsWith("{")) return false;
        try { source = JSON.parse(text); } catch { return false; }
    }
    return Boolean(source && typeof source === "object"
        && ["images", "audios", "videos"].some((key) => Array.isArray(source[key])));
}

function repairSequenceSegmentWidgetState(node) {
    if (!node) return false;
    const guide = getWidget(node, "guide_frame_idx");
    const mediaState = getWidget(node, "inline_media_state");
    if (!guide) return false;
    let repaired = false;
    if (isSequenceMediaState(guide.value)) {
        if (mediaState && !isSequenceMediaState(mediaState.value)) {
            mediaState.value = guide.value;
            if (mediaState._state) mediaState._state.value = guide.value;
        }
        guide.value = 0;
        if (guide._state) guide._state.value = 0;
        repaired = true;
    } else {
        const value = Number(guide.value);
        if (!Number.isFinite(value)) {
            guide.value = 0;
            if (guide._state) guide._state.value = 0;
            repaired = true;
        }
    }
    if (mediaState) mediaLoaderHideStateWidget(mediaState);
    if (repaired) {
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    }
    return repaired;
}

function sequenceSlotIndex(slots, name) {
    return (slots || []).findIndex((slot) => String(slot?.name || "") === name);
}

function focusGraphNode(node) {
    if (!node) return;
    const canvas = app?.canvas;
    try { canvas?.selectNode?.(node, false); } catch (error) { /* compatibility */ }
    try { canvas?.centerOnNode?.(node); } catch (error) { /* compatibility */ }
    node.setDirtyCanvas?.(true, true);
    (node.graph || app.graph)?.setDirtyCanvas?.(true, true);
}

function nextSequenceSegmentNode(node, pool) {
    const links = new Set(((node?.outputs || [])[0]?.links || []).map(String));
    if (!links.size) return null;
    return pool.find((candidate) => candidate !== node
        && (candidate.inputs || []).some((input) => input?.name === "previous_segment"
            && input.link != null && links.has(String(input.link)))) || null;
}

function existingSequenceNext(node) {
    const graph = node?.graph || app.graph;
    const pool = (graph?._nodes || graph?.nodes || []).filter(isSequenceSegmentNode);
    return nextSequenceSegmentNode(node, pool);
}


function removeSequenceInlinePanel(node) {
    for (const host of node?.__h3InlineMediaHosts || []) {
        const original = host?.__h3SequenceResourceHostOriginal;
        if (!host || !original) continue;
        host.style.height = original.height;
        host.style.minHeight = original.minHeight;
        host.style.maxHeight = original.maxHeight;
        host.style.overflow = original.overflow;
        host.style.gridTemplateRows = original.gridTemplateRows;
        host.classList?.remove("h3-sequence-resource-host");
        host.__h3SequenceResourceHostOriginal = null;
    }
    node.__h3InlineMediaHosts = [];
    const widget = node?.__h3InlineMediaPanelWidget;
    if (widget) {
        try { widget.element?.remove?.(); } catch (error) { /* already detached */ }
        if (Array.isArray(node.widgets)) node.widgets = node.widgets.filter((item) => item !== widget);
        if (Array.isArray(node._widgets)) node._widgets = node._widgets.filter((item) => item !== widget);
    }
    node.__h3InlineMediaPanelWidget = null;
    node.__h3MediaLoaderWidget = null;
    node.__h3MediaLoaderPanel = null;
    node.__h3MediaLoaderCount = null;
    node.__h3InlineMediaOpen = false;
    node.__h3MediaLoaderMinWidgetHeight = 0;
    node._widgetSlotsDirty = true;
    refreshVueNodeWidgets(node);
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    applySequenceWidgetGrid(node, false);
    return Boolean(widget);
}

function setSequenceInlineResourceOpen(node, open) {
    return open ? openSequenceMediaPopup(node) : removeSequenceInlinePanel(node);
}

function closeSequenceMediaPopup(node) {
    return setSequenceInlineResourceOpen(node, false);
}

function refreshSequenceSegmentPromptLayout(node) {
    if (!isSequenceSegmentNode(node)) return false;
    if (Array.isArray(node.size)) node.__h3EditorStableSize = [...node.size];
    installPromptEditorSoon(node);
    if (!node.__h3Editor) return false;
    refreshPromptNodeLayout(node);
    return true;
}

function scheduleSequenceSegmentPromptLayout(node) {
    if (!isSequenceSegmentNode(node)) return;
    if (node.__h3SequencePromptLayoutTimer) clearTimeout(node.__h3SequencePromptLayoutTimer);
    let attempts = 0;
    const apply = () => {
        node.__h3SequencePromptLayoutTimer = null;
        if (refreshSequenceSegmentPromptLayout(node)) return;
        if (attempts >= 8) return;
        const delay = Math.min(1200, 100 * (2 ** attempts));
        attempts += 1;
        node.__h3SequencePromptLayoutTimer = setTimeout(apply, delay);
    };
    if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(apply));
    } else {
        setTimeout(apply, 0);
    }
}


function openSequenceMediaPopup(node) {
    if (!isSequenceSegmentNode(node)) return false;
    propagateSequenceResourceLibrary(node);
    if (node.__h3InlineMediaPanelWidget) {
        const widget = node.__h3InlineMediaPanelWidget;
        const attached = widget.element?.isConnected !== false;
        const actuallyOpen = Boolean(node.__h3InlineMediaOpen && attached && !widget.hidden);
        if (actuallyOpen) return closeSequenceMediaPopup(node);
        removeSequenceInlinePanel(node);
    }
    installMediaLoaderStyles();
    const stateWidget = getWidget(node, "inline_media_state");
    mediaLoaderHideStateWidget(stateWidget);
    const panel = document.createElement("div");
    panel.className = "h3-media-loader-panel";
    panel.dataset.dropLabel = TEXT.mediaLoaderDrop;
    installMediaLoaderFileDrop(node, panel);
    panel.addEventListener("pointerdown", (event) => event.stopPropagation());
    panel.addEventListener("wheel", (event) => event.stopPropagation(), { passive: true });
    const toolbar = document.createElement("div");
    toolbar.className = "h3-media-loader-toolbar";
    const heading = document.createElement("div");
    heading.className = "h3-media-loader-heading";
    const title = document.createElement("span");
    title.className = "h3-media-loader-title";
    title.textContent = TEXT.mediaLoaderAll;
    const count = document.createElement("span");
    count.className = "h3-media-loader-count";
    heading.append(title, count);
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "h3-media-loader-clear";
    clear.textContent = TEXT.mediaLoaderClearAll;
    clear.title = TEXT.mediaLoaderClearAll;
    clear.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        mediaLoaderClearAll(node);
    });
    const upload = document.createElement("button");
    upload.type = "button";
    upload.className = "h3-media-loader-upload";
    upload.textContent = TEXT.mediaLoaderUpload;
    upload.addEventListener("click", () => {
        openMediaLoaderFilePicker(node, "Inline media upload failed");
    });
    const close = document.createElement("button");
    close.type = "button";
    close.className = "h3-media-loader-upload";
    close.textContent = "收起";
    close.addEventListener("click", () => closeSequenceMediaPopup(node));
    const actions = document.createElement("div");
    actions.className = "h3-media-loader-toolbar-actions";
    actions.append(clear, upload, close);
    toolbar.append(heading, actions);
    node.__h3MediaLoaderClear = clear;
    const groups = document.createElement("div");
    groups.className = "h3-media-loader-groups";
    for (const group of MEDIA_LOADER_GROUPS) {
        const section = document.createElement("section");
        section.className = "h3-media-loader-section";
        section.dataset.mediaLoaderSection = group.type;
        const header = document.createElement("div");
        header.className = "h3-media-loader-header";
        const sectionTitle = document.createElement("span");
        sectionTitle.textContent = group.type === "image" ? TEXT.mediaLoaderImages : group.type === "audio" ? TEXT.mediaLoaderAudio : TEXT.mediaLoaderVideos;
        header.append(sectionTitle);
        const list = document.createElement("div");
        list.className = "h3-media-loader-list";
        section.append(header, list);
        groups.append(section);
    }
    panel.append(toolbar, groups);
    node.__h3MediaLoaderPanel = panel;
    node.__h3MediaLoaderTitle = title;
    node.__h3MediaLoaderCount = count;
    const domWidget = node.addDOMWidget("h3_sequence_inline_media", "h3_sequence_inline_media", panel, {
        serialize: false,
        getMinHeight: () => Math.max(1, Number(node.__h3MediaLoaderMinWidgetHeight) || 120),
    });
    if (!domWidget) return false;
    domWidget.serialize = false;
    setWidgetOption(domWidget, "serialize", false);
    setWidgetOption(domWidget, "canvasOnly", false);
    node.__h3MediaLoaderWidget = domWidget;
    node.__h3InlineMediaPanelWidget = domWidget;
    node.__h3InlineMediaOpen = true;
    mediaLoaderRender(node);
    mediaLoaderResize(node);
    refreshVueNodeWidgets(node);
    return true;
}

function addSequenceResourceLibrary(node) {
    if (!isSequenceSegmentNode(node)) return false;
    const wasOpen = Boolean(node.__h3InlineMediaOpen);
    const opened = openSequenceMediaPopup(node);
    if (opened) toast(wasOpen ? "已收起当前段落的资源选择面板" : "已在当前视频段落内展开独立资源选择面板", "ok");
    return opened;
}

function sequenceCombineNodes(graph = app.graph) {
    const nodes = graph?._nodes || graph?.nodes || [];
    return nodes.filter((candidate) => sequenceSlotIndex(candidate?.inputs, "final_segment") >= 0);
}

function disconnectSequenceInput(node, inputName) {
    const index = sequenceSlotIndex(node?.inputs, inputName);
    if (index < 0 || node.inputs[index]?.link == null) return false;
    try { node.disconnectInput?.(index); } catch (error) { /* compatibility */ }
    if (node.inputs[index]) node.inputs[index].link = null;
    return true;
}

function nativeLinkOriginId(graph, input) {
    if (!input || input.link == null) return null;
    const link = getNativeGraphLink(graph, input.link);
    return link?.origin_id ?? link?.originId ?? link?.from_id ?? link?.fromId ?? null;
}








function refreshSequenceNextButton(node) {
    const button = node?.__h3SequenceNextButton;
    if (!button) return;
    button.textContent = existingSequenceNext(node) ? "增加下一段" : "添加下一段";
}







function connectSequenceTailToCombine(segment, previousSource = null) {
    if (!isSequenceSegmentNode(segment)) return false;
    const graph = segment.graph || app.graph;
    const outputSlot = sequenceSlotIndex(segment.outputs, "segment");
    if (outputSlot < 0) return false;
    let changed = false;
    for (const combine of sequenceCombineNodes(graph)) {
        const inputSlot = sequenceSlotIndex(combine.inputs, "final_segment");
        if (inputSlot < 0) continue;
        const input = combine.inputs[inputSlot];
        const originId = nativeLinkOriginId(graph, input);
        const relinkingOldSource = previousSource && Number(originId) === Number(previousSource.id);
        if (input.link == null || Number(originId) === Number(segment.id) || relinkingOldSource) {
            if (input.link != null) disconnectSequenceInput(combine, "final_segment");
            if (segment.connect?.(outputSlot, combine, inputSlot)) changed = true;
        }
    }
    return changed;
}

function previousSequenceSegment(node) {
    const graph = node?.graph || app.graph;
    const input = (node?.inputs || []).find((item) => item?.name === "previous_segment");
    const sourceId = nativeLinkOriginId(graph, input);
    const source = sourceId != null ? graph?.getNodeById?.(Number(sourceId)) : null;
    return isSequenceSegmentNode(source) ? source : null;
}

function sequenceChainTail(node) {
    const graph = node?.graph || app.graph;
    const pool = (graph?._nodes || graph?.nodes || []).filter(isSequenceSegmentNode);
    const seen = new Set();
    let tail = node;
    while (tail && !seen.has(tail)) {
        seen.add(tail);
        const next = nextSequenceSegmentNode(tail, pool);
        if (!next) break;
        tail = next;
    }
    return tail || node;
}

function sequenceSegmentNodes(graph = app.graph) {
    const nodes = graph?._nodes || graph?.nodes || [];
    return nodes.filter(isSequenceSegmentNode);
}

function promptSegmentSplitNodes(graph = app.graph) {
    const nodes = graph?._nodes || graph?.nodes || [];
    return nodes.filter((node) => nodeMatchesClass(
        node,
        PROMPT_SEGMENT_SPLIT_CLASS,
        null,
        "__aicg3dPromptSplitInstalled",
    ) || String(node?.title || "").includes("分段提示词解析"));
}

function syncPromptSplitSegmentLimit(graph = app.graph, { commit = true } = {}) {
    const segmentCount = sequenceSegmentNodes(graph).length;
    if (!segmentCount) return 0;
    let changed = 0;
    for (const parser of promptSegmentSplitNodes(graph)) {
        const widget = getWidget(parser, "max_segments");
        if (!widget || Number(widget.value) === segmentCount) continue;
        setWidgetValue(parser, "max_segments", segmentCount);
        parser.setDirtyCanvas?.(true, true);
        changed += 1;
    }
    if (changed && commit) graph?.change?.();
    return segmentCount;
}

let promptSegmentLimitSyncTimer = null;

function schedulePromptSplitSegmentLimitSync(delay = 120) {
    if (promptSegmentLimitSyncTimer) clearTimeout(promptSegmentLimitSyncTimer);
    promptSegmentLimitSyncTimer = setTimeout(() => {
        promptSegmentLimitSyncTimer = null;
        syncPromptSplitSegmentLimit(app.graph);
    }, Math.max(0, Number(delay) || 0));
}

function carrySequenceMediaToNext(node, next, previous) {
    if (!next || !isSequenceSegmentNode(next) || sequenceSegmentHasOwnMedia(next)) return false;
    const source = sequenceSegmentEffectiveMediaSource(node);
    if (!source || source === next || source === previous) return false;
    const state = sequenceSegmentEffectiveMediaState(node);
    if (!mediaStateHasItems(state)) return false;
    const trimMap = mediaLoaderTrimMapFromRawState(mediaLoaderRawState(source));
    mediaLoaderWriteState(next, state, {
        inherited: false,
        trimMap,
        propagate: false,
        notify: false,
    });
    return true;
}

function deleteSequenceSegment(node) {
    if (!isSequenceSegmentNode(node)) return false;
    const graph = node.graph || app.graph;
    if (!graph) return false;
    const previous = previousSequenceSegment(node);
    const next = existingSequenceNext(node);
    const oldTail = next ? sequenceChainTail(next) : previous;
    const carriedMedia = carrySequenceMediaToNext(node, next, previous);
    if (next) {
        disconnectSequenceInput(next, "previous_segment");
        if (previous) {
            const outputSlot = sequenceSlotIndex(previous.outputs, "segment");
            const inputSlot = sequenceSlotIndex(next.inputs, "previous_segment");
            if (outputSlot >= 0 && inputSlot >= 0) previous.connect?.(outputSlot, next, inputSlot);
        }
    }
    for (const combine of sequenceCombineNodes(graph)) {
        const inputSlot = sequenceSlotIndex(combine.inputs, "final_segment");
        const input = inputSlot >= 0 ? combine.inputs[inputSlot] : null;
        if (Number(nativeLinkOriginId(graph, input)) !== Number(node.id)) continue;
        disconnectSequenceInput(combine, "final_segment");
        if (oldTail && oldTail !== node) connectSequenceTailToCombine(oldTail);
    }
    closeSequenceMediaPopup(node);
    graph.remove?.(node);
    syncPromptSplitSegmentLimit(graph);
    graph.setDirtyCanvas?.(true, true);
    graph.change?.();
    if (previous) scheduleSequenceResourcePropagation(previous);
    if (previous) refreshSequenceNextButton(previous);
    toast(carriedMedia
        ? "已删除这一段，自动整理段落链并保留独立素材"
        : "已删除这一段并自动整理段落链", "ok");
    return true;
}

function addSequenceNextSegment(node) {
    if (!isSequenceSegmentNode(node)) return false;
    const existing = existingSequenceNext(node);
    if (existing) {
        connectSequenceTailToCombine(sequenceChainTail(existing), node);
        focusGraphNode(existing);
        refreshSequenceNextButton(node);
        toast("这一段已经有下一段，已为你选中", "ok");
        return true;
    }
    const graph = node.graph || app.graph;
    const LiteGraph = globalThis.LiteGraph;
    if (!graph || !LiteGraph?.createNode) return false;
    const outputSlot = sequenceSlotIndex(node.outputs, "segment");
    if (outputSlot < 0) {
        toast("当前节点没有可用的视频段落输出", "warn");
        return false;
    }
    const next = LiteGraph.createNode(h3NodeId(SEQUENCE_SEGMENT_CLASS));
    if (!next) {
        toast("无法创建新的视频段落节点", "warn");
        return false;
    }
    const width = Math.max(Number(node.size?.[0]) || 220, 360);
    const height = Math.max(Number(node.size?.[1]) || 260, SEQUENCE_PROMPT_NODE_MIN_HEIGHT);
    next.pos = [(Number(node.pos?.[0]) || 0) + width + 50, Number(node.pos?.[1]) || 0];
    next.size = [width, height];
    graph.add(next);
    const inputSlot = sequenceSlotIndex(next.inputs, "previous_segment");
    const connected = inputSlot >= 0 && node.connect?.(outputSlot, next, inputSlot);
    if (!connected) {
        graph.remove?.(next);
        toast("下一段创建成功但自动连线失败", "warn");
        return false;
    }
    scheduleSequenceResourcePropagation(node);
    connectSequenceTailToCombine(next, node);
    syncPromptSplitSegmentLimit(graph);
    refreshSequenceNextButton(node);
    const seconds = Number(getWidgetValue(node, "seconds", ""));
    if (Number.isFinite(seconds)) setWidgetValue(next, "seconds", seconds);
    graph.setDirtyCanvas?.(true, true);
    graph.change?.();
    focusGraphNode(next);
    toast("已添加下一段，并自动连接到上一分段", "ok");
    return true;
}

function sequenceWidgetGrid(node) {
    let element = node?.__h3SequenceActionRow?.element || null;
    while (element && !element.classList?.contains("lg-node-widgets")) element = element.parentElement;
    if (element?.classList?.contains("lg-node-widgets")) return element;
    return node?.__h3DomWidget?.element?.closest?.(".lg-node-widgets") || null;
}

function sequenceStagePreviewHeight(node) {
    // The Nodes 2.0 widget column insets both sides by 12 px. Deriving the
    // preview from the node width keeps the 512:296 video aspect stable while
    // the user resizes, without depending on a delayed DOM layout pass.
    const width = Math.max(160, (Number(node?.size?.[0]) || 320) - 24);
    const height = Math.max(
        SEQUENCE_STAGE_PREVIEW_MIN_HEIGHT,
        Math.round(width / SEQUENCE_STAGE_PREVIEW_ASPECT),
    );
    return height;
}

function applySequenceStagePreviewSize(node) {
    if (!node) return 0;
    const height = sequenceStagePreviewHeight(node);
    const value = `${height}px`;
    node.__h3SequenceStagePreviewHeight = height;
    node.__h3SequenceStagePreviewPanel?.style?.setProperty("--h3-sequence-stage-preview-height", value);
    const grid = sequenceWidgetGrid(node);
    grid?.style?.setProperty("--h3-sequence-stage-preview-height", value);
    const widget = node.__h3SequenceStagePreviewWidget;
    if (widget) {
        widget.computedHeight = height;
        widget.options ||= {};
        widget.options.getMinHeight = () => sequenceStagePreviewHeight(node);
        widget.options.getMaxHeight = () => sequenceStagePreviewHeight(node);
        widget.computeLayoutSize = () => ({
            minHeight: sequenceStagePreviewHeight(node),
            maxHeight: sequenceStagePreviewHeight(node),
            minWidth: 0,
        });
    }
    return height;
}

function scheduleSequenceStagePreviewSize(node) {
    if (!isSequenceSegmentNode(node) || node.__h3SequenceStagePreviewTimer) return;
    const run = () => {
        node.__h3SequenceStagePreviewTimer = null;
        applySequenceStagePreviewSize(node);
        node.setDirtyCanvas?.(true, true);
    };
    if (typeof requestAnimationFrame === "function") {
        node.__h3SequenceStagePreviewTimer = requestAnimationFrame(run);
    } else {
        node.__h3SequenceStagePreviewTimer = setTimeout(run, 0);
    }
}

function applySequenceWidgetGrid(node, resourceOpen = Boolean(node?.__h3InlineMediaPanelWidget)) {
    const grid = sequenceWidgetGrid(node);
    if (!grid) return false;
    grid.classList.add("h3-sequence-widget-grid");
    grid.classList.toggle("h3-sequence-resource-open", Boolean(resourceOpen));
    applySequenceStagePreviewSize(node);
    return true;
}

function scheduleSequenceWidgetGrid(node) {
    if (!isSequenceSegmentNode(node) || node.__h3SequenceGridTimer) return;
    let attempts = 0;
    const run = () => {
        node.__h3SequenceGridTimer = null;
        if (applySequenceWidgetGrid(node, Boolean(node.__h3InlineMediaPanelWidget))) return;
        if (attempts >= 8) return;
        attempts += 1;
        node.__h3SequenceGridTimer = setTimeout(run, Math.min(800, 40 * (2 ** attempts)));
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
}

/* 「本段视频」卡片的状态文案：采样中 / 采样预览中 / 解码中 / 本段视频。
   只换同一块角标的文字，卡片尺寸、位置、控件都不动。 */
const SEQUENCE_STAGE_TEXT = {
    video: ZH_BROWSER ? "\u672c\u6bb5\u89c6\u9891" : "Segment video",
    sampling: ZH_BROWSER ? "\u91c7\u6837\u4e2d" : "Sampling",
    samplingPreview: ZH_BROWSER ? "\u91c7\u6837\u9884\u89c8\u4e2d" : "Sampling preview",
    decoding: ZH_BROWSER ? "\u89e3\u7801\u4e2d" : "Decoding",
};

function sequenceStagePreviewCard(label) {
    const card = document.createElement("div");
    card.className = "h3-sequence-stage-card";
    const title = document.createElement("div");
    title.className = "h3-sequence-stage-title";
    title.textContent = label;
    const video = document.createElement("video");
    video.className = "h3-sequence-stage-video";
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.hidden = true;
    const image = document.createElement("img");
    image.className = "h3-sequence-stage-image";
    image.alt = "采样预览";
    image.hidden = true;
    const placeholder = document.createElement("div");
    placeholder.className = "h3-sequence-stage-placeholder";
    placeholder.textContent = `等待${label}...`;
    card.append(title, image, video, placeholder);
    return { card, title, image, video, placeholder };
}

function installSequenceStagePreviewWidget(node) {
    if (!node || node.__h3SequenceStagePreviewWidget || typeof node.addDOMWidget !== "function") return false;
    let style = document.getElementById("h3-sequence-stage-preview-styles");
    if (!style) {
        style = document.createElement("style");
        style.id = "h3-sequence-stage-preview-styles";
        style.textContent = `
          .h3-sequence-stage-previews { display:block; width:100%; height:var(--h3-sequence-stage-preview-height, ${SEQUENCE_STAGE_PREVIEW_MIN_HEIGHT}px); min-height:var(--h3-sequence-stage-preview-height, ${SEQUENCE_STAGE_PREVIEW_MIN_HEIGHT}px); max-height:var(--h3-sequence-stage-preview-height, ${SEQUENCE_STAGE_PREVIEW_MIN_HEIGHT}px); box-sizing:border-box; overflow:hidden; }
          .h3-sequence-stage-card { position:relative; display:block; width:100%; height:100%; min-width:0; min-height:0; box-sizing:border-box; padding:0; border:1px solid #35434d; border-radius:6px; background:#000; overflow:hidden; }
          .h3-sequence-stage-title { position:absolute; z-index:2; top:6px; left:6px; padding:2px 6px; border:1px solid rgba(92,112,128,.58); border-radius:4px; background:rgba(10,15,19,.76); color:#e6eef5; font-size:11px; font-weight:650; line-height:1.35; pointer-events:none; }
          .h3-sequence-stage-video { display:block; width:100%; height:100%; border-radius:5px; background:#000; object-fit:contain; }
          .h3-sequence-stage-video[hidden] { display:none !important; }
          .h3-sequence-stage-image { display:block; width:100%; height:100%; border-radius:5px; background:#000; object-fit:contain; }
          .h3-sequence-stage-image[hidden] { display:none !important; }
          .h3-sequence-stage-placeholder { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; min-height:0; color:#81909a; font-size:10px; text-align:center; }
          .h3-sequence-stage-placeholder[hidden] { display:none !important; }
        `;
        document.head.append(style);
    }
    const panel = document.createElement("div");
    panel.className = "h3-sequence-stage-previews";
    const final = sequenceStagePreviewCard(SEQUENCE_STAGE_TEXT.video);
    panel.append(final.card);
    const widget = node.addDOMWidget("h3_sequence_stage_previews", "h3_sequence_stage_previews", panel, {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => sequenceStagePreviewHeight(node),
        getMaxHeight: () => sequenceStagePreviewHeight(node),
    });
    if (!widget) return false;
    widget.serialize = false;
    widget.computedHeight = sequenceStagePreviewHeight(node);
    widget.options ||= {};
    widget.options.serialize = false;
    node.__h3SequenceStagePreviewWidget = widget;
    node.__h3SequenceStagePreviewPanel = panel;
    node.__h3SequenceStageFinal = final;
    if (typeof ResizeObserver === "function") {
        const observer = new ResizeObserver(() => {
            const nextHeight = sequenceStagePreviewHeight(node);
            if (Math.abs(nextHeight - Number(node.__h3SequenceStagePreviewHeight || 0)) > 1) {
                applySequenceStagePreviewSize(node);
                node.setDirtyCanvas?.(true, true);
            }
        });
        observer.observe(panel);
        node.__h3SequenceStagePreviewObserver = observer;
    }
    applySequenceStagePreviewSize(node);
    const growToFit = () => {
        try {
            const computed = node.computeSize?.();
            const current = Number(node.size?.[1]) || 0;
            if (Array.isArray(computed) && Number(computed[1]) > current + 1) {
                setNodeSizeExact(node, [Number(node.size?.[0]) || computed[0], Number(computed[1])]);
            }
        } catch {}
    };
    (globalThis.requestAnimationFrame || ((callback) => setTimeout(callback, 0)))(growToFit);
    return true;
}

const SEQUENCE_VIDEO_PREVIEW_EVENT = "aicg3d_sequence_video_preview";
const SEQUENCE_SAMPLING_IMAGE_PREFIX = "data" + ":" + "image" + "/" + "jpeg" + ";base64,";
const SEQUENCE_SAMPLING_PREVIEW_EVENT = "aicg3d_sequence_sampling_preview";
const SEQUENCE_CLEANUP_PROMPT_EVENT = "aicg3d_sequence_cleanup_prompt";
const pendingSequenceCleanupPrompts = [];
let sequenceVideoPreviewListenerReady = false;
let sequenceCleanupPromptTimer = null;

function sequenceStagePreviewUrl(video) {
    const params = new URLSearchParams({
        filename: String(video?.filename || ""),
        subfolder: String(video?.subfolder || ""),
        type: String(video?.type || "temp"),
    });
    return `/view?${params.toString()}`;
}

function setSequenceStageTitle(node, text) {
    const target = node?.__h3SequenceStageFinal;
    const next = String(text || "");
    if (!target?.title || !next || target.title.textContent === next) return false;
    target.title.textContent = next;
    return true;
}

async function showNextSequenceCleanupPrompt() {
    const cleanup = pendingSequenceCleanupPrompts.shift();
    if (!cleanup) return false;
    const token = String(cleanup.token || "").trim();
    if (!token) return showNextSequenceCleanupPrompt();
    const count = Math.max(0, Number(cleanup.count || 0));
    const folders = Array.isArray(cleanup.directories)
        ? cleanup.directories.filter(Boolean).join("\n")
        : String(cleanup.directories || "");
    const message = [
        `最终视频已经合成成功。是否删除本次保存的 ${count} 个分段视频？`,
        folders ? `保存位置：\n${folders}` : "",
        "只会删除本插件为这一条段落链创建的文件，不会清空整个文件夹。",
    ].filter(Boolean).join("\n\n");
    if (!window.confirm(message)) {
        toast("分段视频已保留", "ok");
        return true;
    }
    try {
        const response = await api.fetchApi(
            "/aicg3d/h3easy/sequence/cleanup-segments",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ token }),
            },
        );
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload?.ok === false) {
            throw new Error(payload?.error || `HTTP ${response.status}`);
        }
        toast(
            payload?.failed
                ? `已删除 ${payload.deleted || 0} 个分段，${payload.failed} 个删除失败`
                : `已删除 ${payload?.deleted ?? count} 个分段视频`,
            payload?.failed ? "warn" : "ok",
        );
    } catch (error) {
        console.error("[AICG3D] 分段视频清理失败", error);
        toast(`分段视频清理失败：${String(error?.message || error)}`, "error");
    }
    return true;
}

function scheduleNextSequenceCleanupPrompt(delay = 1200) {
    if (sequenceCleanupPromptTimer) clearTimeout(sequenceCleanupPromptTimer);
    sequenceCleanupPromptTimer = setTimeout(() => {
        sequenceCleanupPromptTimer = null;
        if (app.processingQueue) {
            scheduleNextSequenceCleanupPrompt(500);
            return;
        }
        void showNextSequenceCleanupPrompt();
    }, Math.max(250, Number(delay) || 0));
}

function setSequenceStagePreview(node, kind, video) {
    if (kind !== "first_pass" && kind !== "final") return false;
    const target = node?.__h3SequenceStageFinal;
    if (!target?.video || !video?.filename) return false;
    const url = sequenceStagePreviewUrl(video);
    target.video.pause?.();
    target.video.src = url;
    target.video.hidden = false;
    target.image.hidden = true;
    target.placeholder.hidden = true;
    setSequenceStageTitle(node, SEQUENCE_STAGE_TEXT.video);
    target.video.load?.();
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    return true;
}

function setSequenceSamplingPreview(node, image, step, total) {
    const target = node?.__h3SequenceStageFinal;
    const encoded = String(image || "");
    if (!target?.image || !encoded) return false;
    target.video.pause?.();
    target.video.hidden = true;
    target.image.src = encoded.startsWith(SEQUENCE_SAMPLING_IMAGE_PREFIX)
        ? encoded
        : SEQUENCE_SAMPLING_IMAGE_PREFIX + encoded;
    target.image.hidden = false;
    target.placeholder.hidden = true;
    const done = Number(step);
    const all = Number(total);
    setSequenceStageTitle(
        node,
        Number.isFinite(done) && done > 0 && Number.isFinite(all) && all > 0
            ? `${SEQUENCE_STAGE_TEXT.samplingPreview} ${done}/${all}`
            : SEQUENCE_STAGE_TEXT.samplingPreview,
    );
    return true;
}

function installSequenceStageVideoPreviewListener() {
    if (sequenceVideoPreviewListenerReady) return;
    sequenceVideoPreviewListenerReady = true;
    api.addEventListener(SEQUENCE_VIDEO_PREVIEW_EVENT, (event) => {
        const detail = event?.detail;
        const node = renderProgressNodeFor(detail?.node_id);
        if (!node || !isSequenceSegmentNode(node)) return;
        setSequenceStagePreview(node, String(detail?.kind || ""), detail?.video);
    });
    api.addEventListener(SEQUENCE_SAMPLING_PREVIEW_EVENT, (event) => {
        const detail = event?.detail;
        const node = renderProgressNodeFor(detail?.node_id);
        if (!node || !isSequenceSegmentNode(node)) return;
        setSequenceSamplingPreview(node, detail?.image, detail?.step, detail?.total);
    });
    api.addEventListener(SEQUENCE_CLEANUP_PROMPT_EVENT, (event) => {
        const cleanup = event?.detail || {};
        if (!String(cleanup.token || "").trim()) return;
        if (pendingSequenceCleanupPrompts.some((item) => item.token === cleanup.token)) return;
        pendingSequenceCleanupPrompts.push(cleanup);
        scheduleNextSequenceCleanupPrompt();
    });
}

function installSequenceActionRow(node) {
    if (!node || !isSequenceSegmentNode(node) || node.__h3SequenceActionRow || typeof node.addDOMWidget !== "function") return;
    if (typeof document === "undefined" || !document.head) return;
    let style = document.getElementById("h3-sequence-action-styles");
    if (!style) {
        style = document.createElement("style");
        style.id = "h3-sequence-action-styles";
        style.textContent = `
          .lg-node-widgets.h3-sequence-widget-grid{grid-template-rows:minmax(120px,1fr) 24px 24px 24px 32px var(--h3-sequence-stage-preview-height, ${SEQUENCE_STAGE_PREVIEW_MIN_HEIGHT}px) !important;}
          .lg-node-widgets.h3-sequence-widget-grid.h3-sequence-resource-open{grid-template-rows:minmax(120px,1fr) 24px 24px 24px 32px var(--h3-sequence-stage-preview-height, ${SEQUENCE_STAGE_PREVIEW_MIN_HEIGHT}px) ${SEQUENCE_RESOURCE_PANEL_HEIGHT}px !important;}
        `;
        document.head.append(style);
    }
    const row = document.createElement("div");
    row.className = "h3-sequence-actions";
    row.style.cssText = "position:relative;z-index:10;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));grid-template-rows:26px;align-content:center;align-items:center;gap:4px;width:100%;height:32px;min-height:32px;max-height:32px;box-sizing:border-box;padding:3px 5px;pointer-events:auto;";
    row.addEventListener("pointerdown", (event) => event.stopPropagation());
    const makeButton = (label, tone, handler) => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        const border = tone === "danger" ? "#9a4e4e" : tone === "primary" ? "#4f8cff" : "#56657a";
        const background = tone === "danger" ? "#5b2b2b" : tone === "primary" ? "#284a7c" : "#273244";
        button.style.cssText = `min-width:0;height:26px;padding:0 4px;border:1px solid ${border};border-radius:6px;background:${background};color:#e7eef8;font-size:11px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;
        button.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            Promise.resolve(handler()).catch((error) => console.error("[AICG3D] segment action failed", error));
        });
        row.append(button);
        return button;
    };
    node.__h3SequenceResourceButton = makeButton("添加资源库", "neutral", () => addSequenceResourceLibrary(node));
    const nextButton = makeButton("添加下一段", "primary", () => addSequenceNextSegment(node));
    node.__h3SequenceNextButton = nextButton;
    refreshSequenceNextButton(node);
    refreshSequenceMissingMediaIndicator(node);
    makeButton("删除这一段", "danger", () => deleteSequenceSegment(node));
    node.__h3SequenceDrawButton = makeButton("抽卡时段", "primary", () => startSequenceDraw(node));
    node.__h3SequenceStopButton = makeButton("停止抽卡", "danger", () => stopSequenceDraw(node));
    node.__h3SequenceDrawButton.title = "只重复生成当前段落；其他段落保持最后一次结果";
    node.__h3SequenceStopButton.title = "停止当前段落的连续抽卡，保留已完成结果";
    refreshSequenceDrawButtons(node);
    let domWidget = null;
    const applyHeight = () => {
        if (!domWidget) return false;
        domWidget.computedHeight = 32;
        domWidget.options ||= {};
        domWidget.options.getMinHeight = () => 32;
        domWidget.computeLayoutSize = () => ({ minHeight: 32, maxHeight: 32, minWidth: 0 });
        try { delete domWidget.computeSize; } catch { domWidget.computeSize = undefined; }
        forEachDOMWidgetHost(row, (host) => {
            host.style.height = "32px";
            host.style.minHeight = "32px";
            host.style.maxHeight = "32px";
            host.style.padding = "0";
            host.style.margin = "0";
        });
        const widgetGrid = sequenceWidgetGrid(node);
        if (widgetGrid) {
            widgetGrid.classList.add("h3-sequence-widget-grid");
            widgetGrid.classList.toggle("h3-sequence-resource-open", Boolean(node.__h3InlineMediaPanelWidget));
        }
        applySequenceStagePreviewSize(node);
        return true;
    };
    domWidget = node.addDOMWidget("h3_sequence_actions", "h3_sequence_actions", row, {
        serialize: false,
        margin: 0,
        getMinHeight: () => 32,
        afterResize: applyHeight,
        onDraw: applyHeight,
    });
    if (!domWidget) return;
    domWidget.serialize = false;
    setWidgetOption(domWidget, "serialize", false);
    setWidgetOption(domWidget, "canvasOnly", false);
    applyHeight();
    node.__h3SequenceActionRow = domWidget;
    scheduleSequenceWidgetGrid(node);
}

/* 视频段落节点：把虚拟素材那一堆传输字段（media_N / media_type_N）从前端定义里删掉，
   面板上只留一个 media 入口，避得节点上挂出一长串空输入。
   它不走虚拟素材拖拽，所以不能进 isTarget（会被灌上 mode / resolution 等字段）。 */
function installSequenceSegmentNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== SEQUENCE_SEGMENT_CLASS) return;
    pruneTransportInputs(nodeData);
    if (nodeType?.nodeData && nodeType.nodeData !== nodeData) pruneTransportInputs(nodeType.nodeData);
    if (nodeType?.prototype?.constructor?.nodeData && nodeType.prototype.constructor.nodeData !== nodeData) {
        pruneTransportInputs(nodeType.prototype.constructor.nodeData);
    }
    nodeType.prototype.__h3SequenceSegmentInstalled = true;
    const setup = (node) => {
        if (!node) return;
        pruneTransportInputsFromNode(node, { force: true });
        localizeNodeInstance(node);
        localizeSequenceWidgets(node, SEQUENCE_SEGMENT_WIDGET_LABELS);
        repairSequenceSegmentWidgetState(node);
        for (const input of node.inputs || []) {
            if (input.name === "sequence_config") setLocalizedSlotLabel(input, TEXT.sequenceConfig);
            if (input.name === "previous_segment") setLocalizedSlotLabel(input, TEXT.previousSegment);
            if (input.name === "media") setLocalizedSlotLabel(input, TEXT.inputMedia);
            if (input.name === "guide_image") setLocalizedSlotLabel(input, TEXT.guideImageLabel);
            if (input.name === "guide_audio") setLocalizedSlotLabel(input, TEXT.guideAudioLabel);
            if (input.name === "digital_human_lowres_model") setLocalizedSlotLabel(input, TEXT.digitalHumanLowresModelLabel);
            if (input.name === "digital_human_highres_model") setLocalizedSlotLabel(input, TEXT.digitalHumanHighresModelLabel);
        }
        const segmentOutput = (node.outputs || [])[0];
        if (String(segmentOutput?.name || "") === "segment") {
            setLocalizedSlotLabel(segmentOutput, TEXT.sequenceSegmentOutput);
        }
        // 段落节点同样要有个能贴素材、能写 @ 引用的提示词框：AICG3D 素材库点选
        // 就是往这里写引用。
        mediaLoaderHideStateWidget(getWidget(node, "inline_media_state"));
        mediaLoaderHideStateWidget(getWidget(node, "sequence_scope"));
        installSequenceActionRow(node);
        installSequenceStagePreviewWidget(node);
        scheduleSequenceSegmentPromptLayout(node);
        schedulePromptSplitSegmentLimitSync(160);
        scheduleMissingMediaValidation({ prompt: false, delay: 1400 });
        scheduleSequenceResourcePropagation(node);
    };
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3Sequence() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function onRemovedH3Sequence() {
        if (this.__h3SequencePromptLayoutTimer) clearTimeout(this.__h3SequencePromptLayoutTimer);
        this.__h3SequencePromptLayoutTimer = null;
        if (this.__h3SequenceGridTimer) clearTimeout(this.__h3SequenceGridTimer);
        this.__h3SequenceGridTimer = null;
        if (this.__h3SequenceStagePreviewTimer) {
            if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.__h3SequenceStagePreviewTimer);
            clearTimeout(this.__h3SequenceStagePreviewTimer);
        }
        this.__h3SequenceStagePreviewObserver?.disconnect?.();
        this.__h3SequenceStagePreviewObserver = null;
        this.__h3SequenceStagePreviewTimer = null;
        if (this.__h3DrawSession) finishSequenceDrawSession(this);
        closeSequenceMediaPopup(this);
        return originalRemoved?.apply(this, arguments);
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3Sequence() {
        const result = originalAdded?.apply(this, arguments);
        setup(this);
        refreshSequenceSegmentPromptLayout(this);
        return result;
    };
    const originalConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function onConnectionsChangeH3Sequence(type, index, connected, linkInfo) {
        const result = originalConnectionsChange?.apply(this, arguments);
        const input = this.inputs?.[Number(index)];
        if (input?.name === "media" || input?.name === "previous_segment") {
            scheduleSequenceResourcePropagation(this);
            scheduleMissingMediaValidation({ prompt: false, delay: 1200 });
        }
        if (input?.name === "previous_segment") refreshSequenceNextButton(previousSequenceSegment(this));
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3Sequence(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalResize = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function onResizeH3Sequence(size) {
        const result = originalResize?.apply(this, arguments);
        const resolved = Array.isArray(size) ? size : this.size;
        if (Array.isArray(resolved) && resolved.length >= 2) {
            this.__h3EditorStableSize = [Number(resolved[0]), Number(resolved[1])];
        }
        applySequenceStagePreviewSize(this);
        setTimeout(() => applySequenceStagePreviewSize(this), 0);
        return result;
    };
}

/* 无限段落顺序生成（全局设置）：宽 / 高不再是可填控件，改成在「宽高比」下面只读显示
   当前分辨率 + 宽高比算出来的画布尺寸（跟 Python _canvas_dimensions 同一套算法）。 */
/* 显存档位与 Python 侧 VRAM_PROFILES 是同一张表：8G 档画布上限 480P、12G 档上限 720P。
   前端只是把「实际会跑的画布」显示出来，真正的收口在 aicg3d_h3easy/nodes.py。 */
const VRAM_TIER_RESOLUTION_CAP = {
    "12G": "720P",
    "8G": "480P",
};

function vramTierResolution(node, resolution) {
    const cap = VRAM_TIER_RESOLUTION_CAP[String(getWidgetValue(node, "vram_tier", "") || "").trim()];
    const megapixels = CANVAS_MEGAPIXELS[resolution];
    const capMegapixels = cap ? CANVAS_MEGAPIXELS[cap] : null;
    if (!capMegapixels || !megapixels || megapixels <= capMegapixels) {
        return { resolution, capped: false };
    }
    const allowed = Object.keys(CANVAS_MEGAPIXELS).filter((name) => CANVAS_MEGAPIXELS[name] <= capMegapixels);
    if (!allowed.length) return { resolution: cap, capped: true };
    const best = allowed.reduce(
        (current, name) => (CANVAS_MEGAPIXELS[name] > CANVAS_MEGAPIXELS[current] ? name : current),
    );
    return { resolution: best, capped: true };
}

function sequenceCanvasSize(node) {
    const requested = canonicalOption("resolution", getWidgetValue(node, "resolution", "480P"));
    const aspectRatio = canonicalOption("aspect_ratio", getWidgetValue(node, "aspect_ratio", "16:9"));
    const { resolution, capped } = vramTierResolution(node, requested);
    const megapixels = CANVAS_MEGAPIXELS[resolution];
    const ratio = CANVAS_ASPECT_RATIOS[aspectRatio];
    if (!megapixels || !ratio) return "";
    const scale = Math.sqrt((megapixels * 1024 * 1024) / (ratio[0] * ratio[1]));
    const align = (value) => Math.max(
        CANVAS_DIMENSION_MULTIPLE,
        Math.round(value / CANVAS_DIMENSION_MULTIPLE) * CANVAS_DIMENSION_MULTIPLE,
    );
    const size = `${align(ratio[0] * scale)}x${align(ratio[1] * scale)}`;
    // 档位压了分辨率就在只读那一行写清楚，免得面板显示的尺寸和实际跑的对不上。
    return capped ? `${size}\uff08\u663e\u5b58\u6863\u4f4d\u6309 ${resolution} \u8dd1\uff09` : size;
}

function installSequenceCanvasSizeStyles() {
    let style = document.getElementById("h3-sequence-canvas-size-styles");
    if (!style) {
        style = document.createElement("style");
        style.id = "h3-sequence-canvas-size-styles";
        document.head.append(style);
    }
    style.textContent = `
      .h3-sequence-canvas-size { display:flex; align-items:center; gap:6px; width:100%; height:${SEQUENCE_CANVAS_SIZE_ROW}px; min-height:${SEQUENCE_CANVAS_SIZE_ROW}px; max-height:${SEQUENCE_CANVAS_SIZE_ROW}px; flex:0 0 ${SEQUENCE_CANVAS_SIZE_ROW}px; align-self:flex-start; box-sizing:border-box; padding:0 6px; color:var(--h3-native-widget-text,#ddd); font-size:12px; line-height:1; }
      .h3-sequence-canvas-size-label { opacity:.68; }
      .h3-sequence-canvas-size-value { font-weight:600; letter-spacing:.02em; }
    `;
}

function lockSequenceCanvasSizeRow(node) {
    const widget = node?.__h3SequenceSizeWidget;
    const row = widget?.element;
    if (!widget || !row) return false;
    const height = SEQUENCE_CANVAS_SIZE_ROW;
    widget.options ||= {};
    widget.computedHeight = height;
    if (widget._state) widget._state.computedHeight = height;
    widget.options.getMinHeight = () => height;
    widget.options.getMaxHeight = () => height;
    widget.options.getHeight = () => height;
    widget.computeLayoutSize = () => ({ minHeight: height, maxHeight: height, minWidth: 0 });
    // Vue nodes distribute extra node height across growable DOM widgets. Keep
    // this read-only row fixed so scrolling or zoom cannot turn it into a blank block.
    forEachDOMWidgetHost(row, (host) => {
        host.style.height = `${height}px`;
        host.style.minHeight = `${height}px`;
        host.style.maxHeight = `${height}px`;
        host.style.flex = `0 0 ${height}px`;
        host.style.alignSelf = "start";
        host.style.overflow = "visible";
    });
    // Vue nodes also mark the DOM widget's grid track as auto. Replace only
    // this widget's track so the following parameter rows move up immediately.
    const widgetRow = row.closest?.(".lg-node-widget")?.parentElement || null;
    const widgetGrid = widgetRow?.parentElement || null;
    const template = String(widgetGrid?.style?.gridTemplateRows || "").trim();
    if (widgetRow && widgetGrid && template) {
        const rowIndex = Array.from(widgetGrid.children).indexOf(widgetRow);
        const rows = template.split(/\s+/);
        if (rowIndex >= 0 && rowIndex < rows.length) {
            rows[rowIndex] = `${height}px`;
            widgetGrid.style.gridTemplateRows = rows.join(" ");
        }
    }
    row.style.height = `${height}px`;
    row.style.minHeight = `${height}px`;
    row.style.maxHeight = `${height}px`;
    row.style.flex = `0 0 ${height}px`;
    return true;
}

function scheduleSequenceCanvasSizeRow(node) {
    if (!node) return;
    clearTimeout(node.__h3SequenceCanvasSizeTimer);
    node.__h3SequenceCanvasSizeTimer = setTimeout(() => {
        node.__h3SequenceCanvasSizeTimer = null;
        lockSequenceCanvasSizeRow(node);
    }, 0);
}

function syncSequenceCanvasSize(node) {
    if (!node) return false;
    const value = sequenceCanvasSize(node);
    if (!value) return false;
    lockSequenceCanvasSizeRow(node);
    const target = node.__h3SequenceSizeValue;
    if (target && target.textContent !== value) target.textContent = value;
    node.__h3SequenceSizeText = value;
    return true;
}

/* 旧工作流里全局设置节点还带着 width / height 两行（`480P, 16:9, 宽, 高, 24, …`），
   现在宽高由分辨率算出来、只读显示，所以这里先把这两个值丢掉，否则后面每个控件都会错位一行。 */
function dropLegacySequenceCanvasValues(info) {
    const values = Array.isArray(info?.widgets_values) ? info.widgets_values : null;
    if (!values || values.length < 6) return false;
    const numeric = (value) => typeof value === "number"
        || (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)));
    // 新布局第 5 格已经是「衔接方式」字符串，旧布局那一格还是 fps 数字。
    if (!numeric(values[2]) || !numeric(values[3]) || !numeric(values[4])) return false;
    values.splice(2, 2);
    return true;
}

function installSequenceGlobalNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== SEQUENCE_GLOBAL_CLASS) return;
    if (nodeType.prototype.__h3SequenceGlobalInstalled) return;
    nodeType.prototype.__h3SequenceGlobalInstalled = true;
    installSequenceCanvasSizeStyles();
    const setup = (node) => {
        if (!node) return;
        localizeNodeInstance(node);
        localizeSequenceWidgets(node, SEQUENCE_GLOBAL_WIDGET_LABELS);
        configurePromptOptimizerEntryWidget(node);
        for (const input of node.inputs || []) {
            if (input.name === "h3_bundle") setLocalizedSlotLabel(input, TEXT.bundle);
            if (input.name === "sampler") setLocalizedSlotLabel(input, TEXT.externalSampler);
            if (input.name === "sigmas") setLocalizedSlotLabel(input, TEXT.externalSigmas);
        }
        const configOutput = (node.outputs || [])[0];
        if (String(configOutput?.name || "") === "sequence_config") {
            setLocalizedSlotLabel(configOutput, TEXT.sequenceConfig);
        }
        const aspectWidget = getWidget(node, "aspect_ratio");
        if (!aspectWidget) return;
        if (!node.__h3SequenceSizeWidget && typeof node.addDOMWidget === "function"
            && typeof document !== "undefined" && document.head) {
            const row = document.createElement("div");
            row.className = "h3-sequence-canvas-size";
            const label = document.createElement("span");
            label.className = "h3-sequence-canvas-size-label";
            label.textContent = TEXT.canvasSize;
            const value = document.createElement("span");
            value.className = "h3-sequence-canvas-size-value";
            row.append(label, value);
            const domWidget = node.addDOMWidget("h3_sequence_canvas_size", "h3_sequence_canvas_size", row, {
                serialize: false,
                getMinHeight: () => SEQUENCE_CANVAS_SIZE_ROW,
                getMaxHeight: () => SEQUENCE_CANVAS_SIZE_ROW,
                getHeight: () => SEQUENCE_CANVAS_SIZE_ROW,
                afterResize: () => lockSequenceCanvasSizeRow(node),
                onDraw: () => lockSequenceCanvasSizeRow(node),
            });
            if (domWidget) {
                domWidget.serialize = false;
                setWidgetOption(domWidget, "serialize", false);
                node.__h3SequenceSizeWidget = domWidget;
                lockSequenceCanvasSizeRow(node);
                node.__h3SequenceSizeValue = value;
                // 挪到「宽高比」下面，也就是原来宽 / 高两行的位置。
                const currentIndex = node.widgets?.indexOf(domWidget) ?? -1;
                if (currentIndex >= 0) {
                    node.widgets.splice(currentIndex, 1);
                    const aspectIndex = node.widgets.indexOf(aspectWidget);
                    node.widgets.splice(aspectIndex >= 0 ? aspectIndex + 1 : node.widgets.length, 0, domWidget);
                    node._widgetSlotsDirty = true;
                    refreshVueNodeWidgets(node);
                }
            }
        }
        for (const name of ["resolution", "aspect_ratio", "vram_tier"]) {
            const widget = getWidget(node, name);
            if (!widget || widget.__h3SequenceSizeBound) continue;
            widget.__h3SequenceSizeBound = true;
            const originalCallback = widget.callback;
            widget.callback = function onSequenceCanvasChanged() {
                const result = originalCallback?.apply(this, arguments);
                syncSequenceCanvasSize(node);
                node.setDirtyCanvas?.(true, true);
                return result;
            };
        }
        syncSequenceCanvasSize(node);
    };
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3SequenceGlobal() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3SequenceGlobal(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalResize = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function onResizeH3SequenceGlobal(size) {
        const result = originalResize?.apply(this, arguments);
        scheduleSequenceCanvasSizeRow(this);
        return result;
    };
    const originalRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function onRemovedH3SequenceGlobal() {
        if (this.__h3SequenceCanvasSizeTimer) clearTimeout(this.__h3SequenceCanvasSizeTimer);
        this.__h3SequenceCanvasSizeTimer = null;
        return originalRemoved?.apply(this, arguments);
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3SequenceGlobal(info) {
        dropLegacySequenceCanvasValues(info);
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        return result;
    };
}

function installNode(nodeType, nodeData) {
    if (![NODE_CLASS, CONTEXT_SEGMENTS_CLASS, SELECTED_VIDEO_CONTEXT_CLASS].includes(h3ClassName(nodeData?.name))) return;
    // Strip the virtual-wire transport fields from every frontend definition
    // before a node instance can be constructed. Execution still receives
    // them through the prompt patch and the Python INPUT_TYPES declaration.
    pruneTransportInputs(nodeData);
    if (nodeType?.nodeData && nodeType.nodeData !== nodeData) pruneTransportInputs(nodeType.nodeData);
    if (nodeType?.prototype?.constructor?.nodeData && nodeType.prototype.constructor.nodeData !== nodeData) {
        pruneTransportInputs(nodeType.prototype.constructor.nodeData);
    }
    const installedMarker = h3ClassName(nodeData?.name) === CONTEXT_SEGMENTS_CLASS
        ? "__h3ContextSegmentsNodeInstalled"
        : h3ClassName(nodeData?.name) === SELECTED_VIDEO_CONTEXT_CLASS
            ? "__h3SelectedVideoContextNodeInstalled"
            : "__h3EasyNodeInstalled";
    if (nodeType.prototype[installedMarker]) return;
    nodeType.prototype[installedMarker] = true;

    // 旧工作流按 [model, h3_context] 保存输出槽位；后端定义已对调成 [h3_context, model]，
    // 载入时把本节点出站连线的 origin_slot 按 0↔1 迁移到新下标。
    nodeType.__h3MigrateLegacyModelContextLinkSlots = (node) => {
        if (!node?.__h3ModelContextLinkSlotsNeedMigration) return;
        const graph = node.graph || app.graph;
        const slotMap = node.__h3ModelContextSlotMap || { 0: 1, 1: 0 };
        const rawLinks = graph?.links;
        const entries = Array.isArray(rawLinks)
            ? rawLinks
            : rawLinks instanceof Map
                ? [...rawLinks.values()]
                : rawLinks && typeof rawLinks === "object" ? Object.values(rawLinks) : [];
        let changed = false;
        for (const link of entries) {
            if (!link) continue;
            const originId = Number(Array.isArray(link)
                ? link[1]
                : link.origin_id ?? link.originId ?? link.from_id ?? link.fromId);
            if (originId !== Number(node.id)) continue;
            const originSlot = Number(Array.isArray(link)
                ? link[2]
                : link.origin_slot ?? link.originSlot ?? link.from_slot ?? link.fromSlot);
            if (!Object.prototype.hasOwnProperty.call(slotMap, originSlot)) continue;
            const nextSlot = Number(slotMap[originSlot]);
            if (!Number.isInteger(nextSlot) || nextSlot === originSlot) continue;
            if (Array.isArray(link)) {
                link[2] = nextSlot;
            } else {
                setNativeLinkOriginSlot(link, nextSlot);
            }
            changed = true;
        }
        delete node.__h3ModelContextLinkSlotsNeedMigration;
        delete node.__h3ModelContextSlotMap;
        if (changed) {
            node.setDirtyCanvas?.(true, true);
            graph?.setDirtyCanvas?.(true, true);
            graph?.change?.();
        }
    };

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3Easy() {
        const result = originalCreated?.apply(this, arguments);
        this.properties ||= {};
        ensureLinks(this);
        normalizeLinks(this);
        pruneTransportInputsFromNode(this, { force: true });
        normalizeLinks(this);
        localizeNodeInstance(this);
        bindPromptOptimizerWidgetCallbacks(this);
        syncModeWidgets(this);
        patchCanvas();
        installQuickCreateCapture(app.canvas);
        installPromptEditorSoon(this);
        const modeWidget = getWidget(this, "mode");
        if (modeWidget) {
            const originalCallback = modeWidget.callback;
            modeWidget.callback = (value) => {
                originalCallback?.call(modeWidget, value);
                pruneLinksForMode(this);
                syncModeWidgets(this);
                syncEditorMode(this);
                renderEditorFromNode(this);
                requestMentionPreviewRefresh();
                repairNodeLayout(this);
                this.setDirtyCanvas?.(true, true);
            };
        }
        const audioModeWidget = getWidget(this, "audio_mode");
        if (audioModeWidget && !audioModeWidget.__h3ConditionalCallbackBound) {
            audioModeWidget.__h3ConditionalCallbackBound = true;
            const originalCallback = audioModeWidget.callback;
            audioModeWidget.callback = (value) => {
                originalCallback?.call(audioModeWidget, value);
                syncModeWidgets(this);
                this.setDirtyCanvas?.(true, true);
            };
        }
        const continuityWidget = getWidget(this, "continuity_mode");
        if (continuityWidget && !continuityWidget.__h3ConditionalCallbackBound) {
            continuityWidget.__h3ConditionalCallbackBound = true;
            const originalCallback = continuityWidget.callback;
            continuityWidget.callback = (value) => {
                originalCallback?.call(continuityWidget, value);
                syncModeWidgets(this);
                repairNodeLayout(this);
                this.setDirtyCanvas?.(true, true);
            };
        }
        const selectedSegmentModeWidget = getWidget(this, "segment_mode");
        if (selectedSegmentModeWidget && !selectedSegmentModeWidget.__h3ConditionalCallbackBound) {
            selectedSegmentModeWidget.__h3ConditionalCallbackBound = true;
            const originalCallback = selectedSegmentModeWidget.callback;
            selectedSegmentModeWidget.callback = (value) => {
                originalCallback?.call(selectedSegmentModeWidget, value);
                syncModeWidgets(this);
                repairNodeLayout(this);
                this.setDirtyCanvas?.(true, true);
                app.graph?.change?.();
            };
        }
        const resolutionWidget = getWidget(this, "resolution");
        if (resolutionWidget && !resolutionWidget.__h3ConditionalCallbackBound) {
            resolutionWidget.__h3ConditionalCallbackBound = true;
            const originalCallback = resolutionWidget.callback;
            resolutionWidget.callback = (value) => {
                originalCallback?.call(resolutionWidget, value);
                syncModeWidgets(this);
                repairNodeLayout(this);
                this.setDirtyCanvas?.(true, true);
            };
        }
    const advancedWidget = getWidget(this, "advanced");
    if (advancedWidget && !advancedWidget.__h3ConditionalCallbackBound) {
        advancedWidget.__h3ConditionalCallbackBound = true;
        const originalCallback = advancedWidget.callback;
        advancedWidget.callback = (value) => {
            originalCallback?.call(advancedWidget, value);
            syncModeWidgets(this);
            repairNodeLayout(this);
            this.setDirtyCanvas?.(true, true);
        };
    }
    const digitalHumanRifeWidget = getWidget(this, "digital_human_rife");
    if (digitalHumanRifeWidget && !digitalHumanRifeWidget.__h3ConditionalCallbackBound) {
        digitalHumanRifeWidget.__h3ConditionalCallbackBound = true;
        const originalCallback = digitalHumanRifeWidget.callback;
        digitalHumanRifeWidget.callback = (value) => {
            originalCallback?.call(digitalHumanRifeWidget, value);
            syncModeWidgets(this);
            repairNodeLayout(this);
            this.setDirtyCanvas?.(true, true);
        };
    }
    const referenceMentionWidget = getWidget(this, "reference_mention_mode");
        const swapModeWidget = getWidget(this, "video_reference");
        const replacementTargetWidget = getWidget(this, "replacement_target");
        if (replacementTargetWidget && !replacementTargetWidget.__h3ConditionalCallbackBound) {
            replacementTargetWidget.__h3ConditionalCallbackBound = true;
            const originalCallback = replacementTargetWidget.callback;
            replacementTargetWidget.callback = (value) => {
                originalCallback?.call(replacementTargetWidget, value);
                syncSimpleSwapSettings(this);
                localizeNodeInstance(this);
                syncModeWidgets(this);
                repairNodeLayout(this);
                this.setDirtyCanvas?.(true, true);
                app.graph?.change?.();
            };
        }
        const replacementDescriptionWidget = getWidget(this, "replacement_description");
        if (replacementDescriptionWidget && !replacementDescriptionWidget.__h3ConditionalCallbackBound) {
            replacementDescriptionWidget.__h3ConditionalCallbackBound = true;
            const originalCallback = replacementDescriptionWidget.callback;
            replacementDescriptionWidget.callback = (value) => {
                originalCallback?.call(replacementDescriptionWidget, value);
                syncSimpleSwapSettings(this);
                this.setDirtyCanvas?.(true, true);
                app.graph?.change?.();
            };
        }
        if (swapModeWidget && !swapModeWidget.__h3ConditionalCallbackBound) {
            swapModeWidget.__h3ConditionalCallbackBound = true;
            const originalCallback = swapModeWidget.callback;
            swapModeWidget.callback = (value) => {
                originalCallback?.call(swapModeWidget, value);
                syncModeWidgets(this);
                repairNodeLayout(this);
                this.setDirtyCanvas?.(true, true);
            };
        }
        if (referenceMentionWidget && !referenceMentionWidget.__h3ConditionalCallbackBound) {
            referenceMentionWidget.__h3ConditionalCallbackBound = true;
            const originalCallback = referenceMentionWidget.callback;
            referenceMentionWidget.callback = (value) => {
                originalCallback?.call(referenceMentionWidget, value);
                syncModeWidgets(this);
                renderEditorFromNode(this);
                requestMentionPreviewRefresh();
                repairNodeLayout(this);
                this.setDirtyCanvas?.(true, true);
            };
        }
        return result;
    };

    const originalConnectInput = nodeType.prototype.onConnectInput;
    nodeType.prototype.onConnectInput = function onConnectInputH3Easy(inputIndex, type, output, originNode, originSlot) {
        if (rejectsMixedMediaConnection(this, inputIndex, output, originNode, originSlot)) return false;
        return originalConnectInput?.apply(this, arguments);
    };

    const originalExecuted = nodeType.prototype.onExecuted;
    nodeType.prototype.onExecuted = function onExecutedH3Easy(message) {
        const result = originalExecuted?.apply(this, arguments);
        applyRuntimePromptOptimization(this, message);
        return result;
    };

    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3Easy(graph) {
        const result = originalAdded?.apply(this, arguments);
        this.properties ||= {};
        ensureLinks(this);
        normalizeLinks(this);
        pruneTransportInputsFromNode(this, { force: true });
        normalizeLinks(this);
        localizeNodeInstance(this);
        bindPromptOptimizerWidgetCallbacks(this);
        // A workflow-tab activation is a restore operation. Its serialized or
        // previously stable size is already authoritative, so reapplying the
        // same widget visibility must not add/subtract rows again.
        repairLegacyDigitalHumanRifeValues(this);
        syncModeWidgets(this, { adjustHeight: false });
        repairNodeLayout(this);
        return result;
    };

    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3Easy(info) {
        const configuredSize = Array.isArray(info?.size) && info.size.length >= 2
            ? [Number(info.size[0]), Number(info.size[1])]
            : null;
        // 旧工作流输出元数据顺序为 [model, h3_context]；后端已对调成 [h3_context, model]，
        // 在原始 configure 按下标配对前先把保存的输出元数据重排到新顺序，并登记连线槽位迁移。
        const legacyModelContextOrder = Array.isArray(info?.outputs) && info.outputs.length >= 2
            && String(info.outputs[0]?.name || "").toLowerCase() === "model"
            && String(info.outputs[1]?.name || "").toLowerCase() === "h3_context";
        if (legacyModelContextOrder) {
            [info.outputs[0], info.outputs[1]] = [info.outputs[1], info.outputs[0]];
            this.__h3ModelContextSlotMap = { 0: 1, 1: 0 };
            this.__h3ModelContextLinkSlotsNeedMigration = true;
        }
        const result = originalConfigure?.apply(this, arguments);
        if (configuredSize && configuredSize.every(Number.isFinite)) {
            // Adding/replacing the DOM prompt editor may make ComfyUI expand
            // the node to its calculated minimum. Restore the exact workflow
            // size after the editor is mounted instead of accumulating that
            // minimum every time the workflow tab is activated.
            this.__h3EditorStableSize = configuredSize;
        }
        if (info?.properties?.[PROMPT_DOC_PROP]) {
            this.properties ||= {};
            this.properties[PROMPT_DOC_PROP] = info.properties[PROMPT_DOC_PROP];
        }
        if (info?.properties?.[PROMPT_VIEW_PROP]) {
            this.properties ||= {};
            this.properties[PROMPT_VIEW_PROP] = info.properties[PROMPT_VIEW_PROP];
        }
        if (info?.properties?.[PROMPT_AUTO_MARKER_PROP]) {
            this.properties ||= {};
            this.properties[PROMPT_AUTO_MARKER_PROP] = info.properties[PROMPT_AUTO_MARKER_PROP];
        }
        if (info?.properties && Object.prototype.hasOwnProperty.call(info.properties, SIMPLE_SWAP_UI_PROP)) {
            this.properties ||= {};
            this.properties[SIMPLE_SWAP_UI_PROP] = info.properties[SIMPLE_SWAP_UI_PROP] === true;
        }
        repairConfiguredWidgetValues(this, info);
        repairLegacyDigitalHumanRifeValues(this, info);
        normalizeLinks(this);
        pruneTransportInputsFromNode(this, { force: true });
        normalizeLinks(this);
        reindexNativeInputLinks(this);
        scheduleNativeInputLinkReindex(this);
        localizeNodeInstance(this);
        bindPromptOptimizerWidgetCallbacks(this);
        syncModeWidgets(this, { adjustHeight: false });
        renderEditorFromNode(this);
        resetPromptHistory(this);
        syncEditorMode(this);
        requestMentionPreviewRefresh();
        installPromptEditorSoon(this);
        if (this.__h3Editor && restorePromptEditorStableSize(this)) repairNodeLayout(this);
        repairNodeLayout(this);
        const mediaInputIndex = getMediaInputIndex(this);
        if (mediaInputIndex >= 0 && this.inputs?.[mediaInputIndex]?.link != null) {
            enforceMediaInputExclusivity(this);
            scheduleNativeMediaConnectionConversion(this, mediaInputIndex);
        }
        return result;
    };

    const originalConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function onConnectionsChangeH3Easy(type, index, connected, linkInfo) {
        const result = originalConnectionsChange?.apply(this, arguments);
        const inputIndex = Number(index);
        const input = this.inputs?.[Number.isFinite(inputIndex) ? inputIndex : -1];
        if (String(input?.name || "") === "prompt") {
            syncPromptExternalConnectionState(this);
            globalThis.requestAnimationFrame?.(() => syncPromptExternalConnectionState(this));
        }
        if (connected && !this.__h3VirtualWireClearing && /^media(?:_\d+)?$/i.test(String(input?.name || ""))) {
            syncTextOnlyMediaSource(this);
            if (this.inputs?.[inputIndex]?.link == null) return result;
            enforceMediaInputExclusivity(this);
            scheduleNativeMediaConnectionConversion(this, inputIndex, linkInfo);
        }
        return result;
    };

    const originalSerialize = nodeType.prototype.onSerialize;
    nodeType.prototype.onSerialize = function onSerializeH3Easy(info) {
        if (this.__h3Editor) syncPromptFromEditor(this, false);
        const result = originalSerialize?.apply(this, arguments);
        if (info && this.properties?.[PROMPT_DOC_PROP]) {
            info.properties ||= {};
            info.properties[PROMPT_DOC_PROP] = this.properties[PROMPT_DOC_PROP];
        }
        if (info && this.properties?.[PROMPT_VIEW_PROP]) {
            info.properties ||= {};
            info.properties[PROMPT_VIEW_PROP] = this.properties[PROMPT_VIEW_PROP];
        }
        if (info && this.properties?.[PROMPT_AUTO_MARKER_PROP]) {
            info.properties ||= {};
            info.properties[PROMPT_AUTO_MARKER_PROP] = this.properties[PROMPT_AUTO_MARKER_PROP];
        }
        if (info && this.properties?.[SIMPLE_SWAP_UI_PROP] === true) {
            info.properties ||= {};
            info.properties[SIMPLE_SWAP_UI_PROP] = true;
        }
        return result;
    };

    const originalDraw = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function onDrawForegroundH3Easy(ctx) {
        const result = originalDraw?.apply(this, arguments);
        if (!this.__h3Editor && !this.__h3PromptInstallPending && !this.__h3PromptInstallRetry) installPromptEditorSoon(this);
        return result;
    };

    const originalRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function onRemovedH3Easy() {
        if (Array.isArray(this.size) && this.size.length >= 2) this.__h3EditorStableSize = [...this.size];
        cancelPromptOptimization(this);
        clearPromptOptimizerStatusTimers(this);
        closeMentionMenu(this);
        if (this.__h3PromptInstallRetry) clearTimeout(this.__h3PromptInstallRetry);
        this.__h3PromptInstallRetry = null;
        this.__h3PromptInstallPending = false;
        this.__h3PromptInstallAttempts = 0;
        this.__h3PromptInstallNextAt = 0;
        this.__h3EditorWrap?.remove?.();
        this.__h3Editor = null;
        this.__h3EditorWrap = null;
        this.__h3PromptEditorTools = null;
        this.__h3PromptViewButton = null;
        this.__h3RawPromptNeedsSync = false;
        this.__h3PromptOptimizerStatus = null;
        this.__h3PromptOptimizerStatusText = null;
        removePromptEditorWidgets(this);
        this.__h3DomWidget = null;
        return originalRemoved?.apply(this, arguments);
    };
}

function installLoaderNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== LOADER_CLASS) return;
    if (nodeType.prototype.__h3EasyLoaderInstalled) return;
    nodeType.prototype.__h3EasyLoaderInstalled = true;
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3Loader() {
        const result = originalCreated?.apply(this, arguments);
        localizeNodeInstance(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3Loader(info) {
        const result = originalConfigure?.apply(this, arguments);
        localizeNodeInstance(this);
        return result;
    };
}

function installAdapterNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== ADAPTER_CLASS) return;
    if (nodeType.prototype.__h3EasyAdapterInstalled) return;
    nodeType.prototype.__h3EasyAdapterInstalled = true;
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3Adapter() {
        const result = originalCreated?.apply(this, arguments);
        localizeNodeInstance(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3Adapter(info) {
        const result = originalConfigure?.apply(this, arguments);
        localizeNodeInstance(this);
        return result;
    };
}

function installOutputNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== OUTPUT_CLASS) return;
    if (nodeType.prototype.__h3EasyOutputInstalled) return;
    nodeType.prototype.__h3EasyOutputInstalled = true;
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3Output() {
        const result = originalCreated?.apply(this, arguments);
        localizeNodeInstance(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3Output(info) {
        const result = originalConfigure?.apply(this, arguments);
        localizeNodeInstance(this);
        return result;
    };
}

function installSegmentRefineNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== SEGMENT_REFINE_CLASS) return;
    const installedMarker = "__h3SegmentRefineInstalled";
    if (nodeType.prototype[installedMarker]) return;
    nodeType.prototype[installedMarker] = true;

    const setup = (node, adjustHeight = true) => {
        if (!node) return;
        localizeNodeInstance(node);
        const mode = getWidget(node, "refine_mode");
        if (mode && !mode.__h3RefineModeBound) {
            mode.__h3RefineModeBound = true;
            const originalCallback = mode.callback;
            mode.callback = (value) => {
                originalCallback?.call(mode, value);
                syncSegmentRefineWidgets(node);
                node.setDirtyCanvas?.(true, true);
            };
        }
        const execution = getWidget(node, "refine_execution");
        if (execution && !execution.__h3RefineExecutionBound) {
            execution.__h3RefineExecutionBound = true;
            const originalCallback = execution.callback;
            execution.callback = (value) => {
                originalCallback?.call(execution, value);
                syncSegmentRefineWidgets(node);
                node.setDirtyCanvas?.(true, true);
            };
        }
        syncSegmentRefineWidgets(node, { adjustHeight });
    };

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3SegmentRefine() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3SegmentRefine(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this, false);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3SegmentRefine(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this, false);
        return result;
    };
}

function installSegmentStepNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== SEGMENT_STEP_CLASS) return;
    const installedMarker = "__h3SegmentStepInstalled";
    if (nodeType.prototype[installedMarker]) return;
    nodeType.prototype[installedMarker] = true;

    const setup = (node) => {
        if (!node) return;
        localizeNodeInstance(node);
    };

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3SegmentStep() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3SegmentStep(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3SegmentStep(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        return result;
    };
}

function installSegmentSampleSetupNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== SEGMENT_SAMPLE_SETUP_CLASS) return;
    const installedMarker = "__h3SegmentSampleSetupInstalled";
    if (nodeType.prototype[installedMarker]) return;
    nodeType.prototype[installedMarker] = true;
    const setup = (node) => {
        if (!node) return;
        localizeNodeInstance(node);
    };
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3SegmentSampleSetup() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3SegmentSampleSetup(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3SegmentSampleSetup(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        return result;
    };
}

function installSegmentCollectNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== SEGMENT_COLLECT_CLASS) return;
    const installedMarker = "__h3SegmentCollectInstalled";
    if (nodeType.prototype[installedMarker]) return;
    nodeType.prototype[installedMarker] = true;

    const setup = (node) => {
        if (!node) return;
        localizeNodeInstance(node);
    };
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3SegmentCollect() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3SegmentCollect(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3SegmentCollect(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function onConnectionsChangeH3SegmentCollect() {
        const result = originalConnectionsChange?.apply(this, arguments);
        localizeNodeInstance(this);
        return result;
    };
}

function mediaLoaderReadState(node) {
    const state = mediaLoaderState(node);
    return {
        images: [...state.images],
        audios: [...state.audios],
        videos: [...state.videos],
    };
}

function mediaLoaderTrimMapFromRawState(rawState) {
    const result = { image: {}, audio: {}, video: {} };
    for (const group of MEDIA_LOADER_GROUPS) {
        for (const entry of rawState?.[group.key] || []) {
            const trim = {};
            for (const key of ["start", "end", "duration"]) {
                const value = Number(entry?.[key]);
                if (Number.isFinite(value) && value >= 0) trim[key] = value;
            }
            if (trim.end != null && trim.end <= (trim.start || 0)) delete trim.end;
            if (Object.keys(trim).length) result[group.type][entry.filename] = trim;
        }
    }
    return result;
}

function mediaLoaderSerializedEntry(filename, type, trimMap) {
    const trim = trimMap?.[type]?.[filename];
    return trim && Object.keys(trim).length ? { filename, ...trim } : { filename };
}

function mediaLoaderWriteState(node, state, options = {}) {
    const unique = (values) => [...new Set((Array.isArray(values) ? values : []).map((value) => mediaLoaderNormalizeFilename(value)).filter(Boolean))];
    const trimMap = options.trimMap || mediaLoaderTrimMapFromRawState(options.rawState || mediaLoaderRawState(node));
    const value = JSON.stringify({
        images: unique(state.images).map((filename) => mediaLoaderSerializedEntry(filename, "image", trimMap)),
        audios: unique(state.audios).map((filename) => mediaLoaderSerializedEntry(filename, "audio", trimMap)),
        videos: unique(state.videos).map((filename) => mediaLoaderSerializedEntry(filename, "video", trimMap)),
    });
    const widget = mediaLoaderStorageWidget(node);
    if (!widget) return;
    widget.value = value;
    if (widget._state) widget._state.value = value;
    node.properties ||= {};
    if (isSequenceSegmentNode(node)) {
        const inherited = options.inherited === true;
        node.properties.minimax_h3_inline_media_state = value;
        node.properties.minimax_h3_inline_media_owned = !inherited;
        node.properties.minimax_h3_inline_media_inherited = inherited;
    } else {
        node.properties.media_loader_state = value;
    }
    node.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    if (options.notify !== false) app.graph?.change?.();
    requestMentionPreviewRefresh();
    if (options.propagate !== false) scheduleSequenceResourcePropagation(node);
    scheduleMissingMediaValidation({ prompt: false, delay: 1200 });
}

function mediaStateHasItems(state) {
    return Boolean(state && MEDIA_LOADER_GROUPS.some((group) => (state[group.key] || []).length > 0));
}

function sequenceSegmentHasOwnMedia(node) {
    return isSequenceSegmentNode(node)
        && node?.properties?.minimax_h3_inline_media_owned === true
        && mediaStateHasItems(mediaLoaderState(node));
}

function sequenceSegmentEffectiveMediaState(node, seen = new Set()) {
    if (!isSequenceSegmentNode(node) || seen.has(node)) return { images: [], audios: [], videos: [] };
    seen.add(node);
    if (sequenceSegmentHasOwnMedia(node)) return mediaLoaderReadState(node);
    const native = getNativeMediaBridgeLink(node);
    const loader = native ? app.graph?.getNodeById?.(Number(native.source_id)) : null;
    if (loader && isMediaLoader(loader) && mediaStateHasItems(mediaLoaderState(loader))) {
        return mediaLoaderReadState(loader);
    }
    return sequenceSegmentEffectiveMediaState(previousSequenceSegment(node), seen);
}

function sequenceSegmentOrdinal(node) {
    let ordinal = 1;
    const seen = new Set();
    let current = node;
    while (current && !seen.has(current)) {
        seen.add(current);
        const previous = previousSequenceSegment(current);
        if (!previous) break;
        ordinal += 1;
        current = previous;
    }
    return ordinal;
}

function sequenceSegmentEffectiveMediaSource(node, seen = new Set()) {
    if (!isSequenceSegmentNode(node) || seen.has(node)) return null;
    seen.add(node);
    if (sequenceSegmentHasOwnMedia(node)) return node;
    const native = getNativeMediaBridgeLink(node);
    const loader = native ? app.graph?.getNodeById?.(Number(native.source_id)) : null;
    if (loader && isMediaLoader(loader) && mediaStateHasItems(mediaLoaderState(loader))) return loader;
    return sequenceSegmentEffectiveMediaSource(previousSequenceSegment(node), seen);
}

const MISSING_MEDIA_VALIDATE_ENDPOINT = "/aicg3d/api/media/validate";
let missingMediaValidationTimer = null;
let missingMediaValidationGeneration = 0;
let missingMediaPromptSignature = "";

function refreshMediaLoaderMissingIndicator(node) {
    const count = Array.isArray(node?.__h3MissingMedia) ? node.__h3MissingMedia.length : 0;
    if (node?.__h3MediaLoaderTitle) {
        node.__h3MediaLoaderTitle.textContent = count ? `${TEXT.mediaLoaderAll} · ${TEXT.mediaLoaderMissing} ${count}` : TEXT.mediaLoaderAll;
    }
    node?.__h3MediaLoaderPanel?.classList?.toggle("has-missing", count > 0);
}

function refreshSequenceMissingMediaIndicator(node) {
    const count = Array.isArray(node?.__h3MissingMedia) ? node.__h3MissingMedia.length : 0;
    const button = node?.__h3SequenceResourceButton;
    if (button) {
        button.textContent = count ? `${TEXT.mediaLoaderMissing} ${count}` : "添加资源库";
        button.title = count
            ? node.__h3MissingMedia.map((item) => `${item.kind}: ${item.filename}`).join("\n")
            : "添加资源库";
        button.style.borderColor = count ? "#a45151" : "#56657a";
        button.style.background = count ? "#5b2b2b" : "#273244";
    }
    refreshMediaLoaderMissingIndicator(node);
}

function missingMediaEntryKey(entry) {
    return `${String(entry?.kind || "")}\u0000${String(entry?.filename || "")}`;
}

function mediaMissingEntriesForNode(node) {
    const entries = [];
    const state = mediaLoaderReadState(node);
    for (const group of MEDIA_LOADER_GROUPS) {
        for (const filename of state[group.key] || []) entries.push({ kind: group.type, filename });
    }
    return entries;
}

function clearMissingMediaMarks(nodes) {
    for (const node of nodes) {
        delete node.__h3MissingMedia;
        if (isSequenceSegmentNode(node)) refreshSequenceMissingMediaIndicator(node);
        if (isMediaLoader(node)) refreshMediaLoaderMissingIndicator(node);
    }
}

function removeMissingMediaFromOwner(owner, missing) {
    if (!owner || !Array.isArray(missing) || !missing.length) return 0;
    const missingKeys = new Set(missing.map(missingMediaEntryKey));
    const state = mediaLoaderReadState(owner);
    let removed = 0;
    for (const group of MEDIA_LOADER_GROUPS) {
        state[group.key] = (state[group.key] || []).filter((filename) => {
            const drop = missingKeys.has(missingMediaEntryKey({ kind: group.type, filename }));
            if (drop) removed += 1;
            return !drop;
        });
    }
    if (!removed) return 0;
    mediaLoaderWriteState(owner, state, isSequenceSegmentNode(owner) ? { inherited: false } : {});
    if (owner.__h3MediaLoaderPanel) mediaLoaderRender(owner);
    return removed;
}

function affectedSequenceOrdinals(owner, segments) {
    const result = new Set();
    const ownerId = String(owner?.id ?? "");
    for (const segment of segments) {
        let current = segment;
        const seen = new Set();
        while (current && !seen.has(current)) {
            seen.add(current);
            if (isSequenceSegmentNode(owner) && String(current.id) === ownerId) {
                result.add(sequenceSegmentOrdinal(segment));
                break;
            }
            if (isMediaLoader(owner) && sequenceSegmentHasOwnMedia(current)) break;
            const native = getNativeMediaBridgeLink(current);
            if (isMediaLoader(owner) && String(native?.source_id ?? "") === ownerId) {
                result.add(sequenceSegmentOrdinal(segment));
                break;
            }
            current = previousSequenceSegment(current);
        }
    }
    return result;
}

function missingMediaReport(owner, affected, missing) {

    const ordinals = [...new Set(affected)].sort((left, right) => left - right);
    const scope = isMediaLoader(owner)
        ? (ordinals.length ? `素材资源库（视频段落 ${ordinals.join("、")}）` : "素材资源库")
        : `视频段落 ${(ordinals.length ? ordinals : [sequenceSegmentOrdinal(owner)]).join("、")}`;
    const details = missing.slice(0, 8).map((item) => {
        const basename = String(item.filename || "").split("/").pop() || item.filename;
        return `${item.kind === "image" ? TEXT.image : item.kind === "video" ? TEXT.video : TEXT.audio} ${basename}`;
    });
    if (missing.length > details.length) details.push(`等 ${missing.length} 个`);
    return `${scope}：${details.join("、")}`;
}

async function validateMissingMediaNow({ prompt = true } = {}) {
    const graph = app.graph;
    const nodes = graph?._nodes || graph?.nodes || [];
    const segments = nodes.filter(isSequenceSegmentNode);
    const ownerMap = new Map();
    for (const node of nodes) {
        if (!isMediaLoader(node)) continue;
        if (mediaStateHasItems(mediaLoaderState(node))) ownerMap.set(String(node.id), node);
    }
    for (const node of segments) {
        if (sequenceSegmentHasOwnMedia(node)) ownerMap.set(String(node.id), node);
    }

    const files = [];
    for (const [ownerId, owner] of ownerMap) {
        for (const entry of mediaMissingEntriesForNode(owner)) files.push({ owner_id: ownerId, ...entry });
    }
    if (!files.length) {
        clearMissingMediaMarks(nodes);
        missingMediaPromptSignature = "";
        return [];
    }

    const generation = ++missingMediaValidationGeneration;
    let response;
    try {
        response = await api.fetchApi(MISSING_MEDIA_VALIDATE_ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ files }),
        });
    } catch (error) {
        console.warn("[AICG3D] 素材缺失检查失败", error);
        return [];
    }
    if (!response?.ok || generation !== missingMediaValidationGeneration) return [];
    const payload = await response.json().catch(() => ({}));
    const missing = Array.isArray(payload.missing) ? payload.missing : [];

    clearMissingMediaMarks(nodes);
    if (!missing.length) {
        missingMediaPromptSignature = "";
        return [];
    }

    const byOwner = new Map();
    for (const item of missing) {
        const ownerId = String(item.owner_id || "");
        if (!byOwner.has(ownerId)) byOwner.set(ownerId, []);
        byOwner.get(ownerId).push(item);
    }

    const reports = [];
    for (const [ownerIdText, ownerMissing] of byOwner) {
        const owner = ownerMap.get(ownerIdText);
        if (!owner) continue;
        const affected = affectedSequenceOrdinals(owner, segments);
        owner.__h3MissingMedia = ownerMissing;
        if (isSequenceSegmentNode(owner)) refreshSequenceMissingMediaIndicator(owner);
        if (isMediaLoader(owner)) refreshMediaLoaderMissingIndicator(owner);
        if (owner.__h3MediaLoaderPanel) mediaLoaderRender(owner);
        for (const segment of segments) {
            if (sequenceSegmentEffectiveMediaSource(segment) === owner) {
                segment.__h3MissingMedia = ownerMissing;
                refreshSequenceMissingMediaIndicator(segment);
                if (segment.__h3MediaLoaderPanel) mediaLoaderRender(segment);
            }
        }
        reports.push({ owner, affected, missing: ownerMissing, text: missingMediaReport(owner, affected, ownerMissing) });
    }

    const signature = reports.map((item) => item.text).join("\n");
    if (prompt && signature !== missingMediaPromptSignature) {
        missingMediaPromptSignature = signature;
        const message = `检测到工作流里有无法加载的素材：\n\n${reports.map((item) => `• ${item.text}`).join("\n")}\n\n点“确定”会自动移除这些缺失素材；点“取消”则保留红色标记，便于手动替换。`;
        if (globalThis.confirm?.(message)) {
            let removed = 0;
            for (const report of reports) removed += removeMissingMediaFromOwner(report.owner, report.missing);
            toast(`已清理 ${removed} 个缺失素材引用`, removed ? "ok" : "warn");
            setTimeout(() => scheduleMissingMediaValidation({ prompt: false }), 500);
            return missing;
        }
    }
    toast(`素材缺失：${reports.map((item) => item.text).join("；")}`, "warn");
    return missing;
}

function scheduleMissingMediaValidation({ prompt = true, delay = 900 } = {}) {
    if (missingMediaValidationTimer) clearTimeout(missingMediaValidationTimer);
    missingMediaValidationTimer = setTimeout(() => {
        missingMediaValidationTimer = null;
        validateMissingMediaNow({ prompt }).catch((error) => console.warn("[AICG3D] 素材缺失检查异常", error));
    }, Math.max(0, Number(delay) || 0));
}
function sequenceMediaStateValue(state, trimMap = null) {
    const normalize = (values) => [...new Set((Array.isArray(values) ? values : []).map((value) => mediaLoaderNormalizeFilename(value)).filter(Boolean))];
    return JSON.stringify({
        images: normalize(state?.images).map((filename) => mediaLoaderSerializedEntry(filename, "image", trimMap)),
        audios: normalize(state?.audios).map((filename) => mediaLoaderSerializedEntry(filename, "audio", trimMap)),
        videos: normalize(state?.videos).map((filename) => mediaLoaderSerializedEntry(filename, "video", trimMap)),
    });
}

function propagateSequenceResourceLibrary(start) {
    if (!start) return 0;
    if (isMediaLoader(start)) {
        const targets = aicg3dPromptTargets(start).filter(isSequenceSegmentNode);
        return targets.reduce((count, node) => count + propagateSequenceResourceLibrary(node), 0);
    }
    if (!isSequenceSegmentNode(start)) return 0;
    let state = sequenceSegmentEffectiveMediaState(start);
    const initialStateSource = sequenceSegmentEffectiveMediaSource(start);
    let trimMap = mediaLoaderTrimMapFromRawState(mediaLoaderRawState(initialStateSource || start));
    let current = start;
    let changed = 0;
    const seen = new Set();
    while (current && !seen.has(current)) {
        seen.add(current);
        if (sequenceSegmentHasOwnMedia(current)) {
            state = mediaLoaderReadState(current);
            trimMap = mediaLoaderTrimMapFromRawState(mediaLoaderRawState(current));
        } else {
            const native = getNativeMediaBridgeLink(current);
            const loader = native ? app.graph?.getNodeById?.(Number(native.source_id)) : null;
            if (loader && isMediaLoader(loader)) {
                state = mediaLoaderReadState(loader);
                trimMap = mediaLoaderTrimMapFromRawState(mediaLoaderRawState(loader));
            }
            const widget = mediaLoaderStorageWidget(current);
            const nextValue = sequenceMediaStateValue(state, trimMap);
            if (widget && String(widget.value || "") !== nextValue) {
                mediaLoaderWriteState(current, state, { inherited: true, trimMap, propagate: false, notify: false });
                if (current.__h3MediaLoaderPanel) mediaLoaderRender(current);
                changed += 1;
            }
        }
        current = nextSequenceSegmentNode(current, (app.graph?._nodes || app.graph?.nodes || []).filter(isSequenceSegmentNode));
    }
    return changed;
}

function scheduleSequenceResourcePropagation(start) {
    if (!start) return;
    if (start.__h3SequenceMediaPropagationTimer) clearTimeout(start.__h3SequenceMediaPropagationTimer);
    let attempts = 0;
    const apply = () => {
        start.__h3SequenceMediaPropagationTimer = null;
        const changed = propagateSequenceResourceLibrary(start);
        if (changed > 0 || attempts >= 5) return;
        attempts += 1;
        start.__h3SequenceMediaPropagationTimer = setTimeout(apply, 100 * attempts);
    };
    start.__h3SequenceMediaPropagationTimer = setTimeout(apply, 0);
}

function mediaLoaderHideStateWidget(widget) {
    if (!widget) return;
    if (!widget.__h3MediaLoaderHidden) {
        widget.__h3MediaLoaderHidden = true;
        widget.__h3MediaLoaderType = widget.type;
        widget.__h3MediaLoaderComputeSize = widget.computeSize;
    }
    widget.hidden = true;
    widget.type = "hidden";
    widget.computeSize = () => [0, -4];
    setWidgetOption(widget, "hidden", true);
    setWidgetOption(widget, "canvasOnly", true);
}

function formatMediaDuration(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return "";
    const total = Math.max(0, Math.round(value));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const remainder = total % 60;
    if (hours > 0) {
        return `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
    }
    return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function installEasySamplerNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== EASY_SAMPLER_CLASS) return;
    if (nodeType.prototype.__h3EasySamplerInstalled) return;
    nodeType.prototype.__h3EasySamplerInstalled = true;

    const setup = (node) => {
        if (!node) return;
        localizeNodeInstance(node);
    };
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3EasySampler() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3EasySampler(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3EasySampler(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        return result;
    };
}

function installSelfLiftStrategyNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== SELFLIFT_STRATEGY_CLASS) return;
    if (nodeType.prototype.__h3SelfLiftStrategyInstalled) return;
    nodeType.prototype.__h3SelfLiftStrategyInstalled = true;

    const setup = (node, adjustHeight = true) => {
        if (!node) return;
        localizeNodeInstance(node);
        const advanced = getWidget(node, "advanced");
        if (advanced && !advanced.__h3SelfLiftAdvancedBound) {
            advanced.__h3SelfLiftAdvancedBound = true;
            const originalCallback = advanced.callback;
            advanced.callback = function onSelfLiftAdvancedChanged(value) {
                originalCallback?.apply(this, arguments);
                syncSelfLiftWidgets(node);
                repairNodeLayout(node);
                node.setDirtyCanvas?.(true, true);
            };
        }
        syncSelfLiftWidgets(node, { adjustHeight });
    };

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3SelfLiftStrategy() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3SelfLiftStrategy(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this, false);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3SelfLiftStrategy(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this, false);
        return result;
    };
}

function promptOptimizerGuideForNode(node) {
    const language = promptGuideLanguage(promptOptimizerSettingsCache.language);
    const configured = promptOptimizerSettingsCache.prompt_guide_by_language?.[language];
    if (configured) return canonicalPromptGuideForLanguage(configured, language);
    return canonicalPromptGuide(getWidgetValue(node, "prompt_optimizer_scene_guide", "none"));
}

function parseMediaLoaderTrimSeconds(value) {
    let text = String(value ?? "").trim().toLowerCase();
    if (!text) return null;
    if (text.includes(":")) {
        const parts = text.split(":");
        if (parts.length >= 2) {
            const minutes = Number(parts.at(-2));
            const seconds = Number(parts.at(-1));
            if (Number.isFinite(minutes) && Number.isFinite(seconds)) {
                const total = minutes * 60 + seconds;
                return total > 0 ? total : null;
            }
        }
    }
    text = text.replace(/\u79d2/g, "").replace(/(?:seconds?|secs?|s)$/i, "").trim();
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function formatMediaLoaderTrimLength(seconds) {
    const value = Math.max(0, Number(seconds) || 0);
    const rounded = Math.round(value * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}${ZH_BROWSER ? "\u79d2" : "s"}`;
}

function formatAudioDurationLabel(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value < 0) return "";
    const rounded = Math.round(value * 10) / 10;
    const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    return `${text}s`;
}

function mediaLoaderCardTitle(card, filename) {
    const duration = String(card?.__h3MediaLoaderDurationLabel || "").trim();
    const trim = String(card?.__h3MediaLoaderTrimLabel || "").trim();
    return `${trim || duration ? `${trim ? `\u2702 ${trim}` : duration} \u00b7 ` : ""}${filename}`;
}

function mediaLoaderItemPreview(filename, type) {
    const thumb = document.createElement("div");
    thumb.className = `h3-media-loader-thumb is-${type}`;
    thumb.setAttribute("aria-hidden", "true");
    if (type === "audio") {
        const wave = document.createElement("span");
        wave.className = "h3-media-loader-audio-wave";
        for (const height of [38, 68, 100, 68, 38]) {
            const bar = document.createElement("i");
            bar.style.setProperty("--h3-audio-bar-height", `${height}%`);
            wave.append(bar);
        }
        const audio = document.createElement("audio");
        audio.className = "h3-media-loader-audio-player";
        audio.preload = "none";
        audio.src = mediaLoaderEntryUrl(filename, type);
        audio.setAttribute("aria-hidden", "true");
        thumb.__h3MediaLoaderAudio = audio;
        const duration = document.createElement("span");
        duration.className = "h3-media-loader-duration";
        duration.setAttribute("aria-hidden", "true");
        duration.hidden = true;
        thumb.__h3MediaLoaderDuration = duration;
        thumb.append(wave, audio, duration);
        return thumb;
    }

    const previewUrl = mediaLoaderEntryUrl(filename, type);

    const media = document.createElement(type === "video" ? "video" : "img");
    media.alt = "";
    media.draggable = false;
    media.src = previewUrl;
    if (type === "video") {
        media.muted = true;
        media.playsInline = true;
        media.preload = "metadata";

        const duration = document.createElement("span");
        duration.className = "h3-media-loader-duration";
        duration.setAttribute("aria-hidden", "true");
        duration.hidden = true;
        media.addEventListener("loadedmetadata", () => {
            const label = formatMediaDuration(media.duration);
            if (!label) return;
            duration.textContent = label;
            duration.hidden = false;
        }, { once: true });
        thumb.append(duration);
    }
    media.addEventListener("error", () => {
        const card = thumb.closest?.(".h3-media-loader-card");
        card?.classList.add("is-missing");
        if (card) card.dataset.missingLabel = TEXT.mediaLoaderMissing;
        thumb.replaceChildren();
        const fallback = document.createElement("span");
        fallback.className = "h3-media-loader-preview-fallback is-missing";
        fallback.textContent = TEXT.mediaLoaderMissing;
        thumb.append(fallback);
    }, { once: true });
    thumb.append(media);
    return thumb;
}

function mediaLoaderFilenameFromUpload(response) {
    const name = String(response?.name || response?.filename || "").trim();
    if (!name) return "";
    const subfolder = String(response?.subfolder || "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    return subfolder ? `${subfolder}/${name}` : name;
}

function mediaLoaderTypeForFile(file) {
    const mime = String(file?.type || "").toLowerCase();
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("audio/")) return "audio";
    if (mime.startsWith("video/")) return "video";
    const filename = String(file?.name || "").toLowerCase();
    const extension = filename.includes(".") ? filename.slice(filename.lastIndexOf(".") + 1) : "";
    if (["png", "jpg", "jpeg", "webp", "gif", "bmp", "tif", "tiff", "avif", "heic"].includes(extension)) return "image";
    if (["mp3", "wav", "flac", "ogg", "oga", "m4a", "aac", "opus", "wma"].includes(extension)) return "audio";
    if (["mp4", "webm", "mov", "mkv", "avi", "m4v", "mpeg", "mpg", "wmv", "flv"].includes(extension)) return "video";
    return "";
}

async function mediaLoaderUploadOne(file) {
    if (!file) return "";
    const form = new FormData();
    const mime = String(file.type || "").toLowerCase();
    const fallbackExtension = mime.includes("/") ? mime.split("/").pop().replace(/[^a-z0-9]+/g, "") : "";
    const fallbackId = globalThis.crypto?.randomUUID?.().slice(0, 8) || Math.random().toString(36).slice(2, 10);
    const fallbackName = `pasted-media-${Date.now()}-${fallbackId}${fallbackExtension ? `.${fallbackExtension}` : ""}`;
    form.append("image", file, String(file.name || "").trim() || fallbackName);
    form.append("type", "input");
    const response = await api.fetchApi("/upload/image", { method: "POST", body: form });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || ("HTTP " + response.status));
    const filename = mediaLoaderFilenameFromUpload(data);
    if (!filename) throw new Error("Upload returned no filename");
    return filename;
}

async function mediaLoaderUploadFilesNow(node, fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const state = mediaLoaderReadState(node);
    const pending = new Map(MEDIA_LOADER_GROUPS.map((group) => [group.type, state[group.key].length]));
    const errors = [];
    let unsupported = 0;
    let skippedFull = 0;
    let changed = false;
    for (const file of files) {
        const type = mediaLoaderTypeForFile(file);
        if (!type) {
            unsupported += 1;
            continue;
        }
        const group = MEDIA_LOADER_GROUPS.find((entry) => entry.type === type);
        if (!group) {
            unsupported += 1;
            continue;
        }
        if (Number.isFinite(group.max) && (pending.get(type) || 0) >= group.max) {
            skippedFull += 1;
            continue;
        }
        try {
            const filename = await mediaLoaderUploadOne(file);
            if (!state[group.key].includes(filename)) {
                state[group.key].push(filename);
                pending.set(type, (pending.get(type) || 0) + 1);
                changed = true;
            }
        } catch (error) {
            errors.push(String(file.name || type) + ": " + (error?.message || error));
        }
    }
    if (changed) {
        mediaLoaderWriteState(node, state);
        mediaLoaderRender(node);
    }
    const notices = [];
    if (unsupported) notices.push(TEXT.mediaLoaderUnsupported + " (" + unsupported + ")");
    if (skippedFull) notices.push(TEXT.mediaLoaderLimit + " (" + skippedFull + ")");
    if (errors.length) notices.push(TEXT.mediaLoaderUpload + ": " + errors.join("; "));
    if (notices.length) globalThis.alert?.(notices.join("\n"));
}

function mediaLoaderUploadFiles(node, fileList) {
    const files = Array.from(fileList || []);
    if (!node || !files.length) return Promise.resolve();
    // Clipboard, file-picker, and drag/drop uploads may arrive almost together.
    // Serialize them per node so a later batch cannot overwrite an earlier
    // batch's media_state snapshot while the files are still uploading.
    const previous = node.__h3MediaLoaderUploadQueue || Promise.resolve();
    const queued = Promise.resolve(previous)
        .catch(() => {})
        .then(() => mediaLoaderUploadFilesNow(node, files));
    node.__h3MediaLoaderUploadQueue = queued;
    const clear = () => {
        if (node.__h3MediaLoaderUploadQueue === queued) delete node.__h3MediaLoaderUploadQueue;
    };
    queued.then(clear, clear);
    return queued;
}


function openMediaLoaderFilePicker(node, errorLabel) {
    if (!node || typeof document === "undefined" || !document.body) return false;
    let input = document.querySelector("input.h3-media-loader-file-input");
    if (!input) {
        input = document.createElement("input");
        input.type = "file";
        input.className = "h3-media-loader-file-input";
        input.accept = "image/*,audio/*,video/*";
        input.multiple = true;
        input.tabIndex = -1;
        input.setAttribute("aria-hidden", "true");
        input.style.cssText = "position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;";
        document.body.append(input);
    }
    input.value = "";
    input.onchange = () => {
        const files = Array.from(input.files || []);
        input.value = "";
        if (!files.length) return;
        mediaLoaderUploadFiles(node, files).catch((error) => console.error(errorLabel, error));
    };
    input.click();
    return true;
}

function mediaLoaderDataTransferHasFiles(dataTransfer) {
    if (!dataTransfer) return false;
    if (Array.from(dataTransfer.types || []).some((type) => String(type).toLowerCase() === "files")) return true;
    if (Array.from(dataTransfer.items || []).some((item) => item?.kind === "file")) return true;
    return Boolean(dataTransfer.files?.length);
}

function mediaLoaderFilesFromDataTransfer(dataTransfer) {
    const direct = Array.from(dataTransfer?.files || []).filter(Boolean);
    if (direct.length) return direct;
    return Array.from(dataTransfer?.items || [])
        .filter((item) => item?.kind === "file")
        .map((item) => item.getAsFile?.())
        .filter(Boolean);
}

function mediaLoaderClipboardMediaFiles(dataTransfer) {
    return mediaLoaderFilesFromDataTransfer(dataTransfer)
        .filter((file) => Boolean(mediaLoaderTypeForFile(file)));
}

function isStrictMediaLoaderNode(node) {
    if (!node) return false;
    if (node.constructor?.prototype?.__h3EasyMediaLoaderInstalled === true) return true;
    const candidates = [
        h3ClassName(node.comfyClass),
        h3ClassName(node.type),
        h3ClassName(node.constructor?.comfyClass),
        h3ClassName(node.constructor?.type),
        h3ClassName(node.constructor?.nodeData?.name),
    ];
    return candidates.some((value) => value != null && String(value) === MEDIA_LOADER_CLASS);
}

function mediaLoaderSelectedNode() {
    const canvas = app.canvas;
    const graph = canvas?.graph || app.graph;
    const selected = (graph?._nodes || []).filter((node) => Boolean(
        node?.selected === true
        || node?.is_selected === true
        || canvas?.selectedItems?.has?.(node)
        || canvas?.selected_nodes?.[node?.id]
    ));
    const current = canvas?.current_node;
    if (!selected.length && current?.is_selected) selected.push(current);
    if (selected.length !== 1 || !isStrictMediaLoaderNode(selected[0])) return null;
    return selected[0];
}

function mediaLoaderPasteTargetsEditor(event) {
    const path = typeof event?.composedPath === "function" ? event.composedPath() : [event?.target];
    return path.some((target) => {
        if (!(target instanceof Element)) return false;
        if (target.matches?.("input, textarea, select, [contenteditable], [role='textbox']")) return true;
        return Boolean(target.closest?.("input, textarea, select, [contenteditable], [role='textbox']"));
    });
}

function mediaLoaderOwnsPasteFocus(node, event) {
    const panel = node?.__h3MediaLoaderPanel;
    const canvas = app.canvas?.canvas;
    const owns = (target) => Boolean(
        !target
        || target === document
        || target === document.body
        || target === document.documentElement
        || target === canvas
        || (target instanceof Node && panel?.contains?.(target))
    );
    return owns(event?.target) && owns(document.activeElement);
}

function installMediaLoaderClipboardPaste() {
    if (document.__aicg3dMediaLoaderClipboardPasteInstalled) return;
    document.__aicg3dMediaLoaderClipboardPasteInstalled = true;
    document.addEventListener("paste", (event) => {
        if (event.defaultPrevented || event.shiftKey || mediaLoaderPasteTargetsEditor(event)) return;
        const selectedText = String(globalThis.getSelection?.()?.toString?.() || "").trim();
        if (selectedText) return;
        const node = mediaLoaderSelectedNode();
        if (!node || !mediaLoaderOwnsPasteFocus(node, event)) return;
        const files = mediaLoaderClipboardMediaFiles(event.clipboardData);
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        mediaLoaderUploadFiles(node, files).catch((error) => console.error("Media Loader clipboard paste failed", error));
    }, true);
}

function installMediaLoaderFileDrop(node, panel) {
    const stopExternalFileEvent = (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    panel.addEventListener("dragenter", (event) => {
        if (!mediaLoaderDataTransferHasFiles(event.dataTransfer)) return;
        mediaLoaderInternalDrag = null;
        stopExternalFileEvent(event);
        panel.classList.add("is-file-drop-target");
    });
    panel.addEventListener("dragover", (event) => {
        if (!mediaLoaderDataTransferHasFiles(event.dataTransfer)) return;
        stopExternalFileEvent(event);
        panel.classList.add("is-file-drop-target");
    });
    panel.addEventListener("dragleave", (event) => {
        if (!panel.classList.contains("is-file-drop-target")) return;
        const related = event.relatedTarget;
        if (related instanceof Node && panel.contains(related)) return;
        panel.classList.remove("is-file-drop-target");
    });
    panel.addEventListener("drop", (event) => {
        if (!mediaLoaderDataTransferHasFiles(event.dataTransfer)) return;
        stopExternalFileEvent(event);
        panel.classList.remove("is-file-drop-target");
        const files = mediaLoaderFilesFromDataTransfer(event.dataTransfer);
        mediaLoaderUploadFiles(node, files).catch((error) => console.error("Media Loader file drop failed", error));
    });
}

function mediaLoaderUpdateCard(card, group, filename, index) {
    card.dataset.index = String(index);
    card.dataset.filename = filename;
    card.dataset.mediaType = group.type;
    card.title = filename;
    card.querySelector(".h3-media-loader-tag").textContent = String(index + 1);
    const label = card.querySelector(".h3-media-loader-label");
    label.textContent = filename.split(/[\\/]/).pop() || filename;
    label.title = filename;
    const trimmed = mediaLoaderTrimLabel(mediaLoaderTrimEntry(card.__h3MediaLoaderNode, group.type, filename));
    card.__h3MediaLoaderTrimLabel = trimmed;
    const trimBadge = card.querySelector(".h3-media-loader-trim-badge");
    if (trimBadge) {
        trimBadge.textContent = trimmed || "";
        trimBadge.hidden = !trimmed;
    }
    card.classList.toggle("is-trimmed", Boolean(trimmed));
    card.title = mediaLoaderCardTitle(card, filename);
}

function mediaLoaderCreateCard(node, group, filename) {
    const card = document.createElement("div");
    card.className = `h3-media-loader-card is-${group.type}`;
    card.draggable = true;
    card.tabIndex = 0;
    card.__h3MediaLoaderNode = node;
    const preview = mediaLoaderItemPreview(filename, group.type);
    card.append(preview);
    if (group.type === "audio" || group.type === "video") {
        const trimBadge = document.createElement("span");
        trimBadge.className = "h3-media-loader-trim-badge";
        trimBadge.hidden = true;
        card.append(trimBadge);
    }

    if (group.type === "audio") {
        const audio = preview.__h3MediaLoaderAudio;
        const play = document.createElement("button");
        play.type = "button";
        play.className = "h3-media-loader-play";
        const playState = document.createElement("span");
        playState.className = "h3-media-loader-play-state";
        play.append(playState);
        play.title = TEXT.mediaLoaderPlay;
        play.setAttribute("aria-label", TEXT.mediaLoaderPlay);
        card.__h3MediaLoaderAudio = audio;
        card.__h3MediaLoaderPlay = play;
        if (audio) {
            audio.__h3MediaLoaderPlayButton = play;
            audio.preload = "metadata";
            const syncAudioDuration = () => {
                const duration = formatAudioDurationLabel(audio.duration);
                if (!duration) return;
                card.__h3MediaLoaderDurationLabel = duration;
                const durationBadge = card.querySelector(".h3-media-loader-duration");
                if (durationBadge) {
                    durationBadge.textContent = duration;
                    durationBadge.hidden = false;
                }
                card.title = mediaLoaderCardTitle(card, card.dataset.filename || filename);
            };
            audio.addEventListener("loadedmetadata", syncAudioDuration, { once: true });
            if (audio.readyState >= 1) syncAudioDuration();
            const syncAudioButton = () => {
                const playing = !audio.paused && !audio.ended;
                playState.textContent = playing ? "\u2161" : "";
                play.title = playing ? TEXT.mediaLoaderPause : TEXT.mediaLoaderPlay;
                play.setAttribute("aria-label", play.title);
                card.classList.toggle("is-playing", playing);
            };
            audio.addEventListener("play", syncAudioButton);
            audio.addEventListener("pause", () => {
                syncAudioButton();
                if (mediaLoaderActiveAudio === audio) mediaLoaderActiveAudio = null;
            });
            audio.addEventListener("ended", syncAudioButton);
            audio.addEventListener("timeupdate", () => {
                const trim = mediaLoaderTrimEntry(node, group.type, filename);
                const trimEnd = Number(trim?.end);
                if (Number.isFinite(trimEnd) && audio.currentTime >= trimEnd) audio.pause();
            });
            play.addEventListener("pointerdown", (event) => {
                event.preventDefault();
                event.stopPropagation();
            });
            play.addEventListener("mousedown", (event) => event.stopPropagation());
            play.addEventListener("click", async (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (!audio.paused && !audio.ended) {
                    audio.pause();
                    return;
                }
                const trim = mediaLoaderTrimEntry(node, group.type, filename);
                const trimStart = Math.max(0, Number(trim?.start) || 0);
                const trimEnd = Number(trim?.end);
                if (audio.ended || audio.currentTime < trimStart || (Number.isFinite(trimEnd) && audio.currentTime >= trimEnd)) {
                    audio.currentTime = trimStart;
                }
                if (mediaLoaderActiveAudio && mediaLoaderActiveAudio !== audio) {
                    mediaLoaderActiveAudio.pause();
                }
                if (mediaLoaderActiveVideo) {
                    mediaLoaderActiveVideo.pause();
                    mediaLoaderActiveVideo = null;
                }
                mediaLoaderActiveAudio = audio;
                try {
                    await audio.play();
                } catch (error) {
                    if (mediaLoaderActiveAudio === audio) mediaLoaderActiveAudio = null;
                    syncAudioButton();
                    console.warn("Media Loader audio preview could not play", error);
                }
            });
        }
        card.append(play);
    }
    if (group.type === "video") {
        const video = preview.querySelector("video");
        if (video) {
            const play = document.createElement("button");
            play.type = "button";
            play.className = "h3-media-loader-play";
            play.title = TEXT.mediaLoaderPlay;
            play.setAttribute("aria-label", TEXT.mediaLoaderPlay);
            const playState = document.createElement("span");
            playState.className = "h3-media-loader-play-state";
            play.append(playState);
            card.__h3MediaLoaderVideo = video;
            card.__h3MediaLoaderPlay = play;
            const syncVideoButton = () => {
                const playing = !video.paused && !video.ended;
                playState.textContent = playing ? "\u2161" : "";
                play.title = playing ? TEXT.mediaLoaderPause : TEXT.mediaLoaderPlay;
                play.setAttribute("aria-label", play.title);
                card.classList.toggle("is-playing", playing);
            };
            video.addEventListener("play", () => {
                if (mediaLoaderActiveAudio) mediaLoaderActiveAudio.pause();
                if (mediaLoaderActiveVideo && mediaLoaderActiveVideo !== video) mediaLoaderActiveVideo.pause();
                mediaLoaderActiveVideo = video;
                syncVideoButton();
            });
            video.addEventListener("pause", () => {
                syncVideoButton();
                if (mediaLoaderActiveVideo === video) mediaLoaderActiveVideo = null;
            });
            video.addEventListener("ended", syncVideoButton);
            video.addEventListener("timeupdate", () => {
                const trim = mediaLoaderTrimEntry(node, group.type, filename);
                const trimEnd = Number(trim?.end);
                if (Number.isFinite(trimEnd) && video.currentTime >= trimEnd) video.pause();
            });
            play.addEventListener("pointerdown", (event) => event.stopPropagation());
            play.addEventListener("mousedown", (event) => event.stopPropagation());
            play.addEventListener("click", async (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (!video.paused && !video.ended) {
                    video.pause();
                    return;
                }
                const trim = mediaLoaderTrimEntry(node, group.type, filename);
                video.muted = false;
                if (video.ended || (trim && video.currentTime < Number(trim.start || 0))) {
                    video.currentTime = Number(trim?.start || 0);
                }
                try { await video.play(); }
                catch (error) { console.warn("Media Loader video preview could not play", error); }
            });
            card.append(play);
        }
    }


    const tag = document.createElement("span");
    tag.className = "h3-media-loader-tag";
    const label = document.createElement("span");
    label.className = "h3-media-loader-label";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "h3-media-loader-remove";
    remove.textContent = "\u00d7";
    remove.title = TEXT.mediaLoaderRemove;
    remove.setAttribute("aria-label", TEXT.mediaLoaderRemove);
    remove.addEventListener("pointerdown", (event) => event.stopPropagation());
    remove.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (card.__h3MediaLoaderAudio === mediaLoaderActiveAudio) {
            card.__h3MediaLoaderAudio.pause();
            mediaLoaderActiveAudio = null;
        }
        if (card.__h3MediaLoaderVideo === mediaLoaderActiveVideo) {
            card.__h3MediaLoaderVideo.pause();
            mediaLoaderActiveVideo = null;
        }
        const index = Number(card.dataset.index);
        if (!Number.isInteger(index)) return;
        const next = mediaLoaderReadState(node);
        next[group.key].splice(index, 1);
        mediaLoaderWriteState(node, next);
        mediaLoaderSyncGroup(node, group, next);
        mediaLoaderResize(node);
    });
    let trim = null;
    if (group.type === "audio" || group.type === "video") {
        trim = document.createElement("button");
        trim.type = "button";
        trim.className = "h3-media-loader-trim";
        trim.textContent = "\u2702";
        trim.title = TEXT.mediaLoaderTrim;
        trim.setAttribute("aria-label", TEXT.mediaLoaderTrim);
        trim.addEventListener("pointerdown", (event) => event.stopPropagation());
        trim.addEventListener("mousedown", (event) => event.stopPropagation());
        trim.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            mediaLoaderOpenTrimEditor(node, group, filename);
        });
    }
    card.append(tag, label, remove);
    if (trim) card.append(trim);

    // AICG3D：单击素材卡片 = 把该素材 @ 进主节点提示词。
    card.addEventListener("click", (event) => {
        if (card.classList.contains("is-dragging")) return;
        if (event.target?.closest?.(".h3-media-loader-remove, .h3-media-loader-trim, .h3-media-loader-play")) return;
        const index = Number(card.dataset.index);
        if (!Number.isInteger(index)) return;
        aicg3dInsertLoaderMention(node, group.type, index);
    });

    card.addEventListener("dragstart", (event) => {
        mediaLoaderInternalDrag = { node, groupType: group.type, card };
        event.dataTransfer?.setData(MEDIA_LOADER_INTERNAL_DRAG_TYPE, group.type);
        event.dataTransfer?.setData("text/plain", String(card.dataset.index));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        card.classList.add("is-dragging");
    });
    card.addEventListener("dragend", () => {
        if (mediaLoaderInternalDrag?.card === card) mediaLoaderInternalDrag = null;
        card.classList.remove("is-dragging");
        card.parentElement?.querySelectorAll(".is-drop-target").forEach((item) => item.classList.remove("is-drop-target"));
    });
    card.addEventListener("dragover", (event) => {
        if (mediaLoaderDataTransferHasFiles(event.dataTransfer)) return;
        const drag = mediaLoaderInternalDrag;
        if (!drag || drag.node !== node || drag.groupType !== group.type) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        card.classList.add("is-drop-target");
    });
    card.addEventListener("dragleave", () => card.classList.remove("is-drop-target"));
    card.addEventListener("drop", (event) => {
        if (mediaLoaderDataTransferHasFiles(event.dataTransfer)) return;
        const drag = mediaLoaderInternalDrag;
        if (!drag || drag.node !== node || drag.groupType !== group.type) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        card.classList.remove("is-drop-target");
        const from = Number(drag.card?.dataset?.index);
        const index = Number(card.dataset.index);
        mediaLoaderInternalDrag = null;
        if (!Number.isInteger(from) || !Number.isInteger(index) || from === index) return;
        const next = mediaLoaderReadState(node);
        // The entire target card is the hit area. Swap cards directly instead
        // of requiring the pointer to land on a particular half of the tile.
        [next[group.key][from], next[group.key][index]] = [
            next[group.key][index],
            next[group.key][from],
        ];
        mediaLoaderWriteState(node, next);
        mediaLoaderSyncGroup(node, group, next);
    });
    return card;
}

function mediaLoaderSyncGroup(node, group, state = mediaLoaderReadState(node)) {
    const panel = node?.__h3MediaLoaderPanel;
    const list = panel?.querySelector?.(`[data-media-loader-section="${group.type}"] .h3-media-loader-list`);
    if (!list) return;
    const entries = state[group.key] || [];
    const cards = new Map([...list.querySelectorAll(".h3-media-loader-card")]
        .map((card) => [card.dataset.filename, card]));
    list.querySelectorAll(".h3-media-loader-empty").forEach((empty) => empty.remove());

    for (const [filename, card] of cards) {
        if (!entries.includes(filename)) {
            if (card.__h3MediaLoaderAudio === mediaLoaderActiveAudio) {
                card.__h3MediaLoaderAudio.pause();
                mediaLoaderActiveAudio = null;
            }
            if (card.__h3MediaLoaderVideo === mediaLoaderActiveVideo) {
                card.__h3MediaLoaderVideo.pause();
                mediaLoaderActiveVideo = null;
            }
            card.remove();
        }
    }
    if (!entries.length) {
        const empty = document.createElement("div");
        empty.className = "h3-media-loader-empty";
        empty.textContent = TEXT.mediaLoaderEmpty;
        list.append(empty);
        return;
    }
    entries.forEach((filename, index) => {
        const card = cards.get(filename) || mediaLoaderCreateCard(node, group, filename);
        mediaLoaderUpdateCard(card, group, filename, index);
        const missing = (node.__h3MissingMedia || []).some(
            (item) => String(item.kind || "") === group.type && String(item.filename || "") === filename,
        );
        card.classList.toggle("is-missing", missing);
        if (missing) card.dataset.missingLabel = TEXT.mediaLoaderMissing;
        else delete card.dataset.missingLabel;
        // Appending an existing card only moves it. Its image/video element stays
        // alive, so reordering another group cannot reload or flash previews.
        list.append(card);
    });
}

function mediaLoaderRender(node) {
    const panel = node?.__h3MediaLoaderPanel;
    if (!panel) return;
    const state = mediaLoaderReadState(node);
    const total = MEDIA_LOADER_GROUPS.reduce((sum, group) => sum + (state[group.key]?.length || 0), 0);
    const capacities = MEDIA_LOADER_GROUPS.map((group) => Number(group.max));
    const finiteCapacity = capacities.every((capacity) => Number.isFinite(capacity));
    if (node.__h3MediaLoaderCount) node.__h3MediaLoaderCount.textContent = finiteCapacity
        ? String(total) + "/" + String(capacities.reduce((sum, capacity) => sum + capacity, 0))
        : String(total);
    if (node.__h3MediaLoaderClear) node.__h3MediaLoaderClear.disabled = total === 0;
    for (const group of MEDIA_LOADER_GROUPS) mediaLoaderSyncGroup(node, group, state);
    refreshMediaLoaderMissingIndicator(node);
    mediaLoaderResize(node);
}

function applyClassicStandaloneMediaHostLayout(panel, domWidget, nodeWidth, nodeHeight) {
    const host = panel?.parentElement;
    if (!host?.classList?.contains("dom-widget")) return;
    const margin = Number(domWidget?.margin);
    const horizontalMargin = Number.isFinite(margin) ? Math.max(0, margin * 2) : 20;
    const hostWidth = Math.max(1, Math.floor((Number(nodeWidth) || 320) - horizontalMargin));
    const hostHeight = Math.max(1, Math.floor(Number(nodeHeight) || 0));
    // Classic LiteGraph positions this host in screen space and applies the
    // canvas scale with a CSS transform. Its inline width/height stay in node
    // coordinates. The frontend can overwrite inline width/height after our
    // resize callback, so keep the authoritative values in a class rule that
    // its regular layout writes cannot replace.
    host.classList.add("h3-classic-media-host");
    host.style.setProperty("--h3-media-host-width", `${hostWidth}px`);
    host.style.setProperty("--h3-media-host-height", `${hostHeight}px`);
    host.dataset.h3MediaHostWidth = String(hostWidth);
    host.dataset.h3MediaHostHeight = String(hostHeight);
}

function clearClassicStandaloneMediaHostLayout(panel) {
    const host = panel?.parentElement;
    if (!host?.classList?.contains("dom-widget")) return;
    host.classList.remove("h3-classic-media-host");
    host.style.removeProperty("--h3-media-host-width");
    host.style.removeProperty("--h3-media-host-height");
    delete host.dataset.h3MediaHostWidth;
    delete host.dataset.h3MediaHostHeight;
}

function mediaLoaderResize(node) {
    const panel = node?.__h3MediaLoaderPanel;
    const domWidget = node?.__h3MediaLoaderWidget;
    if (!panel || !domWidget) return;
    if (node.__h3MediaLoaderResizeScheduled || node.__h3MediaLoaderResizing) return;
    node.__h3MediaLoaderResizeScheduled = true;
    const measureNow = () => {
        const groups = panel.querySelector(".h3-media-loader-groups");
        const previousGroupsStyle = groups ? {
            height: groups.style.height,
            minHeight: groups.style.minHeight,
            maxHeight: groups.style.maxHeight,
            flex: groups.style.flex,
            overflow: groups.style.overflow,
        } : null;

        // Both the panel and its scroll container can inherit the DOM widget's
        // old slot height. Release them together before measuring, otherwise a
        // flex:1 group reports the stretched slot instead of its real content.
        panel.style.height = "auto";
        panel.style.minHeight = "0px";
        panel.style.maxHeight = "none";
        panel.style.flex = "0 0 auto";
        if (groups) {
            groups.style.height = "auto";
            groups.style.minHeight = "0px";
            groups.style.maxHeight = "none";
            groups.style.flex = "0 0 auto";
            groups.style.overflow = "visible";
        }
        const panelRect = panel.getBoundingClientRect?.();
        const contentHeight = Math.max(
            1,
            Math.ceil(Math.max(panel.scrollHeight || 0, panelRect?.height || 0)),
        );
        const widgetHeight = Math.max(1, contentHeight + 8);
        node.__h3MediaLoaderMinWidgetHeight = widgetHeight;
        const inlinePanel = node.__h3InlineMediaPanelWidget === domWidget;
        const vueLayout = !panel.parentElement?.classList?.contains("dom-widget");
        if (inlinePanel || vueLayout) clearClassicStandaloneMediaHostLayout(panel);
        let layoutHeight = inlinePanel ? SEQUENCE_RESOURCE_PANEL_HEIGHT : widgetHeight;

        // The inline library is part of the segment node and keeps its fixed
        // 320px stage. The standalone loader must use its real content height,
        // otherwise the classic canvas expands the flex group into empty space.
        if (inlinePanel) {
            panel.style.height = `${SEQUENCE_RESOURCE_PANEL_HEIGHT}px`;
            panel.style.minHeight = `${SEQUENCE_RESOURCE_PANEL_HEIGHT}px`;
            panel.style.maxHeight = `${SEQUENCE_RESOURCE_PANEL_HEIGHT}px`;
            panel.style.flex = `0 0 ${SEQUENCE_RESOURCE_PANEL_HEIGHT}px`;
            if (groups && previousGroupsStyle) {
                groups.style.height = previousGroupsStyle.height;
                groups.style.minHeight = previousGroupsStyle.minHeight;
                groups.style.maxHeight = previousGroupsStyle.maxHeight;
                groups.style.flex = previousGroupsStyle.flex || "1 1 auto";
                groups.style.overflow = previousGroupsStyle.overflow || "auto";
            }
        } else if (vueLayout) {
            // Nodes 2.0 allocates the host grid row from the node height. Keep
            // the original fill contract there; a fixed max would leave a gap
            // below the panel inside the Vue host.
            panel.style.height = "100%";
            panel.style.minHeight = `${contentHeight}px`;
            panel.style.maxHeight = "100%";
            panel.style.flex = "1 1 auto";
            if (groups) {
                groups.style.height = previousGroupsStyle?.height || "";
                groups.style.minHeight = previousGroupsStyle?.minHeight || "0px";
                groups.style.maxHeight = previousGroupsStyle?.maxHeight || "";
                groups.style.flex = previousGroupsStyle?.flex || "1 1 auto";
                groups.style.overflow = previousGroupsStyle?.overflow || "auto";
            }
        } else {
            // Classic canvas allocates the remaining node height to this DOM
            // widget. Keep the measured content as the minimum, then fill the
            // slot so resizing the node also resizes its internal library.
            panel.style.height = "100%";
            panel.style.minHeight = `${contentHeight}px`;
            panel.style.maxHeight = "100%";
            panel.style.flex = "1 1 auto";
            if (groups) {
                groups.style.height = "100%";
                groups.style.minHeight = "0px";
                groups.style.maxHeight = "none";
                groups.style.flex = "1 1 auto";
                groups.style.overflow = "auto";
            }
        }
        if (inlinePanel && isVueNodesMode()) {
            node.__h3InlineMediaHosts ||= [];
            forEachDOMWidgetHost(panel, (host) => {
                if (!host.__h3SequenceResourceHostOriginal) {
                    host.__h3SequenceResourceHostOriginal = {
                        height: host.style.height,
                        minHeight: host.style.minHeight,
                        maxHeight: host.style.maxHeight,
                        overflow: host.style.overflow,
                        gridTemplateRows: host.style.gridTemplateRows,
                    };
                }
                if (!node.__h3InlineMediaHosts.includes(host)) node.__h3InlineMediaHosts.push(host);
                host.classList?.add("h3-sequence-resource-host");
                host.style.minHeight = "0px";
                host.style.height = `${SEQUENCE_RESOURCE_PANEL_HEIGHT}px`;
                host.style.maxHeight = `${SEQUENCE_RESOURCE_PANEL_HEIGHT}px`;
                host.style.overflow = "hidden";
                if (getComputedStyle(host).display.includes("grid")) host.style.gridTemplateRows = "100%";
            }, { maxDepth: 5 });
        }
        domWidget.options ||= {};
        const getWidgetHeight = () => inlinePanel
            ? SEQUENCE_RESOURCE_PANEL_HEIGHT
            : Math.max(1, Number(node.__h3MediaLoaderMinWidgetHeight) || widgetHeight);
        try {
            delete domWidget.computeSize;
        } catch {
            domWidget.computeSize = undefined;
        }
        domWidget.computedHeight = layoutHeight;
        domWidget.computeLayoutSize = () => {
            const height = getWidgetHeight();
            return {
                minHeight: height,
                maxHeight: inlinePanel ? height : undefined,
                minWidth: 0,
            };
        };
        domWidget.options.getMinHeight = getWidgetHeight;
        if (inlinePanel) {
            domWidget.options.getMaxHeight = getWidgetHeight;
            domWidget.options.getHeight = getWidgetHeight;
        } else {
            delete domWidget.options.getMaxHeight;
            delete domWidget.options.getHeight;
        }
        const currentWidth = Number(node.size?.[0]) || 300;
        const classicStandalone = !inlinePanel && !vueLayout;
        // The classic standalone library needs enough width for its title and
        // 清空/上传 controls. Keep the original 320px node width as its floor;
        // width resizing above that remains unrestricted.
        if (classicStandalone && currentWidth + 1 < 320 && typeof node.setSize === "function") {
            const currentHeight = Number(node.size?.[1]) || 0;
            node.setSize([320, currentHeight]);
            if (Array.isArray(node.size)) {
                node.size[0] = 320;
                node.size[1] = currentHeight;
            }
        }
        // Compute the fixed node chrome independently. Only grow a too-small
        // node to its content minimum; never shrink a user-resized node.
        const wasHidden = domWidget.hidden;
        const wasType = domWidget.type;
        const visibleType = wasType && wasType !== "hidden"
            ? wasType
            : domWidget.__h3MediaLoaderType || "h3_media_loader";
        let fixedSize = null;
        try {
            domWidget.hidden = true;
            domWidget.type = "hidden";
            fixedSize = node.computeSize?.();
        } finally {
            // The media loader widget must remain visible after measurement.
            // Some workflow restore paths leave it hidden before resize runs.
            domWidget.hidden = false;
            domWidget.type = visibleType;
            domWidget.options ||= {};
            domWidget.options.hidden = false;
            domWidget.options.canvasOnly = false;
            if (domWidget._state) {
                domWidget._state.hidden = false;
                domWidget._state.type = visibleType;
                domWidget._state.options ||= {};
                domWidget._state.options.hidden = false;
                domWidget._state.options.canvasOnly = false;
            }
        }
        if (Array.isArray(fixedSize) && typeof node.setSize === "function") {
            const width = Math.max(currentWidth, 320);
            const currentHeight = Number(node.size?.[1]) || 0;
            if (!inlinePanel && !vueLayout) {
                const availableWidgetHeight = currentHeight - (fixedSize[1] || 0) - 4;
                layoutHeight = Math.max(widgetHeight, Math.floor(availableWidgetHeight));
                domWidget.computedHeight = layoutHeight;
            }
            const minimumHeight = Math.max(1, Math.ceil((fixedSize[1] || 0) + layoutHeight + 4));
            if (inlinePanel) {
                if (currentHeight + 1 < minimumHeight) setNodeSizeExact(node, [width, minimumHeight]);
            } else if (currentHeight + 1 < minimumHeight) {
                node.setSize([width, minimumHeight]);
                if (Array.isArray(node.size)) {
                    node.size[0] = width;
                    node.size[1] = minimumHeight;
                }
            }
            if (inlinePanel && node.__h3SequenceActionRow?.element) {
                const row = node.__h3SequenceActionRow.element;
                const grid = sequenceWidgetGrid(node);
                if (grid) {
                    grid.classList.add("h3-sequence-widget-grid");
                    grid.classList.add("h3-sequence-resource-open");
                }
            }
        }
        if (!inlinePanel && !vueLayout) {
            applyClassicStandaloneMediaHostLayout(
                panel,
                domWidget,
                Math.max(Number(node.size?.[0]) || currentWidth, 320),
                layoutHeight,
            );
        }
        node._widgetSlotsDirty = true;
        node.setDirtyCanvas?.(true, true);
        app.graph?.setDirtyCanvas?.(true, true);
    };
    const measure = () => {
        node.__h3MediaLoaderResizeScheduled = false;
        if (node.__h3MediaLoaderResizing) return;
        node.__h3MediaLoaderResizing = true;
        try {
            measureNow();
        } finally {
            node.__h3MediaLoaderResizing = false;
        }
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(measure);
    else setTimeout(measure, 0);
}

function installMediaLoaderStyles() {
    let style = document.getElementById("h3-media-loader-styles");
    if (!style) {
        style = document.createElement("style");
        style.id = "h3-media-loader-styles";
        document.head.append(style);
    }
    style.textContent = `
      .h3-media-loader-panel { position:relative; display:flex; flex-direction:column; gap:8px; width:100%; height:100%; min-height:0; max-height:100%; flex:1 1 auto; align-self:stretch; box-sizing:border-box; padding:8px; border:1px solid #111; border-radius:6px; background:#222; color:var(--h3-native-widget-text,#ddd); font-size:12px; overflow:hidden; transition:border-color .14s ease, box-shadow .14s ease; }
      .dom-widget.h3-classic-media-host { width:var(--h3-media-host-width) !important; min-width:var(--h3-media-host-width) !important; height:var(--h3-media-host-height) !important; min-height:var(--h3-media-host-height) !important; max-height:none !important; box-sizing:border-box !important; }
      .h3-media-loader-panel.is-file-drop-target { border-color:#718ca6; box-shadow:inset 0 0 0 1px rgba(113,140,166,.34); }
      .h3-media-loader-panel.has-missing { border-color:#a45151; box-shadow:inset 0 0 0 1px rgba(164,81,81,.3); }
      .h3-media-loader-panel.is-file-drop-target::after { content:attr(data-drop-label); position:absolute; inset:8px; z-index:20; display:flex; align-items:center; justify-content:center; box-sizing:border-box; border:1px dashed rgba(146,177,207,.62); border-radius:5px; background:rgba(25,28,32,.9); color:#d7e2ec; font-size:12px; font-weight:600; letter-spacing:.01em; pointer-events:none; }
      .h3-media-loader-toolbar { display:flex; align-items:center; justify-content:space-between; gap:8px; min-height:28px; padding-bottom:1px; }
      .h3-media-loader-toolbar-actions { display:flex; align-items:center; justify-content:flex-end; gap:6px; min-width:0; }
      .h3-media-loader-clear { border:1px solid #5a3434; border-radius:4px; background:#302020; color:#e4bdbd; padding:4px 8px; cursor:pointer; font-size:11px; line-height:1.35; }
      .h3-media-loader-clear:hover { background:#452929; border-color:#8c4b4b; color:#fff; }
      .h3-media-loader-clear:disabled { opacity:.45; cursor:default; }
      .h3-media-loader-heading { display:flex; align-items:baseline; gap:7px; min-width:0; }
      .h3-media-loader-title { font-weight:650; color:#eee; }
      .h3-media-loader-count { color:#888; font-size:10px; font-variant-numeric:tabular-nums; }
      .h3-media-loader-upload { border:1px solid #444; border-radius:4px; background:#2a2a2a; color:#ddd; padding:4px 8px; cursor:pointer; font-size:11px; line-height:1.35; }
      .h3-media-loader-upload:hover { background:#333; border-color:#666; color:#fff; }
      .h3-media-loader-groups { display:flex; flex:1 1 auto; flex-direction:column; gap:8px; min-width:0; min-height:0; overflow:auto; }
      .h3-media-loader-section { min-width:0; border-top:1px solid #353535; padding-top:7px; }
      .h3-media-loader-header { display:flex; align-items:center; justify-content:space-between; gap:6px; margin:0 0 5px; color:#bdbdbd; font-size:10px; font-weight:650; line-height:1.2; }
      .h3-media-loader-list { display:grid; grid-template-columns:repeat(auto-fill,76px); gap:8px; min-height:26px; }
      .h3-media-loader-empty { display:flex; grid-column:1 / -1; align-items:center; min-height:26px; padding:0 5px; border:1px dashed #3c3c3c; border-radius:4px; color:#6f6f6f; font-size:10px; }
      .h3-media-loader-card { position:relative; display:block; min-width:0; aspect-ratio:1; overflow:visible; border:1px solid #393939; border-radius:5px; background:#161616; cursor:grab; outline:none; transition:border-color .14s ease, background .14s ease, transform .14s ease; }
      .h3-media-loader-card:hover, .h3-media-loader-card:focus-visible { border-color:#6b829b; background:#1a1d20; }
      .h3-media-loader-card.is-missing { border-color:#c95b5b; background:#2a1515; box-shadow:inset 0 0 0 1px rgba(201,91,91,.35); }
      .h3-media-loader-card.is-missing::after { content:attr(data-missing-label); position:absolute; inset:0; z-index:5; display:flex; align-items:center; justify-content:center; border-radius:4px; background:rgba(54,16,16,.82); color:#ffd9d9; font-size:11px; font-weight:700; pointer-events:none; }
      .h3-media-loader-card:active { cursor:grabbing; }
      .h3-media-loader-card.is-dragging { opacity:.4; transform:scale(.96); }
      .h3-media-loader-card.is-drop-target { border-color:#7ea6cb; box-shadow:0 0 0 1px rgba(126,166,203,.45); }
      .h3-media-loader-thumb { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; overflow:hidden; border-radius:4px; background:#101010; }
      .h3-media-loader-thumb.is-audio { background:#10201d; }
      .h3-media-loader-thumb.is-audio::before { content:""; position:absolute; inset:7px; border:1px solid rgba(70,206,182,.18); border-radius:3px; pointer-events:none; }
      .h3-media-loader-thumb > img, .h3-media-loader-thumb > video { position:relative; z-index:1; width:100%; height:100%; display:block; object-fit:contain; object-position:center; }
      .h3-media-loader-audio-player { display:none; }
      .h3-media-loader-audio-wave { position:relative; z-index:1; display:flex; align-items:center; justify-content:center; gap:4px; width:48%; height:42%; }
      .h3-media-loader-audio-wave i { display:block; width:4px; height:var(--h3-audio-bar-height); border-radius:3px; background:#35cdb9; box-shadow:0 0 0 1px rgba(0,0,0,.08); }
      .h3-media-loader-preview-fallback { color:#777; font-size:10px; }
      .h3-media-loader-preview-fallback.is-missing { color:#ffb4b4; font-weight:700; }
      .h3-media-loader-card.is-audio::after { content:""; position:absolute; inset:48% 0 0; border-radius:0 0 4px 4px; pointer-events:none; background:linear-gradient(180deg,transparent,rgba(0,0,0,.86)); }
      .h3-media-loader-tag { position:absolute; bottom:4px; left:4px; z-index:2; min-width:12px; padding:2px 4px; border-radius:3px; background:rgba(8,8,8,.7); color:#e7e7e7; font-size:9px; line-height:1.15; text-align:center; font-variant-numeric:tabular-nums; pointer-events:none; }
      .h3-media-loader-duration { position:absolute; top:4px; right:4px; z-index:3; padding:2px 4px; border-radius:3px; background:rgba(8,8,8,.72); color:#f1f1f1; font-size:9px; line-height:1.15; font-variant-numeric:tabular-nums; text-shadow:0 1px 2px rgba(0,0,0,.45); pointer-events:none; }
      .h3-media-loader-label { position:absolute; right:4px; bottom:4px; left:25px; z-index:1; overflow:hidden; color:#eee; font-size:9px; line-height:1.2; text-overflow:ellipsis; white-space:nowrap; pointer-events:none; }
      .h3-media-loader-card.is-image .h3-media-loader-label, .h3-media-loader-card.is-video .h3-media-loader-label { display:none; }
      .h3-media-loader-play { position:absolute; right:4px; bottom:4px; z-index:4; width:17px; height:17px; padding:0; border:2px solid #222; border-radius:50%; background:#3b434a; color:#f1f1f1; cursor:pointer; display:flex; align-items:center; justify-content:center; font-family:Arial,sans-serif; font-size:10px; font-weight:700; line-height:1; opacity:0; visibility:hidden; transform:scale(.82); transition:opacity .15s ease, visibility .15s ease, transform .15s ease, background .15s ease; }
      .h3-media-loader-card.is-audio .h3-media-loader-play, .h3-media-loader-card.is-video .h3-media-loader-play { opacity:.92; visibility:visible; transform:scale(1); }
      .h3-media-loader-trim { position:absolute; right:4px; top:4px; z-index:5; width:18px; height:18px; padding:0; border:1px solid #26333b; border-radius:4px; background:rgba(42,55,64,.94); color:#e5edf1; cursor:pointer; font:12px/16px Arial,sans-serif; }
      .h3-media-loader-trim:hover { background:#315260; border-color:#4e7a8b; color:#fff; }
      .h3-media-loader-card.is-audio .h3-media-loader-duration, .h3-media-loader-card.is-video .h3-media-loader-duration { right:auto; left:4px; }
      .h3-media-loader-trim-badge { position:absolute; left:4px; bottom:27px; z-index:4; max-width:calc(100% - 8px); overflow:hidden; padding:2px 4px; border:1px solid rgba(65,191,169,.58); border-radius:3px; background:rgba(9,38,34,.9); color:#8be6d6; font-size:8px; line-height:1.15; text-overflow:ellipsis; white-space:nowrap; pointer-events:none; }
      .h3-media-loader-play-state { display:block; transform:translateY(1px); }
      .h3-media-loader-play::before { content:""; display:block; width:0; height:0; margin-left:1px; border-top:4px solid transparent; border-bottom:4px solid transparent; border-left:6px solid currentColor; }
      .h3-media-loader-card.is-playing .h3-media-loader-play::before { display:none; }
      .h3-media-loader-card:hover .h3-media-loader-play, .h3-media-loader-card:focus-within .h3-media-loader-play, .h3-media-loader-card.is-playing .h3-media-loader-play { opacity:1; visibility:visible; transform:scale(1); }
      .h3-media-loader-play:hover { background:#59636b; color:#fff; }
      .h3-media-loader-play:focus-visible { outline:1px solid #9aa6ae; outline-offset:1px; opacity:1; visibility:visible; }
      .h3-media-loader-remove { position:absolute; top:-7px; right:-7px; z-index:3; width:17px; height:17px; padding:0; border:2px solid #222; border-radius:50%; background:#3b434a; color:#f1f1f1; cursor:pointer; display:flex; align-items:center; justify-content:center; font-family:Arial,sans-serif; font-size:15px; font-weight:400; line-height:1; opacity:0; visibility:hidden; transform:scale(.82); transition:opacity .15s ease, visibility .15s ease, transform .15s ease, background .15s ease; }
      .h3-media-loader-card:hover .h3-media-loader-remove, .h3-media-loader-card:focus-within .h3-media-loader-remove { opacity:1; visibility:visible; transform:scale(1); }
      .h3-media-loader-remove:hover { background:#8b4242; color:#fff; }
      .h3-media-loader-trim-overlay { position:fixed; inset:0; z-index:10080; display:flex; align-items:center; justify-content:center; padding:18px; box-sizing:border-box; background:rgba(0,0,0,.72); font:12px Arial,sans-serif; }
      .h3-media-loader-trim-dialog { width:min(680px,calc(100vw - 36px)); max-height:calc(100vh - 36px); overflow:auto; display:grid; gap:10px; box-sizing:border-box; padding:14px; border:1px solid #3d5362; border-radius:8px; background:#17212a; color:#dbe7ee; box-shadow:0 20px 60px rgba(0,0,0,.62); }
      .h3-media-loader-trim-title { font-size:13px; font-weight:650; color:#f1f5f7; }
      .h3-media-loader-trim-preview { display:block; width:100%; max-height:330px; border-radius:6px; background:#080d11; object-fit:contain; }
      .h3-media-loader-trim-preview.is-audio { height:72px; background:#0d1817; }
      .h3-media-loader-trim-track { position:relative; height:14px; overflow:hidden; border:1px solid #344956; border-radius:4px; background:#0d151b; }
      .h3-media-loader-trim-region { position:absolute; top:0; bottom:0; border-left:2px solid #43d7c0; border-right:2px solid #43d7c0; background:rgba(44,184,163,.34); pointer-events:none; }
      .h3-media-loader-trim-playhead { position:absolute; top:-2px; bottom:-2px; width:2px; background:#f3c969; box-shadow:0 0 6px rgba(243,201,105,.75); pointer-events:none; }
      .h3-media-loader-trim-row { display:grid; grid-template-columns:52px minmax(0,1fr) 78px; align-items:center; gap:8px; }
      .h3-media-loader-trim-row input[type=range] { width:100%; accent-color:#36bfa6; }
      .h3-media-loader-trim-row input[type=number], .h3-media-loader-trim-row input[type=text] { width:100%; box-sizing:border-box; padding:4px 6px; border:1px solid #36505f; border-radius:4px; background:#0f1921; color:#e3edf2; }
      .h3-media-loader-trim-duration { color:#899eaa; font-variant-numeric:tabular-nums; }
      .h3-media-loader-trim-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; }
      .h3-media-loader-trim-actions button { border:1px solid #3b5362; border-radius:4px; background:#22313c; color:#dce8ee; padding:6px 12px; cursor:pointer; }
      .h3-media-loader-trim-actions button:hover { background:#2c4451; border-color:#547286; }
      .h3-media-loader-trim-actions button.is-primary { margin-left:auto; border-color:#2d8076; background:#17695e; color:#e9fffb; }
    `;
}

function installMediaLoaderNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== MEDIA_LOADER_CLASS) return;
    if (nodeType.prototype.__h3EasyMediaLoaderInstalled) return;
    nodeType.prototype.__h3EasyMediaLoaderInstalled = true;
    installMediaLoaderStyles();
    const originalPasteFiles = nodeType.prototype.pasteFiles;
    nodeType.prototype.pasteFiles = function pasteFilesH3MediaLoader(files) {
        const list = Array.from(files || []);
        if (!list.length && typeof originalPasteFiles === "function") return originalPasteFiles.apply(this, arguments);
        return mediaLoaderUploadFiles(this, list);
    };
    const setup = (node) => {
        if (!node || node.__h3MediaLoaderSetup || typeof node.addDOMWidget !== "function") return;
        node.__h3MediaLoaderSetup = true;
        const stateWidget = getWidget(node, "media_state");
        mediaLoaderHideStateWidget(stateWidget);
        const panel = document.createElement("div");
        panel.className = "h3-media-loader-panel";
        panel.dataset.dropLabel = TEXT.mediaLoaderDrop;
        installMediaLoaderFileDrop(node, panel);
        panel.addEventListener("pointerdown", (event) => event.stopPropagation());
        panel.addEventListener("wheel", (event) => {
            // This node has no wheel-scrolling surface. Forward every wheel event
            // to LiteGraph so the canvas keeps its normal zoom behavior.
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            app.canvas?.processMouseWheel?.(event);
        }, { passive: false, capture: true });
        const toolbar = document.createElement("div");
        toolbar.className = "h3-media-loader-toolbar";
        const heading = document.createElement("div");
        heading.className = "h3-media-loader-heading";
        const title = document.createElement("span");
        title.className = "h3-media-loader-title";
        title.textContent = TEXT.mediaLoaderAll;
        const count = document.createElement("span");
        count.className = "h3-media-loader-count";
        heading.append(title, count);
        const clear = document.createElement("button");
        clear.type = "button";
        clear.className = "h3-media-loader-clear";
        clear.textContent = TEXT.mediaLoaderClearAll;
        clear.title = TEXT.mediaLoaderClearAll;
        clear.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            mediaLoaderClearAll(node);
        });
        const upload = document.createElement("button");
        upload.type = "button";
        upload.className = "h3-media-loader-upload";
        upload.textContent = TEXT.mediaLoaderUpload;
        upload.title = TEXT.mediaLoaderUpload;
        upload.addEventListener("click", () => {
            openMediaLoaderFilePicker(node, "Media Loader upload failed");
        });
        const actions = document.createElement("div");
        actions.className = "h3-media-loader-toolbar-actions";
        actions.append(clear, upload);
        toolbar.append(heading, actions);
        node.__h3MediaLoaderClear = clear;
        const groups = document.createElement("div");
        groups.className = "h3-media-loader-groups";
        panel.append(toolbar, groups);
        node.__h3MediaLoaderCount = count;
        for (const group of MEDIA_LOADER_GROUPS) {
            const section = document.createElement("section");
            section.className = "h3-media-loader-section";
            section.dataset.mediaLoaderSection = group.type;
            const header = document.createElement("div");
            header.className = "h3-media-loader-header";
            const sectionTitle = document.createElement("span");
            sectionTitle.textContent = group.type === "image" ? TEXT.mediaLoaderImages : group.type === "audio" ? TEXT.mediaLoaderAudio : TEXT.mediaLoaderVideos;
            header.append(sectionTitle);
            const list = document.createElement("div");
            list.className = "h3-media-loader-list";
            section.append(header, list);
            groups.append(section);
        }
        node.__h3MediaLoaderPanel = panel;
        node.__h3MediaLoaderTitle = title;
        const domWidget = node.addDOMWidget("h3_media_loader", "h3_media_loader", panel, {
            getValue: () => String(getWidget(node, "media_state")?.value || ""),
            setValue: (value) => { const widget = getWidget(node, "media_state"); if (widget) widget.value = String(value || ""); mediaLoaderRender(node); },
            serialize: false,
            getMinHeight: () => Math.max(1, Number(node.__h3MediaLoaderMinWidgetHeight) || 48),
        });
        if (!domWidget) return;
        domWidget.serialize = false;
        setWidgetOption(domWidget, "serialize", false);
        domWidget.__h3MediaLoaderType = domWidget.type;
        node.__h3MediaLoaderWidget = domWidget;
        setWidgetOption(domWidget, "afterResize", () => {
            if (node.__h3MediaLoaderResizeScheduled || node.__h3MediaLoaderResizing) return;
            mediaLoaderResize(node);
        });
        mediaLoaderRender(node);
        mediaLoaderResize(node);
        repairNodeLayout(node);
        scheduleMissingMediaValidation({ prompt: false, delay: 1400 });
    };
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3MediaLoader() {
        const result = originalCreated?.apply(this, arguments);
        localizeNodeInstance(this);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3MediaLoader(graph) {
        const result = originalAdded?.apply(this, arguments);
        localizeNodeInstance(this);
        setup(this);
        mediaLoaderRender(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3MediaLoader(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        // A saved workflow restores its own input/output labels, which would
        // otherwise pin the socket to whatever name it had when it was saved.
        localizeNodeInstance(this);
        mediaLoaderRender(this);
        return result;
    };
    const originalResize = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function onResizeH3MediaLoader() {
        const result = originalResize?.apply(this, arguments);
        if (this.__h3MediaLoaderPanel && this.__h3MediaLoaderWidget) {
            // Classic canvas DOM widgets are not reliably resized by their
            // wrapper. Refresh immediately during the drag, then once more
            // after the frontend commits its final node layout.
            mediaLoaderResize(this);
            const refresh = () => {
                if (!this.__h3MediaLoaderResizing) mediaLoaderResize(this);
            };
            if (typeof requestAnimationFrame === "function") requestAnimationFrame(refresh);
            setTimeout(refresh, 80);
        }
        return result;
    };

}

function installMediaBridgeNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== MEDIA_BRIDGE_CLASS) return;
    trimMediaBridgeNodeDataInputs(nodeData);
    if (nodeType?.nodeData && nodeType.nodeData !== nodeData) trimMediaBridgeNodeDataInputs(nodeType.nodeData);
    if (nodeType?.prototype?.constructor?.nodeData && nodeType.prototype.constructor.nodeData !== nodeData) {
        trimMediaBridgeNodeDataInputs(nodeType.prototype.constructor.nodeData);
    }
    if (nodeType.prototype.__h3EasyMediaBridgeInstalled) return;
    nodeType.prototype.__h3EasyMediaBridgeInstalled = true;

    const setup = (node) => {
        if (!node || node.__h3MediaBridgeSetup) return;
        node.__h3MediaBridgeSetup = true;
        localizeNodeInstance(node);
        for (const group of MEDIA_BRIDGE_GROUPS) {
            const widget = getWidget(node, group.count);
            if (!widget) continue;
            clampMediaBridgeWidgetValue(widget, group, widget.value);
            const original = widget.callback;
            widget.callback = function onMediaBridgeCountChanged(value) {
                original?.apply(this, arguments);
                clampMediaBridgeWidgetValue(widget, group, value);
                updateMediaBridgeWidgets(node);
            };
        }
        updateMediaBridgeWidgets(node, { force: true });
    };

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3EasyMediaBridge() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };

    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3EasyMediaBridge(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this);
        updateMediaBridgeWidgets(this);
        return result;
    };

    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3EasyMediaBridge(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        localizeNodeInstance(this);
        updateMediaBridgeWidgets(this, { force: true });
        return result;
    };
}

function installMediaSplitterNode(nodeType, nodeData) {
    if (h3ClassName(nodeData?.name) !== MEDIA_SPLITTER_CLASS) return;
    trimMediaSplitterNodeDataOutputs(nodeData);
    if (nodeType?.nodeData && nodeType.nodeData !== nodeData) trimMediaSplitterNodeDataOutputs(nodeType.nodeData);
    if (nodeType?.prototype?.constructor?.nodeData && nodeType.prototype.constructor.nodeData !== nodeData) {
        trimMediaSplitterNodeDataOutputs(nodeType.prototype.constructor.nodeData);
    }
    if (nodeType.prototype.__h3EasyMediaSplitterInstalled) return;
    nodeType.prototype.__h3EasyMediaSplitterInstalled = true;

    const setup = (node) => {
        if (!node || node.__h3MediaSplitterSetup) return;
        node.__h3MediaSplitterSetup = true;
        localizeNodeInstance(node);
        for (const group of MEDIA_SPLITTER_GROUPS) {
            const widget = getWidget(node, group.count);
            if (!widget) continue;
            clampMediaSplitterWidgetValue(widget, group, widget.value);
            const original = widget.callback;
            widget.callback = function onMediaSplitterCountChanged(value) {
                original?.apply(this, arguments);
                clampMediaSplitterWidgetValue(widget, group, value);
                updateMediaSplitterWidgets(node);
            };
        }
        updateMediaSplitterWidgets(node, { force: true });
    };

    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3EasyMediaSplitter() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalAdded = nodeType.prototype.onAdded;
    nodeType.prototype.onAdded = function onAddedH3EasyMediaSplitter(graph) {
        const result = originalAdded?.apply(this, arguments);
        setup(this);
        updateMediaSplitterWidgets(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3EasyMediaSplitter(info) {
        const result = originalConfigure?.apply(this, arguments);
        setup(this);
        localizeNodeInstance(this);
        updateMediaSplitterWidgets(this, { force: true });
        return result;
    };
}

function install() {
    if (installed) return;
    installed = true;
    patchCanvas();
    patchGraphToPrompt();
    installSequenceDrawEvents();
    installSequenceQueueHook();
    patchEditorKeyHandling();
    installNativePromptControlTracking();
    installNativeThemeWatcher();
    installRenderProgressListener();
    installSequenceStageVideoPreviewListener();
    installMediaLoaderClipboardPaste();
    for (const delay of [0, 100, 500, 1200]) setTimeout(() => patchCanvas(), delay);
    setTimeout(() => installQuickCreateCapture(app.canvas), 0);
    setTimeout(() => installQuickCreateCapture(app.canvas), 250);
    installPromptOptimizerToggleDomBridge();
    document.addEventListener("pointerdown", (event) => {
        for (const node of app.graph?._nodes || []) {
            const state = node?.__h3MentionMenu;
            if (!state) continue;
            if (state.element?.contains?.(event.target) || node.__h3EditorWrap?.contains?.(event.target)) continue;
            closeMentionMenu(node);
        }
    }, true);
    setTimeout(() => loadPromptOptimizerSettings().catch(() => {}), 0);
    // 提示词方案来自 prompt_guides/ 目录，拉一次即可；失败就用内置列表。
    setTimeout(() => refreshPromptGuides().catch(() => {}), 0);
    const style = document.createElement("style");
    style.textContent = `
      .h3-prompt-editor-wrap {
        position: relative; display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; min-height: 0; max-height: 100%;
        box-sizing: border-box; padding: 0; border-radius: var(--h3-native-widget-radius, 0); overflow: hidden; contain: size layout paint;
      }
      .h3-prompt-editor {
        --h3-prompt-text-size: var(--h3-native-widget-text-size, var(--comfy-textarea-font-size, 12px));
        display: block; flex: 1 1 auto; width: 100%; height: auto; min-width: 0; min-height: 0; max-height: 100%; box-sizing: border-box;
        padding: var(--h3-native-widget-padding, 2px);
        overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain;
        white-space: pre-wrap; overflow-wrap: anywhere; border: 0; border-radius: var(--h3-native-widget-radius, 0); outline: none;
        resize: none; background-color: var(--h3-native-widget-bg, var(--comfy-input-bg, #222));
        color: var(--h3-native-widget-text, var(--input-text, #ddd)); caret-color: var(--h3-native-widget-text, var(--input-text, #ddd));
        font-family: Consolas, "Courier New", monospace; font-size: var(--h3-prompt-text-size); font-weight: 400;
        font-style: normal; line-height: var(--h3-native-widget-line-height, normal); letter-spacing: 0;
      }
      .h3-prompt-editor :not(.h3-mention-chip):not(.h3-mention-chip *):not(.h3-dialogue-block):not(.h3-dialogue-block *) {
        font-family: Consolas, "Courier New", monospace !important; font-size: var(--h3-prompt-text-size) !important;
        font-weight: 400 !important; font-style: normal !important; line-height: var(--h3-native-widget-line-height, normal) !important; letter-spacing: 0 !important;
      }
      .h3-prompt-editor-wrap.h3-native-vue-nodes .h3-prompt-editor:focus {
        box-shadow: 0 0 0 1px var(--h3-native-widget-focus, var(--h3-native-widget-outline, rgba(255,255,255,.18)));
      }
      .h3-prompt-editor-wrap.is-external .h3-prompt-editor {
        color: var(--h3-native-widget-muted, rgba(255,255,255,.42)); caret-color: transparent; cursor: not-allowed; opacity: .72;
      }
      .h3-prompt-editor-wrap.is-external .h3-prompt-editor:focus { box-shadow: none; }
      .h3-prompt-editor-wrap.is-loading .h3-prompt-editor { cursor: wait; opacity: .72; }
      .h3-prompt-editor:empty::before { content: attr(data-placeholder); color: var(--h3-native-widget-muted, rgba(255,255,255,.38)); pointer-events: none; }
      .h3-prompt-editor-footer {
        flex: 0 0 auto; display: flex; align-items: center; gap: 8px; width: 100%; min-height: 22px; box-sizing: border-box;
        padding: 1px 4px 2px;
      }
      .h3-prompt-editor-status {
        display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: 100%;
        overflow: hidden; color: var(--h3-native-widget-text, rgba(255,255,255,.78)); pointer-events: auto; user-select: none;
        font: 600 9px/18px Consolas, "Courier New", monospace; letter-spacing: 0; white-space: nowrap; text-overflow: ellipsis;
      }
      .h3-prompt-editor-status[hidden] { display: none !important; }
      .h3-prompt-editor-status-spinner {
        display: inline-block; width: 8px; height: 8px; flex: 0 0 8px; box-sizing: border-box; border: 1px solid currentColor; border-radius: 50%; opacity: .56;
      }
      .h3-prompt-editor-status-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; opacity: .56; }
      .h3-prompt-editor-status.is-loading .h3-prompt-editor-status-spinner { border-right-color: transparent; animation: h3-prompt-status-spin .72s linear infinite; }
      .h3-prompt-editor-status-cancel {
        appearance: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex: 0 0 16px; padding: 0;
        border: 1px solid transparent; border-radius: 3px; outline: none; background: transparent; color: inherit; opacity: .5; cursor: pointer;
        font: 600 7px/1 Consolas, "Courier New", monospace; letter-spacing: 0; transition: opacity .12s ease, background-color .12s ease, border-color .12s ease;
      }
      .h3-prompt-editor-status-cancel:hover, .h3-prompt-editor-status-cancel:focus-visible {
        opacity: .82; background: rgba(255,255,255,.045); border-color: rgba(255,255,255,.1);
      }
      @keyframes h3-prompt-status-spin { to { transform: rotate(360deg); } }
      .h3-prompt-editor-tools {
        display: flex; align-items: center; gap: 4px; margin-left: auto; pointer-events: auto;
      }
      .h3-prompt-editor-tool {
        appearance: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 24px; padding: 0;
        border: 1px solid transparent; border-radius: 4px; outline: none; background: transparent; box-shadow: none;
        color: var(--h3-native-widget-text, rgba(255,255,255,.78)); opacity: .34; cursor: pointer; user-select: none;
        font: 600 15px/1 Consolas, "Courier New", monospace; letter-spacing: -.4px; transition: opacity .12s ease, background-color .12s ease, border-color .12s ease, color .12s ease;
      }
      .h3-prompt-editor-tool:hover, .h3-prompt-editor-tool:focus-visible {
        opacity: .62; background: rgba(255,255,255,.045); border-color: rgba(255,255,255,.1);
      }
      .h3-prompt-editor-tool.is-active {
        opacity: .5; color: rgba(190,255,244,.88); background: rgba(0,226,187,.04); border-color: rgba(0,226,187,.12);
      }
      .h3-prompt-editor-tool.is-configured { opacity: .46; }
      .h3-prompt-editor-tool.is-loading { opacity: .64; animation: h3-prompt-tool-pulse .8s ease-in-out infinite alternate; }
      .h3-prompt-editor-tool:disabled, .h3-prompt-editor-tool.is-external { opacity: .16; cursor: not-allowed; pointer-events: none; }
      @keyframes h3-prompt-tool-pulse { from { transform: scale(.88); } to { transform: scale(1.06); } }
      .h3-mention-chip {
        display: inline; max-width: 150px; margin: 0 1px; padding: 0; vertical-align: baseline; border: 0; border-radius: 0;
        background: transparent; color: rgba(0,226,187,.98); font-family: inherit; font-size: var(--h3-prompt-text-size, 12px);
        font-weight: 400; line-height: inherit; letter-spacing: 0; user-select: text; cursor: text;
      }
      .h3-mention-chip.is-unresolved { color: #ff9b9b; text-decoration: underline wavy rgba(255,110,110,.86); text-decoration-thickness: 1px; }
      .h3-mention-chip-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: baseline; }
      .h3-dialogue-block {
        display: inline; margin: 0 1px; padding: 2px 4px; vertical-align: 1px; border: 0; border-radius: 4px;
        background: rgba(0,226,187,.14); color: rgba(190,255,244,.98); font-family: Consolas, "Courier New", monospace; font-size: var(--h3-prompt-text-size, 12px);
        box-shadow: inset 0 0 0 1px rgba(0,226,187,.16); font-weight: 400; line-height: calc(1em + 6px); letter-spacing: 0; white-space: pre-wrap;
        -webkit-box-decoration-break: clone; box-decoration-break: clone; user-select: text; cursor: text; outline: none;
      }
      .h3-dialogue-block:focus { background: rgba(0,226,187,.19); box-shadow: inset 0 0 0 1px rgba(0,226,187,.26); }
      .h3-mention-chip-thumb { display: inline-block; width: 16px; height: 16px; margin-right: 2px; object-fit: cover; border-radius: 3px; vertical-align: -2px; background: rgba(255,255,255,.12); user-select: none; }
      .h3-mention-chip-thumb.is-image, .h3-mention-menu-thumb.is-image { background: #5aa9f0; }
      .h3-mention-chip-thumb.is-video, .h3-mention-menu-thumb.is-video { position: relative; background: linear-gradient(135deg, #1557b8, #49b6ff); }
      .h3-mention-chip-thumb.is-video::after {
        content: ""; position: absolute; left: 6px; top: 4px; border-left: 6px solid rgba(255,255,255,.9); border-top: 4px solid transparent; border-bottom: 4px solid transparent;
      }
      .h3-mention-menu-thumb.is-video::after {
        content: ""; position: absolute; left: 13px; top: 10px; border-left: 10px solid rgba(255,255,255,.9); border-top: 7px solid transparent; border-bottom: 7px solid transparent;
      }
      .h3-mention-menu {
        position: fixed; z-index: 10080; width: 198px; min-width: 198px; max-width: 198px; max-height: 360px; overflow: auto; padding: 5px;
        border: 1px solid var(--h3-native-widget-outline, rgba(255,255,255,.16)); border-radius: 8px;
        background: var(--h3-native-menu-bg, rgba(28,28,28,.98)); box-shadow: 0 16px 38px rgba(0,0,0,.42);
        color: var(--h3-native-widget-text, rgba(255,255,255,.94)); font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .h3-mention-menu-title { padding: 6px 8px 7px; color: var(--h3-native-widget-muted, rgba(255,255,255,.62)); font-size: 12px; }
      .h3-mention-menu-empty { padding: 9px 10px; color: var(--h3-native-widget-muted, rgba(255,255,255,.62)); font-size: 12px; }
      .h3-mention-menu-item { display: grid; grid-template-columns: 38px minmax(0,1fr); gap: 8px; align-items: center; min-height: 42px; padding: 4px 7px; border-radius: 6px; cursor: pointer; }
      .h3-mention-menu-item.is-active, .h3-mention-menu-item:hover { background: rgba(160,255,178,.15); }
      .h3-mention-menu-thumb { display: block; width: 36px; height: 36px; object-fit: cover; border-radius: 5px; background: rgba(255,255,255,.1); }
      .h3-mention-menu-main { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 700; }
      .h3-mention-menu-detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-top: 2px; color: var(--h3-native-widget-muted, rgba(255,255,255,.55)); font-size: 11px; }
      dialog.h3-optimizer-settings-overlay {
        margin: 0; width: auto; height: auto; max-width: none; max-height: none; border: 0; display: flex;
      }
      .h3-optimizer-settings-overlay {
        --h3-settings-bg-base: #1c1e23; --h3-settings-bg-surface: #26282e; --h3-settings-bg-hover: #31343c; --h3-settings-text: #e3e3e3;
        --h3-settings-muted: #a8adb8; --h3-settings-border: rgba(255,255,255,.12); --h3-settings-border-light: rgba(255,255,255,.18);
        --h3-settings-accent: #a8c7fa; --h3-settings-accent-dark: #041e49;
        position: fixed; inset: 0; z-index: 10090; display: flex; align-items: center; justify-content: center; padding: 16px;
        box-sizing: border-box; background: rgba(0,0,0,.58); color: var(--h3-settings-text);
        /* Prefer one Windows UI font for both Latin and Chinese glyphs so the
           modal does not mix Segoe UI with a visually heavier fallback font. */
        font-family: "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", system-ui, -apple-system, sans-serif;
      }
      .h3-optimizer-settings-dialog {
        width: min(440px, calc(100vw - 32px)); max-height: calc(100vh - 32px); box-sizing: border-box; overflow: auto; border: 1px solid rgba(255,255,255,.15); border-radius: 16px;
        background: var(--h3-settings-bg-base); color: var(--h3-settings-text); box-shadow: 0 24px 64px rgba(0,0,0,.6), inset 0 1px 0 rgba(255,255,255,.05);
      }
      .h3-optimizer-settings-header { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 14px 20px 12px; border-bottom: 1px solid var(--h3-settings-border); }
      .h3-optimizer-settings-title { min-width: 0; color: var(--h3-settings-text); font-size: 17px; font-weight: 500; line-height: 1.35; letter-spacing: 0; }
      .h3-optimizer-settings-header-actions { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; }
      .h3-optimizer-settings-close {
        appearance: none; width: 28px; height: 28px; flex: 0 0 28px; padding: 0; border: 1px solid transparent; border-radius: 8px; background: transparent;
        color: rgba(227,227,227,.56); cursor: pointer; font: inherit; font-size: 17px; font-weight: 500; line-height: 1; transition: background .2s, border-color .2s, color .2s;
      }
      .h3-optimizer-settings-close:hover, .h3-optimizer-settings-close:focus-visible { border-color: rgba(168,199,250,.32); background: rgba(168,199,250,.1); color: #dce7fa; outline: none; }
      .h3-optimizer-settings-form { display: grid; gap: 10px; padding: 14px 20px 12px; }
      .h3-optimizer-settings-pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 10px; min-width: 0; }
      .h3-optimizer-settings-row { display: flex; flex-direction: column; align-items: stretch; gap: 5px; min-height: 0; }
      .h3-optimizer-settings-label { color: #b1b5be; font-size: 13px; font-weight: 400; line-height: 1.4; }
      .h3-optimizer-settings-check[hidden] { display: none !important; }
      .h3-optimizer-settings-row[hidden] { display: none !important; }
      .h3-optimizer-settings-note { margin: -2px 0 0; color: #e0b072; font-size: 12px; line-height: 1.5; }
      .h3-optimizer-settings-note[hidden] { display: none !important; }
      .h3-optimizer-settings-choice {
        display: flex; gap: 4px; padding: 3px; border: 1px solid var(--h3-settings-border); border-radius: 9px; background: var(--h3-settings-bg-base);
      }
      .h3-optimizer-settings-choice-option {
        flex: 1 1 0; min-width: 0; height: 26px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--h3-settings-muted);
        cursor: pointer; font: inherit; font-size: 13px; font-weight: 500; transition: background .18s, color .18s;
      }
      .h3-optimizer-settings-choice-option:hover { background: var(--h3-settings-bg-hover); color: var(--h3-settings-text); }
      .h3-optimizer-settings-choice-option.is-selected { background: rgba(168,199,250,.16); color: #dce7fa; font-weight: 600; }
      .h3-optimizer-settings-choice-option:focus-visible { outline: 2px solid var(--h3-settings-accent); outline-offset: 1px; }
      .h3-optimizer-settings-control {
        width: 100%; min-width: 0; box-sizing: border-box; height: 34px; padding: 7px 12px; border: 1px solid var(--h3-settings-border); border-radius: 8px;
        background: var(--h3-settings-bg-base); color: var(--h3-settings-text); outline: none; font: inherit; font-size: 14px; font-weight: 400; line-height: 1.35; transition: border-color .2s, background .2s, box-shadow .2s;
      }
      .h3-optimizer-settings-control:hover { border-color: var(--h3-settings-border-light); }
      .h3-optimizer-settings-control:focus, .h3-optimizer-settings-control.is-open { border-color: var(--h3-settings-accent); background: #1a1b1e; box-shadow: none; }
      .h3-optimizer-settings-select-wrap { position: relative; min-width: 0; width: 100%; user-select: none; }
      .h3-optimizer-settings-select { display: flex; align-items: center; justify-content: space-between; gap: 10px; text-align: left; cursor: pointer; }
      .h3-optimizer-settings-select-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .h3-optimizer-settings-select-chevron { width: 8px; height: 8px; flex: 0 0 8px; margin: -4px 3px 0 0; border-right: 1.5px solid var(--h3-settings-muted); border-bottom: 1.5px solid var(--h3-settings-muted); transform: rotate(45deg); transition: transform .15s ease-out, border-color .15s ease-out; }
      .h3-optimizer-settings-select:hover .h3-optimizer-settings-select-chevron, .h3-optimizer-settings-select.is-open .h3-optimizer-settings-select-chevron { border-color: var(--h3-settings-text); }
      .h3-optimizer-settings-select.is-open .h3-optimizer-settings-select-chevron { transform: rotate(225deg) translate(-1px, -1px); }
      .h3-optimizer-settings-select-menu {
        position: absolute; top: calc(100% + 6px); left: 0; right: 0; z-index: 100; overflow: hidden; padding: 6px; border: 1px solid rgba(255,255,255,.08); border-radius: 12px;
        background: rgba(38,40,46,.96); backdrop-filter: blur(12px); box-shadow: 0 12px 32px rgba(0,0,0,.6); opacity: 1; transform: translateY(0);
      }
      .h3-optimizer-settings-select-option {
        display: flex; align-items: center; justify-content: space-between; width: 100%; min-height: 32px; padding: 6px 10px; border: 0; border-radius: 7px; background: transparent;
        color: var(--h3-settings-text); cursor: pointer; font: inherit; font-size: 14px; line-height: 1.25; text-align: left; transition: background .12s, color .12s;
      }
      .h3-optimizer-settings-select-option:hover { background: rgba(255,255,255,.06); }
      .h3-optimizer-settings-select-option.is-selected { background: rgba(168,199,250,.1); color: var(--h3-settings-accent); font-weight: 500; }
      .h3-optimizer-settings-select-option.is-selected::after { content: "\\2713"; margin-left: auto; color: currentColor; font-size: 14px; }
      .h3-optimizer-settings-check { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 26px; color: var(--h3-settings-muted); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
      .h3-optimizer-settings-switch { position: relative; display: inline-block; width: 40px; height: 22px; flex: 0 0 40px; padding: 0; border: 0; background: transparent; cursor: pointer; }
      .h3-optimizer-settings-switch-track { position: absolute; inset: 0; display: block; border: 1px solid rgba(255,255,255,.1); border-radius: 22px; background: #22252a; transition: background-color .2s, border-color .2s; }
      .h3-optimizer-settings-switch-thumb { position: absolute; left: 3px; bottom: 3px; width: 16px; height: 16px; border-radius: 50%; background: #747a83; box-shadow: 0 1px 3px rgba(0,0,0,.32); transition: transform .2s, background-color .2s; }
      .h3-optimizer-settings-switch.is-on .h3-optimizer-settings-switch-track { border-color: rgba(255,255,255,.17); background: #30343a; }
      .h3-optimizer-settings-switch.is-on .h3-optimizer-settings-switch-thumb { background: #969ca5; }
      .h3-optimizer-settings-switch.is-on .h3-optimizer-settings-switch-thumb { transform: translateX(18px); }
      .h3-optimizer-settings-switch:focus-visible { outline: 2px solid var(--h3-settings-accent); outline-offset: 3px; border-radius: 12px; }
      .h3-optimizer-settings-error { margin: -3px 20px 2px; color: #f28b82; font-size: 12px; line-height: 1.5; }
      .h3-optimizer-settings-footer { display: flex; justify-content: flex-end; gap: 8px; padding: 0 20px 14px; }
      .h3-optimizer-settings-button {
        appearance: none; min-width: 76px; height: 34px; padding: 0 14px; border: 1px solid rgba(255,255,255,.1); border-radius: 9px; cursor: pointer; font: inherit; font-size: 13px; font-weight: 500; transition: all .2s cubic-bezier(.2,0,0,1);
      }
      .h3-optimizer-settings-button.is-secondary { background: rgba(255,255,255,.05); color: var(--h3-settings-text); }
      .h3-optimizer-settings-button.is-secondary:hover, .h3-optimizer-settings-button.is-secondary:focus-visible { background: rgba(255,255,255,.1); border-color: rgba(255,255,255,.2); color: var(--h3-settings-text); outline: none; transform: translateY(-1px); }
      .h3-optimizer-settings-button.is-primary { border-color: rgba(255,255,255,.16); background: rgba(255,255,255,.07); color: var(--h3-settings-text); font-weight: 600; box-shadow: inset 0 1px 0 rgba(255,255,255,.06); }
      .h3-optimizer-settings-button.is-primary:hover, .h3-optimizer-settings-button.is-primary:focus-visible { border-color: rgba(168,199,250,.5); background: rgba(168,199,250,.16); color: #dce7fa; outline: none; transform: translateY(-1px); box-shadow: inset 0 1px 0 rgba(255,255,255,.08), 0 4px 12px rgba(168,199,250,.08); }
      .h3-optimizer-settings-button.is-header { min-width: 0; width: auto; height: 28px; padding: 0 9px; border-color: transparent; border-radius: 8px; background: transparent; color: rgba(227,227,227,.56); font-size: 12px; font-weight: 500; box-shadow: none; }
      .h3-optimizer-settings-button.is-header:hover, .h3-optimizer-settings-button.is-header:focus-visible { border-color: rgba(168,199,250,.32); background: rgba(168,199,250,.1); color: #dce7fa; outline: none; transform: none; box-shadow: none; }
      .h3-optimizer-settings-button:disabled { cursor: wait; opacity: .52; filter: none; }
      @media (max-width: 520px) {
        .h3-optimizer-settings-pair { grid-template-columns: minmax(0, 1fr); }
      }
    `;
    document.head.append(style);
}

/* ==========================================================================
   AICG-渲染器（高级）百分比进度条
   后端 aicg3d_h3easy/render_progress.py 通过 WebSocket 发 aicg3d_render_progress，
   这里在节点底部画一条进度条：百分比 + 阶段 + 已用时间 + 剩余估计。
   采样阶段按步数走，解码 / 合成阶段没有步数可拆，改用来回跑的亮条。
   采样预览图不走这里：交给 ComfyUI 原生预览通道，Nodes 2.0 画在节点正文里。
   ========================================================================== */
const RENDER_PROGRESS_EVENT = "aicg3d_render_progress";
const RENDER_PROGRESS_AREA = 34;
const RENDER_PROGRESS_TTL = 5000;
const RENDER_PROGRESS_TICK = 250;
const RENDER_PROGRESS_STATE = new Map();
let renderProgressListenerReady = false;
let renderProgressTicker = null;

function renderProgressNodeId(node) {
    const id = Number(node?.id);
    return Number.isFinite(id) ? String(id) : "";
}

/* 正在跑的节点挂在根图上，但工作流里套了子图、或者用户正在编辑子图时 app.graph
   不一定拿得到它。找不到就退回按 id 扫一遍所有已知图，免得节点找不到导致预览图
   与进度条都不刷新。 */
function renderProgressGraphs() {
    const graphs = [];
    for (const graph of [app.graph, app.canvas?.graph, app.rootGraph]) {
        if (graph && !graphs.includes(graph)) graphs.push(graph);
    }
    return graphs;
}

function renderProgressNodeFor(key) {
    const numeric = Number(key);
    const graphs = renderProgressGraphs();
    for (const graph of graphs) {
        const node = graph?.getNodeById?.(numeric) || graph?.getNodeById?.(key);
        if (node) return node;
    }
    for (const graph of graphs) {
        for (const node of graph?._nodes || []) {
            if (String(node?.id) === String(key)) return node;
        }
    }
    return null;
}

/* 换了预览图要主动喊重绘：LiteGraph 只重画「脏」的区域，光换图不会自己触发。 */
function invalidateRenderCanvas(key, node) {
    (node || renderProgressNodeFor(key))?.setDirtyCanvas?.(true, true);
    app.canvas?.setDirty?.(true, true);
}

function ensureRenderProgressTicker() {
    if (renderProgressTicker) return;
    renderProgressTicker = setInterval(() => {
        const now = Date.now();
        let active = false;
        for (const [key, state] of [...RENDER_PROGRESS_STATE]) {
            if (state.done && now - (state.finishedAt || 0) > RENDER_PROGRESS_TTL) {
                RENDER_PROGRESS_STATE.delete(key);
                renderProgressNodeFor(key)?.setDirtyCanvas?.(true, true);
                continue;
            }
            active = true;
            renderProgressNodeFor(key)?.setDirtyCanvas?.(true, true);
        }
        if (!active) {
            clearInterval(renderProgressTicker);
            renderProgressTicker = null;
        }
    }, RENDER_PROGRESS_TICK);
}

function reserveRenderProgressSpace(node) {
    if (!node || node.__h3RenderProgressReserved) return;
    try {
        const target = Number(node.computeSize?.()?.[1]) || 0;
        const current = Number(node.size?.[1]) || 0;
        node.__h3RenderProgressReserved = true;
        if (target > current) {
            node.size[1] = target;
            node.setDirtyCanvas?.(true, true);
        }
    } catch (error) {
        // 尺寸算不出来也照画，进度条位置靠节点底部兜底。
    }
}

function installRenderProgressListener() {
    if (renderProgressListenerReady) return;
    renderProgressListenerReady = true;
    api.addEventListener(RENDER_PROGRESS_EVENT, (event) => {
        const detail = event?.detail;
        if (!detail) return;
        const key = detail.node_id == null ? "" : String(detail.node_id);
        if (!key) return;
        const elapsed = Math.max(0, Number(detail.elapsed) || 0);
        const done = Boolean(detail.done);
        const state = {
            stage: String(detail.stage || ""),
            value: Math.max(0, Number(detail.value) || 0),
            max: Math.max(0, Number(detail.max) || 0),
            overall: Math.max(0, Math.min(1, Number(detail.overall) || 0)),
            elapsed,
            eta: detail.eta == null ? null : Math.max(0, Number(detail.eta)),
            done,
            ok: detail.ok !== false,
            receivedAt: Date.now(),
            totalElapsed: elapsed,
        };
        const node = renderProgressNodeFor(key);
        if (node && isSequenceSegmentNode(node)) {
            // 段落卡片角标跟着阶段走：采样 -> 采样中，解码 -> 解码中；
            // 段视频一出来（aicg3d_sequence_video_preview）再回到「本段视频」。
            if (state.stage === "sample" || state.stage === "sample2") {
                setSequenceStageTitle(node, SEQUENCE_STAGE_TEXT.sampling);
            } else if (state.stage === "decode" && !done) {
                setSequenceStageTitle(node, SEQUENCE_STAGE_TEXT.decoding);
            }
        }
        if (done && (!state.ok || state.overall < 1)) {
            // 报错收尾：直接收起进度条，不留残留。
            RENDER_PROGRESS_STATE.delete(key);
        } else {
            if (done) state.finishedAt = Date.now();
            RENDER_PROGRESS_STATE.set(key, state);
        }
        if (node) reserveRenderProgressSpace(node);
        invalidateRenderCanvas(key, node);
        ensureRenderProgressTicker();
        ensureCustomSigmasLampTicker();
    });
}

function forgetRenderProgress(node) {
    const key = renderProgressNodeId(node);
    if (!key) return;
    RENDER_PROGRESS_STATE.delete(key);
}

/* 后端每步才推一次，消息之间用本地时钟把「已用 / 剩余」补圆滑。 */
function renderProgressClock(state) {
    const drift = Math.max(0, (Date.now() - state.receivedAt) / 1000);
    return {
        elapsed: state.elapsed + drift,
        eta: state.eta == null ? null : Math.max(0, state.eta - drift),
    };
}

function formatRenderClock(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (value) => String(value).padStart(2, "0");
    return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

function renderProgressPath(ctx, x, y, width, height, radius) {
    const r = Math.max(0, Math.min(radius, width / 2, height / 2));
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, width, height, r);
        return;
    }
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.arcTo(x + width, y, x + width, y + r, r);
    ctx.lineTo(x + width, y + height - r);
    ctx.arcTo(x + width, y + height, x + width - r, y + height, r);
    ctx.lineTo(x + r, y + height);
    ctx.arcTo(x, y + height, x, y + height - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
}

function drawRenderProgress(node, ctx) {
    const key = renderProgressNodeId(node);
    if (!key || !ctx || typeof ctx.fillRect !== "function") return;
    const state = RENDER_PROGRESS_STATE.get(key);
    const width = Number(node.size?.[0]) || 0;
    const height = Number(node.size?.[1]) || 0;
    if (width < 80 || height < 70) return;

    const margin = 10;
    const barHeight = 12;
    const barTop = height - RENDER_PROGRESS_AREA + 8;
    const barWidth = Math.max(20, width - margin * 2);
    const textColor = globalThis.LiteGraph?.NODE_TEXT_COLOR || "#ddd";

    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    if (!state) {
        ctx.restore();
        return;
    }

    const ratio = state.done && state.ok ? 1 : Math.max(0, Math.min(1, state.overall));

    ctx.fillStyle = "rgba(127,127,127,0.25)";
    renderProgressPath(ctx, margin, barTop, barWidth, barHeight, barHeight / 2);
    ctx.fill();

    const filled = Math.max(0, Math.min(barWidth, barWidth * ratio));
    if (filled > 1) {
        const gradient = ctx.createLinearGradient(margin, 0, margin + barWidth, 0);
        gradient.addColorStop(0, "#2f7cf6");
        gradient.addColorStop(1, "#38d39f");
        ctx.fillStyle = gradient;
        renderProgressPath(ctx, margin, barTop, filled, barHeight, barHeight / 2);
        ctx.fill();
    }

    if (!state.done && state.stage === "decode") {
        // 解码 / 合成没有可拆分的步数：让亮条在槽里来回跑，表示还在动。
        const sweep = (Date.now() % 1400) / 1400;
        const sweepWidth = Math.min(barWidth * 0.32, 90);
        const sweepX = margin + (barWidth + sweepWidth) * sweep - sweepWidth;
        ctx.save();
        renderProgressPath(ctx, margin, barTop, barWidth, barHeight, barHeight / 2);
        ctx.clip();
        ctx.fillStyle = "rgba(255,255,255,0.35)";
        ctx.fillRect(Math.max(margin, sweepX), barTop, sweepWidth, barHeight);
        ctx.restore();
    }

    const clock = renderProgressClock(state);
    ctx.font = "11px sans-serif";
    ctx.fillStyle = "#ffffff";
    ctx.shadowColor = "rgba(0,0,0,0.6)";
    ctx.shadowBlur = 3;
    ctx.fillText(`${Math.round(ratio * 100)}%`, margin + barWidth / 2, barTop + barHeight / 2 + 0.5);
    ctx.shadowBlur = 0;

    let detail;
    if (state.done) {
        detail = `${TEXT.renderProgressDone} · ${TEXT.renderProgressElapsed} ${formatRenderClock(state.totalElapsed)}`;
    } else {
        const stageLabels = {
            decode: TEXT.renderProgressDecode,
            upscale: TEXT.renderProgressUpscale,
            sample2: TEXT.renderProgressSampleSecond,
        };
        const head = stageLabels[state.stage]
            ? stageLabels[state.stage]
            : state.max > 0
                ? `${TEXT.renderProgressSample} ${Math.round(state.value)}/${Math.round(state.max)}`
                : TEXT.renderProgressSample;
        const tail = clock.eta == null ? "" : ` · ${TEXT.renderProgressEta} ${formatRenderClock(clock.eta)}`;
        detail = `${head} · ${TEXT.renderProgressElapsed} ${formatRenderClock(clock.elapsed)}${tail}`;
    }
    ctx.fillStyle = textColor;
    ctx.globalAlpha = state.done ? 0.75 : 1;
    ctx.fillText(detail, width / 2, barTop + barHeight + 9);
    ctx.restore();
}
/* ---- 自定义 Sigmas 的小呼吸灯 --------------------------------------------
   折叠之后「里面到底有没有升格码」看不出来，所以在开关那一行贴一颗小绿灯：
   没填 = 不亮（只留一个淡灰环）；填了 = 常亮；填了且开关开着、正在采样 = 慢慢呼吸。
   灯画在开关旁边，不新增任何一行高度。 */
const CUSTOM_SIGMAS_LAMP_INTERVAL = 50; // ≈20fps，只在该节点采样时跑
const CUSTOM_SIGMAS_LAMP_PERIOD = 2600; // 呼吸一个来回的毫秒数
let customSigmasLampRaf = 0;
let customSigmasLampFrameAt = 0;

function widgetIsVisuallyHidden(widget) {
    return Boolean(widget) && (
        widget.type === "hidden"
        || widget.hidden === true
        || widget.options?.hidden === true
        || widget._state?.type === "hidden"
        || widget._state?.hidden === true
        || widget._state?.options?.hidden === true
    );
}

/* LiteGraph 在画完 widget 后会把行首写进 last_y；拿不到时按可见行高累加兜底。 */
function widgetRowTop(node, widget) {
    const lastY = Number(widget?.last_y);
    if (Number.isFinite(lastY) && lastY > 0) return lastY;
    const titleHeight = Number(globalThis.LiteGraph?.NODE_TITLE_HEIGHT) || 30;
    let y = Number(node?.widgets_start_y) > 0 ? Number(node.widgets_start_y) : titleHeight + 4;
    for (const item of node?.widgets || []) {
        if (item === widget) return y;
        if (widgetIsVisuallyHidden(item)) continue;
        y += getConditionalWidgetHeight(node, item);
    }
    return y;
}

function customSigmasLampAnchor(node, ctx, widget, width) {
    const height = getConditionalWidgetHeight(node, widget);
    const top = widgetRowTop(node, widget);
    let labelWidth = 0;
    try {
        const size = Number(globalThis.LiteGraph?.NODE_TEXT_SIZE) || 14;
        const family = globalThis.LiteGraph?.NODE_FONT || "Arial";
        ctx.save();
        ctx.font = `${size}px ${family}`;
        labelWidth = ctx.measureText(String(widget?.label || widget?.name || "")).width;
        ctx.restore();
    } catch { /* 量不出来就退回靠右一点的位置 */ }
    const fallback = Math.max(70, width - 96);
    const x = labelWidth > 0 ? Math.min(fallback, 14 + labelWidth + 8) : fallback;
    return { x, y: top + height / 2 };
}

function customSigmasLampState(node) {
    const widget = getWidget(node, "custom_sigmas_enabled");
    if (!widget) return null;
    const text = String(getWidgetValue(node, "custom_sigmas_string", "") || "").trim();
    const key = renderProgressNodeId(node);
    const progress = key ? RENDER_PROGRESS_STATE.get(key) : null;
    return {
        widget,
        hasCode: text.length > 0,
        enabled: asBoolean(getWidgetValue(node, "custom_sigmas_enabled", false), false),
        running: Boolean(progress && !progress.done),
    };
}

function drawCustomSigmasLamp(node, ctx) {
    if (!ctx || typeof ctx.arc !== "function") return;
    const state = customSigmasLampState(node);
    if (!state) return;
    const width = Number(node?.size?.[0]) || 0;
    if (width < 120) return;
    const { x, y } = customSigmasLampAnchor(node, ctx, state.widget, width);
    if (!Number.isFinite(x) || !Number.isFinite(y) || y <= 0) return;

    const breathing = state.hasCode && state.enabled && state.running;
    const phase = breathing
        ? 0.5 - 0.5 * Math.cos((Date.now() % CUSTOM_SIGMAS_LAMP_PERIOD) / CUSTOM_SIGMAS_LAMP_PERIOD * Math.PI * 2)
        : 0;
    const color = state.hasCode ? "56, 217, 143" : "140, 148, 160";
    const alpha = !state.hasCode ? 0.16 : breathing ? 0.45 + 0.55 * phase : 0.88;
    const radius = 3;
    const glow = !state.hasCode ? 0 : breathing ? 3.2 + 3.2 * phase : 2.6;

    ctx.save();
    if (glow > 0) {
        const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius + glow);
        gradient.addColorStop(0, `rgba(${color}, ${(alpha * 0.55).toFixed(3)})`);
        gradient.addColorStop(1, `rgba(${color}, 0)`);
        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.arc(x, y, radius + glow, 0, Math.PI * 2);
        ctx.fill();
    }
    if (state.hasCode) {
        ctx.fillStyle = `rgba(${color}, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
    } else {
        // 没有升格码：只留一个淡环，看得出有这么一颗灯，但明确是灭的。
        ctx.strokeStyle = `rgba(${color}, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.stroke();
    }
    ctx.restore();
}

function customSigmasLampGraphs() {
    return renderProgressGraphs();
}

function customSigmasLampNeedsAnimation() {
    for (const graph of customSigmasLampGraphs()) {
        for (const node of graph?._nodes || []) {
            if (!nodeMatchesClass(node, RENDER_ACCEL_CLASS, TEXT.renderAccelTitle, "__h3RenderNodeInstalled")) continue;
            const state = customSigmasLampState(node);
            if (state?.hasCode && state.enabled && state.running) return true;
        }
    }
    return false;
}

function customSigmasLampAnimation() {
    customSigmasLampRaf = 0;
    if (!customSigmasLampNeedsAnimation()) return;
    const now = Date.now();
    if (now - customSigmasLampFrameAt >= CUSTOM_SIGMAS_LAMP_INTERVAL) {
        customSigmasLampFrameAt = now;
        for (const graph of customSigmasLampGraphs()) {
            for (const node of graph?._nodes || []) {
                if (!nodeMatchesClass(node, RENDER_ACCEL_CLASS, TEXT.renderAccelTitle, "__h3RenderNodeInstalled")) continue;
                node.setDirtyCanvas?.(false, true);
            }
        }
    }
    customSigmasLampRaf = requestAnimationFrame(customSigmasLampAnimation);
}

/* 进度事件一到就检查：该节点开始采样就开灯，跑完自动停，空闲时不占 CPU。 */
function ensureCustomSigmasLampTicker() {
    if (customSigmasLampRaf || typeof requestAnimationFrame !== "function") return;
    if (!customSigmasLampNeedsAnimation()) return;
    customSigmasLampRaf = requestAnimationFrame(customSigmasLampAnimation);
}

function installRenderNode(nodeType, nodeData) {
    const migratePass2PreviewWidgetOrder = (info) => {
        const values = info?.widgets_values;
        if (!Array.isArray(values) || values.length < 20) return;
        const previewChoices = new Set(["\u5173", "\u5f00"]);
        if (!previewChoices.has(String(values[11] ?? ""))) return;
        const [preview, interval] = values.splice(11, 2);
        values.push(preview, interval);
    };

    const migrateLegacyPass1OutputMetadata = (node, info) => {
        if (!Array.isArray(info?.outputs) || info.outputs.length < 2) return;
        const firstName = String(info.outputs[0]?.name || "").toLowerCase();
        const secondName = String(info.outputs[1]?.name || "").toLowerCase();
        if (!["first_pass_video", "video"].includes(firstName) || secondName !== "pass1") return;
        [info.outputs[0], info.outputs[1]] = [info.outputs[1], info.outputs[0]];
        node.__h3Pass1LinkSlotsNeedMigration = true;
    };
    const migrateLegacyPass2OutputMetadata = (node, info) => {
        if (!Array.isArray(info?.outputs) || info.outputs.length < 3) return;
        const desiredNames = ["pass_data", "first_pass_video", "video"];
        const byName = new Map();
        for (const [index, output] of info.outputs.entries()) {
            byName.set(String(output?.name || "").toLowerCase(), { index, output });
        }
        if (!desiredNames.every((name) => byName.has(name))) return;
        const currentNames = info.outputs.map((output) => String(output?.name || "").toLowerCase());
        if (desiredNames.every((name, index) => currentNames[index] === name)) return;

        const slotMap = {};
        const canonical = desiredNames.map((name, newSlot) => {
            const entry = byName.get(name);
            slotMap[entry.index] = newSlot;
            return entry.output;
        });
        const managed = new Set(desiredNames);
        info.outputs = [
            ...canonical,
            ...info.outputs.filter((output) => !managed.has(String(output?.name || "").toLowerCase())),
        ];
        node.__h3Pass2OutputSlotMap = slotMap;
        node.__h3Pass2LinkSlotsNeedMigration = true;
    };
    const migrateLegacyOutputLinkSlots = (node, linkMarker, slotMap = null) => {
        if (!node?.[linkMarker]) return;
        const graph = node.graph || app.graph;
        const rawLinks = graph?.links;
        const linkEntries = Array.isArray(rawLinks)
            ? rawLinks
            : rawLinks instanceof Map
                ? [...rawLinks.values()]
                : rawLinks && typeof rawLinks === "object" ? Object.values(rawLinks) : [];
        let changed = false;
        for (const link of linkEntries) {
            if (!link) continue;
            const originId = Number(Array.isArray(link)
                ? link[1]
                : link.origin_id ?? link.originId ?? link.from_id ?? link.fromId);
            if (originId !== Number(node.id)) continue;
            const originSlot = Number(Array.isArray(link)
                ? link[2]
                : link.origin_slot ?? link.originSlot ?? link.from_slot ?? link.fromSlot);
            let nextSlot;
            if (slotMap) {
                if (!Object.prototype.hasOwnProperty.call(slotMap, originSlot)) continue;
                nextSlot = Number(slotMap[originSlot]);
            } else {
                if (originSlot !== 0 && originSlot !== 1) continue;
                nextSlot = originSlot === 0 ? 1 : 0;
            }
            if (!Number.isInteger(nextSlot) || nextSlot === originSlot) continue;
            if (Array.isArray(link)) {
                link[2] = nextSlot;
            } else if (Object.prototype.hasOwnProperty.call(link, "origin_slot")) {
                link.origin_slot = nextSlot;
            } else if (Object.prototype.hasOwnProperty.call(link, "originSlot")) {
                link.originSlot = nextSlot;
            } else if (Object.prototype.hasOwnProperty.call(link, "from_slot")) {
                link.from_slot = nextSlot;
            } else {
                link.fromSlot = nextSlot;
            }
            changed = true;
        }
        delete node[linkMarker];
        if (changed) {
            node.setDirtyCanvas?.(true, true);
            graph?.setDirtyCanvas?.(true, true);
            graph?.change?.();
        }
    };
    nodeType.__h3MigrateLegacyPass1LinkSlots = (node) => migrateLegacyOutputLinkSlots(node, "__h3Pass1LinkSlotsNeedMigration");
    nodeType.__h3MigrateLegacyPass2LinkSlots = (node) => {
        const slotMap = node.__h3Pass2OutputSlotMap || null;
        migrateLegacyOutputLinkSlots(node, "__h3Pass2LinkSlotsNeedMigration", slotMap);
        delete node.__h3Pass2OutputSlotMap;
    };

    const installRenderFullRunHook = () => {
        if (renderFullRunQueueHookInstalled || typeof app.queuePrompt !== "function") return;
        renderFullRunQueueHookInstalled = true;
        const originalQueuePrompt = app.queuePrompt;
        app.queuePrompt = async function renderFullRunQueuePrompt(...args) {
            let options = args[2];
            if (Array.isArray(options)) options = { queueNodeIds: options };
            else options = options && typeof options === "object" ? options : {};
            const targets = options.queueNodeIds || options.partialExecutionTargets;
            if (!(Array.isArray(targets) && targets.length)) {
                for (const graphNode of app.graph?._nodes || []) {
                    if (h3ClassName(graphNode?.type || graphNode?.comfyClass) !== RENDER_PASS1_CLASS) continue;
                    const nonce = getWidget(graphNode, "run_nonce");
                    if (!nonce) continue;
                    setWidgetValue(graphNode, "run_nonce", Number(nonce.value || 0) + 1);
                    graphNode.graph?.change?.();
                }
            }
            return originalQueuePrompt.apply(this, args);
        };
    };
    const installPass2RerunButton = (node) => {
        if (!node || node.__h3Pass2RerunWidget) return;
        const run = async () => {
            if (typeof app.queuePrompt !== "function") return;
            if (app.processingQueue) {
                toast("当前还有任务在运行，等完成后再重跑二采", "warn");
                return;
            }
            const nextSeed = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
            setWidgetValue(node, "second_pass_seed", nextSeed);
            node.graph?.change?.();
            node.setDirtyCanvas?.(true, true);
            try {
                const accepted = await app.queuePrompt(0, 1, { queueNodeIds: [String(node.id)] });
                if (accepted === false) toast("二采任务未进入队列", "warn");
                else toast("仅重跑二采：复用上一次一采缓存", "ok");
            } catch (error) {
                console.error("[AICG3D] 仅重跑二采失败", error);
                toast(String(error?.message || error || "二采提交失败"), "error");
            }
        };
        const widget = node.addWidget?.("button", "仅重跑二采", null, run);
        if (!widget) return;
        widget.serialize = false;
        setWidgetOption(widget, "serialize", false);
        node.__h3Pass2RerunWidget = widget;
    };
    const migrateAdvancedWidgetOrder = (info, migrateAdvancedInputs = false) => {
        const values = info?.widgets_values;
        const named = info?.widgets_values_named;
        if (!Array.isArray(values) || values.length < 5) return;
        let scale;
        if (!named || !Object.prototype.hasOwnProperty.call(named, "digital_human_upscale_scale")) {
            if (values.length <= 6) {
                scale = 1.5;
                values.splice(1, 0, scale);
            } else if (
                values.length >= 7
                && typeof values[5] === "boolean"
                && typeof values[6] === "number"
            ) {
                scale = values.splice(6, 1)[0];
                values.splice(1, 0, scale);
            }
            if (named && typeof named === "object" && scale !== undefined) {
                named.digital_human_upscale_scale = scale;
            }
        }
        if (!migrateAdvancedInputs) return;
        // Version before advanced-input folding stored [.., sample_preview, refiner_lora].
        // The new order is [.., refiner_lora, show_advanced_inputs, sample_preview].
        const isPreviewValue = (value) => typeof value === "boolean"
            || ["\u5f00", "\u5173", "true", "false"].includes(String(value ?? "").trim().toLowerCase());
        const last = values.length - 1;
        const hasNewTriplet = values.length >= 3
            && typeof values[last - 2] === "string"
            && typeof values[last - 1] === "boolean"
            && isPreviewValue(values[last]);
        if (!hasNewTriplet) {
            if (values.length >= 2 && isPreviewValue(values[last - 1]) && typeof values[last] === "string") {
                // Most 1.1.x workflows already have the refiner LoRA widget.
                const previewValue = values[last - 1];
                const refinerValue = values[last];
                values.splice(last - 1, 2, refinerValue, false, previewValue);
            } else if (isPreviewValue(values[last])) {
                // Older workflows predate the refiner LoRA widget.
                values.splice(last, 0, "none", false);
            }
            if (named && typeof named === "object") named.show_advanced_inputs = false;
        }
    };
    const repairAdvancedInputWidgetOrder = (node, info) => {
        const values = info?.widgets_values;
        if (!Array.isArray(values) || values.length < 2) return false;
        const named = info?.widgets_values_named;
        const isPreviewValue = (value) => typeof value === "boolean"
            || ["\u5f00", "\u5173", "true", "false"].includes(String(value ?? "").trim().toLowerCase());
        const last = values.length - 1;
        let refinerValue = null;
        let previewValue = null;
        if (isPreviewValue(values[last - 1]) && typeof values[last] === "string") {
            previewValue = values[last - 1];
            refinerValue = values[last];
            values.splice(last - 1, 2, refinerValue, false, previewValue);
        } else if (values.length <= 14 && isPreviewValue(values[last]) && typeof values[last - 1] === "string") {
            previewValue = values[last];
            refinerValue = String(named?.digital_human_refiner_lora || "none");
            values.splice(last, 0, refinerValue, false);
        } else {
            return false;
        }
        if (named && typeof named === "object") {
            named.digital_human_refiner_lora = refinerValue;
            named.show_advanced_inputs = false;
            named.sample_preview = previewValue;
        }
        // Native loading may apply widgets_values_named before onConfigure.
        // Re-apply the three widgets affected by the old tail order afterward.
        setWidgetValue(node, "digital_human_refiner_lora", refinerValue);
        setWidgetValue(node, "show_advanced_inputs", false);
        setWidgetValue(node, "sample_preview", previewValue);
        return true;
    };
    const normalizeAdvancedTwoPassValues = (node, info) => {
        const named = info?.widgets_values_named;
        const values = info?.widgets_values;
        const clamp = (value, minimum, maximum, fallback) => {
            const parsed = Number(value);
            const source = Number.isFinite(parsed) ? parsed : fallback;
            return Math.max(minimum, Math.min(maximum, source));
        };
        const steps = clamp(named?.digital_human_transition_step, 1, 6, 4);
        const denoise = clamp(named?.digital_human_lowres_scale, 0.05, 0.35, 0.35);
        if (named && typeof named === "object") {
            named.digital_human_transition_step = steps;
            named.digital_human_lowres_scale = denoise;
            named.digital_human_cfg = 1.0;
        }
        if (Array.isArray(values) && values.length >= 7) {
            const widgets = h3SerializableWidgets(node);
            const setByWidgetName = (name, value) => {
                const index = widgets.findIndex((widget) => String(widget.name ?? "") === name);
                if (index >= 0 && index < values.length) values[index] = value;
            };
            // control_after_generate shifts every later positional value, so use
            // the actual widget names instead of fixed offsets.
            setByWidgetName("digital_human_transition_step", steps);
            setByWidgetName("digital_human_lowres_scale", denoise);
            setByWidgetName("digital_human_cfg", 1.0);
        }
    };
    const orderAdvancedRendererAdvancedInput = (node) => {
        if (!isRenderAccel || !Array.isArray(node?.widgets)) return false;
        // Record the backend order before any visual movement. onSerialize maps
        // values back to this order so positional workflow compatibility is kept.
        if (!Array.isArray(node.__h3AdvancedCanonicalWidgetNames)) {
            node.__h3AdvancedCanonicalWidgetNames = node.widgets
                .map((widget) => String(widget?.name || ""))
                .filter(Boolean);
        }
        const lists = [node.widgets];
        if (Array.isArray(node._widgets) && node._widgets !== node.widgets) lists.push(node._widgets);
        const toggle = getWidget(node, "show_advanced_inputs");
        const seed = getWidget(node, "noise_seed");
        let changed = false;
        if (toggle && seed && toggle !== seed) {
            for (const list of lists) {
                const toggleIndex = list.indexOf(toggle);
                const seedIndex = list.indexOf(seed);
                if (toggleIndex < 0 || seedIndex < 0 || toggleIndex === seedIndex - 1) continue;
                list.splice(toggleIndex, 1);
                list.splice(list.indexOf(seed), 0, toggle);
                changed = true;
            }
        }
        // RelayVSR is an independent final-film pass. Put its switch and
        // controls directly between the H3 second-pass controls and preview.
        const relayNames = [
            "relay_vsr_enabled",
            "relay_vsr_model",
            "relay_vsr_vae",
            "relay_vsr_detail",
            "relay_lock_source_exposure",
        ];
        const preview = getWidget(node, "sample_preview");
        const relayWidgets = relayNames.map((name) => getWidget(node, name)).filter(Boolean);
        const refiner = getWidget(node, "digital_human_refiner_lora");
        // 内置自定义 Sigmas 紧跟在 RelayVSR 之后、采样预览之前：关着时只剩一个开关行。
        const customSigmasWidgets = [
            "custom_sigmas_enabled",
            "custom_sigmas_string",
            "custom_sigmas_steps",
        ].map((name) => getWidget(node, name)).filter(Boolean);
        if (preview && refiner && relayWidgets.length === relayNames.length) {
            const tailWidgets = [refiner, ...relayWidgets, ...customSigmasWidgets, preview];
            for (const list of lists) {
                if (!tailWidgets.every((widget) => list.includes(widget))) continue;
                const firstTailIndex = Math.min(...tailWidgets.map((widget) => list.indexOf(widget)));
                const alreadyOrdered = tailWidgets.every(
                    (widget, index) => list[firstTailIndex + index] === widget,
                );
                if (alreadyOrdered) continue;
                for (const widget of tailWidgets) {
                    const index = list.indexOf(widget);
                    if (index >= 0) list.splice(index, 1);
                }
                list.splice(Math.min(firstTailIndex, list.length), 0, ...tailWidgets);
                changed = true;
            }
        }
        if (changed) markWidgetSlotLayoutDirty(node);
        return changed;
    };
    const scheduleAdvancedRendererAdvancedInputOrder = (node) => {
        if (!isRenderAccel || !node || node.__h3AdvancedOrderScheduled) return;
        node.__h3AdvancedOrderScheduled = true;
        const run = () => {
            node.__h3AdvancedOrderScheduled = false;
            if (!node.graph) return;
            orderAdvancedRendererAdvancedInput(node);
        };
        setTimeout(run, 0);
    };
    const canonicalizeAdvancedRendererSerialization = (node, info) => {
        if (!isRenderAccel || !node || !info || typeof info !== "object") return false;
        const canonicalNames = node.__h3AdvancedCanonicalWidgetNames;
        const visualWidgets = h3SerializableWidgets(node);
        if (!Array.isArray(canonicalNames) || !canonicalNames.length || !visualWidgets.length) return false;
        const visualValues = Array.isArray(info.widgets_values) ? info.widgets_values : [];
        const named = info.widgets_values_named && typeof info.widgets_values_named === "object"
            ? info.widgets_values_named
            : {};
        const valuesByName = new Map();
        for (let index = 0; index < visualWidgets.length; index += 1) {
            const widget = visualWidgets[index];
            const name = String(widget?.name || "");
            if (!name) continue;
            const value = index < visualValues.length
                ? visualValues[index]
                : Object.prototype.hasOwnProperty.call(named, name) ? named[name] : widget.value;
            const queue = valuesByName.get(name);
            if (queue) queue.push(value);
            else valuesByName.set(name, [value]);
        }
        const canonicalValues = [];
        const canonicalNamed = {};
        for (const rawName of canonicalNames) {
            const name = String(rawName || "");
            if (!name) continue;
            const queue = valuesByName.get(name);
            if (!queue?.length) continue;
            const value = queue.shift();
            canonicalValues.push(value);
            canonicalNamed[name] = value;
        }
        if (!canonicalValues.length) return false;
        info.widgets_values = canonicalValues;
        info.widgets_values_named = { ...named, ...canonicalNamed };
        return true;
    };
    const className = h3ClassName(nodeData?.name);
    const isPass1 = className === RENDER_PASS1_CLASS;
    const isPass2 = className === RENDER_PASS2_CLASS;
    const isRenderAccel = className === RENDER_ACCEL_CLASS;
    if (!isPass1 && !isPass2 && !isRenderAccel && className !== RENDER_CLASS) return;
    const installedMarker = isPass1
        ? "__h3RenderPass1NodeInstalled"
        : isPass2
            ? "__h3RenderPass2NodeInstalled"
            : "__h3RenderNodeInstalled";
    if (nodeType.prototype[installedMarker]) return;
    nodeType.prototype[installedMarker] = true;
    installRenderFullRunHook();
    const ensurePass1VideoDecoded = (node) => {
        if (!node) return false;
        const videoOutput = (node.outputs || []).find((output) => {
            const name = String(output?.name || "").toLowerCase();
            return name === "video" || name === "first_pass_video";
        });
        const rawLinks = Array.isArray(videoOutput?.links)
            ? videoOutput.links
            : videoOutput?.link == null ? [] : [videoOutput.link];
        if (!rawLinks.length) return false;
        const decodeWidget = getWidget(node, "decode_first_pass");
        if (!decodeWidget || decodeWidget.value === true) return false;
        setWidgetValue(node, "decode_first_pass", true);
        node.graph?.change?.();
        node.setDirtyCanvas?.(true, true);
        return true;
    };
    const ensurePass2FirstPassDecoded = (node) => {
        if (!node) return false;
        const firstPassOutput = (node.outputs || []).find(
            (output) => String(output?.name || "").toLowerCase() === "first_pass_video",
        );
        const rawLinks = Array.isArray(firstPassOutput?.links)
            ? firstPassOutput.links
            : firstPassOutput?.link == null ? [] : [firstPassOutput.link];
        if (!rawLinks.length) return false;
        const outputWidget = getWidget(node, "output_first_pass");
        if (!outputWidget || String(outputWidget.value || "").trim() === "开") return false;
        setWidgetValue(node, "output_first_pass", "开");
        node.graph?.change?.();
        node.setDirtyCanvas?.(true, true);
        return true;
    };
    const setup = (node, adjustHeight = true) => {
        if (!node) return;
        scheduleAdvancedRendererAdvancedInputOrder(node);
        localizeNodeInstance(node);
        if (isPass1) ensurePass1VideoDecoded(node);
        if (isPass2) ensurePass2FirstPassDecoded(node);
        if (isPass1) mediaLoaderHideStateWidget(getWidget(node, "run_nonce"));
        if (isPass2) installPass2RerunButton(node);
        if (!isPass1 && !isPass2) {
            const secondPassWidget = getWidget(node, "digital_human_selflift");
            if (secondPassWidget && !secondPassWidget.__h3AdvancedSecondPassBound) {
                secondPassWidget.__h3AdvancedSecondPassBound = true;
                const originalCallback = secondPassWidget.callback;
                secondPassWidget.callback = (value) => {
                    originalCallback?.call(secondPassWidget, value);
                    syncAdvancedRenderSecondPassWidgets(node);
                    node.setDirtyCanvas?.(true, true);
                };
            }
            const relayWidget = getWidget(node, "relay_vsr_enabled");
            if (relayWidget && !relayWidget.__h3RelayVsrBound) {
                relayWidget.__h3RelayVsrBound = true;
                const originalCallback = relayWidget.callback;
                relayWidget.callback = (value) => {
                    originalCallback?.call(relayWidget, value);
                    syncAdvancedRenderSecondPassWidgets(node);
                    node.setDirtyCanvas?.(true, true);
                };
            }
            const customSigmasWidget = getWidget(node, "custom_sigmas_enabled");
            if (customSigmasWidget && !customSigmasWidget.__h3CustomSigmasBound) {
                customSigmasWidget.__h3CustomSigmasBound = true;
                const originalCallback = customSigmasWidget.callback;
                customSigmasWidget.callback = (value) => {
                    originalCallback?.call(customSigmasWidget, value);
                    syncAdvancedRenderSecondPassWidgets(node);
                    node.setDirtyCanvas?.(true, true);
                };
            }
            // 文本框一改就重画：小绿灯要立刻从「灭」切成「常亮」。
            const customSigmasTextWidget = getWidget(node, "custom_sigmas_string");
            if (customSigmasTextWidget && !customSigmasTextWidget.__h3CustomSigmasLampBound) {
                customSigmasTextWidget.__h3CustomSigmasLampBound = true;
                const originalTextCallback = customSigmasTextWidget.callback;
                const repaintLamp = () => node.setDirtyCanvas?.(true, true);
                customSigmasTextWidget.callback = (value, ...rest) => {
                    originalTextCallback?.call(customSigmasTextWidget, value, ...rest);
                    repaintLamp();
                };
                const textInputEl = customSigmasTextWidget.inputEl || customSigmasTextWidget.element;
                textInputEl?.addEventListener?.("input", repaintLamp);
            }
            const advancedInputsWidget = isRenderAccel ? getWidget(node, "show_advanced_inputs") : null;            if (advancedInputsWidget && !advancedInputsWidget.__h3AdvancedInputsBound) {
                advancedInputsWidget.__h3AdvancedInputsBound = true;
                const originalCallback = advancedInputsWidget.callback;
                advancedInputsWidget.callback = (value) => {
                    originalCallback?.call(advancedInputsWidget, value);
                    syncAdvancedOptionalInputs(node);
                    node.graph?.change?.();
                    node.setDirtyCanvas?.(true, true);
                };
            }
            syncAdvancedRenderSecondPassWidgets(node, { adjustHeight });
            if (isRenderAccel) syncAdvancedOptionalInputs(node);
            return;
        }
        const syncedWidgets = isPass1
            ? ["sample_preview"]
            : ["repair_engine", "tiled_sampling", "sample_preview", "upscale_mode"];
        for (const name of syncedWidgets) {
            const widget = getWidget(node, name);
            if (!widget || widget.__h3PassSyncBound) continue;
            widget.__h3PassSyncBound = true;
            const originalCallback = widget.callback;
            widget.callback = (value) => {
                originalCallback?.call(widget, value);
                syncRenderPassWidgets(node);
                node.setDirtyCanvas?.(true, true);
            };
        }
        syncRenderPassWidgets(node, { adjustHeight });
    };
    const originalCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function onNodeCreatedH3Render() {
        const result = originalCreated?.apply(this, arguments);
        setup(this);
        return result;
    };
    const originalConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function onConnectionsChangeH3Render(...args) {
        const result = originalConnectionsChange?.apply(this, args);
        if (isPass1) ensurePass1VideoDecoded(this);
        else if (isPass2) ensurePass2FirstPassDecoded(this);
        else if (isRenderAccel) syncAdvancedOptionalInputs(this);
        return result;
    };
    const originalConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function onConfigureH3Render(info) {
        if (isPass1) migrateLegacyPass1OutputMetadata(this, info);
        if (isPass2) migratePass2PreviewWidgetOrder(info);
        if (isPass2) migrateLegacyPass2OutputMetadata(this, info);
        if (!isPass1 && !isPass2) migrateAdvancedWidgetOrder(info, isRenderAccel);
        if (!isPass1 && !isPass2) normalizeAdvancedTwoPassValues(this, info);
        const result = originalConfigure?.apply(this, arguments);
        if (!isPass1 && !isPass2 && isRenderAccel) repairAdvancedInputWidgetOrder(this, info);
        setup(this, false);
        return result;
    };
    const originalSerialize = nodeType.prototype.onSerialize;
    nodeType.prototype.onSerialize = function onSerializeH3Render(info) {
        const result = originalSerialize?.apply(this, arguments);
        canonicalizeAdvancedRendererSerialization(this, info);
        return result;
    };
    // 底部永久留出进度条的位置，免得它压住最后一个参数控件。
    const originalComputeSize = nodeType.prototype.computeSize;
    nodeType.prototype.computeSize = function computeSizeH3Render() {
        const size = originalComputeSize?.apply(this, arguments) || [210, 100];
        if (Array.isArray(size)) {
            size[1] = (Number(size[1]) || 100) + RENDER_PROGRESS_AREA;
        }
        return size;
    };
    const originalDraw = nodeType.prototype.onDrawForeground;
    nodeType.prototype.onDrawForeground = function onDrawForegroundH3Render(ctx) {
        const result = originalDraw?.apply(this, arguments);
        drawRenderProgress(this, ctx);
        // 自定义 Sigmas 的小呼吸灯贴在开关那一行，不加高节点。
        if (isRenderAccel) drawCustomSigmasLamp(this, ctx);
        return result;
    };
    const originalRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function onRemovedH3Render() {
        forgetRenderProgress(this);
        if (isRenderAccel) advancedOptionalDomState.delete(String(this?.id ?? ""));
        return originalRemoved?.apply(this, arguments);
    };
}

app.registerExtension({
    // 上游 ComfyUI-MiniMaxH3-Easy 用的是 "MiniMaxH3Easy"，重名会让其中一份扩展被覆盖。
    name: "AICG3D.H3EasyUI",
    setup() {
        install();
    },
    beforeRegisterNodeDef(nodeType, nodeData) {
        // LoadImage / LoadVideo / LoadAudio 这类通用素材节点照旧处理。
        installMediaSourceNode(nodeType, nodeData);
        // 上游 ComfyUI-MiniMaxH3-Easy 注册的是一模一样的类名，以前会被一起改名、
        // 一起挪进 AICG3D 菜单，节点菜单里就出现两套重复的「MiniMax H3 Aicg」。
        // 这里只处理本插件自己注册的那份，上游那份留在它自己的 MiniMax H3 Easy 分类下。
        if (!isOwnH3NodeData(nodeData)) return;
        localizeNodeDefinition(nodeData);
        installLoaderNode(nodeType, nodeData);
        installAdapterNode(nodeType, nodeData);
        installMediaLoaderNode(nodeType, nodeData);
        installMediaBridgeNode(nodeType, nodeData);
        installMediaSplitterNode(nodeType, nodeData);
        installOutputNode(nodeType, nodeData);
        installEasySamplerNode(nodeType, nodeData);
        installSelfLiftStrategyNode(nodeType, nodeData);
        installSegmentRefineNode(nodeType, nodeData);
        installSegmentSampleSetupNode(nodeType, nodeData);
        installSegmentStepNode(nodeType, nodeData);
        installSegmentCollectNode(nodeType, nodeData);
        installRenderNode(nodeType, nodeData);
        installFinalUpscaleNode(nodeType, nodeData);
        installSequenceSegmentNode(nodeType, nodeData);
        installSequenceGlobalNode(nodeType, nodeData);
        installNode(nodeType, nodeData);
        installWidgetValueReconcileNode(nodeType, nodeData);
    },
    loadedGraphNode(node) {
        if (h3ClassName(node?.type || node?.comfyClass) === RENDER_ACCEL_CLASS) {
            syncAdvancedOptionalInputs(node);
        }
        if (isMediaLoader(node) || isSequenceSegmentNode(node)) {
            scheduleMissingMediaValidation({ prompt: true, delay: 1400 });
        }
        const className = h3ClassName(node?.type || node?.comfyClass);
        if (className === RENDER_PASS1_CLASS) {
            node.__h3MigrateLegacyPass1LinkSlots?.();
        } else if (className === RENDER_PASS2_CLASS) {
            node.__h3MigrateLegacyPass2LinkSlots?.();
        } else if ([NODE_CLASS, CONTEXT_SEGMENTS_CLASS, SELECTED_VIDEO_CONTEXT_CLASS].includes(className)) {
            node.__h3MigrateLegacyModelContextLinkSlots?.();
        }
    },
});

/* ==========================================================================
   AICG3D 桥接层
   素材加载器 / 提示词编辑器暴露给 AICG3D 公共前端（素材库、技能库）的接口。
   ========================================================================== */

function aicg3dPromptTargets(loader) {
    if (isSequenceSegmentNode(loader) && !isMediaLoader(loader)) return [loader];
    const id = Number(loader?.id);
    if (!Number.isFinite(id)) return [];
    const direct = (app.graph?._nodes || []).filter((node) => {
        if (!canUseMediaMentions(node)) return false;
        // 素材加载器直接连到 media 输入时走原生 bundle，不产生虚拟连线，
        // 这里必须一并识别，否则点选素材找不到可写入 @ 引用的主节点。
        if (Number(getNativeMediaBridgeLink(node)?.source_id) === id) return true;
        return normalizeLinks(node).some((link) => Number(link.source_id) === id);
    });
    // 素材库现在只接第 1 段，后面的段落顺着 previous_segment 继承同一份素材库，
    // 它们同样能写 @ 引用，所以要把链上后面的段落一起算进来。
    const targets = [...direct];
    for (const node of direct) {
        for (const next of aicg3dSegmentChainTargets(node)) {
            if (canUseMediaMentions(next) && !targets.includes(next)) targets.push(next);
        }
    }
    return targets;
}

/* 顺着「上一段 segment → 下一段 previous_segment」把段落链后面的节点找出来。
   直接按输出上的 link id 反查下游输入，不去猜 link 对象里字段名怎么写。 */
function aicg3dSegmentChainTargets(node, seen = new Set()) {
    if (!isSequenceSegmentNode(node) || seen.has(node)) return [];
    seen.add(node);
    const linkIds = new Set();
    for (const link of (node.outputs || [])[0]?.links || []) linkIds.add(String(link));
    if (!linkIds.size) return [];
    const graph = node.graph || app.graph;
    const graphNodes = graph?._nodes || app.graph?._nodes || [];
    const downstream = [];
    for (const candidate of graphNodes) {
        if (candidate === node || seen.has(candidate)) continue;
        const connected = (candidate.inputs || []).some(
            (input) => input?.link != null && linkIds.has(String(input.link)),
        );
        if (!connected) continue;
        downstream.push(candidate, ...aicg3dSegmentChainTargets(candidate, seen));
    }
    return downstream;
}

function aicg3dPreferredTarget(targets) {
    // 「点哪儿插哪儿」优先：光标最后停在哪个段落，素材就写进哪个段落。
    // 画布选中态只做兜底，否则点完素材库（编辑器已失焦）就会插到别的段落去。
    const remembered = activePromptNode && targets.includes(activePromptNode) ? activePromptNode : null;
    if (remembered) return remembered;
    const selected = app.canvas?.selected_nodes || {};
    return targets.find((node) => selected[node.id] || selected[String(node.id)]) || targets[0] || null;
}

function aicg3dLinkedLoader(node) {
    if (isSequenceSegmentNode(node)) return node;
    const native = getNativeMediaBridgeLink(node);
    const loader = native ? app.graph?.getNodeById?.(Number(native.source_id)) : null;
    return loader && isMediaLoader(loader) ? loader : null;
}

function aicg3dAppendPlainText(node, text) {
    disconnectSequencePromptInputForEdit(node);
    const editor = node?.__h3Editor;
    if (!editor) {
        const widget = getWidget(node, "prompt");
        if (!widget) return false;
        widget.value = `${String(widget.value || "")}${text}`;
        return true;
    }
    // 通过编辑器插入并回写，结构化与原始视图都能正确落到 prompt widget。
    placeCaretAtEditorEnd(editor);
    insertPlainText(editor, text);
    syncPromptFromEditor(node);
    pushPromptHistory(node);
    return true;
}

/** 素材加载器里的第 index 个素材 -> 主节点的 @ 引用。 */
function aicg3dInsertLoaderMention(loader, type, index) {
    const ordinal = Number(index) + 1;
    if (!Number.isFinite(ordinal) || ordinal < 1) return false;
    const targets = aicg3dPromptTargets(loader);
    if (!targets.length) {
        globalThis.alert?.(TEXT.aicg3dNoTarget);
        return false;
    }
    const target = aicg3dPreferredTarget(targets);
    const option = mediaLoaderMentionOptions(loader, target)
        .find((item) => item.type === type && Number(item.ordinal) === ordinal);
    if (!option) return false;
    // 用记录下来的光标位置插入：编辑器已经失焦，取实时 selection 只会落到编辑器末尾。
    const range = target === activePromptNode ? activePromptRange : null;
    if (!insertMentionOption(target, option, range)) return false;
    target.setDirtyCanvas?.(true, true);
    app.graph?.setDirtyCanvas?.(true, true);
    return true;
}

globalThis.AICG3D_H3 = {
    mentionOptions,
    insertMentionOption,
    isMediaLoader,
    isTarget,
    canUseMediaMentions,
    linkedMediaLoader: aicg3dLinkedLoader,
    insertLoaderMention: aicg3dInsertLoaderMention,
    refreshPromptNodeLayout,

    /** 供其它 AICG3D 文本节点复用的纯文本优化入口。 */
    async optimizeText(text, options = {}) {
        const source = String(text ?? "").trim();
        if (!source) return { ok: false, error: "提示词为空" };
        await loadPromptOptimizerSettings();
        const state = {
            ...promptOptimizerSettingsCache,
            scene_guide: String(options.scene_guide || "none"),
        };
        if (!promptOptimizerConfigured(state)) {
            if (options.openSettings !== false) openPromptOptimizerSettings(options.node || null);
            return {
                ok: false,
                error: String(state?.mode || PROMPT_OPTIMIZER_ENGINE_API) === PROMPT_OPTIMIZER_ENGINE_LOCAL
                    ? TEXT.optimizerMissingLocal
                    : TEXT.optimizerMissing,
            };
        }
        const data = await requestPromptOptimization({
            prompt: source,
            scene_guide: state.scene_guide,
            prompt_optimizer_language: state.language,
            mode: String(options.mode || MODE_SEGMENTS),
            audio_mode: "",
            seconds: Number(options.seconds || 5) || 5,
            segment_seconds: String(options.segment_seconds || ""),
            media_counts: { image: 0, video: 0, audio: 0 },
            resources: [],
            optimizer_mode: "whole_sequence",
        });
        return { ok: true, prompt: String(data?.prompt || "").trim() };
    },

    openPromptOptimizerSettings,

    /** 用整段文本覆盖某一段的提示词：结构化编辑器、prompt 控件、存档属性一起刷新。 */
    setPromptText(node, text, options = {}) {
        if (!node) return false;
        setPromptFromOptimizedText(node, String(text ?? ""), options);
        return true;
    },

    /** 把技能正文写进提示词（技能库里没有对应 H3 方案时使用）。 */
    async insertSkillText(node, skill) {
        const name = skill?.name || skill?.id || "";
        const id = skill?.id;
        if (!id) return false;
        let body = "";
        try {
            const core = await import("./aicg3d-core.js");
            body = String((await core.library.detail(id))?.body || "");
        } catch (error) {
            console.error("[AICG3D] 读取技能失败", error);
            return false;
        }
        if (!body.trim()) return false;
        const limit = 8000;
        const clipped = body.length > limit
            ? `${body.slice(0, limit)}\n……（正文过长已截断，完整内容见技能库）`
            : body;
        return aicg3dAppendPlainText(node, `\n【技能：${name}】\n${clipped}\n【技能结束】\n`);
    },

    /** 从输入目录挑中的素材：补进素材加载器后立即 @ 引用。 */
    attachMediaFromLibrary(node, file) {
        const loader = aicg3dLinkedLoader(node);
        if (!loader) return false;
        const group = MEDIA_LOADER_GROUPS.find((entry) => entry.type === file?.kind);
        if (!group) return false;
        const state = mediaLoaderReadState(loader);
        const list = state[group.key];
        if (!list.includes(file.path)) {
            list.push(file.path);
            mediaLoaderWriteState(loader, state);
            mediaLoaderRender(loader);
            mediaLoaderResize(loader);
        }
        return aicg3dInsertLoaderMention(loader, group.type, list.indexOf(file.path));
    },

    /** 上传到 ComfyUI 输入目录 -> 加入素材加载器 -> 插入 @ 引用。 */
    async uploadToTarget(node, files) {
        const loader = aicg3dLinkedLoader(node);
        if (!loader) return 0;
        const state = mediaLoaderReadState(loader);
        const added = [];
        for (const file of Array.from(files || [])) {
            const type = mediaLoaderTypeForFile(file);
            const group = MEDIA_LOADER_GROUPS.find((entry) => entry.type === type);
            if (!group) continue;
            try {
                const filename = await mediaLoaderUploadOne(file);
                if (!filename || state[group.key].includes(filename)) continue;
                state[group.key].push(filename);
                added.push({ type: group.type, index: state[group.key].length - 1 });
            } catch (error) {
                console.error("[AICG3D] 上传失败", error);
            }
        }
        if (!added.length) return 0;
        mediaLoaderWriteState(loader, state);
        mediaLoaderRender(loader);
        mediaLoaderResize(loader);
        for (const entry of added) aicg3dInsertLoaderMention(loader, entry.type, entry.index);
        return added.length;
    },
};
/* cache-bust: v4 restore media loader visibility after resize */
function mediaLoaderNormalizeFilename(value) {
    const filename = String(value || "").replaceAll("\\", "/").replace(/^\/+/, "").trim();
    if (!filename || filename.split("/").includes("..")) return "";
    return filename;
}

function mediaLoaderRawState(node) {
    const widget = mediaLoaderStorageWidget(node);
    const state = { images: [], audios: [], videos: [] };
    if (!widget) return state;
    let value = widget.value;
    if (isSequenceSegmentNode(node) && !value) value = node.properties?.minimax_h3_inline_media_state || "";
    if (typeof value === "string") {
        try { value = JSON.parse(value || "{}"); } catch { value = {}; }
    }
    const seen = new Set();
    for (const group of MEDIA_LOADER_GROUPS) {
        const values = Array.isArray(value?.[group.key]) ? value[group.key] : [];
        for (const raw of values) {
            const filename = mediaLoaderNormalizeFilename(typeof raw === "object" ? raw?.filename : raw);
            const key = `${group.type}:${filename}`;
            if (!filename || seen.has(key)) continue;
            seen.add(key);
            const entry = { filename };
            if (raw && typeof raw === "object") {
                for (const keyName of ["start", "end", "duration"]) {
                    const number = Number(raw?.[keyName]);
                    if (Number.isFinite(number) && number >= 0) entry[keyName] = number;
                }
                if (entry.end != null && entry.end <= (entry.start || 0)) delete entry.end;
            }
            state[group.key].push(entry);
        }
    }
    return state;
}

function mediaLoaderTrimEntry(node, type, filename) {
    const key = `${type}s`;
    return mediaLoaderRawState(node)[key]?.find((entry) => entry.filename === filename) || null;
}
function mediaLoaderFormatClock(seconds) {
    const value = Math.max(0, Number(seconds) || 0);
    const minutes = Math.floor(value / 60);
    const remainder = value % 60;
    return `${minutes}:${remainder.toFixed(1).padStart(4, "0")}`;
}

function mediaLoaderTrimLabel(entry) {
    const start = Number(entry?.start);
    const end = Number(entry?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return "";
    return `${mediaLoaderFormatClock(start)}-${mediaLoaderFormatClock(end)}`;
}

function mediaLoaderStopActiveMedia() {
    try { mediaLoaderActiveAudio?.pause?.(); } catch {}
    try { mediaLoaderActiveVideo?.pause?.(); } catch {}
    mediaLoaderActiveAudio = null;
    mediaLoaderActiveVideo = null;
}

function mediaLoaderClearAll(node) {
    if (!node) return;
    mediaLoaderActiveTrimOverlay?.close?.();
    mediaLoaderStopActiveMedia();
    mediaLoaderWriteState(node, { images: [], audios: [], videos: [] });
    delete node.__h3MissingMedia;
    mediaLoaderRender(node);
    toast("已清空全部素材", "ok");
}

function mediaLoaderSetTrim(node, type, filename, start, end, duration) {
    const state = mediaLoaderReadState(node);
    const trimMap = mediaLoaderTrimMapFromRawState(mediaLoaderRawState(node));
    const key = `${type}s`;
    if (!state[key].includes(filename)) return;
    trimMap[type] ||= {};
    const total = Math.max(0, Number(duration) || 0);
    const from = Math.max(0, Math.min(Number(start) || 0, total));
    const to = Math.max(from, Math.min(Number(end) || 0, total));
    if (from <= 0.04 && total > 0 && to >= total - 0.04) {
        delete trimMap[type][filename];
    } else {
        trimMap[type][filename] = { start: from, end: to, duration: total };
    }
    mediaLoaderWriteState(node, state, { trimMap });
    mediaLoaderRender(node);
}

function mediaLoaderOpenTrimEditor(node, group, filename) {
    mediaLoaderActiveTrimOverlay?.close?.();
    mediaLoaderStopActiveMedia();
    const entry = mediaLoaderTrimEntry(node, group.type, filename) || { filename };
    const overlay = document.createElement("div");
    overlay.className = "h3-media-loader-trim-overlay";
    const dialog = document.createElement("div");
    dialog.className = "h3-media-loader-trim-dialog";
    const title = document.createElement("div");
    title.className = "h3-media-loader-trim-title";
    title.textContent = `${TEXT.mediaLoaderTrimTitle} · ${String(filename).split(/[\\/]/).pop() || filename}`;
    const preview = document.createElement(group.type === "video" ? "video" : "audio");
    preview.className = `h3-media-loader-trim-preview is-${group.type}`;
    preview.src = mediaLoaderEntryUrl(filename, group.type);
    preview.preload = "metadata";
    preview.controls = true;
    if (group.type === "video") preview.playsInline = true;
    const track = document.createElement("div");
    track.className = "h3-media-loader-trim-track";
    const region = document.createElement("div");
    region.className = "h3-media-loader-trim-region";
    const playhead = document.createElement("div");
    playhead.className = "h3-media-loader-trim-playhead";
    track.append(region, playhead);
    const makeRangeRow = (labelText, role) => {
        const row = document.createElement("label");
        row.className = "h3-media-loader-trim-row";
        const label = document.createElement("span");
        label.textContent = labelText;
        const range = document.createElement("input");
        range.type = "range";
        range.min = "0";
        range.step = "0.05";
        range.dataset.trimRole = role;
        const number = document.createElement("input");
        number.type = "number";
        number.min = "0";
        number.step = "0.1";
        number.dataset.trimNumber = role;
        row.append(label, range, number);
        return { row, range, number };
    };
    const startControl = makeRangeRow(TEXT.mediaLoaderTrimStart, "start");
    const endControl = makeRangeRow(TEXT.mediaLoaderTrimEnd, "end");
    const positionControl = makeRangeRow(TEXT.mediaLoaderTrimPosition, "position");
    const lengthRow = document.createElement("label");
    lengthRow.className = "h3-media-loader-trim-row";
    const lengthLabel = document.createElement("span");
    lengthLabel.textContent = TEXT.mediaLoaderTrimLength;
    const lengthInput = document.createElement("input");
    lengthInput.type = "text";
    lengthInput.inputMode = "decimal";
    lengthInput.autocomplete = "off";
    lengthInput.dataset.trimLength = "true";
    lengthInput.setAttribute("aria-label", TEXT.mediaLoaderTrimLength);
    lengthInput.placeholder = ZH_BROWSER ? "例如 5 \u6216 6\u79d2" : "e.g. 5 or 6s";
    const lengthTotal = document.createElement("span");
    lengthTotal.className = "h3-media-loader-trim-duration";
    lengthRow.append(lengthLabel, lengthInput, lengthTotal);
    const durationInfo = document.createElement("div");
    durationInfo.className = "h3-media-loader-trim-duration";
    const actions = document.createElement("div");
    actions.className = "h3-media-loader-trim-actions";
    const full = document.createElement("button");
    full.type = "button";
    full.textContent = TEXT.mediaLoaderTrimFull;
    const playSelection = document.createElement("button");
    playSelection.type = "button";
    playSelection.textContent = TEXT.mediaLoaderTrimPreview;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = TEXT.mediaLoaderCancel;
    const save = document.createElement("button");
    save.type = "button";
    save.className = "is-primary";
    save.textContent = TEXT.mediaLoaderSave;
    save.disabled = !(Number(entry.duration) > 0);
    actions.append(full, playSelection, cancel, save);
    dialog.append(
        title,
        preview,
        track,
        lengthRow,
        positionControl.row,
        startControl.row,
        endControl.row,
        durationInfo,
        actions,
    );
    overlay.append(dialog);
    document.body.append(overlay);

    let duration = Math.max(0.1, Number(entry.duration) || Number(preview.duration) || 0.1);
    let start = Math.max(0, Math.min(Number(entry.start) || 0, duration));
    let selectionInitialized = Number.isFinite(Number(entry.end)) && Number(entry.end) > start;
    let end = selectionInitialized
        ? Math.min(Number(entry.end), duration)
        : duration;
    const update = () => {
        const minimum = Math.min(0.1, duration);
        start = Math.max(0, Math.min(start, Math.max(0, duration - minimum)));
        end = Math.max(start + minimum, Math.min(end, duration));
        if (end > duration) {
            end = duration;
            start = Math.max(0, Math.min(start, duration - minimum));
        }
        const selectionLength = Math.max(minimum, end - start);
        const maxStart = Math.max(0, duration - selectionLength);
        for (const control of [startControl, endControl, positionControl]) {
            control.range.max = String(control === positionControl ? maxStart : duration);
            control.number.max = String(control === positionControl ? maxStart : duration);
        }
        startControl.range.value = String(start);
        endControl.range.value = String(end);
        startControl.number.value = start.toFixed(2);
        endControl.number.value = end.toFixed(2);
        positionControl.range.value = String(start);
        positionControl.number.value = start.toFixed(2);
        if (document.activeElement !== lengthInput) {
            lengthInput.value = formatMediaLoaderTrimLength(selectionLength);
        }
        lengthTotal.textContent = mediaLoaderFormatClock(duration);
        region.style.left = `${(start / duration) * 100}%`;
        region.style.width = `${Math.max(0, (selectionLength / duration) * 100)}%`;
        durationInfo.textContent = `${TEXT.mediaLoaderTrimDuration} ${mediaLoaderFormatClock(selectionLength)} / ${mediaLoaderFormatClock(duration)}`;
    };
    const setBound = (role, value) => {
        const number = Number(value);
        if (!Number.isFinite(number)) return;
        selectionInitialized = true;
        if (role === "start") start = Math.min(number, end - Math.min(0.1, duration));
        else end = Math.max(number, start + Math.min(0.1, duration));
        update();
    };
    startControl.range.addEventListener("input", () => setBound("start", startControl.range.value));
    endControl.range.addEventListener("input", () => setBound("end", endControl.range.value));
    startControl.number.addEventListener("change", () => setBound("start", startControl.number.value));
    endControl.number.addEventListener("change", () => setBound("end", endControl.number.value));
    const moveSelection = (value) => {
        const number = Number(value);
        if (!Number.isFinite(number)) return;
        selectionInitialized = true;
        const selectionLength = Math.max(Math.min(0.1, duration), end - start);
        start = Math.max(0, Math.min(number, Math.max(0, duration - selectionLength)));
        end = Math.min(duration, start + selectionLength);
        update();
    };
    const applyLength = (value) => {
        const requested = parseMediaLoaderTrimSeconds(value);
        if (!Number.isFinite(requested)) {
            update();
            return;
        }
        selectionInitialized = true;
        const selectionLength = Math.min(duration, Math.max(Math.min(0.1, duration), requested));
        if (start + selectionLength > duration) start = Math.max(0, duration - selectionLength);
        end = Math.min(duration, start + selectionLength);
        update();
    };
    positionControl.range.addEventListener("input", () => moveSelection(positionControl.range.value));
    positionControl.number.addEventListener("change", () => moveSelection(positionControl.number.value));
    lengthInput.addEventListener("change", () => applyLength(lengthInput.value));
    lengthInput.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        applyLength(lengthInput.value);
        lengthInput.blur();
    });
    preview.addEventListener("timeupdate", () => {
        const current = Number(preview.currentTime) || 0;
        playhead.style.left = `${Math.max(0, Math.min(1, current / duration)) * 100}%`;
        if (current >= end) preview.pause();
    });
    preview.addEventListener("loadedmetadata", () => {
        const actual = Number(preview.duration);
        if (Number.isFinite(actual) && actual > 0) {
            duration = actual;
            if (!selectionInitialized) {
                start = 0;
                end = actual;
                selectionInitialized = true;
            } else {
                end = Math.min(end || actual, actual);
            }
            save.disabled = false;
            update();
        }
    }, { once: true });
    full.addEventListener("click", () => { selectionInitialized = true; start = 0; end = duration; update(); });
    playSelection.addEventListener("click", async () => {
        try {
            preview.currentTime = start;
            await preview.play();
        } catch (error) {
            console.warn("Media trim preview could not play", error);
        }
    });
    const close = () => {
        try { preview.pause(); } catch {}
        document.removeEventListener("keydown", onKeyDown, true);
        overlay.remove();
        if (mediaLoaderActiveTrimOverlay?.overlay === overlay) mediaLoaderActiveTrimOverlay = null;
    };
    const onKeyDown = (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            close();
        }
    };
    document.addEventListener("keydown", onKeyDown, true);
    cancel.addEventListener("click", close);
    save.addEventListener("click", () => {
        mediaLoaderSetTrim(node, group.type, filename, start, end, duration);
        toast(`已保存截取 ${mediaLoaderFormatClock(start)}-${mediaLoaderFormatClock(end)}`, "ok");
        close();
    });
    mediaLoaderActiveTrimOverlay = { overlay, close };
    update();
}
function sequenceGraphScope(graph = app.graph) {
    if (!graph) return "aicg3d:h3:unknown";
    graph.extra ||= {};
    let scope = String(graph.extra[SEQUENCE_GRAPH_SCOPE_PROP] || "").trim();
    if (!scope) {
        const random = globalThis.crypto?.randomUUID?.().slice(0, 12) || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        scope = `aicg3d:${random}`;
        graph.extra[SEQUENCE_GRAPH_SCOPE_PROP] = scope;
    }
    return scope;
}

function sequenceChainRoot(node) {
    let current = node;
    const seen = new Set();
    while (current && !seen.has(current)) {
        seen.add(current);
        const previous = previousSequenceSegment(current);
        if (!previous) break;
        current = previous;
    }
    return current || node;
}

function sequenceNodeExcludedFromExecution(node) {
    const mode = Number(node?.mode);
    const never = Number(globalThis.LiteGraph?.NEVER ?? 2);
    const bypass = Number(globalThis.LiteGraph?.BYPASS ?? 4);
    return mode === never || mode === bypass;
}

function sequenceEffectiveChain(tail) {
    const nodes = [];
    const seen = new Set();
    let current = tail;
    while (current && isSequenceSegmentNode(current) && !seen.has(current)) {
        seen.add(current);
        if (!sequenceNodeExcludedFromExecution(current)) nodes.push(current);
        current = previousSequenceSegment(current);
    }
    nodes.reverse();
    return {
        nodes,
        indices: nodes.map((node) => sequenceSegmentOrdinal(node)),
        count: nodes.length,
        tail: nodes[nodes.length - 1] || null,
    };
}

function sequenceNodeIdList(node) {
    const ids = [];
    const seen = new Set();
    const queue = [node];
    const graph = node?.graph || app.graph;
    while (queue.length) {
        const current = queue.shift();
        if (!current) continue;
        const id = String(current.id ?? "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
        for (const output of current.outputs || []) {
            for (const linkId of output?.links || []) {
                const link = getNativeGraphLink(graph, linkId);
                if (!link) continue;
                const targetId = link.target_id ?? link.targetId ?? link.to_id ?? link.toId;
                const target = targetId != null ? graph?.getNodeById?.(Number(targetId)) : null;
                if (target) queue.push(target);
            }
        }
    }
    return ids;
}

function sequenceCombineChainKey(combine) {
    const graph = combine?.graph || app.graph;
    const input = (combine?.inputs || []).find((slot) => String(slot?.name || "") === "final_segment");
    const sourceId = nativeLinkOriginId(graph, input);
    const source = sourceId != null ? graph?.getNodeById?.(Number(sourceId)) : null;
    const root = sequenceChainRoot(source);
    return root ? String(root.id) : "";
}

function sequenceCombineTargetIds(graph = app.graph) {
    const targets = [];
    for (const combine of sequenceCombineNodes(graph)) {
        const input = (combine.inputs || []).find((slot) => String(slot?.name || "") === "final_segment");
        if (input?.link == null) continue;
        const sourceId = nativeLinkOriginId(graph, input);
        const source = sourceId != null ? graph?.getNodeById?.(Number(sourceId)) : null;
        const effective = sequenceEffectiveChain(source);
        if (!effective.count) continue;
        const chainKey = String(effective.nodes[0]?.id ?? "");
        if (!chainKey) continue;
        targets.push({
            node: combine,
            sourceNode: effective.tail,
            chainKey,
            segmentCount: effective.count,
            segmentIndices: effective.indices,
            segmentNodeIds: effective.nodes.map((item) => String(item.id)),
        });
    }
    return targets;
}

function applySequenceCacheOnlyTargets(targets) {
    const cacheOnlyIds = [];
    sequenceCacheOnlyNodes.clear();
    sequenceCacheOnlyChainKeys.clear();
    sequenceCacheOnlyCounts.clear();
    sequenceCacheOnlyIndices.clear();
    sequenceCacheOnlySegmentIds.clear();
    sequenceCacheOnlySegmentDirs.clear();
    const graph = app.graph;
    const globalNode = (graph?._nodes || graph?.nodes || []).find(isSequenceGlobalNode);
    const segmentDir = globalNode
        ? String(getWidgetValue(globalNode, "segment_output_directory", ""))
        : "";
    for (const item of targets) {
        const id = String(item.node.id);
        cacheOnlyIds.push(id);
        sequenceCacheOnlyNodes.add(id);
        sequenceCacheOnlyChainKeys.set(id, item.chainKey);
        sequenceCacheOnlyCounts.set(id, item.segmentCount);
        sequenceCacheOnlyIndices.set(id, item.segmentIndices);
        sequenceCacheOnlySegmentIds.set(id, item.segmentNodeIds);
        sequenceCacheOnlySegmentDirs.set(id, segmentDir);
    }
    return cacheOnlyIds;
}

function clearSequenceCacheOnlyTargets(ids = []) {
    for (const id of ids) {
        sequenceCacheOnlyNodes.delete(String(id));
        sequenceCacheOnlyChainKeys.delete(String(id));
        sequenceCacheOnlyCounts.delete(String(id));
        sequenceCacheOnlyIndices.delete(String(id));
        sequenceCacheOnlySegmentIds.delete(String(id));
        sequenceCacheOnlySegmentDirs.delete(String(id));
    }
}

async function composeSequenceCachedFinal(node) {
    if (!isFinalSequenceUpscaleNode(node) || !finalSequenceManualDrawEnabled(node)) return false;
    if (typeof app.queuePrompt !== "function") return false;
    if (app.processingQueue || sequenceCombineInFlight) {
        toast("当前还有任务在运行，等完成后再确认合成", "warn");
        return false;
    }
    const graph = node.graph || app.graph;
    const targets = sequenceCombineTargetIds(graph).filter((item) => item.node === node);
    if (!targets.length) {
        toast("没有找到可合成的完整段落链，请先连接最后一段", "error");
        return false;
    }

    const cacheOnlyIds = applySequenceCacheOnlyTargets(targets);
    const queueNodeIds = normalizePartialExecutionTargetIds([
        ...cacheOnlyIds,
        ...cacheOnlyIds.flatMap((id) => sequenceNodeIdList(graph.getNodeById?.(Number(id)))),
    ]);
    sequenceCombineInFlight = true;
    sequenceCombinePromptId = null;
    refreshFinalSequenceComposeControls(node);
    try {
        const queued = await app.queuePrompt(0, 1, { queueNodeIds });
        if (queued === false) {
            sequenceCombineInFlight = false;
            sequenceCombinePromptId = null;
            refreshFinalSequenceComposeControls(node);
            toast("最终合成未进入队列", "warn");
            return false;
        }
        toast("已提交最终合成：只使用当前段落缓存", "ok");
        return true;
    } catch (error) {
        sequenceCombineInFlight = false;
        sequenceCombinePromptId = null;
        console.error("[AICG3D] 确认合成失败", error);
        toast(String(error?.message || error || "最终合成提交失败"), "error");
        return false;
    } finally {
        queueMicrotask(() => clearSequenceCacheOnlyTargets(cacheOnlyIds));
    }
}

function sequenceRandomSeed() {
    return Math.max(1, Math.floor(Math.random() * 4294967294) + 1);
}

function refreshSequenceDrawButtons(node) {
    const session = node?.__h3DrawSession;
    const draw = node?.__h3SequenceDrawButton;
    const stop = node?.__h3SequenceStopButton;
    if (!draw || !stop) return;
    const active = Boolean(session?.active);
    draw.textContent = active && session?.running ? "抽卡中" : "抽卡时段";
    draw.disabled = active;
    stop.disabled = !active;
    draw.style.opacity = active ? ".55" : "1";
    stop.style.opacity = active ? "1" : ".55";
}

function finishSequenceDrawSession(node, detail = "") {
    const session = node?.__h3DrawSession;
    if (session?.retryTimer) clearTimeout(session.retryTimer);
    if (node) {
        node.__h3DrawSession = null;
        sequenceDrawSessions.delete(String(node.id));
        refreshSequenceDrawButtons(node);
    }
    if (detail) toast(detail, "ok");
}

async function queueSequenceDrawOnce(node, session) {
    if (!session?.active || session.stopRequested || node.__h3DrawSession !== session) return;
    if (app.processingQueue) {
        if (session.retryTimer) clearTimeout(session.retryTimer);
        session.retryTimer = setTimeout(() => queueSequenceDrawOnce(node, session), 650);
        return;
    }
    session.queued = true;
    session.running = false;
    session.promptId = null;
    setWidgetValue(node, "seed", sequenceRandomSeed());
    node.graph?.change?.();
    refreshSequenceDrawButtons(node);
    let accepted = false;
    const graph = node.graph || app.graph;
    const effective = sequenceEffectiveChain(node);
    const activeIndex = effective.nodes.indexOf(node);
    const previousNode = activeIndex > 0 ? effective.nodes[activeIndex - 1] : null;
    const root = effective.nodes[0] || sequenceChainRoot(node);
    sequenceDrawTargetNodes.set(String(node.id), {
        scope: sequenceGraphScope(graph),
        chainKey: String(root?.id || ""),
        index: sequenceSegmentOrdinal(node),
        previousIndex: previousNode ? sequenceSegmentOrdinal(previousNode) : 0,
        previousNodeId: previousNode ? String(previousNode.id) : "",
    });
    try {
        accepted = await app.queuePrompt(0, 1, { queueNodeIds: [String(node.id)] });
    } catch (error) {
        console.error("[AICG3D] 单段抽卡提交失败", error);
        finishSequenceDrawSession(node, `第 ${sequenceSegmentOrdinal(node)} 段抽卡提交失败`);
        toast(String(error?.message || error || "抽卡提交失败"), "error");
        return;
    } finally {
        sequenceDrawTargetNodes.delete(String(node.id));
    }
    if (node.__h3DrawSession !== session || !session.active) return;
    if (accepted === false) {
        session.queued = false;
        if (!session.stopRequested) session.retryTimer = setTimeout(() => queueSequenceDrawOnce(node, session), 650);
    }
}

function startSequenceDraw(node) {
    if (!isSequenceSegmentNode(node)) return false;
    if (node.__h3DrawSession?.active) {
        toast("这一段正在抽卡，先点“停止抽卡”再重新开始", "warn");
        return false;
    }
    const session = { active: true, queued: false, running: false, stopRequested: false, promptId: null, retryTimer: null };
    node.__h3DrawSession = session;
    sequenceDrawSessions.set(String(node.id), session);
    refreshSequenceDrawButtons(node);
    toast(`开始抽卡第 ${sequenceSegmentOrdinal(node)} 段；本次只抽一次，其他段落保持不变`, "ok");
    queueSequenceDrawOnce(node, session).catch((error) => {
        console.error("[AICG3D] 抽卡循环异常", error);
        finishSequenceDrawSession(node, "抽卡循环已停止");
    });
    return true;
}

function stopSequenceDraw(node, { interrupt = true, silent = false } = {}) {
    const session = node?.__h3DrawSession;
    if (!session) return false;
    session.stopRequested = true;
    if (session.retryTimer) {
        clearTimeout(session.retryTimer);
        session.retryTimer = null;
    }
    if (!session.running) {
        finishSequenceDrawSession(node, silent ? "" : "已停止抽卡，当前段保留最后一次结果");
        return true;
    }
    refreshSequenceDrawButtons(node);
    if (interrupt && session.promptId) api.interrupt(session.promptId).catch(() => {});
    if (!silent) toast("正在停止当前抽卡，保留已经完成的结果", "warn");
    return true;
}
function installSequenceDrawEvents() {
    if (sequenceDrawEventsInstalled) return;
    sequenceDrawEventsInstalled = true;
    api.addEventListener("execution_start", (event) => {
        const promptId = String(event?.detail?.prompt_id || "");
        for (const node of app.graph?._nodes || []) {
            const session = node?.__h3DrawSession;
            if (!session?.active || !session.queued || session.running) continue;
            session.queued = false;
            session.running = true;
            session.promptId = promptId || null;
            refreshSequenceDrawButtons(node);
        }
        if (sequenceCombineInFlight && !sequenceCombinePromptId) sequenceCombinePromptId = promptId || null;
    });
    api.addEventListener("execution_success", (event) => {
        const promptId = String(event?.detail?.prompt_id || "");
        for (const node of [...(app.graph?._nodes || [])]) {
            const session = node?.__h3DrawSession;
            if (!session?.running) continue;
            if (session.promptId && promptId && session.promptId !== promptId) continue;
            session.running = false;
            session.queued = false;
            session.promptId = null;
            finishSequenceDrawSession(
                node,
                session.stopRequested
                    ? "已停止抽卡；满意后点“确认合成”"
                    : `第 ${sequenceSegmentOrdinal(node)} 段抽卡完成，满意后点“确认合成”`,
            );
        }
        if (sequenceCombineInFlight && (!sequenceCombinePromptId || !promptId || sequenceCombinePromptId === promptId)) {
            sequenceCombineInFlight = false;
            sequenceCombinePromptId = null;
            for (const node of app.graph?._nodes || []) refreshFinalSequenceComposeControls(node);
            toast("最终拼接完成，其他段落没有重新生成", "ok");
        }
        scheduleNextSequenceCleanupPrompt();
    });
    const fail = (event, interrupted) => {
        const promptId = String(event?.detail?.prompt_id || "");
        pendingSequenceCleanupPrompts.length = 0;
        if (sequenceCleanupPromptTimer) {
            clearTimeout(sequenceCleanupPromptTimer);
            sequenceCleanupPromptTimer = null;
        }
        for (const node of [...(app.graph?._nodes || [])]) {
            const session = node?.__h3DrawSession;
            if (!session?.running && !session?.queued) continue;
            if (session.promptId && promptId && session.promptId !== promptId) continue;
            finishSequenceDrawSession(node, interrupted ? "抽卡已停止" : "抽卡失败，请查看 ComfyUI 错误信息");
        }
        if (sequenceCombineInFlight) {
            sequenceCombineInFlight = false;
            sequenceCombinePromptId = null;
            for (const node of app.graph?._nodes || []) refreshFinalSequenceComposeControls(node);
            toast(interrupted ? "最终合成已中断" : "最终合成失败，保留抽卡缓存，可直接重试", interrupted ? "warn" : "error");
        }
    };
    api.addEventListener("execution_error", (event) => fail(event, false));
    api.addEventListener("execution_interrupted", (event) => fail(event, true));
}

function normalizePartialExecutionTargetIds(values) {
    if (!Array.isArray(values)) return [];
    return [...new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean))];
}

function installSequenceQueueHook() {
    if (sequenceQueueHookInstalled || typeof app.queuePrompt !== "function") return;
    sequenceQueueHookInstalled = true;
    const originalQueuePrompt = app.queuePrompt;
    app.queuePrompt = async function sequenceCacheAwareQueuePrompt(...args) {
        let options = args[2];
        if (Array.isArray(options)) options = { queueNodeIds: options };
        else options = options && typeof options === "object" ? { ...options } : {};

        const requestedTargets = options.queueNodeIds ?? options.partialExecutionTargets;
        let explicitTargets = normalizePartialExecutionTargetIds(requestedTargets);
        if (Array.isArray(requestedTargets)) {
            if (explicitTargets.length) options.queueNodeIds = explicitTargets;
            else delete options.queueNodeIds;
            delete options.partialExecutionTargets;
            args[2] = options;
        }

        if (!explicitTargets.length) {
            const targets = sequenceCombineTargetIds(app.graph);
            const manualTargets = targets.filter((item) => finalSequenceManualDrawEnabled(item.node));
            if (manualTargets.length) {
                const generationTargets = normalizePartialExecutionTargetIds(
                    manualTargets.map((item) => item.sourceNode?.id),
                );
                if (generationTargets.length) {
                    options.queueNodeIds = generationTargets;
                    args[2] = options;
                    explicitTargets = generationTargets;
                    toast("手动抽卡模式：正在生成全部段落，不会自动合成；抽卡满意后点“确认合成”", "ok");
                }
            }
        }

        return originalQueuePrompt.apply(this, args);
    };
}
