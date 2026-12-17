# Copyright (c) 2026 nkxx188
# Licensed under the MIT License
#
# 本模块源自 ComfyUI-MiniMaxH3-Easy (MIT License)
# 原始来源: https://github.com/nkxx188/ComfyUI-MiniMaxH3-Easy

"""A compact MiniMax H3 entry point for ComfyUI.

The node intentionally keeps the graph contract small: one loader bundle, one
mode-aware conditioning node, and standard ComfyUI outputs for the sampler
chain. The browser extension supplies the ordered virtual media inputs.
"""

from __future__ import annotations

import gc
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import hashlib
import base64
import asyncio
import json
import io
import mimetypes
import tempfile
import urllib.parse
import urllib.request
import weakref
from collections import OrderedDict
from collections.abc import Mapping
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, replace
from functools import lru_cache
from fractions import Fraction
from typing import Any, Optional

import torch

try:
    from aicg3d_h3easy.sampling_strategies import (
        SAMPLING_PLAN_TYPE,
        SELFLIFT_KIND,
        MiniMaxH3SamplingPlan,
        _resize_keyframe_conditioning,
        _zero_conditioning as _zero_h3_conditioning,
        sample_with_plan as sample_with_sampling_plan,
    )
except Exception:
    # Keep the rest of the suite importable on stripped-down installs. Nodes
    # that actually request SelfLift still fail loudly when executed.
    SAMPLING_PLAN_TYPE = "MINIMAX_H3_SAMPLING_PLAN"
    SELFLIFT_KIND = "selflift"

    class MiniMaxH3SamplingPlan:
        def __init__(self, *args, **kwargs):
            raise RuntimeError("SelfLift sampling strategies are unavailable in this ComfyUI build")

    def sample_with_sampling_plan(*args, **kwargs):
        raise RuntimeError("SelfLift sampling strategies are unavailable in this ComfyUI build")

    def _zero_h3_conditioning(conditioning):
        raise RuntimeError("SelfLift sampling strategies are unavailable in this ComfyUI build")

    def _resize_keyframe_conditioning(conditioning, _height, _width):
        return conditioning


try:
    import requests
except ImportError:  # Optional: only prompt optimization API calls need requests.
    requests = None

try:
    import psutil
except ImportError:  # Optional: memory-aware sizing falls back to conservative defaults.
    psutil = None

try:
    from PIL import Image, ImageOps
except Exception:  # Pillow is optional for the host, but normally bundled with ComfyUI.
    Image = None
    ImageOps = None

import comfy.sample
import comfy.samplers
import comfy.utils

import comfy.model_management
import comfy.latent_formats
import folder_paths
import node_helpers
import nodes
from comfy_api.latest import InputImpl, Types
from comfy_execution.graph_utils import ExecutionBlocker
from comfy_extras import nodes_audio, nodes_custom_sampler
from comfy_extras import nodes_minimax_h3 as h3
try:
    from aicg3d_h3easy.h3_latent_upscaler import MiniMaxH3EasyLatentUpscaler3D, scan_models as scan_latent_upscaler_models
except ImportError:
    MiniMaxH3EasyLatentUpscaler3D = None
    scan_latent_upscaler_models = None
from aicg3d import prompt_guides as prompt_guide_lib
from aicg3d.network_policy import sanitize_optimizer_url, validate_optimizer_endpoint
from aicg3d_h3easy import accel as accel_lib
from aicg3d_h3easy import relay_vsr
from aicg3d_h3easy import semantic_bridge as bridge_lib



MODE_IMAGE = "image"
MODE_T2VA = "T2VA"
MODE_I2VA = "I2VA"
MODE_FL2VA = "FL2VA"
MODE_L2VA = "L2VA"
MODE_REFERENCE = "reference"
MODE_DIGITAL_HUMAN = "digital_human"
MODE_SEGMENTS = "context_segments"
DIGITAL_HUMAN_MAX_SEGMENT_SECONDS = 15.0
KEYFRAME_GENERATION_MODES = (MODE_IMAGE, MODE_I2VA, MODE_FL2VA, MODE_L2VA)
REFERENCE_GENERATION_MODES = (MODE_REFERENCE, MODE_DIGITAL_HUMAN)
GENERATION_MODE_CHOICES = [
    MODE_REFERENCE,
    MODE_T2VA,
    MODE_I2VA,
    MODE_FL2VA,
    MODE_L2VA,
    MODE_IMAGE,
    MODE_DIGITAL_HUMAN,
]
CONTEXT_AUDIO_GENERATED = "generated"
CONTEXT_AUDIO_DIGITAL_HUMAN = MODE_DIGITAL_HUMAN
KEYFRAME_FIRST = "first"
KEYFRAME_LAST = "last"
REF_IMAGE_1K = "1k"
REF_IMAGE_15K = "1.5k"
REF_IMAGE_2K = "2k"
REF_IMAGE_MATCH = "match"
REF_IMAGE_ORIGINAL = "original"
REFERENCE_MENTION_FILENAME = "filename"
REFERENCE_MENTION_INDEX = "index"
NONE_MODEL = "none"
NONE_MODEL_DISPLAY_VALUES = (NONE_MODEL, "None", "无")
NONE_MODEL_ALIASES = {value.lower() for value in NONE_MODEL_DISPLAY_VALUES}
# AICG3D：加载器槽位填了非 MiniMax H3 主干（例如 Anima 这类 2D 图像模型）时的处理方式。
# 两种都是"能加载任何文件"，区别只在发现跑不了之后怎么办。
NON_H3_POLICY_FALLBACK = "自动回落"
NON_H3_POLICY_STRICT = "按所选加载"
NON_H3_POLICY_CHOICES = (NON_H3_POLICY_FALLBACK, NON_H3_POLICY_STRICT)
# AICG3D：两个 VAE 槽位优先选中的文件。本机没有这两条时，按 vae 文件夹内容顺延。
DEFAULT_VIDEO_VAE = "minimax_h3_video_vae_fp16.safetensors"
DEFAULT_AUDIO_VAE = "minimax_h3_audio_vae_fp32.safetensors"
RESOLUTION_360 = "360P"
RESOLUTION_416 = "416P"
RESOLUTION_480 = "480P"
RESOLUTION_540 = "540P"
RESOLUTION_640 = "640P"
RESOLUTION_720 = "720P"
RESOLUTION_768 = "768P"
RESOLUTION_832 = "832P"
RESOLUTION_928 = "928P"
RESOLUTION_1024 = "1024P"
RESOLUTION_1080 = "1080P"
RESOLUTION_CUSTOM = "custom"
ASPECT_SQUARE = "1:1"
ASPECT_PHOTO_PORTRAIT = "2:3"
ASPECT_PHOTO = "3:2"
ASPECT_STANDARD_PORTRAIT = "3:4"
ASPECT_STANDARD = "4:3"
ASPECT_WIDESCREEN_PORTRAIT = "9:16"
ASPECT_WIDESCREEN = "16:9"
ASPECT_ULTRAWIDE = "21:9"
RESOLUTION_MEGAPIXELS = {
    RESOLUTION_360: 0.2,
    RESOLUTION_416: 0.3,
    RESOLUTION_480: 0.4,
    RESOLUTION_540: 0.5,
    RESOLUTION_640: 0.7,
    RESOLUTION_720: 0.9,
    RESOLUTION_768: 1.0,
    RESOLUTION_832: 1.2,
    RESOLUTION_928: 1.5,
    RESOLUTION_1024: 1.8,
    RESOLUTION_1080: 2.0,
}
RESOLUTIONS = (*RESOLUTION_MEGAPIXELS, RESOLUTION_CUSTOM)
REFERENCE_IMAGE_AREAS = {
    REF_IMAGE_1K: 1024 * 1024,
    REF_IMAGE_15K: 1536 * 1536,
    REF_IMAGE_2K: 2048 * 2048,
}
REFERENCE_SIZE_SEARCH_RADIUS = 16
ASPECT_RATIOS = {
    ASPECT_SQUARE: (1, 1),
    ASPECT_PHOTO_PORTRAIT: (2, 3),
    ASPECT_PHOTO: (3, 2),
    ASPECT_STANDARD_PORTRAIT: (3, 4),
    ASPECT_STANDARD: (4, 3),
    ASPECT_WIDESCREEN_PORTRAIT: (9, 16),
    ASPECT_WIDESCREEN: (16, 9),
    ASPECT_ULTRAWIDE: (21, 9),
}
ASPECT_SELECTOR_LABELS = {
    ASPECT_SQUARE: "1:1 (Square)",
    ASPECT_PHOTO_PORTRAIT: "2:3 (Portrait Photo)",
    ASPECT_PHOTO: "3:2 (Photo)",
    ASPECT_STANDARD_PORTRAIT: "3:4 (Portrait Standard)",
    ASPECT_STANDARD: "4:3 (Standard)",
    ASPECT_WIDESCREEN_PORTRAIT: "9:16 (Portrait Widescreen)",
    ASPECT_WIDESCREEN: "16:9 (Widescreen)",
    ASPECT_ULTRAWIDE: "21:9 (Ultrawide)",
}
MAX_MEDIA = 15
MAX_IMAGES = 9
MAX_VIDEOS = 3
MAX_AUDIOS = 3
# The splitter is a general-purpose counterpart to Media Bridge.  It accepts
# the larger context-library budget while keeping a finite, stable output
# schema for ComfyUI workflows.
MEDIA_SPLITTER_MAX_IMAGES = 27
MEDIA_SPLITTER_MAX_VIDEOS = 9
MEDIA_SPLITTER_MAX_AUDIOS = 9
# How Media Splitter should handle a requested output for which the bundle
# does not contain a corresponding resource.  The original block behavior is
# kept as the default for existing workflows; returning None is opt-in.
MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL = "block_missing"
MEDIA_SPLITTER_EMPTY_OUTPUT_ALLOW_NONE = "allow_none"
MEDIA_SPLITTER_EMPTY_OUTPUT_MODES = (
    MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL,
    MEDIA_SPLITTER_EMPTY_OUTPUT_ALLOW_NONE,
)
MEDIA_BUNDLE_TYPE = "MINIMAX_H3_MEDIA_BUNDLE"
CHARACTER_VOICE_CAST_TYPE = "AICG3D_CHARACTER_VOICE_CAST"
SEGMENT_RESULT_TYPE = "MINIMAX_H3_SEGMENTS"
SEGMENT_STEP_TYPE = "MINIMAX_H3_SEGMENT_STEP"
SEGMENT_SAMPLE_SETUP_TYPE = "MINIMAX_H3_SEGMENT_SAMPLE_SETUP"
MIN_SECONDS = 0.2
MAX_SECONDS = 30.0
REFERENCE_VIDEO_CACHE_MAX_ENTRIES = 2
REFERENCE_VIDEO_CACHE_HARD_LIMIT_BYTES = 2 * 1024 ** 3
REFERENCE_VIDEO_CACHE_RESERVE_BYTES = 2 * 1024 ** 3
REFERENCE_VIDEO_CACHE_AVAILABLE_FRACTION = 0.125
# Keep the reference-video cache implementation available for future tuning,
# but disable it by default until its memory behavior is better validated.
REFERENCE_VIDEO_CACHE_ENABLED = False
SEGMENT_MAX_COUNT = 30
SEGMENT_MAX_MEDIA = MAX_MEDIA * 3
SEGMENT_MAX_IMAGES = MAX_IMAGES * 3
SEGMENT_MAX_VIDEOS = MAX_VIDEOS * 3
SEGMENT_MAX_AUDIOS = MAX_AUDIOS * 3
SEGMENT_MIN_CONTEXT_FRAMES = 5
SEGMENT_DEFAULT_CONTEXT_FRAMES = 5
SEGMENT_MAX_CONTEXT_FRAMES = 141
SEGMENT_CONTEXT_GUIDE_FRAME_GRID = (5, 22, 39, 56, 73)
SEGMENT_CONTEXT_AV_FRAME_GRID = (39, 90, 141)
SEGMENT_CONTEXT_FRAME_GRID = SEGMENT_CONTEXT_GUIDE_FRAME_GRID
SEGMENT_FRAME_PER_TOKEN = (1, 4, 4, 4, 4)
#: Director Motion Context baseline: 22 video frames carry 40 audio ticks (~24 frames @ 24fps).
SEGMENT_MOTION_CONTEXT_AUDIO_FRAMES = 24
# Motion Context latent-taper recipe, kept internal: context noise only ever
# runs when a segment has a visual reference, so text-only continuation is
# untouched.  Both alphas default to 0.0 — read the note below before raising.
SEGMENT_CONTEXT_NOISE_ALPHA = 0.0            # was 0.45
SEGMENT_CONTEXT_NOISE_ALPHA_END = 0.0        # was 0.10
SEGMENT_CONTEXT_NOISE_RAMP_STEPS = 2
# Motion Context 的尾巴是 AddGuide 的**干净条件帧**（t=0），采样阶段不会被
# 去噪回来：掺进去的噪声洗不掉，只能被模型原样复现。0.45 相当于把锚点重建成
# 一张“半噪声图”，段 2 起整段观感自然和段 1 不是一套 —— 这是无 LoRA 也照样
# 偏色的原因，所以默认关闭。
#
# H3 的 VAE 在 encode 时做 (mean - latents_mean) / latents_std 归一化
# （comfy/ldm/minimax/vae.py:982），decode 再还原。所以采样空间里一个 token
# 的通道均值代表它相对“数据集平均画面”的亮度/色偏：整块乘 (1 - alpha)
# 不是“调暗”，而是把平均色拉向数据集均值（观感是变灰、变平、去饱和）。
# PRESERVE_DC 打开时先扣掉每通道空间均值再掺噪声、最后加回，把这条通路堵住；
# 将来想把 alpha 调回去（例如 0.10）做轻度纹理刷新时，请保持它为 True。
SEGMENT_CONTEXT_NOISE_PRESERVE_DC = True
# Keep a short, phase-aligned visual handoff at the outgoing edge. One H3
# temporal token can cover four frames, which is too little for the first
# generated body token to infer motion reliably from every scene.
SEGMENT_GUIDE_HANDOFF_VIDEO_TOKENS = 2
CONTEXT_CONTINUITY_GUIDE = "guide"
CONTEXT_CONTINUITY_LATENT = "latent_guide"
CONTEXT_CONTINUITY_SOFT_AV = "soft_av"
CONTEXT_CONTINUITY_HARD_AV = "hard_av"
CONTEXT_CONTINUITY_AV_MODES = (CONTEXT_CONTINUITY_SOFT_AV, CONTEXT_CONTINUITY_HARD_AV)
CONTEXT_CONTINUITY_MODES = (
    CONTEXT_CONTINUITY_LATENT,
    CONTEXT_CONTINUITY_GUIDE,
    CONTEXT_CONTINUITY_SOFT_AV,
    CONTEXT_CONTINUITY_HARD_AV,
)


class _H3TerminalProgress:
    """Render compact context progress without flooding ComfyUI's log."""

    WIDTH = 24

    def __init__(self, label: str, total: int):
        self.label = str(label)
        self.total = max(1, int(total))
        self.current = -1
        self.stage = ""
        self.interactive = bool(getattr(sys.stdout, "isatty", lambda: False)())
        self._last_length = 0

    def _line(self, current: int, stage: str) -> str:
        current = max(0, min(self.total, int(current)))
        filled = round(self.WIDTH * current / self.total)
        bar = "#" * filled + "-" * (self.WIDTH - filled)
        return f"[MiniMax H3] {self.label} [{bar}] {current}/{self.total} | {stage}"

    def update(self, current: int, stage: str) -> None:
        current = max(0, min(self.total, int(current)))
        stage = str(stage or "")
        if current == self.current and stage == self.stage:
            return
        line = self._line(current, stage)
        if self.interactive:
            padding = max(0, self._last_length - len(line))
            sys.stdout.write("\r" + line + (" " * padding))
            sys.stdout.flush()
            self._last_length = len(line)
        else:
            print(line, flush=True)
        self.current = current
        self.stage = stage

    def finish(self, stage: str = "completed") -> None:
        self.update(self.total, stage)
        if self.interactive:
            sys.stdout.write("\n")
            sys.stdout.flush()


SEGMENT_REFINE_WHOLE = "whole_segment"
SEGMENT_REFINE_TILED = "tiled_low_vram"
SEGMENT_REFINE_EXECUTION_MODES = (
    SEGMENT_REFINE_WHOLE,
    SEGMENT_REFINE_TILED,
)
SELECTED_VIDEO_SEGMENT_WHOLE = "whole_video"
SELECTED_VIDEO_SEGMENT_TIME_CUTS = "time_cuts"
SELECTED_VIDEO_SEGMENT_FRAME_CUTS = "frame_cuts"
SELECTED_VIDEO_SEGMENT_MODES = (
    SELECTED_VIDEO_SEGMENT_WHOLE,
    SELECTED_VIDEO_SEGMENT_TIME_CUTS,
    SELECTED_VIDEO_SEGMENT_FRAME_CUTS,
)
SELECTED_VIDEO_REPLACEMENT_CUSTOM = "custom"
SELECTED_VIDEO_REPLACEMENT_PEOPLE = "replace_people"
SELECTED_VIDEO_REPLACEMENT_BACKGROUND = "replace_background"
SELECTED_VIDEO_REPLACEMENT_MULTI = "multi_reference"
SELECTED_VIDEO_REPLACEMENT_TARGETS = (
    SELECTED_VIDEO_REPLACEMENT_CUSTOM,
    SELECTED_VIDEO_REPLACEMENT_PEOPLE,
    SELECTED_VIDEO_REPLACEMENT_BACKGROUND,
    SELECTED_VIDEO_REPLACEMENT_MULTI,
)
SELECTED_VIDEO_MULTI_REFERENCE_PROMPT = (
    "以 <Video 1> 为基础，结合 <Picture 1> 和 <Picture 2> 的参考内容执行替换；"
    "由用户提示词决定替换人物、替换背景或同时替换人物和背景。"
    "保持原视频的镜头运动、动作、走位、构图、时长以及未被指定替换的内容一致。"
    "画面干净锐利，无文字水印。"
)
SELECTED_VIDEO_SIMPLE_REPLACEMENT_PROMPTS = {
    SELECTED_VIDEO_REPLACEMENT_PEOPLE: (
        "以 <Video 1> 为基础，将视频中的所有人物全部替换为 <Picture 1> 中的人物；"
        "所有人的身份、五官、发型、服装和体型严格参考 <Picture 1>，"
        "同时保持原视频的背景、镜头运动、人物动作、走位、构图、光线和时长完全不变。"
        "画面干净锐利，无文字水印。"
    ),
    SELECTED_VIDEO_REPLACEMENT_BACKGROUND: (
        "将原视频中的背景、环境和场景整体替换为 <Picture 1> 中的背景；"
        "保持原视频中的所有人物身份、数量、服装、动作、走位、镜头运动、构图、光线和时长完全不变。"
        "画面干净锐利，无文字水印。"
    ),
}

# AICG3D：「已选视频上下文」的输出画布。默认整条跟着原片走（老行为）；要固定输出
# 档位时再指定分辨率 / 宽高比，或把宽高填进「自定义像素」。
CANVAS_FOLLOW_SOURCE = "跟随原片"
SELECTED_VIDEO_CANVAS_RESOLUTIONS = (CANVAS_FOLLOW_SOURCE, *RESOLUTIONS)
# 节点上不再暴露「宽 / 高」两格，所以下拉里也不再列 custom（custom 仍能被 API 直接传入）。
SELECTED_VIDEO_CANVAS_BUCKETS = (CANVAS_FOLLOW_SOURCE, *RESOLUTION_MEGAPIXELS)
SELECTED_VIDEO_CANVAS_ASPECTS = (CANVAS_FOLLOW_SOURCE, *ASPECT_RATIOS)
# AICG3D：分段替换长视频时，「已选视频上下文」要求内部切点落在 17 帧潜空间网格上
# （合法切点 = 5 + 17k 帧），偏差超过 8 帧会直接抛错要用户自己改。自动切点节点按
# 这个网格生成，保证一次通过 —— 详见 _auto_segment_cut_frames / _motion_context_selected_video_boundaries。
SEGMENT_CUT_LATENT_GRID = 17
SEGMENT_CUT_LATENT_OFFSET = 5
SEGMENT_CUT_MAX_SHIFT = 8
# Keep the canonical divider narrow enough to avoid splitting prompt prose, but
# accept the harmless escaping that chat agents sometimes add while emitting a
# markdown-like divider (for example ``\---`` or ``---\``).
SEGMENT_DIVIDER_PATTERN = re.compile(
    r"(?m)^[ \t\u00a0]*(?:\\[ \t\u00a0]*)?-{3,}(?:[ \t\u00a0]*\\)?[ \t\u00a0]*$"
)
SEGMENT_DIVIDER_INVISIBLE = "\ufeff\u200b\u200c\u200d\u2060"
SEGMENT_TAG_PATTERN = re.compile(r"<(Picture|Video|Audio)\s+([0-9]{1,2})\s*>", re.IGNORECASE)
OPTIMIZER_THINK_BLOCK_PATTERN = re.compile(
    r"^[\s\\]*<think\b[^>]*>.*?</think\s*>", re.IGNORECASE | re.DOTALL
)
OPTIMIZER_THINK_CLOSE_LINE_PATTERN = re.compile(
    r"(?im)^[ \t]*</think\s*>[ \t]*$"
)
# AICG3D：提示词方案库统一放在插件根目录，三个来源共用同一份。
# 方案的增删只要动 prompt_guides/ 里的文件夹，列表与元信息由 prompt_guide_lib 扫描得出。
PROMPT_GUIDES_DIR = prompt_guide_lib.GUIDES_DIR
PROMPT_GUIDE_MANIFEST = prompt_guide_lib.MANIFEST_PATH
PROMPT_OPTIMIZER_TIMEOUT_SECONDS = 1200
PROMPT_OPTIMIZER_ON_RUN_TIMEOUT_SECONDS = 600
PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS = 50000
CONTEXT_PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS = 128000
CONTEXT_PROMPT_OPTIMIZER_MEDIA_MAX_RESOURCES = 10
CONTEXT_PROMPT_OPTIMIZER_MEDIA_MAX_BYTES = 96 * 1024 * 1024
PROMPT_OPTIMIZER_IMAGE_MAX_SIDE = 2048
PROMPT_OPTIMIZER_IMAGE_TARGET_BYTES = 2 * 1024 * 1024
PROMPT_OPTIMIZER_IMAGE_TOTAL_TARGET_BYTES = 8 * 1024 * 1024
PROMPT_OPTIMIZER_IMAGE_HARD_BYTES = 32 * 1024 * 1024
CONTEXT_PROMPT_OPTIMIZER_DEFAULT_CONCURRENCY = 3
CONTEXT_PROMPT_OPTIMIZER_MAX_CONCURRENCY = 20
CONTEXT_PROMPT_OPTIMIZER_WHOLE = "whole_sequence"
CONTEXT_PROMPT_OPTIMIZER_PER_SEGMENT = "per_segment"
CONTEXT_PROMPT_OPTIMIZER_MODES = (
    CONTEXT_PROMPT_OPTIMIZER_WHOLE,
    CONTEXT_PROMPT_OPTIMIZER_PER_SEGMENT,
)
# Bump whenever the optimizer contract changes so an older auto-optimized
# result cannot silently bypass the new continuity rules.
PROMPT_OPTIMIZER_MARKER_VERSION = 9
DEFAULT_PROMPT_OPTIMIZER_LANGUAGE = "中文"
PROMPT_OPTIMIZER_CONFIG_VERSION = 5
PROMPT_OPTIMIZER_LANGUAGE_EN = "en"
PROMPT_OPTIMIZER_LANGUAGE_ZH = "zh"
PROMPT_OPTIMIZER_CONFIG_DEFAULTS = {
    "version": PROMPT_OPTIMIZER_CONFIG_VERSION,
    "mode": "api",
    "api_format": "openai",
    "api_url": "",
    "api_key": "",
    "model": "",
    "language": PROMPT_OPTIMIZER_LANGUAGE_EN,
    "prompt_guide_by_language": {},
    "read_media": False,
    "output_language": DEFAULT_PROMPT_OPTIMIZER_LANGUAGE,
    "local_model": "",
    "local_mmproj": "",
    "local_device": "cuda",
    "optimize_on_run": False,
    "unload_ollama_after_optimize": True,
}
PROMPT_OPTIMIZER_ENGINES = ("api", "local")
PROMPT_OPTIMIZER_LANGUAGES = ("中文", "English")
PROMPT_OPTIMIZER_LOCAL_DEVICES = ("cuda", "cpu")
PROMPT_OPTIMIZER_LANGUAGE_SECTIONS = {
    "zh": (
        "\n\n=== OUTPUT LANGUAGE ===\n"
        "Write every descriptive sentence of the final optimized prompt in Simplified Chinese. "
        "Keep the official H3 field names, section headers, timing notation, dialogue inside <d>...</d>, "
        "and reference tags exactly as defined by the Prompt Guide; never translate, rename, or reorder them."
    ),
    "en": (
        "\n\n=== OUTPUT LANGUAGE ===\n"
        "Write every descriptive sentence of the final optimized prompt in English. "
        "Keep the official H3 field names, section headers, timing notation, dialogue inside <d>...</d>, "
        "and reference tags exactly as defined by the Prompt Guide; never translate, rename, or reorder them."
    ),
}


def _reference_aligned_size(image_w: int, image_h: int, scale: float) -> tuple[int, int]:
    """Choose H3-aligned dimensions near the scaled area without stretching refs."""
    multiple = h3.CANVAS_MULTIPLE
    scaled_w = max(float(multiple), image_w * scale)
    scaled_h = max(float(multiple), image_h * scale)
    target_area = scaled_w * scaled_h
    aspect = image_w / max(1, image_h)
    center_h_units = max(1, round(scaled_h / multiple))
    best = None

    for h_units in range(
        max(1, center_h_units - REFERENCE_SIZE_SEARCH_RADIUS),
        center_h_units + REFERENCE_SIZE_SEARCH_RADIUS + 1,
    ):
        ideal_w_units = h_units * aspect
        min_w_units = max(1, math.floor(ideal_w_units) - 2)
        max_w_units = max(min_w_units, math.ceil(ideal_w_units) + 2)
        for w_units in range(min_w_units, max_w_units + 1):
            target_w = w_units * multiple
            target_h = h_units * multiple
            ratio_error = abs((target_w / target_h) / aspect - 1.0)
            area_error = abs((target_w * target_h) / target_area - 1.0)
            score = ratio_error * 20.0 + area_error
            candidate = (score, ratio_error, area_error, target_w, target_h)
            if best is None or candidate < best:
                best = candidate

    return best[3], best[4]


def _original_reference_size(image_w: int, image_h: int) -> tuple[int, int]:
    """Keep original references unscaled, except for H3's required grid alignment."""
    multiple = h3.CANVAS_MULTIPLE
    target_w = (image_w // multiple) * multiple
    target_h = (image_h // multiple) * multiple
    if target_w >= multiple and target_h >= multiple:
        return target_w, target_h

    # A smaller-than-grid source cannot be crop-aligned. Scale it uniformly to
    # the smallest usable H3 size rather than rejecting an otherwise valid input.
    scale = max(multiple / max(1, image_w), multiple / max(1, image_h))
    return _reference_aligned_size(image_w, image_h, scale)


_PROMPT_OPTIMIZER_CONFIG_LOCK = threading.RLock()
_SEQUENCE_RUN_LOCK = threading.RLock()
_SEQUENCE_ACTIVE_RUN_LOCKS: dict[str, threading.Lock] = {}
_SEQUENCE_ACTIVE_RUN_LOCKS_GUARD = threading.RLock()
REFERENCE_PLACEHOLDER_RE = re.compile(r"__MINIMAX_H3_REF_(\d+)__")
UNRESOLVED_REFERENCE_RE = re.compile(r"__MINIMAX_H3_UNRESOLVED_REF_[^_]+__")
REFERENCE_TAG_PATTERN = re.compile(r"<\s*(picture|video|audio)\s+(\d+)\s*>", re.IGNORECASE)
MODEL_FILE_EXTENSIONS = {".safetensors", ".gguf"}


def _normalise_model_name(name: str) -> str:
    """Turn community naming variants into comparable tokens.

    MiniMax H3 files appear with underscores, dashes, camel case and sometimes
    only a role folder (for example ``FL2VA/model.safetensors``). Matching the
    normalised path rather than one exact filename keeps the loader useful for
    community quantisations without admitting every unrelated model.
    """
    value = str(name or "").replace("\\", "/").lower()
    value = re.sub(r"([a-z])([0-9])", r"\1 \2", value)
    value = re.sub(r"([0-9])([a-z])", r"\1 \2", value)
    value = re.sub(r"[^a-z0-9]+", " ", value)
    return re.sub(r"\s+", " ", value).strip()


def _model_tokens(name: str) -> set[str]:
    return set(_normalise_model_name(name).split())


def _is_minimax_h3_name(normalised: str, compact: str, tokens: set[str]) -> bool:
    """Require an explicit MiniMax H3 identity before matching shared roles."""
    return "minimaxh3" in compact or ("minimax" in tokens and "h3" in compact)


def _is_weight_file(name: str) -> bool:
    return os.path.splitext(str(name or ""))[1].lower() in MODEL_FILE_EXTENSIONS


def _is_gguf_file(name: str) -> bool:
    return str(name or "").lower().endswith(".gguf")


def _category_names(category: str) -> list[str]:
    """Read a ComfyUI filename category without assuming it exists."""
    try:
        return [str(name) for name in folder_paths.get_filename_list(category)]
    except Exception:
        return []


def _category_paths(category: str) -> list[str]:
    try:
        entry = folder_paths.folder_names_and_paths.get(category)
        if not entry:
            return []
        paths = entry[0]
        if isinstance(paths, (str, os.PathLike)):
            paths = [paths]
        return [os.fspath(path) for path in paths]
    except Exception:
        return []


def _filesystem_weight_names(categories: tuple[str, ...]) -> list[str]:
    """Find GGUF files even when ComfyUI has no GGUF extension category yet."""
    names: list[str] = []
    for category in categories:
        for base in _category_paths(category):
            if not os.path.isdir(base):
                continue
            try:
                for root, _dirs, files in os.walk(base):
                    for filename in files:
                        if os.path.splitext(filename)[1].lower() not in MODEL_FILE_EXTENSIONS:
                            continue
                        full_path = os.path.join(root, filename)
                        relative = os.path.relpath(full_path, base).replace(os.sep, "/")
                        names.append(relative)
            except OSError:
                continue
    return names


def _collect_weight_names(categories: tuple[str, ...]) -> list[str]:
    """Collect the current model filenames advertised by ComfyUI.

    Model folders can be refreshed while ComfyUI is running. Keeping this
    result cached made the Aicg Loader retain the first snapshot for the
    lifetime of the process, so newly downloaded models did not appear even
    after ComfyUI refreshed its own filename lists.
    """
    names: list[str] = []
    seen: set[str] = set()
    for category in categories:
        for name in _category_names(category):
            if not _is_weight_file(name):
                continue
            key = name.replace("\\", "/")
            if key not in seen:
                seen.add(key)
                names.append(key)
    # The normal ComfyUI categories may not advertise .gguf until the optional
    # GGUF node is loaded, so supplement them from the actual model folders.
    for name in _filesystem_weight_names(categories):
        key = name.replace("\\", "/")
        if key not in seen:
            seen.add(key)
            names.append(key)
    return names


def _has_role(name: str, role: str) -> bool:
    normalised = _normalise_model_name(name)
    compact = normalised.replace(" ", "")
    tokens = set(normalised.split())
    if role == "fl2va":
        if "minimax" not in tokens and "h3" not in compact:
            return False
        if "ref2va" in compact or "ref2v" in compact:
            return False
        return "fl2va" in compact or "fl2v" in compact
    if role == "ref2va":
        if "minimax" not in tokens and "h3" not in compact:
            return False
        return "ref2va" in compact or "ref2v" in compact
    if role == "text_encoder":
        if ("qwen3vl" in compact or ("qwen3" in tokens and "vl" in tokens)) and (
            "32b" in tokens or "32" in tokens
        ):
            return True
        # Some community H3 exports omit "minimax_h3" from the encoder
        # filename but retain the characteristic INT8/ConvRot or NVFP4/AWQ
        # variant naming.
        if (
            "qwen3" in tokens
            and "vl" in tokens
            and ("32b" in tokens or "32" in tokens)
            and (("int8" in tokens and "convrot" in tokens) or ("nvfp4" in tokens and "awq" in tokens))
        ):
            return True
        # A few community exports use only text_encoder.safetensors, but keep
        # the match scoped to an H3-named path to avoid generic CLIP files.
        return "text encoder" in normalised and ("minimax" in tokens or "h3" in compact)
    if role == "video_vae":
        is_minimax_h3 = _is_minimax_h3_name(normalised, compact, tokens)
        is_video_vae = (
            ("video" in tokens and "vae" in tokens)
            or "videovae" in compact
            # Diffusers-style exports may use MiniMax-H3/vae/... without the
            # word "video". In H3, an unqualified VAE is the visual VAE.
            or ("vae" in tokens and "audio" not in tokens and "audiovae" not in compact)
        )
        return is_minimax_h3 and is_video_vae and "tae" not in tokens and "approx" not in tokens
    if role == "audio_vae":
        is_minimax_h3 = _is_minimax_h3_name(normalised, compact, tokens)
        is_audio_vae = (
            ("audio" in tokens and "vae" in tokens)
            or "audiovae" in compact
        )
        return is_minimax_h3 and is_audio_vae and "tae" not in tokens and "approx" not in tokens
    return False


def _h3_reference_capable(name: str) -> bool:
    """这条 H3 权重是否自带参考（多参考 / 参考生视频）能力。

    H3 官方把权重分成 FL2VA（首尾帧）与 REF2VA（多参考）两套，社区还有把两者合进
    一个文件的版本：``fused``、``hybrid``、``refdelta``。这类文件放进 FL2VA 槽位
    照样能跑参考模式，不该再报「没有可用的 REF2VA 权重」。
    """
    normalised = _normalise_model_name(name)
    compact = normalised.replace(" ", "")
    tokens = set(normalised.split())
    if "minimax" not in tokens and "h3" not in compact:
        return False
    return any(
        word in compact
        for word in ("ref2va", "ref2v", "refdelta", "omniref", "hybrid", "fused")
    )


def _reference_capability_note(candidate_name: str, candidate_kind: str) -> str:
    """按这条权重自己的类型说明参考能力，别把官方 REF2VA 也笼统说成融合权重。"""
    compact = _normalise_model_name(candidate_name).replace(" ", "")
    has_ref = "ref2va" in compact or "ref2v" in compact
    has_flow = "fl2va" in compact or "fl2v" in compact
    if has_ref and has_flow:
        note = "这条是 FL2VA + REF2VA 融合权重，多参考可以直接跑。"
    elif has_ref:
        note = "这条就是官方 REF2VA 多参考权重，多参考可以直接跑；它不是 turbo 版，步数要给足。"
    else:
        note = "这条自带参考能力（fused / refdelta 类融合权重），多参考可以直接跑。"
    if candidate_kind == "fl2va" and has_ref and not has_flow:
        note += "不过它更适合放在 REF2VA 槽位，首尾帧 / 纯文生视频请给 FL2VA 槽位另选一条 fl2va 或融合权重。"
    return note


def _sort_model_names(names: list[str]) -> list[str]:
    def sort_key(name: str) -> tuple[int, int, str]:
        normalised = _normalise_model_name(name)
        # Keep safetensors first for the native path, followed by GGUF. Within
        # each group use a deterministic name order for stable workflows.
        extension_rank = 1 if _is_gguf_file(name) else 0
        official_rank = 0 if "minimax" in normalised and "h3" in normalised else 1
        return extension_rank, official_rank, normalised

    return sorted(names, key=sort_key)


def _is_none_model(value: Any) -> bool:
    return str(value or "").strip().lower() in NONE_MODEL_ALIASES


def _normalize_optimizer_language(value: Any) -> str:
    raw = str(value or "").strip().lower()
    return PROMPT_OPTIMIZER_LANGUAGE_ZH if raw in {"zh", "zh-cn", "zh-hans", "chinese", "中文"} else PROMPT_OPTIMIZER_LANGUAGE_EN


def _normalize_prompt_guide_map(value: Any) -> dict[str, str]:
    if not isinstance(value, Mapping):
        return {}
    result: dict[str, str] = {}
    for language in (PROMPT_OPTIMIZER_LANGUAGE_EN, PROMPT_OPTIMIZER_LANGUAGE_ZH):
        selected = str(value.get(language) or "").strip()
        if selected:
            result[language] = selected
    return result


def _configured_prompt_scene_guide(settings: Mapping[str, Any], fallback: str) -> str:
    language = _normalize_optimizer_language(settings.get("language"))
    guide_map = settings.get("prompt_guide_by_language")
    selected = guide_map.get(language) if isinstance(guide_map, Mapping) else None
    selected = str(selected or fallback or "none").strip() or "none"
    if not _prompt_scene_guide_allowed(selected, language):
        return prompt_guide_lib.GENERAL_ONLY_ID
    return prompt_guide_lib.resolve(selected)


def _prompt_scene_guide_allowed(scene_guide: str, language: str) -> bool:
    """方案是否可用：节点控件里存的是显示名、设置里存的是 id，两种都认。"""
    return prompt_guide_lib.is_allowed(scene_guide, _normalize_optimizer_language(language))


def _prompt_scene_guide_choices() -> list[str]:
    """节点参数候选：直接来自 prompt_guides/ 的目录扫描，增删文件夹就自动跟着变。"""
    return prompt_guide_lib.ids()


def _read_prompt_guide_text(relative_path: str) -> str:
    path = os.path.realpath(os.path.join(PROMPT_GUIDES_DIR, str(relative_path or "")))
    root = os.path.realpath(PROMPT_GUIDES_DIR)
    if not path.startswith(root + os.sep) or not os.path.isfile(path):
        raise ValueError(f"Prompt guide file not found: {relative_path}")
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def _prompt_guide_manifest() -> dict[str, Any]:
    """``prompt_guides/manifest.json``；文件改动后缓存按 mtime 自动失效，不用重启。"""
    return prompt_guide_lib.manifest()


def _normalize_generation_mode(mode: Any) -> str:
    raw = str(mode or MODE_IMAGE).strip()
    key = raw.casefold()
    aliases = {
        "t2va": MODE_T2VA,
        "t2va 纯文本": MODE_T2VA,
        "text to video": MODE_T2VA,
        "i2va": MODE_I2VA,
        "i2va 首帧参考": MODE_I2VA,
        "image to video": MODE_I2VA,
        "fl2va": MODE_FL2VA,
        "fl2va 首尾帧参考": MODE_FL2VA,
        "first and last frame": MODE_FL2VA,
        "l2va": MODE_L2VA,
        "l2va 尾帧参考": MODE_L2VA,
        "last frame": MODE_L2VA,
        "image": MODE_IMAGE,
        "图生或首尾帧": MODE_IMAGE,
        "reference": MODE_REFERENCE,
        "ref2va": MODE_REFERENCE,
        "ref2va 全能参考（推荐）": MODE_REFERENCE,
        "ref2va 全能参考(推荐)": MODE_REFERENCE,
        "参考生视频": MODE_REFERENCE,
        "digital_human": MODE_DIGITAL_HUMAN,
        "数字人": MODE_DIGITAL_HUMAN,
        "context_segments": MODE_SEGMENTS,
    }
    return aliases.get(key, raw)


def _prompt_guide_bundle(
    scene_guide: str,
    mode: str,
    seconds: float,
    media_counts: Mapping[str, int],
    reference_mode: bool = True,
    language: str = PROMPT_OPTIMIZER_LANGUAGE_EN,
    segment_seconds: str = "",
) -> str:
    general = prompt_guide_lib.general_entry()
    language = _normalize_optimizer_language(language)
    mode = _normalize_generation_mode(mode)
    scene_guide = prompt_guide_lib.resolve(scene_guide)
    if not _prompt_scene_guide_allowed(scene_guide, language):
        scene_guide = prompt_guide_lib.GENERAL_ONLY_ID
    raw_segment_seconds = str(segment_seconds or "").replace("\uff0c", ",")
    segment_duration_labels = [item.strip() for item in raw_segment_seconds.split(",") if item.strip()]
    if len(segment_duration_labels) >= 2:
        try:
            sequence_total = sum(float(item) for item in segment_duration_labels)
        except ValueError:
            sequence_total = float(seconds)
        duration_context = (
            f"Node context: mode={mode}; sequence_total_duration_seconds={sequence_total:.2f}; "
            f"segment_duration_seconds={segment_duration_labels}; media_counts={dict(media_counts)}. "
            "This is a multi-block sequence: the sequence total is NOT the duration of any individual "
            "output block. Each output block must use only its corresponding segment duration and its "
            "own local timeline starting at 0.00 seconds."
        )
    else:
        duration_context = (
            f"Node context: mode={mode}; duration_seconds={float(seconds):.2f}; "
            f"media_counts={dict(media_counts)}."
        )
    blocks = [
        "You are the MiniMax H3 Prompt Optimizer inside a ComfyUI node.",
        "Return only the final prompt text. Do not add explanations, markdown fences, titles, or commentary.",
        "Use the complete prompt guide text below. Preserve all official field names, section order, labels, timing notation, dialogue language, and reference tags.",
        duration_context,
    ]
    language_paths = general.get("path_by_language") if isinstance(general.get("path_by_language"), dict) else {}
    general_path = str(language_paths.get(language) or general.get("path") or "").strip()
    if general_path:
        title = "H3 GENERAL PROMPT GUIDE" if language == PROMPT_OPTIMIZER_LANGUAGE_EN else "H3 中文通用提示词规则"
        blocks.append(f"=== {title} ===\n" + _read_prompt_guide_text(general_path))
    # 提示词没有引用素材时改用基础指南，避免模型把素材包里的东西写成引用。
    reference_selected = mode in REFERENCE_GENERATION_MODES and reference_mode
    base_paths = general.get("base_reference_by_language") if isinstance(general.get("base_reference_by_language"), dict) else {}
    ref_paths = general.get("ref_reference_by_language") if isinstance(general.get("ref_reference_by_language"), dict) else {}
    base_path = str(base_paths.get(language) or general.get("base_reference") or "").strip()
    ref_path = str(ref_paths.get(language) or general.get("ref_reference") or "").strip()
    if base_path and not reference_selected:
        title = "H3 BASE REFERENCE GUIDE" if language == PROMPT_OPTIMIZER_LANGUAGE_EN else "H3 中文基础模式规则"
        blocks.append(f"=== {title} ===\n" + _read_prompt_guide_text(base_path))
    if ref_path and reference_selected:
        title = "H3 FULL-REFERENCE GUIDE" if language == PROMPT_OPTIMIZER_LANGUAGE_EN else "H3 中文完整参考模式规则"
        blocks.append(f"=== {title} ===\n" + _read_prompt_guide_text(ref_path))
    if scene_guide and scene_guide != prompt_guide_lib.GENERAL_ONLY_ID:
        scene_path = prompt_guide_lib.guide_path(scene_guide, language)
        if scene_path:
            blocks.append("=== SELECTED SCENE PROMPT GUIDE ===\n" + _read_prompt_guide_text(scene_path))
        for relative in prompt_guide_lib.references(scene_guide):
            blocks.append(f"=== SELECTED SCENE REFERENCE: {relative} ===\n" + _read_prompt_guide_text(relative))
    return "\n\n".join(blocks)


def _prompt_optimizer_legacy_config_path() -> str:
    """Old releases wrote secrets into the plugin checkout."""
    return os.path.join(os.path.dirname(os.path.realpath(__file__)), "prompt_optimizer.json")


def _prompt_optimizer_config_path() -> str:
    """Keep API keys outside the source tree so git/pip updates cannot leak them."""
    try:
        user_root = folder_paths.get_user_directory()
    except Exception:
        user_root = os.path.join(getattr(folder_paths, "base_path", os.path.dirname(PROMPT_GUIDES_DIR)), "user")
    return os.path.join(os.path.realpath(user_root), "default", "aicg3d", "prompt_optimizer.json")


def _normalize_prompt_optimizer_config(value: Mapping[str, Any] | None) -> dict[str, Any]:
    source = value if isinstance(value, Mapping) else {}
    api_format = str(source.get("api_format") or "openai").strip().lower()
    if api_format not in {"openai", "responses", "gemini", "ollama"}:
        api_format = "openai"
    read_media = source.get("read_media", False)
    if isinstance(read_media, str):
        read_media = read_media.strip().lower() in {"1", "true", "yes", "on"}
    optimize_on_run = source.get("optimize_on_run", False)
    if isinstance(optimize_on_run, str):
        optimize_on_run = optimize_on_run.strip().lower() in {"1", "true", "yes", "on"}
    unload_ollama_after_optimize = source.get("unload_ollama_after_optimize", True)
    if isinstance(unload_ollama_after_optimize, str):
        unload_ollama_after_optimize = unload_ollama_after_optimize.strip().lower() in {"1", "true", "yes", "on"}
    engine = str(source.get("mode") or PROMPT_OPTIMIZER_ENGINES[0]).strip().lower()
    if engine not in PROMPT_OPTIMIZER_ENGINES:
        engine = PROMPT_OPTIMIZER_ENGINES[0]
    language = str(source.get("output_language") or DEFAULT_PROMPT_OPTIMIZER_LANGUAGE).strip().lower()
    output_language = "English" if language in {"english", "en"} else DEFAULT_PROMPT_OPTIMIZER_LANGUAGE
    local_device = str(source.get("local_device") or "cuda").strip().lower()
    if local_device not in PROMPT_OPTIMIZER_LOCAL_DEVICES:
        local_device = "cuda"
    return {
        "version": PROMPT_OPTIMIZER_CONFIG_VERSION,
        "mode": engine,
        "api_format": api_format,
        "api_url": sanitize_optimizer_url(str(source.get("api_url") or "").strip()),
        "api_key": str(source.get("api_key") or ""),
        "model": str(source.get("model") or "").strip(),
        "language": _normalize_optimizer_language(source.get("language")),
        "prompt_guide_by_language": _normalize_prompt_guide_map(source.get("prompt_guide_by_language")),
        "read_media": bool(read_media),
        "output_language": output_language,
        "local_model": str(source.get("local_model") or "").strip(),
        "local_mmproj": str(source.get("local_mmproj") or "").strip(),
        "local_device": local_device,
        "optimize_on_run": bool(optimize_on_run),
        "unload_ollama_after_optimize": bool(unload_ollama_after_optimize),
    }


def _prompt_optimizer_api_key_required(api_format: str) -> bool:
    return str(api_format or "openai").strip().lower() == "gemini"


def _prompt_optimizer_settings_complete(api_url: str, api_key: str, model: str, api_format: str) -> bool:
    return bool(
        str(api_url or "").strip()
        and str(model or "").strip()
        and (str(api_key or "").strip() or not _prompt_optimizer_api_key_required(api_format))
    )


def _prompt_optimizer_mode(settings: Mapping[str, Any] | None) -> str:
    """Return the active optimization engine: the online API or a local VLM."""
    engine = str((settings or {}).get("mode") or PROMPT_OPTIMIZER_ENGINES[0]).strip().lower()
    return engine if engine in PROMPT_OPTIMIZER_ENGINES else PROMPT_OPTIMIZER_ENGINES[0]


def _prompt_optimizer_language_key(settings: Mapping[str, Any] | None) -> str:
    value = str((settings or {}).get("output_language") or "").strip().lower()
    if value in {"english", "en"}:
        return "en"
    if value in {"中文", "chinese", "zh"}:
        return "zh"
    return ""


def _prompt_optimizer_ready(settings: Mapping[str, Any] | None) -> bool:
    """True when the stored settings can actually run one optimization request."""
    source = settings if isinstance(settings, Mapping) else {}
    if _prompt_optimizer_mode(source) == "local":
        return bool(str(source.get("local_model") or "").strip())
    return _prompt_optimizer_settings_complete(
        str(source.get("api_url") or ""),
        str(source.get("api_key") or ""),
        str(source.get("model") or ""),
        str(source.get("api_format") or "openai"),
    )


def _read_prompt_optimizer_config() -> dict[str, Any]:
    path = _prompt_optimizer_config_path()
    legacy_path = _prompt_optimizer_legacy_config_path()
    with _PROMPT_OPTIMIZER_CONFIG_LOCK:
        payload = None
        for candidate in (path, legacy_path):
            try:
                with open(candidate, "r", encoding="utf-8") as handle:
                    payload = json.load(handle)
                break
            except FileNotFoundError:
                continue
            except (json.JSONDecodeError, OSError, TypeError, ValueError):
                return dict(PROMPT_OPTIMIZER_CONFIG_DEFAULTS)
        if payload is None:
            return dict(PROMPT_OPTIMIZER_CONFIG_DEFAULTS)
        normalized = _normalize_prompt_optimizer_config(payload)
        try:
            from pathlib import Path
            migrated = Path(path)
            legacy = Path(legacy_path)
            if legacy.is_file() and not migrated.is_file():
                _write_prompt_optimizer_config(normalized)
                legacy.unlink(missing_ok=True)
        except OSError as exc:
            print(f"[AICG3D] Prompt optimizer config migration skipped: {exc}")
    return normalized


def _write_prompt_optimizer_config(value: Mapping[str, Any] | None) -> dict[str, Any]:
    normalized = _normalize_prompt_optimizer_config(value)
    path = _prompt_optimizer_config_path()
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    if os.name != "nt":
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass
    temporary_path = ""
    with _PROMPT_OPTIMIZER_CONFIG_LOCK:
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=directory,
                prefix=".prompt_optimizer.",
                suffix=".tmp",
                delete=False,
            ) as handle:
                temporary_path = handle.name
                json.dump(normalized, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
            os.replace(temporary_path, path)
            if os.name != "nt":
                os.chmod(path, 0o600)
        finally:
            if temporary_path and os.path.exists(temporary_path):
                try:
                    os.remove(temporary_path)
                except OSError:
                    pass
    return normalized


_OPTIMIZER_KNOWN_ENDPOINT_SUFFIXES = (
    "/v1/chat/completions",
    "/chat/completions",
    "/v1/responses",
    "/responses",
)
_OPTIMIZER_GEMINI_ENDPOINT_RE = re.compile(
    r"/(v1beta|v1)/models/[^/?:#]+?:(generateContent|streamGenerateContent)$",
    flags=re.I,
)


def _normalize_optimizer_base_url(api_url: str) -> str:
    base = str(api_url or "").strip()
    if not base:
        raise ValueError("Prompt optimization API URL is required")
    if not re.match(r"^https?://", base, flags=re.I):
        base = "https://" + base
    parsed = urllib.parse.urlsplit(base)
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path.rstrip("/"), parsed.query, ""))


def _optimizer_endpoint_kind(value: str) -> str:
    lower = urllib.parse.urlsplit(str(value or "")).path.rstrip("/").lower()
    if lower.endswith("/chat/completions"):
        return "chat"
    if lower.endswith("/responses"):
        return "responses"
    if _OPTIMIZER_GEMINI_ENDPOINT_RE.search(lower):
        return "gemini"
    return ""


def _normalize_gemini_model_id(model: str) -> str:
    """Accept a bare model ID, ``models/<id>``, or a full Gemini model URL."""
    raw = urllib.parse.unquote(str(model or "").strip())
    if not raw:
        raise ValueError("Prompt optimization model is required")
    if "://" in raw:
        raw = urllib.parse.urlsplit(raw).path
    raw = raw.split("?", 1)[0].split("#", 1)[0].strip().strip("/")
    match = re.search(r"(?:^|/)models/([^/:]+)(?::[A-Za-z]+)?$", raw, flags=re.I)
    if match:
        raw = match.group(1)
    else:
        if raw.lower().startswith("models/"):
            raw = raw[7:]
        raw = raw.rsplit("/", 1)[-1]
        raw = re.sub(r":(?:generateContent|streamGenerateContent)$", "", raw, flags=re.I)
    raw = raw.strip()
    if not raw:
        raise ValueError("Prompt optimization model is required")
    return raw


def _gemini_url_with_query(url: str, query: str) -> str:
    # ``alt=sse`` belongs to streamGenerateContent and would corrupt the JSON
    # response expected from generateContent. Preserve other proxy parameters.
    pairs = [(key, value) for key, value in urllib.parse.parse_qsl(query, keep_blank_values=True) if key.lower() != "alt"]
    encoded = urllib.parse.urlencode(pairs)
    return url + (f"?{encoded}" if encoded else "")


def _normalize_gemini_optimizer_url(api_url: str, model: str) -> str:
    base = _normalize_optimizer_base_url(api_url)
    parsed = urllib.parse.urlsplit(base)
    clean = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path.rstrip("/"), "", ""))
    lower = clean.lower()
    model_id = urllib.parse.quote(_normalize_gemini_model_id(model), safe=".-_")

    endpoint_match = _OPTIMIZER_GEMINI_ENDPOINT_RE.search(lower)
    if endpoint_match and lower.endswith(endpoint_match.group(0)):
        version = endpoint_match.group(1)
        clean = clean[: endpoint_match.start()].rstrip("/")
        url = f"{clean}/{version}/models/{model_id}:generateContent"
        return _gemini_url_with_query(url, parsed.query)

    if lower.endswith("/v1beta/models") or lower.endswith("/v1/models"):
        url = f"{clean}/{model_id}:generateContent"
    elif lower.endswith("/v1beta") or lower.endswith("/v1"):
        url = f"{clean}/models/{model_id}:generateContent"
    elif lower.endswith("/models"):
        url = f"{clean}/{model_id}:generateContent"
    else:
        url = f"{clean}/v1beta/models/{model_id}:generateContent"
    return _gemini_url_with_query(url, parsed.query)


def _strip_optimizer_endpoint(base: str) -> str:
    lower = base.lower()
    for suffix in _OPTIMIZER_KNOWN_ENDPOINT_SUFFIXES:
        if lower.endswith(suffix):
            return base[: len(base) - len(suffix)].rstrip("/")
    match = _OPTIMIZER_GEMINI_ENDPOINT_RE.search(lower)
    if match and lower.endswith(match.group(0)):
        return base[: match.start()].rstrip("/")
    return base


def _optimizer_url_with_query(url: str, query: str) -> str:
    return url + (f"?{query}" if query else "")


def _normalize_optimizer_url(api_url: str, api_format: str, model: str) -> str:
    if api_format == "gemini":
        return _normalize_gemini_optimizer_url(api_url, model)
    base = _normalize_optimizer_base_url(api_url)
    parsed = urllib.parse.urlsplit(base)
    clean = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path.rstrip("/"), "", ""))
    endpoint = "/v1/responses" if api_format == "responses" else "/v1/chat/completions"
    base_kind = _optimizer_endpoint_kind(clean)
    endpoint_kind = _optimizer_endpoint_kind(endpoint)
    if base_kind == endpoint_kind == "chat":
        return _optimizer_url_with_query(clean, parsed.query)
    if base_kind == endpoint_kind == "responses":
        return _optimizer_url_with_query(clean, parsed.query)
    base = _strip_optimizer_endpoint(clean)
    if base.lower().endswith("/v1") and endpoint.lower().startswith("/v1/"):
        endpoint = endpoint[3:]
    return _optimizer_url_with_query(base + endpoint, parsed.query)


def _normalize_ollama_unload_url(api_url: str) -> str:
    """Map an Ollama OpenAI-compatible URL back to its native unload endpoint."""
    base = _normalize_optimizer_base_url(api_url)
    parsed = urllib.parse.urlsplit(base)
    clean = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, parsed.path.rstrip("/"), "", ""))
    clean = _strip_optimizer_endpoint(clean)
    if clean.lower().endswith("/v1"):
        clean = clean[:-3].rstrip("/")
    if clean.lower().endswith("/api/generate"):
        clean = clean[: -len("/api/generate")].rstrip("/")
    return _optimizer_url_with_query(clean + "/api/generate", parsed.query)


def _unload_ollama_model(api_url: str, model: str, timeout_seconds: float) -> None:
    if requests is None:
        return
    try:
        url = validate_optimizer_endpoint(
            _normalize_ollama_unload_url(api_url), has_credentials=False
        )
        session = requests.Session()
        session.trust_env = False
        response = session.post(
            url,
            json={"model": str(model or "").strip(), "keep_alive": 0},
            timeout=min(10.0, max(1.0, float(timeout_seconds))),
            allow_redirects=False,
        )
        if response.status_code >= 300:
            response.raise_for_status()
    except Exception as exc:
        print(f"[MiniMax H3 Aicg] Ollama model unload skipped: {exc}")


def _optimizer_responses_text(data: Any) -> str:
    if not isinstance(data, Mapping):
        return ""
    direct = data.get("output_text")
    if isinstance(direct, str) and direct.strip():
        return direct
    output = data.get("output")
    chunks: list[str] = []
    if isinstance(output, list):
        for item in output:
            if not isinstance(item, Mapping):
                continue
            # Responses reasoning is a separate output item. Its optional
            # summary is not the prompt we asked the model to return.
            item_type = str(item.get("type") or "").lower()
            if item_type in {"reasoning", "thinking", "thought"}:
                continue
            content = item.get("content")
            if not isinstance(content, list):
                continue
            for part in content:
                if not isinstance(part, Mapping):
                    continue
                part_type = str(part.get("type") or "").lower()
                if part_type in {"reasoning", "thinking", "thought", "summary_text"}:
                    continue
                value = part.get("text")
                if isinstance(value, str):
                    chunks.append(value)
                elif isinstance(value, Mapping) and isinstance(value.get("value"), str):
                    chunks.append(value["value"])
    if chunks:
        return "".join(chunks)
    choices = data.get("choices")
    if isinstance(choices, list) and choices:
        message = choices[0].get("message", {}) if isinstance(choices[0], Mapping) else {}
        content = message.get("content", "") if isinstance(message, Mapping) else ""
        if isinstance(content, str):
            return content
    return ""


def _optimizer_part_is_thought(part: Mapping[str, Any]) -> bool:
    """Return whether a provider content part is model reasoning."""
    def flag(value: Any) -> bool:
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            return value != 0
        if isinstance(value, str):
            return value.strip().lower() in {"1", "true", "yes", "on"}
        return False

    if flag(part.get("thought")) or flag(part.get("is_thought")):
        return True
    part_type = str(part.get("type") or "").strip().lower()
    if part_type in {"reasoning", "thinking", "thought", "summary_text"}:
        return True
    # A few OpenAI-compatible gateways use an explicit reasoning flag rather
    # than the standard content-part type.
    return flag(part.get("reasoning")) or flag(part.get("thinking"))


def _optimizer_chat_content_text(content: Any) -> str:
    """Extract visible assistant text from string or multipart content."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    chunks: list[str] = []
    for part in content:
        if not isinstance(part, Mapping) or _optimizer_part_is_thought(part):
            continue
        value = part.get("text")
        if isinstance(value, str):
            chunks.append(value)
        elif isinstance(value, Mapping) and isinstance(value.get("value"), str):
            chunks.append(value["value"])
    return "".join(chunks)


def _strip_optimizer_thoughts(text: Any) -> str:
    """Remove model reasoning blocks before prompt text reaches the node.

    Reasoning-capable models may put an internal chain of thought in a
    ``<think>...</think>`` block even when the request asks for only the final
    prompt. Some Qwen thinking-only templates provide the opening ``<think>``
    in the input and return only ``</think>`` in the completion, so that form
    is handled by keeping the text after the final closing tag. Keep the
    cleanup narrow while leaving ordinary prompt markup untouched.
    """
    value = str(text or "")
    if not value:
        return ""
    value = OPTIMIZER_THINK_BLOCK_PATTERN.sub("", value)
    # If the provider omitted the opening tag, Qwen thinking-only responses
    # commonly put the closing tag on its own line. Only handle that strict
    # shape; an inline ``</think>`` may be legitimate prompt text and must not
    # cause the preceding user content to be discarded.
    close_match = OPTIMIZER_THINK_CLOSE_LINE_PATTERN.search(value)
    if close_match:
        value = value[close_match.end():]
    return value.strip()


def _optimizer_http_json(
    api_url: str,
    api_key: str,
    model: str,
    api_format: str,
    system_prompt: str,
    user_prompt: str,
    media_parts: list[dict[str, Any]] | None = None,
    timeout_seconds: float = PROMPT_OPTIMIZER_TIMEOUT_SECONDS,
    unload_ollama_after_optimize: bool = True,
    max_output_tokens: int = PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS,
) -> str:
    if requests is None:
        raise RuntimeError(
            "提示词优化缺少 requests 依赖。请在当前 ComfyUI 的 Python 环境执行："
            "python.exe -m pip install requests"
        )
    api_key = str(api_key or "").strip()
    url = validate_optimizer_endpoint(
        _normalize_optimizer_url(api_url, api_format, model),
        has_credentials=bool(api_key),
    )
    media_parts = list(media_parts or [])
    output_budget = max(1, int(max_output_tokens or PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS))
    if api_format == "gemini":
        if not api_key:
            raise ValueError("Prompt optimization API key is required for Gemini Native")
        headers = {"Content-Type": "application/json", "Accept": "application/json", "x-goog-api-key": api_key}
        # Some Gemini-compatible channels accept the native payload and return
        # candidates but silently ignore systemInstruction. Keep the complete
        # Prompt Guide and the user's source prompt in the same user text part,
        # matching the node's previously verified working Gemini request.
        instruction_and_prompt = (
            system_prompt
            + "\n\n=== USER PROMPT TO OPTIMIZE ===\n"
            + user_prompt
            + "\n\nFollow the Prompt Guide above and return only the final rewritten MiniMax H3 prompt."
        )
        parts = [{"text": instruction_and_prompt}] + media_parts
        payload = {
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {"temperature": 0.35, "maxOutputTokens": output_budget},
        }
    elif api_format == "responses":
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        user_content: list[dict[str, Any]] = [{"type": "input_text", "text": user_prompt}]
        user_content.extend(media_parts)
        payload = {
            "model": model,
            "instructions": system_prompt,
            "input": [{"role": "user", "content": user_content}],
            "store": False,
            "stream": False,
            "temperature": 0.35,
            "max_output_tokens": output_budget,
        }
    else:
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        content: str | list[dict[str, Any]]
        if media_parts:
            content = [{"type": "text", "text": user_prompt}, *media_parts]
        else:
            content = user_prompt
        payload = {"model": model, "messages": [{"role": "system", "content": system_prompt}, {"role": "user", "content": content}], "stream": False, "temperature": 0.35, "max_tokens": output_budget}
    try:
        session = requests.Session()
        session.trust_env = False
        response = session.post(
            url,
            json=payload,
            headers=headers,
            timeout=max(1.0, float(timeout_seconds)),
            allow_redirects=False,
        )
        if 300 <= response.status_code < 400:
            raise RuntimeError("Prompt optimization API redirects are blocked")
        response.raise_for_status()
        data = response.json()
    except requests.HTTPError as exc:
        response = exc.response
        status_code = response.status_code if response is not None else "unknown"
        detail = response.text if response is not None else str(exc)
        raise RuntimeError(f"Prompt optimization API error ({status_code}): {detail[:1000]}") from exc
    except requests.RequestException as exc:
        raise RuntimeError(f"Prompt optimization request failed: {exc}") from exc
    except ValueError as exc:
        raise RuntimeError("Prompt optimization API returned invalid JSON") from exc
    finally:
        if api_format == "ollama" and unload_ollama_after_optimize:
            _unload_ollama_model(api_url, model, timeout_seconds)
    if api_format == "gemini":
        candidates = data.get("candidates") if isinstance(data, dict) else None
        if not isinstance(candidates, list) or not candidates:
            feedback = data.get("promptFeedback") if isinstance(data, dict) else None
            reason = feedback.get("blockReason") if isinstance(feedback, dict) else None
            detail = f": {reason}" if reason else ""
            raise RuntimeError(f"Gemini API returned no candidates{detail}")
        candidate = candidates[0] if isinstance(candidates[0], dict) else {}
        parts = candidate.get("content", {}).get("parts", []) if isinstance(candidate.get("content"), dict) else []
        text = "".join(
            str(part.get("text", ""))
            for part in parts
            if isinstance(part, Mapping)
            and not _optimizer_part_is_thought(part)
            and part.get("text") is not None
        )
        if not text.strip():
            finish_reason = candidate.get("finishReason") or candidate.get("finish_reason") or "unknown"
            raise RuntimeError(f"Gemini API returned no text (finish reason: {finish_reason})")
    elif api_format == "responses":
        text = _optimizer_responses_text(data)
    else:
        message = ((data.get("choices") or [{}])[0].get("message", {}) or {})
        if not isinstance(message, Mapping):
            message = {}
        # reasoning_content / thinking are separate fields on reasoning-capable
        # OpenAI-compatible and Ollama responses. Only use visible content.
        text = _optimizer_chat_content_text(message.get("content", ""))
    text = _strip_optimizer_thoughts(text)
    if not text:
        raise RuntimeError("Prompt optimization API returned an empty response")
    return text


def _optimizer_asset_path(asset: Mapping[str, Any]) -> str | None:
    filename = str(asset.get("filename") or "").strip()
    if not filename or os.path.isabs(filename):
        return None
    storage = str(asset.get("storage") or "input").lower()
    roots = {
        "input": folder_paths.get_input_directory(),
        "output": folder_paths.get_output_directory(),
        "temp": folder_paths.get_temp_directory(),
    }
    root = os.path.realpath(roots.get(storage, roots["input"]))
    subfolder = str(asset.get("subfolder") or "").replace("\\", "/").strip("/")
    candidate = os.path.realpath(os.path.join(root, subfolder, filename))
    if candidate != root and not candidate.startswith(root + os.sep):
        return None
    return candidate if os.path.isfile(candidate) else None


def _optimizer_image_upload_bytes(
    path: str,
    target_bytes: int = PROMPT_OPTIMIZER_IMAGE_TARGET_BYTES,
) -> tuple[bytes, str]:
    """Create a bounded, LLM-only image upload without touching the source file.

    Reference images can be much larger than an LLM needs.  Keep the original
    asset for H3 itself, but resize/re-encode a separate in-memory copy for
    multimodal prompt optimization.  If Pillow cannot process a readable
    source, fall back to the original only while it remains within the hard
    upload limit; never silently discard a referenced image.
    """
    with open(path, "rb") as handle:
        original = handle.read()
    original_mime = mimetypes.guess_type(path)[0] or "image/jpeg"
    hard_limit = PROMPT_OPTIMIZER_IMAGE_HARD_BYTES
    target = max(64 * 1024, int(target_bytes or PROMPT_OPTIMIZER_IMAGE_TARGET_BYTES))

    if Image is None:
        if len(original) <= hard_limit:
            return original, original_mime
        raise ValueError(
            f"Prompt optimizer image '{os.path.basename(path)}' could not be processed "
            "because Pillow is unavailable and the original file is too large"
        )

    try:
        with Image.open(io.BytesIO(original)) as source:
            image = ImageOps.exif_transpose(source) if ImageOps is not None else source.copy()
            image.load()
            has_alpha = "A" in image.getbands()
            if has_alpha:
                alpha = image.getchannel("A")
                has_alpha = alpha.getextrema()[0] < 255
                image = image.convert("RGBA")
            else:
                image = image.convert("RGB")

            resampling_enum = getattr(Image, "Resampling", None)
            resampling = getattr(resampling_enum, "LANCZOS", getattr(Image, "LANCZOS", 1))
            max_side = max(1, int(PROMPT_OPTIMIZER_IMAGE_MAX_SIDE))
            if max(image.size) > max_side:
                scale = max_side / float(max(image.size))
                image = image.resize(
                    (max(1, round(image.width * scale)), max(1, round(image.height * scale))),
                    resample=resampling,
                )

            # Preserve a small transparent PNG when possible.  Large alpha
            # images are flattened only for the LLM upload copy, because JPEG
            # is substantially more compatible with OpenAI-compatible gateways.
            if has_alpha:
                png_buffer = io.BytesIO()
                image.save(png_buffer, format="PNG", optimize=True)
                png_data = png_buffer.getvalue()
                if len(png_data) <= target:
                    return png_data, "image/png"
                rgba = image.convert("RGBA")
                flattened = Image.new("RGB", rgba.size, (255, 255, 255))
                flattened.paste(rgba, mask=rgba.getchannel("A"))
                image = flattened
            elif image.mode != "RGB":
                image = image.convert("RGB")

            # Start with a detail-preserving encode, then reduce quality and
            # dimensions only when needed to meet the per-image budget.
            best_data: bytes | None = None
            best_size = 0
            quality_steps = (85, 78, 70, 60)
            side_steps = (max_side, 1792, 1536, 1280, 1024)
            for side in side_steps:
                candidate = image
                if max(candidate.size) > side:
                    scale = side / float(max(candidate.size))
                    candidate = candidate.resize(
                        (max(1, round(candidate.width * scale)), max(1, round(candidate.height * scale))),
                        resample=resampling,
                    )
                for quality in quality_steps:
                    buffer = io.BytesIO()
                    candidate.save(
                        buffer,
                        format="JPEG",
                        quality=quality,
                        optimize=True,
                        progressive=True,
                    )
                    data = buffer.getvalue()
                    if best_data is None or len(data) < best_size:
                        best_data, best_size = data, len(data)
                    if len(data) <= target:
                        return data, "image/jpeg"

            if best_data is not None and len(best_data) <= hard_limit:
                return best_data, "image/jpeg"
            raise ValueError("compressed image remains above the upload limit")
    except Exception as exc:
        # A valid but unusual image format should not make optimization fail
        # merely because the optional re-encode path failed.  Use the source
        # bytes only when the gateway hard limit still makes that reasonable.
        if len(original) <= hard_limit:
            return original, original_mime
        raise ValueError(
            f"Prompt optimizer image '{os.path.basename(path)}' could not be safely sent: {exc}"
        ) from exc


def _optimizer_media_parts(
    resources: list[Mapping[str, Any]],
    api_format: str,
    maximum: int = MAX_MEDIA,
) -> list[dict[str, Any]]:
    parts: list[dict[str, Any]] = []
    image_count = sum(
        1
        for resource in resources[:max(0, int(maximum))]
        if str(resource.get("type") or "").lower() == "image"
    )
    image_target = min(
        PROMPT_OPTIMIZER_IMAGE_TARGET_BYTES,
        max(64 * 1024, PROMPT_OPTIMIZER_IMAGE_TOTAL_TARGET_BYTES // max(1, image_count)),
    )
    for resource in resources[:max(0, int(maximum))]:
        asset = resource.get("asset") if isinstance(resource.get("asset"), Mapping) else {}
        path = _optimizer_asset_path(asset)
        media_type = str(resource.get("type") or "").lower()
        if not path or media_type not in {"image", "video", "audio"}:
            continue
        try:
            source_size = os.path.getsize(path)
            # Images get their own adaptive upload path below.  Keep the
            # historical hard cap for raw audio/video payloads, but do not
            # silently drop an oversized image before it has a chance to be
            # resized for the optimizer request.
            if media_type != "image" and source_size > 32 * 1024 * 1024:
                continue
            if media_type == "image":
                upload_bytes, mime = _optimizer_image_upload_bytes(path, image_target)
            else:
                with open(path, "rb") as handle:
                    upload_bytes = handle.read()
                mime = mimetypes.guess_type(path)[0] or {
                    "video": "video/mp4",
                    "audio": "audio/wav",
                }[media_type]
            encoded = base64.b64encode(upload_bytes).decode("ascii")
            if api_format == "gemini":
                parts.append({"inlineData": {"mimeType": mime, "data": encoded}})
            elif media_type == "image":
                data_url = f"data:{mime};base64,{encoded}"
                if api_format == "responses":
                    parts.append({"type": "input_image", "image_url": data_url})
                else:
                    parts.append({"type": "image_url", "image_url": {"url": data_url}})
        except (OSError, ValueError):
            continue
    return parts


def _optimizer_local_resources(
    resources: list[Mapping[str, Any]],
    maximum: int = MAX_MEDIA,
) -> list[tuple[Mapping[str, Any], str, str]]:
    """Keep the connected assets the local engine can actually attach."""
    selected: list[tuple[Mapping[str, Any], str, str]] = []
    for resource in resources[: max(0, int(maximum))]:
        media_type = str(resource.get("type") or "").lower()
        if media_type not in {"image", "video", "audio"}:
            continue
        asset = resource.get("asset") if isinstance(resource.get("asset"), Mapping) else {}
        path = _optimizer_asset_path(asset)
        if not path:
            continue
        selected.append((resource, media_type, path))
    return selected


def _optimizer_media_resource_count(
    resources: list[Mapping[str, Any]],
    maximum: int = MAX_MEDIA,
) -> int:
    """Count attached assets without paying for any base64 encoding."""
    return len(_optimizer_local_resources(resources, maximum))


def _optimizer_local_media(
    resources: list[Mapping[str, Any]],
    maximum: int = MAX_MEDIA,
) -> list[dict[str, Any]]:
    """Encode connected assets once, in the shape the local engine expects."""
    media: list[dict[str, Any]] = []
    for resource, media_type, path in _optimizer_local_resources(resources, maximum):
        label = _optimizer_resource_tag(resource) or str(resource.get("name") or media_type)
        images: list[str] = []
        if media_type == "image":
            try:
                if os.path.getsize(path) <= 32 * 1024 * 1024:
                    # 原图直传会让单张参考图膨胀到上千个视觉 token，本地 GGUF 引擎
                    # 会因此报 “Media evaluation failed with error code 1”。
                    try:
                        from aicg3d_h3goohai import prompt_optimizer as goohai_optimizer
                        images.append(goohai_optimizer.image_file_data_url(path))
                    except ImportError:
                        pass
            except (OSError, ValueError, ImportError):
                images = []
        media.append({"label": label, "kind": media_type, "images": images})
    return media


def _optimizer_local_generate(
    settings: Mapping[str, Any],
    system_prompt: str,
    user_prompt: str,
    resources: list[Mapping[str, Any]] | None = None,
    maximum: int = MAX_MEDIA,
) -> str:
    """Run one request on the local vision engine owned by the Goohai module."""
    try:
        from aicg3d_h3goohai import prompt_optimizer as goohai_optimizer

        local_model = str(settings.get("local_model") or "").strip()
    except ImportError:
        raise ValueError("Goohai 模块不可用，请确保插件完整安装")
    if not local_model:
        raise ValueError("请先在提示词优化设置中选择本地视觉模型")
    config = {
        "mode": "local",
        "output_language": str(settings.get("output_language") or DEFAULT_PROMPT_OPTIMIZER_LANGUAGE),
        "local_model": local_model,
        "local_mmproj": str(settings.get("local_mmproj") or "").strip(),
        "local_device": str(settings.get("local_device") or "cuda"),
    }
    payload: dict[str, Any] = {
        "prompt": str(user_prompt or ""),
        "system": str(system_prompt or ""),
        "media": _optimizer_local_media(list(resources or []), maximum),
        "task": "",
        "duration": 0.0,
        "_cancel_event": threading.Event(),
    }
    return goohai_optimizer.generate_local_prompt(config, payload)


def _optimizer_request(
    settings: Mapping[str, Any],
    *,
    api_url: str,
    api_key: str,
    model: str,
    api_format: str,
    system: str,
    user_prompt: str,
    resources: list[Mapping[str, Any]] | None = None,
    media_parts: list[dict[str, Any]] | None = None,
    timeout_seconds: float = PROMPT_OPTIMIZER_TIMEOUT_SECONDS,
    max_output_tokens: int = PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS,
    maximum: int = MAX_MEDIA,
) -> str:
    """Send one optimization request through the engine selected in the settings."""
    if _prompt_optimizer_mode(settings) == "local":
        return _optimizer_local_generate(settings, system, user_prompt, resources, maximum)
    return _optimizer_http_json(
        api_url,
        api_key,
        model,
        api_format,
        system,
        user_prompt,
        media_parts,
        timeout_seconds=timeout_seconds,
        unload_ollama_after_optimize=bool(settings.get("unload_ollama_after_optimize", True)),
        max_output_tokens=max_output_tokens,
    )


def _optimizer_resource_tag(resource: Mapping[str, Any]) -> str:
    """Normalize a resource tag so per-segment media selection is type-aware."""
    raw = str(resource.get("tag") or "").strip()
    match = REFERENCE_TAG_PATTERN.fullmatch(raw)
    if not match:
        return raw
    kind = match.group(1).capitalize()
    return f"<{kind} {int(match.group(2))}>"


def _optimizer_media_read_allowed(resources: list[Mapping[str, Any]]) -> bool:
    """Keep multimodal optimizer requests bounded before encoding any files."""
    if len(resources) > CONTEXT_PROMPT_OPTIMIZER_MEDIA_MAX_RESOURCES:
        return False
    total_bytes = 0
    for resource in resources:
        asset = resource.get("asset") if isinstance(resource.get("asset"), Mapping) else {}
        path = _optimizer_asset_path(asset)
        if not path:
            continue
        try:
            size = int(os.path.getsize(path))
        except OSError:
            continue
        if size > 32 * 1024 * 1024:
            return False
        total_bytes += size
        if total_bytes > CONTEXT_PROMPT_OPTIMIZER_MEDIA_MAX_BYTES:
            return False
    return True


def _optimizer_prompt_has_references(prompt: str) -> bool:
    """提示词里是否真的写了素材引用（<Picture N>/<Video N>/<Audio N>）。"""
    return bool(REFERENCE_TAG_PATTERN.search(str(prompt or "")))


def _optimizer_attached_resources(
    resources: list[Mapping[str, Any]],
    read_media: bool,
    prompt: str,
    maximum: int = MAX_MEDIA,
) -> list[Mapping[str, Any]]:
    """只有开着“读取已连接媒体”、且提示词确实引用了素材时才附带附件。

    否则模型会把素材包里的东西写成提示词里的引用，而引用会真的改变运行时绑定的素材。
    """
    selected = list(resources or [])[: max(0, int(maximum))]
    if not read_media or not _optimizer_prompt_has_references(prompt):
        return []
    if not _optimizer_media_read_allowed(selected):
        return []
    return selected


def _optimizer_segment_resources(
    segment_prompt: str,
    resources: list[Mapping[str, Any]],
    items: list[_MediaInput] | None = None,
) -> tuple[str, list[Mapping[str, Any]]]:
    """Resolve a segment's placeholders, then select only its referenced media."""
    resolved = _runtime_optimizer_prompt(segment_prompt, resources, items or [])
    wanted = {
        f"<{kind.capitalize()} {int(ordinal)}>"
        for kind, ordinal in REFERENCE_TAG_PATTERN.findall(resolved)
    }
    if wanted:
        selected = [resource for resource in resources if _optimizer_resource_tag(resource) in wanted]
        return resolved, selected
    return resolved, list(resources) if _optimizer_media_read_allowed(resources) else []


def _optimizer_single_segment_rules(
    segment_index: int,
    segment_count: int,
    seconds: float,
    language: str = PROMPT_OPTIMIZER_LANGUAGE_EN,
) -> str:
    if _normalize_optimizer_language(language) == PROMPT_OPTIMIZER_LANGUAGE_ZH:
        return (
            "\n\n=== 上下文单段优化规则（仅上下文节点） ===\n"
            "只优化用户消息中当前这一段。前面的原始段落仅用于理解人物、场景、道具和动作连续性，不能重写、总结或输出。"
            "最终只返回当前段的一条自然、完整、可独立执行的 MiniMax H3 提示词，不要输出编号、标题、解释、Markdown 围栏或分段标签。"
            "不要提到上一段、下一段、延续、拼接或提示词规划。保留当前段已有的媒体标签；只有当前段确实依赖已连接的媒体时才添加对应标签。\n"
            f"当前是第 {int(segment_index) + 1} 段，共 {int(segment_count)} 段，时长约 {float(seconds):g} 秒。"
        )
    return (
        "\n\n=== CONTEXT SINGLE-BLOCK OPTIMIZATION RULES (CONTEXT NODE ONLY) ===\n"
        "Optimize only the current block supplied in the user message. Earlier original blocks are "
        "context for continuity and are read-only; never rewrite, summarize, or output them. Return "
        "only one natural standalone MiniMax H3 prompt for the current block, with no numbering, title, "
        "commentary, markdown fence, or segment label. Do not mention previous/next clips, continuation, "
        "stitching, or prompt planning in the returned prompt. Preserve the user's media tags and add a "
        "tag only when the current block genuinely relies on that connected resource.\n"
        f"This is block {int(segment_index) + 1} of {int(segment_count)}, paced for {float(seconds):g} seconds."
    )


def _optimizer_single_segment_user_prompt(
    current_prompt: str,
    previous_prompts: list[str],
) -> str:
    parts = []
    if previous_prompts:
        parts.append("=== PREVIOUS ORIGINAL BLOCKS (READ-ONLY CONTEXT) ===")
        parts.extend(f"[Original block {index}]\n{text}" for index, text in enumerate(previous_prompts, start=1))
    parts.append("=== CURRENT ORIGINAL BLOCK TO OPTIMIZE ===")
    parts.append(str(current_prompt or ""))
    parts.append("Return only the optimized current block.")
    return "\n\n".join(parts)


def _normalize_optimized_single_segment(text: str) -> str:
    cleaned = re.sub(r"^```(?:text)?\s*", "", str(text or ""), flags=re.I)
    cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    parts = split_prompt_segments(cleaned)
    if len(parts) != 1 or not parts[0].strip():
        raise ValueError("Optimized single-segment response must contain exactly one block")
    return parts[0].strip()


def _media_counts_from_kwargs(kwargs: Mapping[str, Any]) -> dict[str, int]:
    counts = {"image": 0, "video": 0, "audio": 0}
    for index in range(1, MAX_MEDIA + 1):
        kind = str(kwargs.get(f"media_type_{index}") or "").lower()
        if kind in counts and kwargs.get(f"media_{index}") is not None:
            counts[kind] += 1
    direct = kwargs.get("media")
    if direct is not None:
        counts[_infer_media_type(direct)] += 1
    return counts


def _optimizer_generation_mode_rules(mode: str, media_counts: Mapping[str, int]) -> str:
    mode = _normalize_generation_mode(mode)
    image_count = max(0, int(media_counts.get("image", 0) or 0))

    if mode == MODE_T2VA:
        return (
            "\n\n=== ACTIVE H3 TASK MODE: T2VA (TEXT-ONLY) ===\n"
            "This request is text-to-video. Do not output first-frame, last-frame, or media-alignment sentences. "
            "Do not use <Picture N>, <Video N>, or <Audio N> tags. Build the complete audiovisual timeline only from the user's text."
        )
    if mode == MODE_I2VA:
        return (
            "\n\n=== ACTIVE H3 TASK MODE: I2VA (FIRST FRAME) ===\n"
            f"The connected image guide count is {image_count}. Treat the image as the target video's first frame, not as a numbered reference asset. "
            "Begin the action and composition from that image state, then develop forward. "
            "Do not add reference-analysis fields unless the user explicitly supplied <Picture N> tags."
        )
    if mode == MODE_FL2VA:
        return (
            "\n\n=== ACTIVE H3 TASK MODE: FL2VA (FIRST AND LAST FRAME) ===\n"
            f"The connected image guide count is {image_count}. Treat image 1 as the first frame and image 2 as the last frame. "
            "Describe one continuous, physically credible path from the first frame to the last frame. "
            "The final generated moment must land on the last-frame state. Do not use reference-analysis fields unless the user explicitly supplied <Picture N> tags."
        )
    if mode == MODE_L2VA:
        return (
            "\n\n=== ACTIVE H3 TASK MODE: L2VA (LAST FRAME) ===\n"
            f"The connected image guide count is {image_count}. Treat the image as the target video's last frame, not as a numbered reference asset. "
            "Infer a plausible opening state and build a path that converges exactly to that image at the end. "
            "Do not add reference-analysis fields unless the user explicitly supplied <Picture N> tags."
        )
    if mode == MODE_IMAGE:
        return (
            "\n\n=== ACTIVE H3 TASK MODE: LEGACY IMAGE / FIRST-LAST FRAME ===\n"
            f"The connected image guide count is {image_count}. Use keyframe semantics: one image follows the selected first/last role; "
            "two images are first frame then last frame. Do not treat keyframes as numbered reference assets unless the user explicitly supplied reference tags."
        )
    if mode == MODE_REFERENCE:
        return (
            "\n\n=== ACTIVE H3 TASK MODE: Ref2VA (FULL REFERENCE) ===\n"
            "Use the full-reference contract: subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music, in that order when reference media is actually used. "
            "Keep every <Picture N>, <Video N>, and <Audio N> label resolvable and purposeful. If no media is actually bound, fall back to a normal text-to-video prompt instead of inventing references."
        )
    if mode == MODE_DIGITAL_HUMAN:
        return "\n\n=== ACTIVE H3 TASK MODE: DIGITAL HUMAN ===\nThe connected audio is the locked performance track; describe visual performance and lip sync without adding a second soundtrack."
    return ""


def _optimizer_system_prompt(
    scene_guide: str,
    mode: str,
    seconds: float,
    media_counts: Mapping[str, int],
    attached_media_count: int = 0,
    language: str = PROMPT_OPTIMIZER_LANGUAGE_EN,
    segment_seconds: str = "",
    output_language: str = "",
    user_prompt: str = "",
) -> str:
    mode = _normalize_generation_mode(mode)
    has_media_references = _optimizer_prompt_has_references(user_prompt)
    prompt = _prompt_guide_bundle(
        scene_guide,
        mode,
        seconds,
        media_counts,
        has_media_references,
        language,
        segment_seconds=segment_seconds,
    )
    actual_count = max(0, int(attached_media_count or 0))
    if actual_count:
        prompt += (
            "\n\n=== MEDIA EVIDENCE RULE ===\n"
            f"Actual media parts attached to this request: {actual_count}.\n"
            "The presence of a media part in the request does not prove that you can perceive it. "
            "Use visual, video, or audio details only when they are directly observable to your model in the attached media parts. "
            "If your model or API does not support the media modality, treat that media as unavailable. "
            "Do not invent or confidently describe details for any referenced media that is not actually attached. "
            "For a media tag without corresponding attached evidence, preserve the tag and infer only from the original user prompt and explicit instructions, never from an imagined asset."
        )
    else:
        prompt += (
            "\n\n=== MEDIA EVIDENCE RULE ===\n"
            "No actual media file was attached to this request. Do not invent, hallucinate, or confidently describe the content of any image, video, or audio reference. "
            "Preserve media reference tags when needed, but infer only from the original user prompt and explicit instructions. Never fabricate a subject, appearance, action, setting, sound, or other media detail."
        )
    # 素材只是“看懂画面”的证据：模型不能替用户新增素材引用，否则运行时会真的多绑定素材。
    if has_media_references:
        prompt += (
            "\n\n=== MEDIA REFERENCE DISCIPLINE ===\n"
            "Reference only the media the user's original prompt already references. "
            "Never add a reference label, a subject_definitions entry, or a retention_analysis item for an attached asset that the user's original prompt does not mention. "
            "Runtime media binding follows the reference labels of the optimized prompt, so inventing a label changes which assets the render actually uses."
        )
    elif mode in KEYFRAME_GENERATION_MODES and int(media_counts.get("image", 0) or 0) > 0:
        prompt += (
            "\n\n=== KEYFRAME INPUT RULE (HIGHEST PRIORITY) ===\n"
            "The connected image is a first-frame, last-frame, or first-and-last-frame guide, not a numbered reference asset. "
            "Do not add <Picture N> tags, subject_definitions, or retention_analysis unless the user explicitly wrote media reference tags. "
            "Describe how the visible action proceeds from or converges to the keyframe, using only details that are explicit in the user's request."
        )
    else:
        prompt += (
            "\n\n=== NO-REFERENCE OUTPUT RULE (HIGHEST PRIORITY) ===\n"
            "The user's original prompt contains no media reference, so no media is bound for this request and this is a plain text-to-video prompt. "
            "Ignore every earlier instruction that asks for reference labels or a subject_definitions section. "
            "Return one plain MiniMax H3 video prompt: no <Picture N>/<Video N>/<Audio N> tags, no subject_definitions, no retention_analysis, "
            "no reference numbering, and never claim that a reference image, video, audio, or asset is used. "
            "Keep every shot, camera, lighting, timing, sound, dialogue, and style detail from the user's own words."
        )
    prompt += _optimizer_generation_mode_rules(mode, media_counts)
    language_section = PROMPT_OPTIMIZER_LANGUAGE_SECTIONS.get(
        _prompt_optimizer_language_key({"output_language": output_language})
    )
    if language_section:
        prompt += language_section
    return prompt


def _runtime_optimizer_resources(value: Any, maximum: int = MAX_MEDIA) -> list[Mapping[str, Any]]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (json.JSONDecodeError, TypeError, ValueError):
            return []
    if not isinstance(value, list):
        return []
    return [item for item in value[:max(0, int(maximum))] if isinstance(item, Mapping)]


def _runtime_optimizer_marker(value: Any) -> Mapping[str, Any]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (json.JSONDecodeError, TypeError, ValueError):
            return {}
    return value if isinstance(value, Mapping) else {}


def _optimizer_sha256(value: str) -> str:
    return hashlib.sha256(str(value or "").encode("utf-8")).hexdigest()


def _runtime_optimizer_resource_signature(
    resources: list[Mapping[str, Any]],
    items: list[_MediaInput],
) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    count = max(len(resources), len(items))
    for index in range(count):
        resource = resources[index] if index < len(resources) else {}
        item = items[index] if index < len(items) else None
        asset = resource.get("asset") if isinstance(resource.get("asset"), Mapping) else {}
        entry: dict[str, Any] = {
            "type": str(resource.get("type") or getattr(item, "media_type", "") or ""),
            "tag": str(resource.get("tag") or ""),
            "name": str(resource.get("name") or ""),
            "asset": {
                "filename": str(asset.get("filename") or ""),
                "subfolder": str(asset.get("subfolder") or ""),
                "storage": str(asset.get("storage") or ""),
            },
        }
        path = _optimizer_asset_path(asset) if asset else None
        if path:
            try:
                stat = os.stat(path)
                entry["file"] = {"size": int(stat.st_size), "mtime_ns": int(stat.st_mtime_ns)}
            except OSError:
                pass
        result.append(entry)
    return result


def _runtime_optimizer_context_hash(
    settings: Mapping[str, Any],
    mode: str,
    seconds: float,
    scene_guide: str,
    counts: Mapping[str, int],
    resources: list[Mapping[str, Any]],
    items: list[_MediaInput],
    segment_seconds: str = "",
    extra: str = "",
) -> str:
    guide_fingerprint = _optimizer_sha256(
        _optimizer_system_prompt(
            scene_guide,
            mode,
            seconds,
            counts,
            0,
            language=_normalize_optimizer_language(settings.get("language")),
            segment_seconds=segment_seconds,
        )
    )
    payload = {
        "version": PROMPT_OPTIMIZER_MARKER_VERSION,
        "guide": guide_fingerprint,
        "engine": _prompt_optimizer_mode(settings),
        "api_format": str(settings.get("api_format") or "openai").lower(),
        "api_url": str(settings.get("api_url") or "").strip(),
        "model": str(settings.get("model") or "").strip(),
        "local_model": str(settings.get("local_model") or "").strip(),
        "local_mmproj": str(settings.get("local_mmproj") or "").strip(),
        "output_language": str(settings.get("output_language") or ""),
        "read_media": bool(settings.get("read_media")),
        "resources": _runtime_optimizer_resource_signature(resources, items),
    }
    if extra:
        payload["extra"] = str(extra)
    canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return _optimizer_sha256(canonical)


def _runtime_optimizer_prompt(
    prompt: str,
    resources: list[Mapping[str, Any]],
    items: list[_MediaInput],
) -> str:
    fallback_counts = {"image": 0, "video": 0, "audio": 0}
    fallback_tags: list[str] = []
    tag_prefixes = {"image": "Picture", "video": "Video", "audio": "Audio"}
    for item in items:
        media_type = item.media_type if item.media_type in fallback_counts else "video"
        fallback_counts[media_type] += 1
        fallback_tags.append(f"<{tag_prefixes[media_type]} {fallback_counts[media_type]}>")

    def replace(match: re.Match) -> str:
        index = int(match.group(1)) - 1
        if 0 <= index < len(resources):
            tag = str(resources[index].get("tag") or "").strip()
            if tag:
                return tag
        if 0 <= index < len(fallback_tags):
            return fallback_tags[index]
        return match.group(0)

    return REFERENCE_PLACEHOLDER_RE.sub(replace, str(prompt or ""))


def _segment_expected_count(seconds_spec: Any) -> int:
    raw = str(seconds_spec or "").replace("\uff0c", ",")
    return len([item for item in raw.split(",") if item.strip()])


def _optimizer_segment_duration_values(seconds_spec: Any, expected_count: int) -> list[float]:
    """Parse the duration list used by the optimizer's multi-block contract."""
    return parse_segment_seconds(seconds_spec, max(2, int(expected_count)))


def _optimizer_segment_duration_plan(seconds_spec: Any, expected_count: int, language: str) -> str:
    try:
        durations = _optimizer_segment_duration_values(seconds_spec, expected_count)
    except ValueError:
        return str(seconds_spec or "").strip()
    if _normalize_optimizer_language(language) == PROMPT_OPTIMIZER_LANGUAGE_ZH:
        return "；".join(
            f"第{index}段：本段局部时间 0.00–{duration:g} 秒"
            for index, duration in enumerate(durations, start=1)
        )
    return "; ".join(
        f"block {index}: local time 0.00-{duration:g} seconds"
        for index, duration in enumerate(durations, start=1)
    )


def _optimizer_segment_rules(
    segment_count: int,
    seconds_spec: str,
    source_prompt: str = "",
    language: str = PROMPT_OPTIMIZER_LANGUAGE_EN,
) -> str:
    """Return adaptive rules for the context-segment optimizer only."""
    source_parts = split_prompt_segments(source_prompt)
    has_storyboard = len(source_parts) >= 2
    requested = max(2, int(segment_count))
    duration_plan = _optimizer_segment_duration_plan(seconds_spec, requested, language)
    if _normalize_optimizer_language(language) == PROMPT_OPTIMIZER_LANGUAGE_ZH:
        if has_storyboard:
            mode_rules = (
                "用户已经提供了多段草稿。把每个分隔块视为有意安排的独立片段，保持原有顺序、片段动作、镜头想法、文字和局部声音，并在原位置改进。"
                "不要把它们压缩成重复的通用模板，也不要为了填满段数凭空添加新的剧情。先在内部整理连续性，再只补充当前片段独立生成所必需的前置状态。"
            )
        else:
            mode_rules = (
                "用户只提供了一个想法或未分段的提示词。先在内部建立简洁的连续性锚点，再把内容安排成清晰的开始、发展和结束。"
                "每段都要能单独执行，但不要把无关的固定描述机械重复到每段。动作和状态应该真正推进，而不是重复同一张画面。"
            )
        return (
            "\n\n=== 上下文多段优化规则（仅上下文节点） ===\n"
            "这些规则只适用于 MiniMax H3 Easy 上下文分段节点，不改变普通单段或普通参考模式的优化协议。\n"
            "本节关于多段输出和 `---` 分隔的要求，优先于任何通用规则中“返回一个完整提示词”或“单段模式”的表述。\n"
            "最终输出必须是普通的、可独立执行的单段视频提示词列表。内部可以规划连续故事，但提示词正文不能谈论分段、片段编号、上一段、下一段、拼接或提示词规划。"
            "不要添加 Shot 1、Segment 2 等编号、标题、解释或 Markdown 围栏。\n"
            f"{mode_rules}\n"
            f"严格返回 {requested} 段提示词，只能使用单独一行的三个连字符（---）分隔，不得增加或减少段数。\n"
            "先在内部把原始想法的事件按先后顺序分配给各段，每个事件只安排一次；人物外观、环境和持续状态可以按需复述，但不能把完整的开始、发展、结尾或完整镜头表复制进每一段。\n"
            f"严格时长分配：{duration_plan}。每段只描述分配给该段的局部内容，段内时间从 0.00 秒重新开始，任何时间码、动作或声音都不得超过该段自己的结束时间。"
            "总时长只表示所有段拼接后的长度，绝不能当作每一段的时长。\n"
            "1. 先确定最少但必要的连续性锚点：人物身份和外观、服装、视觉风格、地点、时间和光线、色彩、持续道具、文字规则、声音基调和情绪方向。"
            "只有当前段需要识别或理解动作时才重复锚点，避免无意义的整段复制。\n"
            "2. 每段必须包含足够的画面和声音信息，能够脱离其他段独立生成。重要的道具状态、姿势、表情、文字状态或空间关系必须在当前段直接写出，不能假定模型能读取其他段。\n"
            "3. 使用自然语言表达连续性。不要只写“和之前一样”“继续上个镜头”或“捕获的物体”；如果某个状态重要，就直接写清楚当前人物、物体和位置。\n"
            f"4. 每段时长依次为 {str(seconds_spec or '').strip()} 秒，按 24 fps 规划动作密度、镜头速度和声音变化。"
            "如果使用时间码，每一段都必须从 0.00 秒起算，而不是沿用整条序列的累计时间。\n"
            "5. 音频连续性要灵活：持续的音乐或环境声可以保持同一身份，但允许根据剧情加入局部声音、停顿、静音或变化，不要机械重复没有新增信息的完整声音段落。\n"
            "6. 媒体引用由用户原始提示词和实际连接的媒体决定。保留显式的 @ 引用以及 <Picture N>、<Video N>、<Audio N> 标签，不要重编号、调换顺序或凭空创造标签。"
            "如果一个媒体在某段负责人物、外观、场景、风格、动作、镜头、声音或连续性，就在该段明确引用；真正没有使用的媒体不要强行加入。媒体无法读取时，不要编造其内容。\n"
            "7. 对白必须放在 <d>...</d> 中并保留原语言。"
        )
    if has_storyboard:
        mode_rules = (
            "The user already supplied a multi-segment draft. Treat each divider-delimited part "
            "as an intentional clip description, preserve its order, clip-specific action, camera idea, text, "
            "and local sound, and improve those parts in place. Do not collapse the draft into a "
            "generic repeated template and do not invent extra story beats merely to fill space. "
            "Build a compact continuity map first, then repeat only the immutable facts or carried "
            "states that a standalone shot needs. If a detail is unique to one shot, keep it unique.\n"
            "When a later shot depends on an earlier event, state the resulting physical condition "
            "directly in that later shot (for example, say that a glowing star is already held in "
            "the raised right hand). Natural continuity language is allowed when the current shot "
            "also names the referent; continuity should be clear without forcing identical wording "
            "or repeating every global detail verbatim."
        )
    else:
        mode_rules = (
            "The user supplied one idea or one undivided prompt. First derive a compact global "
            "continuity map, then design a clear beginning, development, and ending across the "
            f"requested {requested} shots. Each generated shot must carry enough of that map to "
            "work when copied alone, but do not pad every shot with irrelevant boilerplate. Make "
            "the action and state transition evolve rather than repeating one static description.\n"
            "When connected Media resources exist but the user's undivided idea contains no per-shot "
            "references, make a relevance pass while designing the shots. This is mandatory output behavior: "
            "in every block, explicitly write the applicable @ media reference for every connected image, "
            "video, or audio resource that the block uses for identity, appearance, wardrobe, setting, style, "
            "action, camera, sound, or continuity. Media references are local to a block: a later block must "
            "write its own @ reference whenever it uses that media and must never rely on an earlier block's "
            "reference being inherited. If a resource defines a persistent subject, scene, look, or soundtrack "
            "across the sequence, repeat its reference in every block that depends on it. Do not add a "
            "reference to a block where that resource is genuinely unused, and do not add references merely "
            "because media are connected."
        )
    return (
        "\n\n=== CONTEXT MULTI-CLIP OPTIMIZATION RULES (CONTEXT NODE ONLY) ===\n"
        "These rules apply only to the MiniMax H3 Aicg Context Segments node. Do not alter the "
        "ordinary image/reference prompt optimization contract.\n"
        "The multi-block output and `---` separator requirements in this section override any generic "
        "instruction about returning one complete prompt or a single-clip result.\n"
        "The final output is a list of ordinary standalone video prompts. Internally you may plan "
        "a connected sequence, but the prompt text itself must not talk about segments, shots, "
        "previous or next clips, continuation, stitching, or prompt planning. Do not add labels such "
        "as \"Shot 1\", \"Segment 2\", or \"the next clip\". Each block should read naturally as "
        "a normal single-clip MiniMax H3 prompt.\n"
        f"{mode_rules}\n"
        f"Return exactly {requested} standalone prompt blocks, separated ONLY by a line containing "
        "three hyphens (---). No numbering, titles, commentary, or markdown fences.\n"
        "Before writing, allocate the source idea's events across the blocks in chronological order. "
        "Assign each event once. Persistent identity, environment, and carried state may be restated when "
        "needed, but NEVER copy the complete beginning-development-ending arc or the complete shot list into "
        "every block.\n"
        f"Strict duration allocation: {duration_plan}. Each block describes only its assigned local content. "
        "Its local timeline resets to 0.00 seconds, and no timecode, action, or sound may extend beyond that "
        "block's own end time. The sequence total is never an individual block duration.\n"
        "1. Before writing, identify the minimum continuity anchors: subject identity and appearance, "
        "wardrobe, visual style, location/geography, time and lighting, palette, persistent props, "
        "typography rules, audio bed, and emotional direction. Carry an anchor into a shot when it "
        "is needed to identify the scene or interpret the action; omit irrelevant repetition.\n"
        "2. Every block must contain enough visual and audible information to stand on its own. "
        "When a carried prop, pose, expression, text state, or spatial condition matters, describe "
        "that concrete state naturally in the current block. Do not assume the model can read the "
        "other blocks.\n"
        "3. Use natural language rather than mechanical continuity formulas. Avoid vague references "
        "such as \"same rooftop\", \"as before\", or \"the captured star\" when the referent is "
        "important, but do not ban ordinary pronouns or smooth cinematic phrasing when the current "
        "block already makes the referent clear.\n"
        f"4. Planned clip durations are: {str(seconds_spec or '').strip()} seconds at 24 fps. Pace "
        "each block to its duration and preserve meaningful differences in action density, camera, "
        "and sound between blocks. If timecodes are used, reset them to 0.00 in every block rather than "
        "using cumulative sequence time.\n"
        "5. Keep audio continuity adaptive: preserve the global music/ambience identity where it is "
        "present, while allowing local sound changes, silence, accents, or transitions when the "
        "story calls for them. Do not mechanically repeat a full audio paragraph if it adds nothing.\n"
        "6. Media correspondence is determined by the user's original prompt and your understanding "
        "of the attached media, not by a separate hard-coded allocation algorithm. Preserve explicit "
        "@ references or <Picture N>/<Video N>/<Audio N> tags without renumbering or reordering them. "
        "For an undivided prompt, use the explicit per-block relevance rule above: every block must "
        "carry the references it relies on, while genuinely unused media remain omitted. Never invent a "
        "media tag that has no corresponding connected resource. If media content is unavailable, "
        "do not fabricate details.\n"
        "7. Keep dialogue inside <d>...</d> blocks and preserve its original language."
    )


def _optimizer_digital_human_rules() -> str:
    return (
        "\n\n=== DIGITAL HUMAN AUDIO RULES ===\n"
        "The connected Media audio is the single global driving track for lip-sync and performance. "
        "Do not treat it as a reference-audio asset and do not add <Audio N> tags solely to represent "
        "that driving track. Keep visual <Picture N> and <Video N> references wherever the current "
        "prompt relies on those assets; in a multi-clip output repeat a visual reference in each block "
        "that needs it. Describe dialogue, speaker turns, and mouth/body performance naturally from "
        "the user's instructions, without inventing a second soundtrack. This rule overrides any "
        "generic instruction to tag a globally connected audio resource in every block."
    )


def _normalize_optimized_segments(text: str, expected_count: int) -> str:
    cleaned = re.sub(r"^```(?:text)?\s*", "", str(text or ""), flags=re.I)
    cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    parts = split_prompt_segments(cleaned)
    if len(parts) != max(2, int(expected_count)):
        raise ValueError(
            f"Optimized response has {len(parts)} segments; expected {expected_count}"
        )
    if any(not part for part in parts):
        raise ValueError("Optimized response contains an empty segment")
    return "\n\n---\n\n".join(parts)


def _optimizer_segment_format_correction_rules(expected_count: int) -> str:
    """Add a narrow retry contract when an LLM ignores the segment schema.

    The regular context rules already ask for the exact count.  Some providers
    nevertheless prefer the generic single-prompt instruction from a base
    guide.  Retrying with an explicit output-only contract is safer than
    silently duplicating or mechanically splitting the returned text.
    """
    count = max(2, int(expected_count))
    return (
        "\n\n=== REQUIRED OUTPUT FORMAT CORRECTION ===\n"
        f"Your previous result could not be used because it did not contain exactly {count} prompt blocks. "
        "Return a corrected final result now. This is a strict schema requirement: output exactly "
        f"{count} non-empty standalone MiniMax H3 prompts, with each adjacent pair separated by one "
        "line containing only `---`. Do not output a title, explanation, numbering, markdown fence, "
        "or any text before or after the prompt blocks. Do not merge the requested blocks into one "
        "long prompt; distribute the idea into a coherent sequence."
    )


def _optimizer_segment_format_correction_prompt(source_prompt: str, expected_count: int) -> str:
    count = max(2, int(expected_count))
    return (
        "The original user request below must be returned as exactly "
        f"{count} standalone prompt blocks. The previous response used the wrong number of blocks. "
        "Rewrite from the original request and return only the corrected blocks.\n\n"
        "=== ORIGINAL USER REQUEST ===\n"
        + str(source_prompt or "")
    )


def _normalize_optimized_segments_with_retry(
    text: str,
    expected_count: int,
    retry: Any = None,
) -> str:
    """Validate the optimizer's segment schema, with one safe corrective retry."""
    try:
        return _normalize_optimized_segments(text, expected_count)
    except ValueError:
        if not callable(retry):
            raise
        try:
            corrected = retry()
            return _normalize_optimized_segments(corrected, expected_count)
        except ValueError as correction_error:
            raise ValueError(
                f"Prompt optimization must return exactly {max(2, int(expected_count))} non-empty "
                "segments separated by a standalone --- line; the automatic correction also failed "
                f"({correction_error})"
            ) from correction_error


def _optimizer_resource_counts(resources: list[Mapping[str, Any]]) -> dict[str, int]:
    counts = {"image": 0, "video": 0, "audio": 0}
    for resource in resources:
        media_type = str(resource.get("type") or "").lower()
        if media_type in counts:
            counts[media_type] += 1
    return counts


def _optimizer_context_segment_call(
    *,
    api_url: str,
    api_key: str,
    model: str,
    api_format: str,
    scene_guide: str,
    mode: str,
    current_prompt: str,
    previous_prompts: list[str],
    segment_index: int,
    segment_count: int,
    seconds: float,
    resources: list[Mapping[str, Any]],
    items: list[_MediaInput] | None,
    read_media: bool,
    unload_ollama_after_optimize: bool,
    settings: Mapping[str, Any] | None = None,
    language: str = PROMPT_OPTIMIZER_LANGUAGE_EN,
) -> str:
    resolved_prompt, selected_resources = _optimizer_segment_resources(
        current_prompt, resources, items or []
    )
    engine_settings: dict[str, Any] = dict(settings) if isinstance(settings, Mapping) else {}
    if not engine_settings:
        engine_settings = {
            "mode": PROMPT_OPTIMIZER_ENGINES[0],
            "api_format": api_format,
            "unload_ollama_after_optimize": unload_ollama_after_optimize,
        }
    local_engine = _prompt_optimizer_mode(engine_settings) == "local"
    # 提示词没有真正引用素材时不附带附件，否则模型会把素材包里的东西写成引用。
    attached_resources = _optimizer_attached_resources(
        selected_resources,
        read_media,
        resolved_prompt,
        CONTEXT_PROMPT_OPTIMIZER_MEDIA_MAX_RESOURCES,
    )
    media_parts = [] if local_engine else _optimizer_media_parts(
        attached_resources, api_format, CONTEXT_PROMPT_OPTIMIZER_MEDIA_MAX_RESOURCES
    )
    attached_media_count = (
        _optimizer_media_resource_count(attached_resources, CONTEXT_PROMPT_OPTIMIZER_MEDIA_MAX_RESOURCES)
        if local_engine
        else len(media_parts)
    )
    system = _optimizer_system_prompt(
        scene_guide,
        mode,
        float(seconds),
        _optimizer_resource_counts(attached_resources),
        attached_media_count,
        language=language,
        output_language=str(engine_settings.get("output_language") or ""),
        user_prompt=resolved_prompt,
    )
    system += _optimizer_single_segment_rules(segment_index, segment_count, seconds, language)
    if mode == MODE_DIGITAL_HUMAN:
        system += _optimizer_digital_human_rules()
    optimized = _optimizer_request(
        engine_settings,
        api_url=api_url,
        api_key=api_key,
        model=model,
        api_format=api_format,
        system=system,
        user_prompt=_optimizer_single_segment_user_prompt(resolved_prompt, previous_prompts),
        resources=attached_resources,
        media_parts=media_parts,
        timeout_seconds=PROMPT_OPTIMIZER_ON_RUN_TIMEOUT_SECONDS,
        max_output_tokens=CONTEXT_PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS,
        maximum=CONTEXT_PROMPT_OPTIMIZER_MEDIA_MAX_RESOURCES,
    )
    return _normalize_optimized_single_segment(optimized)


def _optimize_context_segments_sync(
    *,
    source_prompt: str,
    scene_guide: str,
    mode: str,
    seconds: float,
    segment_seconds: str,
    resources: list[Mapping[str, Any]],
    items: list[_MediaInput],
    settings: Mapping[str, Any],
    concurrency: int,
) -> str:
    """Optimize existing context blocks in parallel while preserving source order."""
    source_parts = split_prompt_segments(source_prompt)
    if len(source_parts) < 2:
        return source_prompt
    try:
        durations = parse_segment_seconds(segment_seconds, len(source_parts))
    except ValueError:
        durations = [float(seconds)] * len(source_parts)
    worker_count = max(1, min(CONTEXT_PROMPT_OPTIMIZER_MAX_CONCURRENCY, int(concurrency or CONTEXT_PROMPT_OPTIMIZER_DEFAULT_CONCURRENCY)))
    api_url = str(settings.get("api_url") or "").strip()
    api_key = str(settings.get("api_key") or "").strip()
    model = str(settings.get("model") or "").strip()
    api_format = str(settings.get("api_format") or "openai").lower()
    read_media = bool(settings.get("read_media"))
    results = list(source_parts)

    def run(index: int) -> tuple[int, str]:
        return index, _optimizer_context_segment_call(
            api_url=api_url,
            api_key=api_key,
            model=model,
            api_format=api_format,
            scene_guide=scene_guide,
            mode=mode,
            current_prompt=source_parts[index],
            previous_prompts=source_parts[:index],
            segment_index=index,
            segment_count=len(source_parts),
            seconds=durations[index],
            resources=resources,
            items=items,
            read_media=read_media,
            unload_ollama_after_optimize=bool(settings.get("unload_ollama_after_optimize", True)),
            settings=settings,
            language=_normalize_optimizer_language(settings.get("language")),
        )

    with ThreadPoolExecutor(max_workers=worker_count, thread_name_prefix="h3-prompt") as executor:
        futures = [executor.submit(run, index) for index in range(len(source_parts))]
        for future in as_completed(futures):
            try:
                index, value = future.result()
                results[index] = value
            except Exception as exc:
                print(f"[MiniMax H3 Aicg] Context segment prompt optimization skipped: {exc}")
    return "\n\n---\n\n".join(results)


@dataclass(frozen=True)
class _RuntimePromptOptimization:
    prompt: str
    marker: Mapping[str, Any] | None = None


def _optimize_prompt_on_run(
    prompt: str,
    mode: str,
    seconds: float,
    scene_guide: str,
    items: list[_MediaInput],
    resource_payload: Any,
    marker_payload: Any,
    prompt_connected: bool,
    segment_spec: tuple[int, str] | None = None,
    context_optimizer_mode: str = CONTEXT_PROMPT_OPTIMIZER_WHOLE,
    context_optimizer_concurrency: int = CONTEXT_PROMPT_OPTIMIZER_DEFAULT_CONCURRENCY,
) -> _RuntimePromptOptimization:
    source_prompt = str(prompt or "")
    settings = _read_prompt_optimizer_config()
    scene_guide = _configured_prompt_scene_guide(settings, scene_guide)
    if not bool(settings.get("optimize_on_run")) or not source_prompt.strip() or bool(prompt_connected):
        return _RuntimePromptOptimization(source_prompt)

    api_url = str(settings.get("api_url") or "").strip()
    api_key = str(settings.get("api_key") or "").strip()
    model = str(settings.get("model") or "").strip()
    api_format = str(settings.get("api_format") or "openai").lower()
    if not _prompt_optimizer_settings_complete(api_url, api_key, model, api_format):
        return _RuntimePromptOptimization(source_prompt)

    counts = {"image": 0, "video": 0, "audio": 0}
    for item in items:
        if item.media_type in counts:
            counts[item.media_type] += 1

    try:
        resource_limit = SEGMENT_MAX_MEDIA if segment_spec is not None else MAX_MEDIA
        resources = _runtime_optimizer_resources(resource_payload, resource_limit)
        source_parts = split_prompt_segments(source_prompt) if segment_spec is not None else []
        requested_scope = str(context_optimizer_mode or CONTEXT_PROMPT_OPTIMIZER_WHOLE)
        effective_scope = (
            CONTEXT_PROMPT_OPTIMIZER_PER_SEGMENT
            if requested_scope == CONTEXT_PROMPT_OPTIMIZER_PER_SEGMENT and len(source_parts) >= 2
            else CONTEXT_PROMPT_OPTIMIZER_WHOLE
        )
        context_hash = _runtime_optimizer_context_hash(
            settings,
            str(mode or MODE_IMAGE),
            float(seconds),
            str(scene_guide or "none"),
            counts,
            resources,
            items,
            segment_seconds=segment_spec[1] if segment_spec is not None else "",
            extra=(
                f"seg:{segment_spec[0]}:{segment_spec[1]}:{effective_scope}:"
                f"{max(1, min(CONTEXT_PROMPT_OPTIMIZER_MAX_CONCURRENCY, int(context_optimizer_concurrency or CONTEXT_PROMPT_OPTIMIZER_DEFAULT_CONCURRENCY)))}"
                if segment_spec is not None
                else "",
            ),
        )
        request_prompt = _runtime_optimizer_prompt(source_prompt, resources, items)
        marker = _runtime_optimizer_marker(marker_payload)
        if (
            int(marker.get("version") or 0) == PROMPT_OPTIMIZER_MARKER_VERSION
            and str(marker.get("prompt_sha256") or "") == _optimizer_sha256(request_prompt)
            and str(marker.get("context_sha256") or "") == context_hash
        ):
            return _RuntimePromptOptimization(source_prompt)

        if effective_scope == CONTEXT_PROMPT_OPTIMIZER_PER_SEGMENT:
            cleaned = _optimize_context_segments_sync(
                source_prompt=source_prompt,
                scene_guide=str(scene_guide or "none"),
                mode=str(mode or MODE_IMAGE),
                seconds=float(seconds),
                segment_seconds=segment_spec[1],
                resources=resources,
                items=items,
                settings=settings,
                concurrency=context_optimizer_concurrency,
            )
            return _RuntimePromptOptimization(
                cleaned,
                {
                    "version": PROMPT_OPTIMIZER_MARKER_VERSION,
                    "prompt_sha256": _optimizer_sha256(_runtime_optimizer_prompt(cleaned, resources, items)),
                    "context_sha256": context_hash,
                },
            )

        read_media = bool(settings.get("read_media"))
        local_engine = _prompt_optimizer_mode(settings) == "local"
        # 只有开着“读取已连接媒体”、且提示词确实引用了素材时才附带附件：
        # 否则模型会把素材包里的东西写成提示词里的引用，而引用会真的改变运行时绑定的素材。
        attached_resources = _optimizer_attached_resources(
            resources, read_media, request_prompt, resource_limit
        )
        media_parts = [] if local_engine else _optimizer_media_parts(
            attached_resources, api_format, resource_limit
        )
        attached_media_count = (
            _optimizer_media_resource_count(attached_resources, resource_limit)
            if local_engine
            else len(media_parts)
        )
        system = _optimizer_system_prompt(
            str(scene_guide or "none"),
            str(mode or MODE_IMAGE),
            float(seconds),
            counts if attached_resources else {"image": 0, "video": 0, "audio": 0},
            attached_media_count,
            language=_normalize_optimizer_language(settings.get("language")),
            segment_seconds=segment_spec[1] if segment_spec is not None else "",
            output_language=str(settings.get("output_language") or ""),
            user_prompt=request_prompt,
        )
        if segment_spec is not None:
            system += _optimizer_segment_rules(
                segment_spec[0],
                segment_spec[1],
                request_prompt,
                _normalize_optimizer_language(settings.get("language")),
            )
        if str(mode or "") == MODE_DIGITAL_HUMAN:
            system += _optimizer_digital_human_rules()
        optimized = _optimizer_request(
            settings,
            api_url=api_url,
            api_key=api_key,
            model=model,
            api_format=api_format,
            system=system,
            user_prompt=request_prompt,
            resources=attached_resources,
            media_parts=media_parts,
            timeout_seconds=PROMPT_OPTIMIZER_ON_RUN_TIMEOUT_SECONDS,
            max_output_tokens=(
                CONTEXT_PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS
                if segment_spec is not None
                else PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS
            ),
            maximum=resource_limit,
        )
        cleaned = re.sub(r"^```(?:text)?\s*", "", str(optimized or ""), flags=re.I)
        cleaned = re.sub(r"\s*```$", "", cleaned).strip()
        if not cleaned:
            return _RuntimePromptOptimization(source_prompt)
        if segment_spec is not None:
            expected_count = max(2, int(segment_spec[0]))

            def retry_segment_format() -> str:
                return _optimizer_http_json(
                    api_url,
                    api_key,
                    model,
                    api_format,
                    system + _optimizer_segment_format_correction_rules(expected_count),
                    _optimizer_segment_format_correction_prompt(request_prompt, expected_count),
                    media_parts,
                    timeout_seconds=PROMPT_OPTIMIZER_ON_RUN_TIMEOUT_SECONDS,
                    unload_ollama_after_optimize=bool(settings.get("unload_ollama_after_optimize", True)),
                    max_output_tokens=CONTEXT_PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS,
                )

            cleaned = _normalize_optimized_segments_with_retry(
                cleaned,
                expected_count,
                retry=retry_segment_format,
            )
        return _RuntimePromptOptimization(
            cleaned,
            {
                "version": PROMPT_OPTIMIZER_MARKER_VERSION,
                "prompt_sha256": _optimizer_sha256(_runtime_optimizer_prompt(cleaned, resources, items)),
                "context_sha256": context_hash,
            },
        )
    except Exception as exc:
        # If a single undivided idea was explicitly paired with multiple
        # segment durations, falling back to that one-block source would only
        # defer the same mismatch to _prepare_segments.  Surface the actual
        # optimizer/schema failure instead of producing the misleading
        # "seconds count does not match" error later in execution.
        if segment_spec is not None:
            expected_count = max(2, int(segment_spec[0]))
            source_count = len(split_prompt_segments(source_prompt))
            if source_count != expected_count:
                raise ValueError(
                    f"Prompt optimization did not produce the required {expected_count} segments "
                    f"for the configured segment durations (source contains {source_count})"
                ) from exc
        print(f"[MiniMax H3 Aicg] Prompt optimization skipped; using the original prompt: {exc}")
        return _RuntimePromptOptimization(source_prompt)


class MiniMaxH3PromptOptimizer:
    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "optimize"
    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("optimized_prompt",)
    OUTPUT_NODE = True
    DESCRIPTION = "Optimize a MiniMax H3 prompt with the complete node-adapted Prompt Guide."

    @classmethod
    def INPUT_TYPES(cls):
        choices = _prompt_scene_guide_choices()
        return {
            "required": {
                "prompt": ("STRING", {"multiline": True, "default": ""}),
                "mode": (GENERATION_MODE_CHOICES, {"default": MODE_REFERENCE, "tooltip": "Ref2VA 综合参考；T2VA 纯文本；I2VA 单张首帧；FL2VA 首尾两帧；L2VA 单张尾帧；数字人锁定素材音频，并按节点秒数自动完成长音频分段、SelfLift 逐段采样和最终合成。"}),
                "seconds": ("FLOAT", {"default": 5.0, "min": MIN_SECONDS, "max": MAX_SECONDS, "step": 0.1}),
                "scene_guide": (choices, {"default": "none"}),
                "api_format": (["openai", "responses", "gemini", "ollama"], {"default": "openai"}),
                "api_url": ("STRING", {"default": ""}),
                "api_key": ("STRING", {"default": "", "multiline": False, "password": True}),
                "model": ("STRING", {"default": ""}),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def optimize(self, prompt, mode, seconds, scene_guide, api_format, api_url, api_key, model):
        api_format = str(api_format or "openai").strip().lower()
        if _prompt_optimizer_api_key_required(api_format) and not str(api_key or "").strip():
            raise ValueError("Prompt optimization API key is required for Gemini Native")
        if not str(model or "").strip():
            raise ValueError("Prompt optimization model is required")
        counts = {"image": 0, "video": 0, "audio": 0}
        language = _normalize_optimizer_language(_read_prompt_optimizer_config().get("language"))
        system = _optimizer_system_prompt(
            str(scene_guide or "none"),
            str(mode or MODE_IMAGE),
            float(seconds),
            counts,
            attached_media_count=0,
            language=language,
            user_prompt=str(prompt or ""),
        )
        return (_optimizer_http_json(str(api_url), str(api_key), str(model), api_format, system, str(prompt or "")),)


def _public_prompt_optimizer_config(settings: Mapping[str, Any]) -> dict[str, Any]:
    """Return browser-safe settings without sending the stored API key."""
    payload = dict(settings)
    has_api_key = bool(str(payload.pop("api_key", "") or "").strip())
    payload["has_api_key"] = has_api_key
    return payload


def _register_prompt_optimizer_route() -> bool:
    try:
        from aiohttp import web
        from server import PromptServer
    except Exception:
        return False
    routes = getattr(getattr(PromptServer, "instance", None), "routes", None)
    if routes is None or getattr(_register_prompt_optimizer_route, "_registered", False):
        return bool(getattr(_register_prompt_optimizer_route, "_registered", False))

    @routes.get("/aicg3d/h3easy/prompt-optimizer/settings")
    async def _prompt_optimizer_settings_get(request):
        return web.json_response({"ok": True, "settings": _public_prompt_optimizer_config(_read_prompt_optimizer_config())})

    @routes.post("/aicg3d/h3easy/prompt-optimizer/settings")
    async def _prompt_optimizer_settings_post(request):
        try:
            payload = await request.json()
        except (TypeError, ValueError):
            return web.json_response(
                {"ok": False, "error": "请求内容不是有效 JSON"},
                status=400,
            )
        if not isinstance(payload, dict):
            return web.json_response(
                {"ok": False, "error": "请求内容必须是 JSON 对象"},
                status=400,
            )
        try:
            incoming = dict(payload)
            current = _read_prompt_optimizer_config()
            if incoming.pop("keep_api_key", False) and not str(incoming.get("api_key") or "").strip():
                incoming["api_key"] = current.get("api_key", "")
            if incoming.pop("clear_api_key", False):
                incoming["api_key"] = ""
            settings = _write_prompt_optimizer_config(incoming)
            return web.json_response({"ok": True, "settings": _public_prompt_optimizer_config(settings)})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.get("/aicg3d/h3easy/prompt-optimizer/local-models")
    async def _prompt_optimizer_local_models_get(request):
        """列出 models/llm 下可用的本地视觉模型，供设置面板选择。"""
        try:
            from aicg3d_h3goohai import prompt_optimizer as goohai_optimizer

            return web.json_response({
                "ok": True,
                "models": await asyncio.to_thread(goohai_optimizer.scan_local_models),
                "missing_dependencies": goohai_optimizer.missing_local_dependencies(),
                "gguf_dependency": goohai_optimizer.gguf_dependency_status(),
            })
        except ImportError:
            return web.json_response({"ok": False, "error": "Goohai module not available"}, status=503)
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.post("/aicg3d/h3easy/prompt-optimize")
    async def _prompt_optimize(request):
        try:
            payload = await request.json()
        except (TypeError, ValueError):
            return web.json_response(
                {"ok": False, "error": "请求内容不是有效 JSON"},
                status=400,
            )
        if not isinstance(payload, dict):
            return web.json_response(
                {"ok": False, "error": "请求内容必须是 JSON 对象"},
                status=400,
            )
        try:
            prompt = str(payload.get("prompt") or "")
            settings = _read_prompt_optimizer_config()
            api_key = str(settings.get("api_key") or "")
            api_url = str(settings.get("api_url") or "")
            model = str(settings.get("model") or "")
            api_format = str(settings.get("api_format") or "openai").lower()
            mode = str(payload.get("mode") or MODE_IMAGE)
            audio_mode = str(payload.get("audio_mode") or CONTEXT_AUDIO_GENERATED)
            optimizer_mode = MODE_DIGITAL_HUMAN if mode == MODE_SEGMENTS and audio_mode == CONTEXT_AUDIO_DIGITAL_HUMAN else mode
            scene_guide = str(payload.get("scene_guide") or "none")
            seconds = min(MAX_SECONDS, max(MIN_SECONDS, float(payload.get("seconds") or 5.0)))
            if api_format not in {"openai", "responses", "gemini", "ollama"}:
                return web.json_response({"ok": False, "error": "Unsupported API format"}, status=400)
            if not prompt.strip() or not _prompt_optimizer_ready(settings):
                return web.json_response({"ok": False, "error": "Prompt optimization settings are incomplete"}, status=400)
            raw_counts = payload.get("media_counts") if isinstance(payload.get("media_counts"), dict) else {}
            resource_limit = SEGMENT_MAX_MEDIA if mode == MODE_SEGMENTS else MAX_MEDIA
            counts = {kind: max(0, min(resource_limit, int(raw_counts.get(kind, 0) or 0))) for kind in ("image", "video", "audio")}
            resources = payload.get("resources") if isinstance(payload.get("resources"), list) else []
            resources = [item for item in resources[:resource_limit] if isinstance(item, Mapping)]
            optimizer_scope = str(payload.get("optimizer_mode") or CONTEXT_PROMPT_OPTIMIZER_WHOLE)
            segment_count = max(0, int(payload.get("segment_count") or 0))
            segment_index = max(0, int(payload.get("segment_index") or 0))
            previous_prompts = payload.get("previous_prompts") if isinstance(payload.get("previous_prompts"), list) else []
            previous_prompts = [str(item) for item in previous_prompts]
            segment_seconds_raw = str(payload.get("segment_seconds") or "")
            expected_segments = _segment_expected_count(segment_seconds_raw) if mode == MODE_SEGMENTS else 0
            if (
                mode == MODE_SEGMENTS
                and optimizer_scope == CONTEXT_PROMPT_OPTIMIZER_PER_SEGMENT
                and segment_count >= 2
                and segment_index < segment_count
            ):
                try:
                    durations = parse_segment_seconds(segment_seconds_raw, segment_count)
                except ValueError:
                    durations = [float(seconds)] * segment_count
                result = await asyncio.to_thread(
                    _optimizer_context_segment_call,
                    api_url=api_url,
                    api_key=api_key,
                    model=model,
                    api_format=api_format,
                    scene_guide=scene_guide,
                    mode=optimizer_mode,
                    current_prompt=prompt,
                    previous_prompts=previous_prompts[:segment_index],
                    segment_index=segment_index,
                    segment_count=segment_count,
                    seconds=durations[segment_index],
                    resources=resources,
                    items=None,
                    read_media=bool(settings.get("read_media")),
                    unload_ollama_after_optimize=bool(settings.get("unload_ollama_after_optimize", True)),
                    settings=settings,
                )
                return web.json_response({"ok": True, "prompt": result, "segment_index": segment_index})

            read_media = bool(settings.get("read_media"))
            if mode == MODE_SEGMENTS and not _optimizer_media_read_allowed(resources):
                read_media = False
            local_engine = _prompt_optimizer_mode(settings) == "local"
            attached_resources = _optimizer_attached_resources(
                resources, read_media, prompt, resource_limit
            )
            media_parts = [] if local_engine else _optimizer_media_parts(
                attached_resources, api_format, resource_limit
            )
            attached_media_count = (
                _optimizer_media_resource_count(attached_resources, resource_limit)
                if local_engine
                else len(media_parts)
            )
            language = _normalize_optimizer_language(settings.get("language"))
            system = _optimizer_system_prompt(
                scene_guide,
                optimizer_mode,
                seconds,
                counts if attached_resources else {"image": 0, "video": 0, "audio": 0},
                attached_media_count,
                language=language,
                segment_seconds=segment_seconds_raw if expected_segments >= 2 else "",
                output_language=str(settings.get("output_language") or ""),
                user_prompt=prompt,
            )
            if expected_segments >= 2:
                system += _optimizer_segment_rules(
                    expected_segments,
                    segment_seconds_raw,
                    prompt,
                    language,
                )
            if optimizer_mode == MODE_DIGITAL_HUMAN:
                system += _optimizer_digital_human_rules()
            result = await asyncio.to_thread(
                _optimizer_request,
                settings,
                api_url=api_url,
                api_key=api_key,
                model=model,
                api_format=api_format,
                system=system,
                user_prompt=prompt,
                resources=attached_resources,
                media_parts=media_parts,
                max_output_tokens=(
                    CONTEXT_PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS
                    if mode == MODE_SEGMENTS
                    else PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS
                ),
                maximum=resource_limit,
            )
            if expected_segments >= 2:
                expected_count = max(2, int(expected_segments))

                def retry_segment_format() -> str:
                    return _optimizer_http_json(
                        api_url,
                        api_key,
                        model,
                        api_format,
                        system + _optimizer_segment_format_correction_rules(expected_count),
                        _optimizer_segment_format_correction_prompt(prompt, expected_count),
                        media_parts,
                        unload_ollama_after_optimize=bool(settings.get("unload_ollama_after_optimize", True)),
                        max_output_tokens=CONTEXT_PROMPT_OPTIMIZER_MAX_OUTPUT_TOKENS,
                    )

                result = _normalize_optimized_segments_with_retry(
                    result,
                    expected_count,
                    retry=retry_segment_format,
                )
            return web.json_response({"ok": True, "prompt": result})
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    @routes.post("/aicg3d/h3easy/sequence/cleanup-segments")
    async def _sequence_cleanup_segments(request):
        try:
            payload = await request.json()
        except (TypeError, ValueError):
            return web.json_response(
                {"ok": False, "error": "请求内容不是有效 JSON"},
                status=400,
            )
        if not isinstance(payload, dict):
            return web.json_response(
                {"ok": False, "error": "请求内容必须是 JSON 对象"},
                status=400,
            )
        try:
            token = str((payload or {}).get("token") or "").strip()
            paths = _sequence_take_cleanup_token(token)
            if paths is None:
                return web.json_response(
                    {"ok": False, "error": "清理请求已失效，或分段视频已经被处理"},
                    status=404,
                )
            deleted, failed = _sequence_delete_files(paths)
            return web.json_response({
                "ok": not failed,
                "deleted": deleted,
                "failed": failed,
            })
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    _register_prompt_optimizer_route._registered = True
    try:
        from aicg3d_h3goohai import prompt_optimizer as goohai_optimizer

        goohai_optimizer.register_prompt_optimizer_routes()
    except Exception as exc:
        print(f"[AICG3D] Optional Goohai prompt routes unavailable: {exc}")
    return True


def _register_prompt_optimizer_route_when_ready() -> None:
    if _register_prompt_optimizer_route():
        return

    def wait_for_server() -> None:
        # ComfyUI creates PromptServer shortly after custom-node imports. Retry
        # for a bounded period without delaying node import.
        for _ in range(2400):
            if _register_prompt_optimizer_route():
                return
            threading.Event().wait(0.05)

    threading.Thread(target=wait_for_server, daemon=True, name="MiniMaxH3PromptOptimizerRoute").start()


def _role_choices(role: str, categories: tuple[str, ...], fallback: str) -> list[str]:
    names = _collect_weight_names(categories)
    selected = [name for name in names if _has_role(name, role)]
    return _sort_model_names(selected) or [fallback]


def _optional_role_choices(role: str, categories: tuple[str, ...]) -> list[str]:
    names = _collect_weight_names(categories)
    selected = _sort_model_names([name for name in names if _has_role(name, role)])
    # ComfyUI validates combo values before invoking the node. The frontend
    # localizes the sentinel to either "None" or "无", so all display values
    # must also be accepted by the server-side combo definition.
    return [*selected, *NONE_MODEL_DISPLAY_VALUES]


def _all_weight_choices(categories: tuple[str, ...], fallback: str, optional: bool = False) -> list[str]:
    """List all weights in the supplied ComfyUI folders without filename roles.

    Community and hosted ComfyUI environments often rename or relocate H3
    checkpoints.  Exposing the folder contents verbatim keeps this combo
    compatible with those model pickers; the selected file is still validated
    by the native ComfyUI loader when it is loaded.
    """
    selected = _sort_model_names(_collect_weight_names(categories))
    if optional:
        return [*selected, *NONE_MODEL_DISPLAY_VALUES]
    return selected or [fallback]


def _filtered_choices(category: str, needles: tuple[str, ...], fallback: str) -> list[str]:
    names = _collect_weight_names((category,))
    selected = [name for name in names if any(needle.lower() in _normalise_model_name(name).replace(" ", "") for needle in needles)]
    return _sort_model_names(selected) or [fallback]


def _model_choices() -> list[str]:
    return _all_weight_choices(("diffusion_models", "unet", "unet_gguf"), "", optional=True)


def _ref_model_choices() -> list[str]:
    return _all_weight_choices(("diffusion_models", "unet", "unet_gguf"), "", optional=True)


def _reference_capable_names() -> list[str]:
    """机型里所有自带参考能力的 H3 权重（按稳定顺序）。"""
    names = _collect_weight_names(("diffusion_models", "unet", "unet_gguf"))
    return _sort_model_names([name for name in names if _h3_reference_capable(name)])


def _preferred_model_default(role: str) -> str:
    """两个模型槽位新建节点时的默认值。

    以前不给默认值，ComfyUI 就取候选列表的第一项 —— 也就是按字母排序最靠前的那条
    权重，常见结果是 Anima 这类 2D 图像模型。两个槽位带着一条根本不能用的权重开局，
    参考模式再静默回落到 FL2VA，用户只看到一句「REF2VA 槽位没有可用权重」。这里按
    角色挑一条真能用的：REF2VA 优先跟 FL2VA 用同一条自带参考能力的权重（社区 fused
    版本就是这样，省掉第二个几十 GB 的模型），一条都没有时明确留空，而不是静默顶替。
    """
    names = _collect_weight_names(("diffusion_models", "unet", "unet_gguf"))
    fl2va_names = _sort_model_names([name for name in names if _has_role(name, "fl2va")])
    fl2va_default = fl2va_names[0] if fl2va_names else ""
    if role == "ref2va" and fl2va_default and _h3_reference_capable(fl2va_default):
        return fl2va_default
    if role != "ref2va" and fl2va_default:
        return fl2va_default
    reference_names = _sort_model_names([name for name in names if _h3_reference_capable(name)])
    return reference_names[0] if reference_names else NONE_MODEL


# AICG3D：加载器内置 LoRA 槽位，省掉外挂 LoraLoaderModelOnly 的连线。
LORA_SLOT_COUNT = 9
# 前 4 个槽位是初版就有的，位置不能动：旧工作流的 widgets_values 是按位置存的，
# 把新槽位插在中间会把 non_h3_policy 的值挤到 lora_5 上。第 5 个起统一排在
# non_h3_policy 后面，见 MiniMaxH3EasyLoader.INPUT_TYPES。
LORA_SLOT_COUNT_LEGACY = 4


def _lora_choices() -> list[str]:
    names = _sort_model_names(list(folder_paths.get_filename_list("loras")))
    return [*names, *NONE_MODEL_DISPLAY_VALUES]


def _lora_strength_value(raw: Any, default: float = 1.0) -> float:
    """LoRA 权重缺省时与控件默认值一致（1.0）；只有显式写了 0 才按 0 处理。"""
    if raw is None:
        return default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default
    if value != value:  # NaN
        return default
    return value


def _apply_lora_stack(model: Any, stack: tuple[tuple[str, float], ...]) -> Any:
    """按顺序叠加 LoRA。权重列表为空时原样返回。

    单条 LoRA 加载失败时抛出带槽位信息的 RuntimeError：原生 LoraLoader 的报错只给一串
    张量/键名，用户没法从 9 个槽位里认出是哪一条 LoRA、也不好看懂下一步该怎么办。
    """
    if model is None or not stack:
        return model
    loader = nodes.LoraLoaderModelOnly()
    patched = model
    for position, (name, strength) in enumerate(stack, start=1):
        try:
            patched, = loader.load_lora_model_only(patched, name, strength)
        except Exception as exc:
            raise RuntimeError(
                f"[MiniMax H3 Aicg] 第 {position} 条 LoRA 加载失败：{name}（权重 {strength}）。"
                "请确认该 LoRA 与当前 MiniMax H3 底模兼容、文件完整且不是其它模型系列的 LoRA。"
                f"原始错误：{exc}"
            ) from exc
    return patched


def _apply_secondary_refiner_lora(model: Any, lora_name: Any) -> Any:
    """只给二采模型应用选中的成片精修 LoRA，一采模型保持原样。"""
    if model is None or _is_none_model(lora_name):
        return model
    return _apply_lora_stack(model, ((str(lora_name), 1.0),))


def _clip_choices() -> list[str]:
    return _all_weight_choices(
        ("text_encoders", "clip", "clip_gguf"),
        "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
    )


def _vae_choices(role: str, fallback: str) -> list[str]:
    """列出全部 VAE，并把符合角色（视频 / 音频）的那几条排在最前。

    社区和托管环境经常给 H3 权重改名或挪目录，所以这里仍然原样列出 vae 文件夹的
    全部文件，选错时由加载阶段的角色校验兜底；但列表第一项同时是新节点的默认值，
    必须让角色匹配的 H3 VAE 排在前面，否则新节点会默认选中无关 VAE（例如 FLUX 的
    ae.safetensors），直到加载时才报「这个槽位不是 H3 视频 VAE」。
    """
    names = _all_weight_choices(("vae",), fallback)
    matched = [name for name in names if _has_role(name, role)]
    if not matched:
        return names
    matched_set = set(matched)
    return [*matched, *(name for name in names if name not in matched_set)]


def _is_h3_video_vae(vae: Any) -> bool:
    """Return whether *vae* exposes the video-VAE contract used by H3.

    Native ComfyUI H3 VAEs advertise ``latent_dim == 3``.  Some accelerated
    VAE wrappers (notably TensorRT implementations) intentionally omit that
    metadata even though they provide the same ``encode``/``decode`` API.
    Keep the normal metadata check first, then use a narrow capability-based
    fallback for H3-compatible wrappers instead of importing or naming a
    particular third-party node.
    """
    if getattr(vae, "latent_dim", None) == 3:
        return True

    if not callable(getattr(vae, "encode", None)) or not callable(getattr(vae, "decode", None)):
        return False

    stage = getattr(vae, "first_stage_model", None)
    if stage is None:
        return False

    # MiniMax H3 video VAE invariants: 16x spatial compression, 4x temporal
    # compression, and the native 17-frame causal clip.  The runner fields
    # distinguish an accelerated wrapper from an unrelated generic VAE that
    # happens to expose encode/decode methods.
    try:
        h3_geometry = (
            int(getattr(stage, "vae_ratio", 0)) == 16
            and int(getattr(stage, "vae_ratio_t", 0)) == 4
            and int(getattr(stage, "clip_length", 0)) == 17
        )
    except (TypeError, ValueError):
        return False

    has_runner = any(
        hasattr(stage, name)
        for name in ("decoder_runner", "encoder_runner")
    )
    return h3_geometry and has_runner


def _validate_h3_vae_roles(video_vae: Any, audio_vae: Any, video_name: str, audio_name: str) -> None:
    """Fail early when the two explicitly named VAE slots are swapped."""
    audio_dim = getattr(audio_vae, "latent_dim", None)
    if not _is_h3_video_vae(video_vae):
        raise ValueError(
            "MiniMax H3 Loader video VAE slot must contain a video VAE "
            f"(latent_dim=3 or an H3-compatible accelerated wrapper), but {video_name!r} is not a video VAE. "
            "Pick an H3 video VAE such as 'minimax_h3_video_vae_fp16.safetensors'."
        )
    if audio_dim != 2:
        raise ValueError(
            "MiniMax H3 Loader audio VAE slot must contain an audio VAE "
            f"(latent_dim=2), but {audio_name!r} is not an audio VAE. "
            "Pick 'minimax_h3_audio_vae_fp32.safetensors'."
        )


@lru_cache(maxsize=16)
def _registered_node_class(*names: str):
    """Find an optional custom-node class without importing it unconditionally."""
    mappings = getattr(nodes, "NODE_CLASS_MAPPINGS", {})
    for name in names:
        node_class = mappings.get(name) if hasattr(mappings, "get") else None
        if node_class is not None:
            return node_class
    return None


def _load_gguf_unet(model_name: str):
    loader_class = _registered_node_class("UnetLoaderGGUF", "UNETLoaderGGUF", "UnetLoaderGGUFAdvanced")
    if loader_class is None:
        raise RuntimeError(
            "检测到 GGUF MiniMax H3 主模型，但当前 ComfyUI 未安装 GGUF 加载节点。"
            "请安装 ComfyUI-GGUF 后重启 ComfyUI。"
        )
    loader = loader_class()
    return loader.load_unet(model_name)[0]


def _load_text_encoder(text_encoder: str):
    if not _is_gguf_file(text_encoder):
        return nodes.CLIPLoader().load_clip(text_encoder, "minimax", "default")[0]

    loader_class = _registered_node_class("CLIPLoaderGGUF", "CLIPLoaderGGUFAdvanced")
    if loader_class is None:
        raise RuntimeError(
            "检测到 GGUF MiniMax H3 文本编码器，但当前 ComfyUI 未安装 GGUF 加载节点。"
            "请安装 ComfyUI-GGUF 后重启 ComfyUI。"
        )
    loader = loader_class()
    try:
        return loader.load_clip(text_encoder, "minimax")[0]
    except TypeError:
        return loader.load_clip(text_encoder, type="minimax")[0]


def _h3_slot_label(kind: str) -> str:
    """加载器槽位的中文/英文展示名，用在报错信息里。"""
    return "REF2VA" if kind == "ref2va" else "FL2VA"


def _h3_transformer_mismatch(model: Any) -> str | None:
    """判断加载出来的 MODEL 是不是 MiniMax H3 主干。

    H3 的 latent 是 5 维音视频嵌套结构，接到普通图像模型（例如 Anima）上会在
    ComfyUI 采样内部抛出很难读的 "tuple index out of range"。这里提前识别并给出
    人类可读的模型类型。只有能确定"不是 H3"时才返回描述：拿不到类型信息就返回
    None 放行，避免误伤自定义包装 / 适配器 / LoRA 路径。
    """
    inner = model
    owner = None
    for _ in range(5):
        if inner is None:
            break
        if getattr(inner, "latent_format", None) is not None:
            owner = inner
            break
        nxt = getattr(inner, "model", None)
        if nxt is None or nxt is inner:
            break
        inner = nxt
    if owner is None:
        return None
    if "MiniMaxH3" in type(owner).__name__:
        return None
    fmt = owner.latent_format
    fmt_name = fmt.__name__ if isinstance(fmt, type) else type(fmt).__name__
    if fmt_name.startswith("MiniMaxH3"):
        return None
    h3_format_types = tuple(
        candidate
        for candidate in (
            getattr(comfy.latent_formats, "MiniMaxH3Video", None),
            getattr(comfy.latent_formats, "MiniMaxH3AV", None),
        )
        if isinstance(candidate, type)
    )
    if h3_format_types:
        if isinstance(fmt, type):
            if issubclass(fmt, h3_format_types):
                return None
        elif isinstance(fmt, h3_format_types):
            return None
    return f"{type(owner).__name__}（latent_format={fmt_name}）"


def _h3_missing_model_error(kind: str, rejected: list[str]) -> ValueError:
    """两个槽位都拿不到 MiniMax H3 主干时的中文错误。"""
    slot = _h3_slot_label(kind)
    other = "FL2VA" if slot == "REF2VA" else "REF2VA"
    if rejected:
        detail = "；".join(rejected)
        head = f"加载器的 {slot} / {other} 槽位里都没有 MiniMax H3 主干模型：{detail}。"
    else:
        head = f"加载器的 {slot} / {other} 槽位都没有可用的 MiniMax H3 主干（要么是 none，要么填的不是 H3 模型）。"
    return ValueError(
        f"{head}H3 的 latent 是 5 维音视频结构，用图像模型只会在采样内部报 "
        f"\u201ctuple index out of range\u201d，所以这里直接拦下。"
        f"请在 MiniMax H3 Aicg 加载器的 {slot} 槽位选择 MiniMax H3 的 FL2VA / REF2VA 权重。"
    )


# AICG3D：进程级缓存，记住哪些权重文件已经确认不是 MiniMax H3 主干。加载器节点
# 每次改变量都会重新构造 bundle，光靠实例字段会导致每个 run 都白加载一遍。
# 键里带文件大小与修改时间，用户换了同名文件时会自动重新检查。
_NON_H3_MODEL_CACHE: dict[tuple[str, int, int], str] = {}


def _model_file_fingerprint(model_name: str) -> tuple[str, int, int]:
    """用 (文件名, 大小, 修改时间) 当缓存键，文件被替换后自动失效。"""
    name = str(model_name or "")
    path = ""
    try:
        path = folder_paths.get_full_path("diffusion_models", name) or ""
    except Exception:
        path = ""
    if not path:
        return (name, -1, -1)
    try:
        stat = os.stat(path)
    except OSError:
        return (name, -1, -1)
    return (name, stat.st_size, stat.st_mtime_ns)


def _cached_non_h3_detail(model_name: str) -> str | None:
    return _NON_H3_MODEL_CACHE.get(_model_file_fingerprint(model_name))


def _remember_non_h3_model(model_name: str, detail: str) -> None:
    _NON_H3_MODEL_CACHE[_model_file_fingerprint(model_name)] = detail


def _h3_model_kind_error(kind: str, mismatch: str, model_name: str = "") -> ValueError:
    """槽位选错主干时抛出的中文错误：直接告诉用户该换成什么。"""
    slot = _h3_slot_label(kind)
    if model_name:
        subject = f"{slot} 槽位选的不是 MiniMax H3 模型：{model_name} 实际是"
    else:
        subject = f"{slot} 槽位接到的主干不是 MiniMax H3 模型：实际是"
    return ValueError(
        f"{subject} {mismatch}。H3 的 latent 是 5 维音视频结构，"
        f"用图像模型只会在采样内部报 \u201ctuple index out of range\u201d，很难定位。"
        f"请把 {slot} 换成 MiniMax H3 的权重，或者设为 none（只用另一条 H3 权重）。"
    )


class _LazyH3Model:
    """Resolve an H3 bundle's MODEL only when a downstream node uses it."""

    def __init__(self, bundle: "MiniMaxH3Bundle", kind: str = "ref2va"):
        object.__setattr__(self, "_bundle", bundle)
        object.__setattr__(self, "_kind", "ref2va" if kind == "ref2va" else "fl2va")
        object.__setattr__(self, "_resolved", None)

    def _resolve(self):
        resolved = object.__getattribute__(self, "_resolved")
        if resolved is None:
            bundle = object.__getattribute__(self, "_bundle")
            kind = object.__getattribute__(self, "_kind")
            resolved = bundle.model_for(kind)
            object.__setattr__(self, "_resolved", resolved)
        return resolved

    def __getattr__(self, name):
        return getattr(self._resolve(), name)

    def __setattr__(self, name, value):
        if name in {"_bundle", "_kind", "_resolved"}:
            object.__setattr__(self, name, value)
            return
        setattr(self._resolve(), name, value)

    def __repr__(self):
        return f"<LazyH3Model kind={object.__getattribute__(self, '_kind')}>"


@dataclass
class MiniMaxH3Bundle:
    fl2va_model_name: str
    ref2va_model_name: str
    clip_name: str
    video_vae_name: str
    audio_vae_name: str
    clip: Any
    video_vae: Any
    audio_vae: Any
    fl2va_model_obj: Any = None
    ref2va_model_obj: Any = None
    # AICG3D：((lora 文件名, 权重), ...)，在基础模型加载后统一叠加。
    loras: tuple[tuple[str, float], ...] = ()
    # AICG3D：槽位里选到非 H3 权重时的处理策略（自动回落 / 按所选加载）。
    non_h3_policy: str = NON_H3_POLICY_FALLBACK
    # AICG3D：加速设置（注意力后端 + 运动缓存）。加载器内置或独立“加速设置”节点写入。
    accel: Any = None
    # AICG3D：语义桥（Semantic Bridge）配置，加载器写入，文本编码时应用。
    bridge: Any = None

    def __post_init__(self) -> None:
        self._model = None
        self._model_kind = ""
        self._model_name = ""
        self._lora_stack: tuple[tuple[str, float], ...] = ()
        self._patched_models: dict[int, tuple[tuple, Any]] = {}
        self._lock = threading.RLock()

    def _lora_signature(self) -> tuple[tuple[str, float], ...]:
        # 权重为 0 的槽位等同停用：不加载文件，省掉一次几十 MB～几百 MB 的读取与补丁。
        return tuple(
            (str(name), round(float(strength), 4))
            for name, strength in self.loras or ()
            if name and not _is_none_model(name) and abs(round(float(strength), 4)) > 0
        )

    def _with_loras(self, model: Any) -> Any:
        """给已经加载好的 transformer 叠加当前 LoRA 组合。

        外部传入的 MODEL（Model Adapter 路径）会被复用，所以按对象缓存一次
        结果，避免同一次运行里把同一条 LoRA 重复打上去。
        """
        stack = self._lora_stack
        if model is None or not stack:
            return model
        key = id(model)
        cached = self._patched_models.get(key)
        if cached is not None and cached[0] == stack and cached[1] is not None:
            return cached[1]
        patched = _apply_lora_stack(model, stack)
        self._patched_models = {key: (stack, patched)}
        return patched

    def _finish(self, model: Any) -> Any:
        """LoRA 之后统一叠加加速补丁（注意力后端 / 运动缓存）。"""
        model = self._with_loras(model)
        return accel_lib.apply_acceleration(model, getattr(self, "accel", None))

    def _candidate_models(self, kind: str) -> list[tuple[str, str]]:
        """按优先级返回可以尝试的 (槽位, 权重名)：首选槽位，然后另一个槽位。

        FL2VA / REF2VA 是两个独立下拉框：可能只装了其中一个，也可能像 Anima
        那样选错。这里把另一个槽位也列成候选，并跳过已经确认不是 H3 主干的
        文件，保证只要还有一条 H3 权重就能正常出片。
        """
        requested_kind = "ref2va" if kind == "ref2va" else "fl2va"
        ordered = (requested_kind, "fl2va" if requested_kind == "ref2va" else "ref2va")
        candidates: list[tuple[str, str]] = []
        for candidate_kind in ordered:
            raw = self.ref2va_model_name if candidate_kind == "ref2va" else self.fl2va_model_name
            name = str(raw or "").strip()
            if not name or _is_none_model(name):
                continue
            # 严格模式不吃缓存：用户就是想让这条权重去加载，好看到明确的报错。
            if self.non_h3_policy != NON_H3_POLICY_STRICT and _cached_non_h3_detail(name) is not None:
                continue
            if any(existing == name for _, existing in candidates):
                continue
            candidates.append((candidate_kind, name))
        return candidates

    def _model_object_for(self, kind: str):
        """Return an already-loaded transformer, falling back to the other role."""
        requested_kind = "ref2va" if kind == "ref2va" else "fl2va"
        preferred = self.ref2va_model_obj if requested_kind == "ref2va" else self.fl2va_model_obj
        if preferred is not None:
            return preferred
        fallback = self.fl2va_model_obj if requested_kind == "ref2va" else self.ref2va_model_obj
        return fallback

    def _report_slot_fallback(self, kind: str, candidate_kind: str, candidate_name: str) -> None:
        """另一个槽位的权重顶上来时，说清楚是正常替代还是该去换一条参考权重。"""
        requested = str((self.ref2va_model_name if kind == "ref2va" else self.fl2va_model_name) or "").strip()
        if not requested or _is_none_model(requested):
            reason = f"{_h3_slot_label(kind)} 槽位留空"
        else:
            detail = _cached_non_h3_detail(requested)
            reason = (
                f"{_h3_slot_label(kind)} 槽位选的 {requested} 不是 MiniMax H3 主干（{detail}）"
                if detail
                else f"{_h3_slot_label(kind)} 槽位选的 {requested} 当前用不了"
            )
        head = (
            f"[MiniMax H3 Aicg] {reason}，改用 "
            f"{_h3_slot_label(candidate_kind)} 槽位的 {candidate_name}。"
        )
        if kind != "ref2va":
            print(head + "首尾帧模式不受影响。")
            return
        if _h3_reference_capable(candidate_name):
            print(head + _reference_capability_note(candidate_name, candidate_kind))
            return
        options = _reference_capable_names()
        hint = f" 本机可选：{'、'.join(options[:3])}。" if options else ""
        print(head + "它只覆盖首尾帧，多参考效果会打折；要真·多参考，请在 REF2VA 槽位选一条 H3 参考权重。" + hint)

    def model_for(self, kind: str):
        kind = "ref2va" if kind == "ref2va" else "fl2va"
        with self._lock:
            self._lora_stack = self._lora_signature()
            supplied_model = self._model_object_for(kind)
            if supplied_model is not None:
                mismatch = _h3_transformer_mismatch(supplied_model)
                if mismatch is not None:
                    raise _h3_model_kind_error(kind, mismatch)
                return self._finish(supplied_model)
            candidates = self._candidate_models(kind)
            # 只按权重文件名判断是否复用：只有一个 H3 模型时，FL2VA 与
            # REF2VA 会回落到同一个文件，这里必须复用而不是重新加载。
            # 复用只在"当前加载的正好是本模式首选的那条权重"时成立：否则
            # REF2VA 模式刚加载的权重会被 FL2VA 模式顺手复用，模型就串了。
            if self._model is not None:
                if candidates and self._model_name == candidates[0][1]:
                    return self._finish(self._model)
                self._model = None
                self._model_kind = ""
                self._model_name = ""
                comfy.model_management.soft_empty_cache()

            rejected: list[str] = []
            for candidate_kind, candidate_name in candidates:
                if _is_gguf_file(candidate_name):
                    loaded_model = _load_gguf_unet(candidate_name)
                else:
                    loaded_model, = nodes.UNETLoader().load_unet(candidate_name, "default")
                # AICG3D：槽位里塞了 Anima 这类 2D 图像模型时，采样内部只会抛
                # tuple index out of range。这里记住它，并自动回落到另一个槽位，
                # 而不是把用户卡在报错上。
                mismatch = _h3_transformer_mismatch(loaded_model)
                if mismatch is not None:
                    if self.non_h3_policy == NON_H3_POLICY_STRICT:
                        raise _h3_model_kind_error(kind, mismatch, candidate_name)
                    _remember_non_h3_model(candidate_name, mismatch)
                    rejected.append(f"{candidate_name} 是 {mismatch}")
                    loaded_model = None
                    comfy.model_management.soft_empty_cache()
                    print(
                        f"[MiniMax H3 Aicg] 已忽略 {_h3_slot_label(candidate_kind)} 槽位的 "
                        f"{candidate_name}：它不是 MiniMax H3 主干（{mismatch}）。"
                    )
                    continue
                self._model = loaded_model
                self._model_kind = kind
                self._model_name = candidate_name
                if candidate_kind != kind:
                    self._report_slot_fallback(kind, candidate_kind, candidate_name)
                return self._finish(self._model)

            raise _h3_missing_model_error(kind, rejected)


@dataclass(frozen=True)
class _MiniMaxH3KeyframeSource:
    resolved_frame_index: int
    image: torch.Tensor


@dataclass(frozen=True)
class MiniMaxH3Context:
    conditioning: Any
    latent: Any
    video_vae: Any
    audio_vae: Any
    fps: float
    aspect_ratio: str
    # AICG3D：主节点输出收敛成单条 MINIMAX_H3_CONTEXT 之后，采样需要的 model
    # 随 context 一起传递，画布上不再需要额外拉一条 MODEL 线。
    model: Any = None
    keyframe_sources: tuple[_MiniMaxH3KeyframeSource, ...] = ()
    segment_plan: Any = None
    source_audio: Mapping[str, Any] | None = None
    # Digital Human long-form audio plan. Existing single-clip contexts leave
    # this unset; only the Digital Human mode populates it.
    digital_human_plan: Mapping[str, Any] | None = None
    # A selected candidate VIDEO can travel with the dedicated selected-video
    # context node. Existing Aicg/Context Segments contexts leave this unset,
    # so the field remains backwards-compatible with older workflows.
    selected_video: Any = None


def _resolve_h3_model(h3_context: Any, model: Any = None) -> Any:
    """采样用的 model：显式连线优先，否则回落到 context 自带的 model。"""
    if model is not None:
        return model
    if isinstance(h3_context, MiniMaxH3Context) and h3_context.model is not None:
        return h3_context.model
    raise ValueError(
        "Connect the H3 Context output of a MiniMax H3 Aicg node, or wire its model "
        "output (through MiniMax H3 Aicg Output) into the model input."
    )


@dataclass(frozen=True)
class MiniMaxH3SegmentSample:
    """One delivered segment kept on CPU between sampling and post-processing."""

    video_latent: torch.Tensor
    audio_latent: torch.Tensor
    head_frames: int
    delivery_frames: int
    # Optional exact source/output frame count. H3 latent segments are rounded
    # up to the native 17k+5 grid, while imported candidate-video intervals can
    # be shorter; this lets the decoder preserve the requested timeline.
    output_frames: int | None = None
    # Step nodes preserve the effective local prompt/media so the collector
    # can rebuild the final plan, including an optional external prompt override.
    prompt: str | None = None
    media: tuple[Any, ...] | None = None
    # 「视频段落」用：本段可用的全部素材（没有被提示词里的标签裁剪过）。
    # 段落链的下一段靠它继承素材库，所以这里必须留全集，否则第 1 段只 @ 了一张图，
    # 后面几段能用的素材会被一起裁掉。
    source_media: tuple[Any, ...] | None = None
    # Stable role IDs locked by this segment. The next segment inherits them
    # when its own prompt does not explicitly name a new @role, preventing the
    # same on-screen character from silently drifting to a different voice.
    active_voice_ids: tuple[str, ...] = ()
    # Motion Context keeps a phase-aligned slice of the sampled latent tail so
    # the next segment can continue it without a lossy VAE round trip.
    motion_context_tail_latent: torch.Tensor | None = None
    # 本段界面上的名义秒数：只用于整链结束时报「名义 X s → 交付 Y s」。
    seconds: float = 0.0


@dataclass(frozen=True)
class MiniMaxH3SegmentSampleSetup:
    """Shared inputs used by every per-segment first-pass step."""

    context: MiniMaxH3Context
    model: Any
    sampler: Any
    sigmas: Any
    sampling_plan: MiniMaxH3SamplingPlan | None = None


@dataclass(frozen=True)
class MiniMaxH3SegmentStep:
    """One cacheable context segment and the shared plan that produced it."""

    plan: Mapping[str, Any]
    sample: MiniMaxH3SegmentSample
    index: int
    setup: MiniMaxH3SegmentSampleSetup
    previous: "MiniMaxH3SegmentStep | None" = None


@dataclass(frozen=True)
class MiniMaxH3SegmentResult:
    """Demand-driven intermediate output of the context sampler."""

    plan: Mapping[str, Any]
    samples: tuple[MiniMaxH3SegmentSample, ...]


@dataclass(frozen=True)
class _MediaInput:
    input_index: int
    media_type: str
    value: Any


@dataclass(frozen=True)
class MiniMaxH3MediaBundle:
    """Native multi-input transport used by API-friendly workflows."""

    items: tuple[_MediaInput, ...]


@dataclass(frozen=True)
class MiniMaxH3CharacterVoiceRole:
    """One stable character voice identity inside a voice cast."""

    role_id: str
    name: str
    mode: str
    description: str
    language: str
    age: str
    gender: str
    pitch: str
    pace: str
    picture_index: int = 0
    reference_filename: str = ""
    reference_item: _MediaInput | None = None
    reference_start: float = 0.0
    reference_duration: float = 0.0
    rights_confirmed: bool = False


@dataclass(frozen=True)
class MiniMaxH3CharacterVoiceCast:
    """Six stable role voices consumed by the sequence segment nodes."""

    roles: tuple[MiniMaxH3CharacterVoiceRole, ...]


MEDIA_LOADER_GROUPS = (
    # The loader is an unrestricted media library. Downstream nodes apply the
    # relevant single-shot or context-sequence budget when they consume it.
    ("image", None),
    ("audio", None),
    ("video", None),
)
def _media_loader_entry_trim(raw: Mapping[str, Any]) -> dict[str, float]:
    trim: dict[str, float] = {}
    for key in ("start", "end", "duration"):
        try:
            number = float(raw.get(key))
        except (TypeError, ValueError):
            continue
        if math.isfinite(number) and number >= 0:
            trim[key] = number
    if trim.get("end", 0.0) <= trim.get("start", 0.0):
        trim.pop("end", None)
    return trim


def _media_loader_trim_bounds(
    entry: Mapping[str, Any] | None,
    duration: float | None = None,
) -> tuple[float, float | None]:
    data = entry if isinstance(entry, Mapping) else {}
    try:
        start = max(0.0, float(data.get("start") or 0.0))
    except (TypeError, ValueError):
        start = 0.0
    try:
        end = float(data.get("end")) if data.get("end") is not None else None
    except (TypeError, ValueError):
        end = None
    if end is not None and (not math.isfinite(end) or end <= start):
        end = None
    if duration is not None:
        start = min(start, duration)
        end = min(end, duration) if end is not None else duration
    return start, end


def _media_loader_normalize_state(value: Any) -> dict[str, list[dict[str, Any]]]:
    """Parse the canvas-managed media list without accepting arbitrary paths."""
    result = {kind: [] for kind, _maximum in MEDIA_LOADER_GROUPS}
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (TypeError, ValueError):
            value = {}
    if not isinstance(value, Mapping):
        return result
    for kind, maximum in MEDIA_LOADER_GROUPS:
        entries = value.get(f"{kind}s")
        if not isinstance(entries, list):
            continue
        seen = set()
        for raw in entries:
            filename = str(raw.get("filename") if isinstance(raw, Mapping) else raw or "").strip()
            # Input-relative POSIX paths keep workflow JSON portable and make
            # ComfyUI's normal input-directory safeguards applicable here too.
            filename = filename.replace("\\", "/").lstrip("/")
            if not filename or "\x00" in filename or os.path.isabs(filename):
                continue
            parts = [part for part in filename.split("/") if part and part != "."]
            if not parts or any(part == ".." for part in parts):
                continue
            normalized = "/".join(parts)
            if normalized in seen:
                continue
            seen.add(normalized)
            entry = {"filename": normalized}
            if isinstance(raw, Mapping):
                entry.update(_media_loader_entry_trim(raw))
            result[kind].append(entry)
            if maximum is not None and len(result[kind]) >= maximum:
                break
    return result


def _media_loader_state_json(value: Any) -> str:
    return json.dumps(_media_loader_normalize_state(value), ensure_ascii=True, separators=(",", ":"))


def _media_loader_input_path(filename: str) -> str:
    # folder_paths performs the final containment check against ComfyUI/input.
    path = folder_paths.get_annotated_filepath(filename, folder_paths.get_input_directory())
    if not os.path.isfile(path):
        raise ValueError(f"Media Loader cannot find input file: {filename}")
    return path


def _media_loader_load_image(filename: str) -> torch.Tensor:
    """把静态图片读成与 LoadImage 同构的 IMAGE 张量（1, H, W, 3, float32, 0-1）。

    刻意不再调用 ``nodes.LoadImage``：ComfyUI 0.46 起它把静态图片也送进 PyAV 视频解码
    路径（VideoFromFile.get_components → frame_store/host_frames）。aimdo 主机缓冲启用时，
    ``frames`` 与 ``alphas`` 两个 store 可能一个拿到 HostFrames、一个回退 FrameChunks，
    于是 uint8 帧被按 float32 写进 host buffer，报
    "cannot reshape array of size ... into shape (H,W,3)"；另外每张图片返回的张量还会
    钉住一整块 host buffer。段落链跑到十几段后，第二次 host buffer 预留就失败，整条链必断。
    静态图片用 PIL 直接读，既绕开该路径，也不再占主机缓冲。
    """
    path = _media_loader_input_path(filename)
    try:
        import numpy as np
        from PIL import Image, ImageOps

        with Image.open(path) as image:
            image.seek(0)
            image = ImageOps.exif_transpose(image)
            if image.mode.startswith("I"):
                raw = np.asarray(image)
                if raw.dtype == np.uint16:
                    array = raw.astype(np.float32) / 65535.0
                else:
                    array = np.clip(raw, 0, 65535).astype(np.float32) / 65535.0
                if array.ndim == 2:
                    array = np.repeat(array[..., None], 3, axis=-1)
            else:
                if image.mode in ("P", "PA"):
                    image = image.convert("RGBA" if "transparency" in image.info else "RGB")
                array = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
    except (OSError, ValueError) as exc:
        raise ValueError(
            f"Media Loader could not read image file {os.path.basename(path)!r}: {exc}"
        ) from exc
    if array.ndim != 3 or array.shape[-1] < 3 or array.shape[0] < 1 or array.shape[1] < 1:
        raise ValueError(f"Media Loader found no usable pixels in {os.path.basename(path)!r}")
    return torch.from_numpy(np.ascontiguousarray(array[..., :3]))[None, ...]


def _media_loader_load_audio(path: str, entry: Mapping[str, Any] | None = None) -> dict[str, Any]:
    try:
        # Match ComfyUI's native LoadAudio node. Its PyAV decoder supports the
        # same files without requiring the optional TorchCodec package that
        # newer torchaudio releases use for torchaudio.load().
        waveform, sample_rate = nodes_audio.load(path)
    except Exception as exc:
        raise ValueError(f"Media Loader could not read audio file {os.path.basename(path)!r}: {exc}") from exc
    if not isinstance(waveform, torch.Tensor) or waveform.ndim != 2 or waveform.shape[-1] < 1:
        raise ValueError(f"Media Loader found no usable audio samples in {os.path.basename(path)!r}")
    duration = waveform.shape[-1] / max(1, int(sample_rate))
    start, end = _media_loader_trim_bounds(entry, duration)
    if start > 0 or (end is not None and end < duration):
        start_sample = min(waveform.shape[-1], int(round(start * sample_rate)))
        end_sample = waveform.shape[-1] if end is None else min(
            waveform.shape[-1], int(round(end * sample_rate))
        )
        if end_sample <= start_sample:
            raise ValueError(f"Media Loader audio trim is empty in {os.path.basename(path)!r}")
        waveform = waveform[..., start_sample:end_sample]
    return {
        "waveform": waveform.unsqueeze(0).to(device="cpu", dtype=torch.float32).contiguous(),
        "sample_rate": int(sample_rate),
    }


def _media_loader_load_video(path: str, entry: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Decode a selected video into a Comfy-cacheable media payload."""
    try:
        components = InputImpl.VideoFromFile(path).get_components()
    except Exception as exc:
        raise ValueError(
            f"Media Loader could not read video file {os.path.basename(path)!r}: {exc}"
        ) from exc

    frames = components.images
    if not isinstance(frames, torch.Tensor) or frames.ndim != 4 or frames.shape[0] < 1:
        raise ValueError(
            f"Media Loader found no usable video frames in {os.path.basename(path)!r}"
        )
    frames = frames.detach().to(device="cpu").contiguous()
    fps = float(components.frame_rate or 24.0)
    duration = frames.shape[0] / max(1.0, fps)
    start, end = _media_loader_trim_bounds(entry, duration)
    if start > 0 or (end is not None and end < duration):
        start_frame = min(frames.shape[0], max(0, int(round(start * fps))))
        end_frame = frames.shape[0] if end is None else min(
            frames.shape[0], max(start_frame + 1, int(round(end * fps)))
        )
        frames = frames[start_frame:end_frame].contiguous()
        if frames.shape[0] < 1:
            raise ValueError(f"Media Loader video trim is empty in {os.path.basename(path)!r}")

    audio = components.audio
    cached_audio = None
    waveform = audio.get("waveform") if isinstance(audio, Mapping) else None
    if isinstance(waveform, torch.Tensor):
        sample_rate = max(1, int(_audio_sample_rate(audio)))
        if waveform.ndim >= 2 and waveform.shape[-1] > 0:
            audio_duration = waveform.shape[-1] / sample_rate
            audio_start, audio_end = _media_loader_trim_bounds(entry, audio_duration)
            if audio_start > 0 or (audio_end is not None and audio_end < audio_duration):
                start_sample = min(waveform.shape[-1], int(round(audio_start * sample_rate)))
                end_sample = waveform.shape[-1] if audio_end is None else min(
                    waveform.shape[-1], int(round(audio_end * sample_rate))
                )
                waveform = waveform[..., start_sample:end_sample]
        cached_audio = {
            "waveform": waveform.detach().to(device="cpu").contiguous(),
            "sample_rate": sample_rate,
        }

    return {
        "images": frames,
        "audio": cached_audio,
        "fps": fps,
    }


class MiniMaxH3EasyMediaLoader:
    """Canvas-first ordered media manager for MiniMax H3 reference inputs."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "load"
    RETURN_TYPES = (MEDIA_BUNDLE_TYPE,)
    RETURN_NAMES = ("media_bundle",)
    DESCRIPTION = "Load ordered image, audio, and video references from ComfyUI input. Video components are decoded once and reused through ComfyUI's node cache."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "media_state": ("STRING", {"default": "", "multiline": False}),
            },
        }

    @classmethod
    def IS_CHANGED(cls, media_state="", **_kwargs):
        state = _media_loader_normalize_state(media_state)
        signature = []
        for kind, _maximum in MEDIA_LOADER_GROUPS:
            for entry in state[kind]:
                filename = entry["filename"]
                trim = tuple(
                    sorted((key, entry.get(key)) for key in ("start", "end", "duration") if key in entry)
                )
                try:
                    stat = os.stat(_media_loader_input_path(filename))
                    signature.append((kind, filename, stat.st_mtime_ns, stat.st_size, trim))
                except (OSError, ValueError):
                    signature.append((kind, filename, None, None, trim))
        return repr(signature)

    @classmethod
    def VALIDATE_INPUTS(cls, media_state="", **_kwargs):
        state = _media_loader_normalize_state(media_state)
        for kind, _maximum in MEDIA_LOADER_GROUPS:
            for entry in state[kind]:
                try:
                    _media_loader_input_path(entry["filename"])
                except ValueError as exc:
                    return str(exc)
        return True

    def load(self, media_state=""):
        state = _media_loader_normalize_state(media_state)
        items: list[_MediaInput] = []
        input_index = 0
        for media_type, _maximum in MEDIA_LOADER_GROUPS:
            for entry in state[media_type]:
                filename = entry["filename"]
                path = _media_loader_input_path(filename)
                if media_type == "image":
                    value = _media_loader_load_image(filename)
                elif media_type == "audio":
                    value = _media_loader_load_audio(path, entry)
                else:
                    value = _media_loader_load_video(path, entry)
                input_index += 1
                items.append(_MediaInput(input_index, media_type, value))
        return (MiniMaxH3MediaBundle(tuple(items)),)


_VOICE_CAST_DEFAULTS = (
    {
        "id": "girl",
        "name": "女孩",
        "description": "稚嫩清亮的少女童声，音色柔和细腻，吐字清楚，情绪自然，保留轻微呼吸和童声尾音。",
        "language": "Chinese",
        "age": "child",
        "gender": "female",
        "pitch": "high",
        "pace": "natural",
    },
    {
        "id": "boy",
        "name": "男孩",
        "description": "稚嫩清脆的少年童声，音色明亮有精神，语调自然，情绪变化真实，不做成年人低音。",
        "language": "Chinese",
        "age": "child",
        "gender": "male",
        "pitch": "medium_high",
        "pace": "natural",
    },
    {
        "id": "heroine",
        "name": "女主角",
        "description": "年轻成年女性声音，清澈温柔，音色细腻稳定，古风台词自然端庄，情绪表达克制而清楚。",
        "language": "Chinese",
        "age": "young_adult",
        "gender": "female",
        "pitch": "medium",
        "pace": "natural",
    },
    {
        "id": "hero",
        "name": "男主角",
        "description": "年轻成年男性声音，低稳温厚，咬字清晰有力量，情绪推进自然，不夸张吼叫。",
        "language": "Chinese",
        "age": "young_adult",
        "gender": "male",
        "pitch": "low",
        "pace": "natural",
    },
    {
        "id": "old_woman",
        "name": "老太太",
        "description": "年长女性声音，略带岁月沙哑和轻微气声，语速偏慢，咬字仍然清楚，情绪自然不夸张。",
        "language": "Chinese",
        "age": "elder",
        "gender": "female",
        "pitch": "low",
        "pace": "slow",
    },
    {
        "id": "old_man",
        "name": "老爷子",
        "description": "年长男性声音，低沉宽厚，带轻微沙哑和岁月感，语速偏慢，威严但自然。",
        "language": "Chinese",
        "age": "elder",
        "gender": "male",
        "pitch": "low",
        "pace": "slow",
    },
)


def _voice_cast_bool(value: Any) -> bool:
    return value is True or str(value).strip().lower() in {"1", "true", "yes", "on"}


def _voice_cast_normalize_state(value: Any) -> dict[str, Any]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (TypeError, ValueError):
            value = {}
    raw_roles = value.get("roles") if isinstance(value, Mapping) else None
    by_id = {
        str(item.get("id") or ""): item
        for item in raw_roles or []
        if isinstance(item, Mapping)
    }
    roles = []
    for default in _VOICE_CAST_DEFAULTS:
        raw = by_id.get(default["id"], {})
        reference_entry_input = {
            "filename": str(raw.get("reference") or ""),
            "start": raw.get("reference_start") or 0,
        }
        try:
            requested_duration = float(raw.get("reference_duration") or 0)
        except (TypeError, ValueError):
            requested_duration = 0.0
        if math.isfinite(requested_duration) and requested_duration > 0:
            reference_entry_input["duration"] = requested_duration
        reference = _media_loader_normalize_state({
            "audios": [reference_entry_input]
        })["audio"]
        reference_entry = reference[0] if reference else {}
        reference_start = float(reference_entry.get("start") or 0.0)
        reference_duration = float(reference_entry.get("duration") or 0.0)
        if reference_duration <= 0 and reference_entry.get("end") is not None:
            reference_duration = max(0.0, float(reference_entry.get("end") or 0.0) - reference_start)
        try:
            picture_index = int(raw.get("picture_index") or 0)
        except (TypeError, ValueError, OverflowError):
            picture_index = 0
        picture_index = max(0, min(9, picture_index))
        mode = str(raw.get("mode") or "described").strip().lower()
        if mode not in {"described", "reference"}:
            mode = "described"
        roles.append({
            "id": default["id"],
            "name": str(raw.get("name") or default["name"]).strip() or default["name"],
            "mode": mode,
            "description": str(raw.get("description") or default["description"]).strip() or default["description"],
            "language": str(raw.get("language") or default["language"]).strip() or default["language"],
            "age": str(raw.get("age") or default["age"]).strip() or default["age"],
            "gender": str(raw.get("gender") or default["gender"]).strip() or default["gender"],
            "pitch": str(raw.get("pitch") or default["pitch"]).strip() or default["pitch"],
            "pace": str(raw.get("pace") or default["pace"]).strip() or default["pace"],
            "picture_index": picture_index,
            "reference": str(reference_entry.get("filename") or ""),
            "reference_start": reference_start,
            "reference_duration": reference_duration,
            "rights_confirmed": _voice_cast_bool(raw.get("rights_confirmed")),
        })
    return {"version": 1, "roles": roles}


class MiniMaxH3EasyCharacterVoiceLibrary:
    """Six stable character voices for the infinite sequence workflow."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "load"
    RETURN_TYPES = (CHARACTER_VOICE_CAST_TYPE, "STRING")
    RETURN_NAMES = ("voice_cast", "report_json")
    DESCRIPTION = (
        "六个角色的固定音色库。描述音色可生成试听参考；需要严格固定同一音色时请转为克隆音色，也支持直接使用 5～15 秒音频克隆。"
        "提示词中的 @角色1～@角色6 或 (S1)～(S6) 会锁定对应座位；"
        "后续提示词不需要重复 @，只有明确点名新角色时才会切换音色。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "voice_state": ("STRING", {"default": "", "multiline": False}),
                "enabled": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": "关闭后保留角色和音色配置，但本次运行完全跳过音色库；工作流按无音色库节点时的方式正常执行。",
                    },
                ),
            },
        }

    @classmethod
    def VALIDATE_INPUTS(cls, voice_state="", enabled=True, **_kwargs):
        if not _voice_cast_bool(enabled):
            return True
        for role in _voice_cast_normalize_state(voice_state)["roles"]:
            if role["mode"] != "reference":
                continue
            if not role["reference"]:
                return f"角色「{role['name']}」选择了克隆音色，但没有参考音频"
            if not role["rights_confirmed"]:
                return f"角色「{role['name']}」使用克隆音色前必须确认拥有声音使用权"
            try:
                _media_loader_input_path(role["reference"])
            except ValueError as exc:
                return str(exc)
        return True

    @classmethod
    def IS_CHANGED(cls, voice_state="", enabled=True, **_kwargs):
        if not _voice_cast_bool(enabled):
            return "disabled"
        state = _voice_cast_normalize_state(voice_state)
        signature = []
        for role in state["roles"]:
            stat_key = None
            if role["reference"]:
                try:
                    stat = os.stat(_media_loader_input_path(role["reference"]))
                    stat_key = (stat.st_mtime_ns, stat.st_size)
                except (OSError, ValueError):
                    stat_key = None
            signature.append((role, stat_key))
        return repr(signature)

    def load(self, voice_state="", enabled=True):
        if not _voice_cast_bool(enabled):
            report = {
                "enabled": False,
                "roles": 0,
                "reference_voices": 0,
                "described_voices": 0,
                "role_details": [],
            }
            return (
                MiniMaxH3CharacterVoiceCast(tuple()),
                json.dumps(report, ensure_ascii=False, separators=(",", ":")),
            )
        state = _voice_cast_normalize_state(voice_state)
        roles = []
        report_roles = []
        for role in state["roles"]:
            reference_item = None
            if role["mode"] == "reference":
                if not role["reference"] or not role["rights_confirmed"]:
                    raise ValueError(f"角色「{role['name']}」的克隆音色配置不完整")
                entry = {
                    "filename": role["reference"],
                    "start": role["reference_start"],
                }
                if role["reference_duration"] > 0:
                    entry["end"] = role["reference_start"] + role["reference_duration"]
                bundle = MiniMaxH3EasyMediaLoader().load(
                    json.dumps({"audios": [entry]}, ensure_ascii=True)
                )[0]
                reference_item = bundle.items[0] if bundle.items else None
                if reference_item is None:
                    raise ValueError(f"角色「{role['name']}」的参考音频无法读取")
                waveform = reference_item.value.get("waveform") if isinstance(reference_item.value, Mapping) else None
                sample_rate = float(reference_item.value.get("sample_rate") or 0) if isinstance(reference_item.value, Mapping) else 0.0
                duration = float(waveform.shape[-1]) / sample_rate if waveform is not None and sample_rate > 0 else 0.0
                if duration < 1.0:
                    raise ValueError(f"角色「{role['name']}」的参考音频至少需要 1 秒")
                if duration > 15.05:
                    raise ValueError(f"角色「{role['name']}」的参考音频超过 15 秒，请设置截取时长")
            roles.append(MiniMaxH3CharacterVoiceRole(
                role_id=role["id"],
                name=role["name"],
                mode=role["mode"],
                description=role["description"],
                language=role["language"],
                age=role["age"],
                gender=role["gender"],
                pitch=role["pitch"],
                pace=role["pace"],
                picture_index=role["picture_index"],
                reference_filename=role["reference"],
                reference_item=reference_item,
                reference_start=role["reference_start"],
                reference_duration=role["reference_duration"],
                rights_confirmed=role["rights_confirmed"],
            ))
            report_roles.append({
                "id": role["id"],
                "name": role["name"],
                "mode": role["mode"],
                "picture_index": role["picture_index"],
                "reference": role["reference"],
            })
        cast = MiniMaxH3CharacterVoiceCast(tuple(roles))
        report = {
            "enabled": True,
            "roles": len(roles),
            "reference_voices": sum(1 for role in roles if role.mode == "reference"),
            "described_voices": sum(1 for role in roles if role.mode == "described"),
            "role_details": report_roles,
        }
        return (cast, json.dumps(report, ensure_ascii=False, separators=(",", ":")))


class MiniMaxH3EasyMediaBridge:
    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "pack"
    RETURN_TYPES = (MEDIA_BUNDLE_TYPE,)
    RETURN_NAMES = ("media_bundle",)
    DESCRIPTION = "Collect explicit image, video and audio inputs for API-friendly MiniMax H3 workflows."

    @classmethod
    def INPUT_TYPES(cls):
        optional = {}
        for index in range(1, MAX_IMAGES + 1):
            optional[f"image_{index}"] = ("*",)
        for index in range(1, MAX_VIDEOS + 1):
            optional[f"video_{index}"] = ("*",)
        for index in range(1, MAX_AUDIOS + 1):
            optional[f"audio_{index}"] = ("*",)
        return {
            "required": {
                "image_count": ("INT", {"default": 1, "min": 0, "max": MAX_IMAGES, "step": 1}),
                "video_count": ("INT", {"default": 0, "min": 0, "max": MAX_VIDEOS, "step": 1}),
                "audio_count": ("INT", {"default": 0, "min": 0, "max": MAX_AUDIOS, "step": 1}),
            },
            "optional": optional,
        }

    def pack(self, image_count: int, video_count: int, audio_count: int, **kwargs):
        items: list[_MediaInput] = []
        input_index = 0
        groups = (
            ("image", image_count, MAX_IMAGES),
            ("video", video_count, MAX_VIDEOS),
            ("audio", audio_count, MAX_AUDIOS),
        )
        for media_type, raw_count, maximum in groups:
            try:
                count = max(0, min(maximum, int(raw_count)))
            except (TypeError, ValueError):
                count = 0
            for index in range(1, count + 1):
                value = kwargs.get(f"{media_type}_{index}")
                if value is None:
                    continue
                input_index += 1
                items.append(_MediaInput(input_index, media_type, value))
        return (MiniMaxH3MediaBundle(tuple(items)),)


class MiniMaxH3EasyMediaSplitter:
    """Expose individual standard media values from one Media Bundle."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "split"
    # Outputs are rebuilt in the frontend according to the three count
    # widgets.  `*` keeps the transport connectable to any standard ComfyUI
    # media input while the runtime tuple contains only the active outputs.
    RETURN_TYPES = ("*",) * (
        MEDIA_SPLITTER_MAX_IMAGES + MEDIA_SPLITTER_MAX_VIDEOS + MEDIA_SPLITTER_MAX_AUDIOS
    )
    RETURN_NAMES = (
        *(f"image_{index}" for index in range(1, MEDIA_SPLITTER_MAX_IMAGES + 1)),
        *(f"video_{index}" for index in range(1, MEDIA_SPLITTER_MAX_VIDEOS + 1)),
        *(f"audio_{index}" for index in range(1, MEDIA_SPLITTER_MAX_AUDIOS + 1)),
    )
    DESCRIPTION = (
        "Split one Media Bundle into standard IMAGE, VIDEO, and AUDIO outputs. "
        "Set the counts to expose the resources you want to use downstream; "
        "choose whether missing requested outputs should keep the original blocked-branch behavior or return None."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "media_bundle": (MEDIA_BUNDLE_TYPE,),
                "image_count": (
                    "INT",
                    {"default": 1, "min": 0, "max": MEDIA_SPLITTER_MAX_IMAGES, "step": 1},
                ),
                "video_count": (
                    "INT",
                    {"default": 0, "min": 0, "max": MEDIA_SPLITTER_MAX_VIDEOS, "step": 1},
                ),
                "audio_count": (
                    "INT",
                    {"default": 0, "min": 0, "max": MEDIA_SPLITTER_MAX_AUDIOS, "step": 1},
                ),
                "empty_output_mode": (
                    list(MEDIA_SPLITTER_EMPTY_OUTPUT_MODES),
                    {"default": MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL},
                ),
            }
        }

    @staticmethod
    def _standard_video(value: Any) -> Any:
        """Return a ComfyUI VIDEO payload without decoding a file a second time."""
        if hasattr(value, "get_components"):
            return value
        if isinstance(value, Mapping):
            frames = value.get("images")
            if frames is None:
                frames = value.get("frames")
            if isinstance(frames, torch.Tensor) and frames.ndim == 4 and frames.shape[0] > 0:
                audio = value.get("audio")
                fps = value.get("fps") or value.get("frame_rate") or 24.0
                waveform = audio.get("waveform") if isinstance(audio, Mapping) else None
                audio_payload = None
                if isinstance(waveform, torch.Tensor):
                    audio_payload = {
                        "waveform": waveform,
                        "sample_rate": _audio_sample_rate(audio),
                    }
                try:
                    components = Types.VideoComponents(
                        images=frames,
                        frame_rate=Fraction(str(float(fps))),
                        audio=audio_payload,
                    )
                    return InputImpl.VideoFromComponents(components)
                except Exception as exc:
                    raise ValueError(f"Could not package media bundle video as VIDEO: {exc}") from exc
        raise ValueError("Media bundle contains an unsupported video payload")

    @staticmethod
    def _standard_audio(value: Any) -> Mapping[str, Any]:
        if not isinstance(value, Mapping):
            raise ValueError("Media bundle contains an unsupported audio payload")
        waveform = value.get("waveform")
        if not isinstance(waveform, torch.Tensor) or waveform.ndim != 3:
            raise ValueError("Media bundle audio must contain a [B, C, T] waveform")
        return {
            "waveform": waveform,
            "sample_rate": _audio_sample_rate(value),
        }

    @staticmethod
    def _empty_output_mode(value: Any) -> str:
        """Normalize the UI value while accepting localized display labels."""
        raw = str(value or MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL).strip().casefold()
        # The translated frontend label can arrive with either ASCII or
        # full-width parentheses, and some ComfyUI builds preserve a space
        # before the parentheses.  Normalize those harmless presentation
        # differences before matching the canonical choices.
        compact = (
            raw.replace(" ", "")
            .replace("（", "(")
            .replace("）", ")")
        )
        if "允许空输出" in compact and "none" in compact:
            return MEDIA_SPLITTER_EMPTY_OUTPUT_ALLOW_NONE
        if compact in {
            "默认(跳过缺失输出)",
            "跳过缺失输出",
            "原有模式(空端口不报错)",
            "原有模式(阻断空端口分支)",
            "原有模式(空端口阻断)",
        }:
            return MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL
        if compact == "original(missingoutputsdo noterror)":
            return MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL
        if compact == "original(blockmissing-outputbranches)":
            return MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL
        # ``strict`` and the former Media Count Check labels were briefly
        # exposed in a development build.  Treat them as the original mode so
        # existing local test workflows remain runnable after that option is
        # removed from the UI.
        if compact in {
            "媒体数量校验",
            "mediacountcheck",
            "严格模式(媒体不足时报错)",
            "strict(errorifmediaismissing)",
        }:
            return MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL
        if raw in {
            MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL,
            "original",
            "original mode",
            "默认（跳过缺失输出）",
            "default (skip missing outputs)",
            "跳过缺失输出",
            "skip missing outputs",
            "原有模式",
            "原有模式（空端口不报错）",
            "原有模式（阻断空端口分支）",
            "原有模式（空端口阻断）",
            "strict",
            "error",
            "strict mode",
            "strict (error if media is missing)",
            "媒体数量校验",
            "media count check",
            "严格模式",
            "严格模式（媒体不足时报错）",
        }:
            return MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL
        if raw in {
            MEDIA_SPLITTER_EMPTY_OUTPUT_ALLOW_NONE,
            "none",
            "allow empty outputs",
            "allow empty outputs (none)",
            "allow empty output (none)",
            "允许空输出",
            "允许空输出（none）",
            "允许空输出(None)",
        }:
            return MEDIA_SPLITTER_EMPTY_OUTPUT_ALLOW_NONE
        raise ValueError(
            "Media Splitter empty_output_mode must be 'block_missing' or 'allow_none'"
        )

    @classmethod
    def VALIDATE_INPUTS(cls, empty_output_mode=MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL):
        """Accept the localized combo label sent by the frontend.

        The web UI replaces combo values with translated display labels.  A
        custom validator lets ComfyUI validate the canonical value after that
        localization instead of rejecting the translated label first.
        """
        try:
            cls._empty_output_mode(empty_output_mode)
        except ValueError as exc:
            return str(exc)
        return True

    def split(
        self,
        media_bundle,
        image_count=1,
        video_count=0,
        audio_count=0,
        empty_output_mode=MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL,
    ):
        if not isinstance(media_bundle, MiniMaxH3MediaBundle):
            raise ValueError("Connect a Media Bundle from Media Loader or Media Bridge")
        empty_mode = self._empty_output_mode(empty_output_mode)
        counts = {
            "image": max(0, min(MEDIA_SPLITTER_MAX_IMAGES, int(image_count))),
            "video": max(0, min(MEDIA_SPLITTER_MAX_VIDEOS, int(video_count))),
            "audio": max(0, min(MEDIA_SPLITTER_MAX_AUDIOS, int(audio_count))),
        }
        by_type = {kind: [] for kind in counts}
        for item in media_bundle.items:
            if item.media_type in by_type:
                by_type[item.media_type].append(item.value)

        outputs: list[Any] = []
        for kind, maximum, count in (
            ("image", MEDIA_SPLITTER_MAX_IMAGES, counts["image"]),
            ("video", MEDIA_SPLITTER_MAX_VIDEOS, counts["video"]),
            ("audio", MEDIA_SPLITTER_MAX_AUDIOS, counts["audio"]),
        ):
            values = by_type[kind]
            for index in range(count):
                value = values[index] if index < len(values) else None
                if value is None:
                    if empty_mode == MEDIA_SPLITTER_EMPTY_OUTPUT_ORIGINAL:
                        # Preserve the original behavior: ComfyUI blocks only
                        # the branch connected to this missing output without
                        # raising a Media Splitter validation error.
                        outputs.append(ExecutionBlocker(None))
                    else:
                        # ``None`` is intentionally opt-in: some aggregating
                        # nodes treat it as an absent optional input, while
                        # many ordinary media nodes cannot consume it safely.
                        outputs.append(None)
                    continue
                if kind == "video":
                    value = self._standard_video(value)
                elif kind == "audio":
                    value = self._standard_audio(value)
                outputs.append(value)
        return tuple(outputs)


class MiniMaxH3EasyLoader:
    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "load"
    RETURN_TYPES = ("MINIMAX_H3_BUNDLE", "MODEL")
    RETURN_NAMES = ("h3_bundle", "model")
    DESCRIPTION = "Load either or both MiniMax H3 transformers, plus the text encoder and both AV VAEs."

    @classmethod
    def INPUT_TYPES(cls):
        # AICG3D：ref2va_model 保留在列表末尾之外的位置以兼容旧工作流的 widget 顺序。
        # LoRA 槽位分两段追加（见下面的常量说明），保证旧工作流的位置映射不变。
        video_vae_choices = _vae_choices("video_vae", DEFAULT_VIDEO_VAE)
        audio_vae_choices = _vae_choices("audio_vae", DEFAULT_AUDIO_VAE)
        required = {
            "fl2va_model": (
                _model_choices(),
                {
                    "default": _preferred_model_default("fl2va"),
                    "tooltip": "首尾帧主干（FL2VA）。列表里是本机所有权重，选错会在采样前给出提示。",
                },
            ),
            "ref2va_model": (
                _ref_model_choices(),
                {
                    "default": _preferred_model_default("ref2va"),
                    "tooltip": (
                        "多参考主干（REF2VA）：参考生视频 / 数字人模式走这条权重。"
                        "fused / hybrid / refdelta 这类自带参考能力的融合模型，放在 FL2VA 槽位也够用，"
                        "这条留空即可；想用官方独立的 REF2VA 权重（注意它不是 turbo 版，步数要给够），才在这里选它。"
                    ),
                },
            ),
            "text_encoder": (_clip_choices(),),
            "video_vae": (
                video_vae_choices,
                {
                    "default": video_vae_choices[0],
                    "tooltip": (
                        "视频 VAE（latent_dim=3），要选 H3 专用的 minimax_h3_video_vae_*；"
                        "选成 ae.safetensors 这类普通图像 VAE 会在加载时直接报错。"
                    ),
                },
            ),
            "audio_vae": (
                audio_vae_choices,
                {
                    "default": audio_vae_choices[0],
                    "tooltip": (
                        "音频 VAE（latent_dim=2），对应 minimax_h3_audio_vae_fp32.safetensors；"
                        "两个 VAE 槽位不能填同一条非 H3 VAE。"
                    ),
                },
            ),
        }
        loras = _lora_choices()
        for index in range(1, LORA_SLOT_COUNT_LEGACY + 1):
            required[f"lora_{index}"] = (
                loras,
                {"default": NONE_MODEL, "tooltip": f"第 {index} 个 LoRA，选“无”表示不使用。"},
            )
            required[f"lora_{index}_strength"] = (
                "FLOAT",
                {"default": 1.0, "min": -30.0, "max": 30.0, "step": 0.05, "tooltip": f"第 {index} 个 LoRA 权重（-30 ~ +30）。"},
            )
        required["non_h3_policy"] = (
            list(NON_H3_POLICY_CHOICES),
            {
                "default": NON_H3_POLICY_FALLBACK,
                "tooltip": (
                    "槽位里选到非 MiniMax H3 权重（例如 Anima 这类图像模型）时："
                    "自动回落 = 忽略它并改用另一条 H3 权重照常出片；"
                    "按所选加载 = 严格用你选的那条，发现不是 H3 直接报错。"
                ),
            },
        )
        # 后补的槽位统一排在 non_h3_policy 后面，旧工作流的 widget 位置不受影响。
        for index in range(LORA_SLOT_COUNT_LEGACY + 1, LORA_SLOT_COUNT + 1):
            required[f"lora_{index}"] = (
                loras,
                {"default": NONE_MODEL, "tooltip": f"第 {index} 个 LoRA，选“无”表示不使用。"},
            )
            required[f"lora_{index}_strength"] = (
                "FLOAT",
                {"default": 1.0, "min": -30.0, "max": 30.0, "step": 0.05, "tooltip": f"第 {index} 个 LoRA 权重（-30 ~ +30）。"},
            )
        # AICG3D：加载器现在只留「注意力加速」一个加速控件，前面 24 格 widget
        # 的位置完全不变；运动缓存（MotionCache）的开关与细项已从加载器移除，
        # 需要调这些参数就用独立的「MiniMax H3 Aicg 加速设置」节点。
        required.update(accel_lib.accel_widget_input_types(motion_cache=False))
        # 语义桥控件统一追加在最后：旧工作流的 widget 位置不变，缺省值 = 不使用。
        required.update(bridge_lib.widget_input_types())
        return {"required": required}

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        keys = ["fl2va_model", "ref2va_model", "text_encoder", "video_vae", "audio_vae", "non_h3_policy"]
        for index in range(1, LORA_SLOT_COUNT + 1):
            keys.extend((f"lora_{index}", f"lora_{index}_strength"))
        keys.append(accel_lib.ACCEL_WIDGET_NAMES[0])
        keys.extend(bridge_lib.BRIDGE_WIDGET_NAMES)
        return "|".join(str(kwargs.get(key, "")) for key in keys)

    def load(self, fl2va_model, ref2va_model, text_encoder, video_vae, audio_vae, **kwargs):
        if _is_none_model(fl2va_model) and _is_none_model(ref2va_model):
            raise ValueError("Select at least one MiniMax H3 transformer: FL2VA or REF2VA.")
        clip = _load_text_encoder(text_encoder)
        video_vae_obj, = nodes.VAELoader().load_vae(video_vae)
        audio_vae_obj, = nodes.VAELoader().load_vae(audio_vae)
        _validate_h3_vae_roles(video_vae_obj, audio_vae_obj, video_vae, audio_vae)
        loras = tuple(
            (
                str(kwargs.get(f"lora_{index}") or NONE_MODEL),
                _lora_strength_value(kwargs.get(f"lora_{index}_strength")),
            )
            for index in range(1, LORA_SLOT_COUNT + 1)
        )
        accel_config = accel_lib.accel_config_from_mapping(kwargs)
        accel_lib.log_accel_config(accel_config, "加载器")
        bridge_config = bridge_lib.parse_config(kwargs)
        bridge_lib.validate(bridge_config)
        if bridge_config is not None:
            print(f"[MiniMax H3 Aicg] 语义桥：{bridge_config.describe()} · 范围={bridge_config.scope}")
        bundle = MiniMaxH3Bundle(
            fl2va_model_name=fl2va_model,
            ref2va_model_name=ref2va_model,
            clip_name=text_encoder,
            video_vae_name=video_vae,
            audio_vae_name=audio_vae,
            clip=clip,
            video_vae=video_vae_obj,
            audio_vae=audio_vae_obj,
            loras=loras,
            non_h3_policy=str(kwargs.get("non_h3_policy") or NON_H3_POLICY_FALLBACK),
            accel=accel_config,
            bridge=bridge_config,
        )
        print(
            "[MiniMax H3 Aicg] 模型槽位："
            f"FL2VA={fl2va_model or NONE_MODEL}；"
            f"REF2VA={ref2va_model or NONE_MODEL}。"
            "多参考任务优先使用 REF2VA；REF2VA 留空时才回退 FL2VA。"
        )
        return bundle, _LazyH3Model(bundle, "ref2va")


class MiniMaxH3EasyModelAdapter:
    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "assemble"
    RETURN_TYPES = ("MINIMAX_H3_BUNDLE",)
    RETURN_NAMES = ("h3_bundle",)
    DESCRIPTION = "Assemble standard ComfyUI MODEL, CLIP and VAE outputs into a MiniMax H3 bundle."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "text_encoder": ("CLIP",),
                "video_vae": ("VAE",),
                "audio_vae": ("VAE",),
            },
            "optional": {
                "fl2va_model": ("MODEL",),
                "ref2va_model": ("MODEL",),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    @staticmethod
    def assemble(text_encoder, video_vae, audio_vae, fl2va_model=None, ref2va_model=None):
        if fl2va_model is None and ref2va_model is None:
            raise ValueError("Connect at least one transformer MODEL: FL2VA or REF2VA.")
        _validate_h3_vae_roles(video_vae, audio_vae, "connected video VAE", "connected audio VAE")
        return (MiniMaxH3Bundle(
            fl2va_model_name=NONE_MODEL,
            ref2va_model_name=NONE_MODEL,
            clip_name="connected",
            video_vae_name="connected",
            audio_vae_name="connected",
            clip=text_encoder,
            video_vae=video_vae,
            audio_vae=audio_vae,
            fl2va_model_obj=fl2va_model,
            ref2va_model_obj=ref2va_model,
        ),)


def _infer_media_type(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, torch.Tensor):
        return "image"
    if isinstance(value, Mapping) and "waveform" in value:
        return "audio"
    if hasattr(value, "get_components"):
        return "video"
    return "video"


def _audio_sample_rate(audio: Mapping) -> int:
    return int(audio.get("sample_rate") or audio.get("samplerate") or audio.get("sampler_rate") or 32000)


def _audio_duration_seconds(audio: Mapping | None) -> float:
    waveform = audio.get("waveform") if isinstance(audio, Mapping) else None
    if not isinstance(waveform, torch.Tensor) or waveform.ndim != 3 or waveform.shape[-1] <= 0:
        return 0.0
    return float(waveform.shape[-1]) / max(1, _audio_sample_rate(audio))


@dataclass(frozen=True)
class _ReferenceVideoCacheEntry:
    """One file-backed VIDEO decoded into reusable CPU components."""

    frames: torch.Tensor
    audio: Mapping | None
    fps: float
    byte_size: int


_REFERENCE_VIDEO_CACHE_LOCK = threading.RLock()
_REFERENCE_VIDEO_CACHE: OrderedDict[tuple[str, int, int, float, float], _ReferenceVideoCacheEntry] = OrderedDict()
_REFERENCE_VIDEO_CACHE_BYTES = 0
_REFERENCE_VIDEO_CACHE_SCOPE: tuple[tuple[str, int, int, float, float], ...] | None = None


def _tensor_bytes(value: Any) -> int:
    if not isinstance(value, torch.Tensor):
        return 0
    return int(value.numel()) * int(value.element_size())


def _reference_video_cache_bytes(frames: torch.Tensor, audio: Mapping | None) -> int:
    waveform = audio.get("waveform") if isinstance(audio, Mapping) else None
    return _tensor_bytes(frames) + _tensor_bytes(waveform)


def _reference_video_cache_budget_bytes() -> int:
    """Reserve most free RAM for ComfyUI and keep this cache deliberately small."""
    try:
        # Include retained entries when calculating the cap so a cache insert
        # is not evicted immediately merely because it consumed RAM.
        available = int(psutil.virtual_memory().available) + _REFERENCE_VIDEO_CACHE_BYTES
    except Exception:
        return 0
    if available <= REFERENCE_VIDEO_CACHE_RESERVE_BYTES:
        return 0
    return min(
        REFERENCE_VIDEO_CACHE_HARD_LIMIT_BYTES,
        int((available - REFERENCE_VIDEO_CACHE_RESERVE_BYTES) * REFERENCE_VIDEO_CACHE_AVAILABLE_FRACTION),
    )


def _reference_video_cache_key(value: Any) -> tuple[str, int, int, float, float] | None:
    """Identify stable local-file video inputs without hashing media bytes."""
    if not hasattr(value, "get_stream_source"):
        return None
    try:
        source = value.get_stream_source()
        if not isinstance(source, (str, os.PathLike)):
            return None
        path = os.path.normcase(os.path.realpath(os.fspath(source)))
        stat = os.stat(path)
        start_time, duration = (0.0, 0.0)
        if hasattr(value, "get_active_trim_window"):
            start_time, duration = value.get_active_trim_window()
        return (
            path,
            int(stat.st_mtime_ns),
            int(stat.st_size),
            round(float(start_time), 6),
            round(float(duration), 6),
        )
    except (OSError, TypeError, ValueError):
        return None


def _cache_entry_on_cpu(frames: torch.Tensor, audio: Mapping | None, fps: float) -> _ReferenceVideoCacheEntry:
    cached_frames = frames.detach().to(device="cpu").contiguous() if frames.device.type != "cpu" else frames
    cached_audio: Mapping | None = audio
    waveform = audio.get("waveform") if isinstance(audio, Mapping) else None
    if isinstance(waveform, torch.Tensor) and waveform.device.type != "cpu":
        cached_audio = dict(audio)
        cached_audio["waveform"] = waveform.detach().to(device="cpu").contiguous()
    return _ReferenceVideoCacheEntry(
        frames=cached_frames,
        audio=cached_audio,
        fps=fps,
        byte_size=_reference_video_cache_bytes(cached_frames, cached_audio),
    )


def _remove_reference_video_cache_entry(key: tuple[str, int, int, float, float]) -> None:
    global _REFERENCE_VIDEO_CACHE_BYTES
    entry = _REFERENCE_VIDEO_CACHE.pop(key, None)
    if entry is not None:
        _REFERENCE_VIDEO_CACHE_BYTES = max(0, _REFERENCE_VIDEO_CACHE_BYTES - entry.byte_size)


def _prune_reference_video_cache(budget: int) -> None:
    while _REFERENCE_VIDEO_CACHE and (
        len(_REFERENCE_VIDEO_CACHE) > REFERENCE_VIDEO_CACHE_MAX_ENTRIES
        or _REFERENCE_VIDEO_CACHE_BYTES > budget
    ):
        _remove_reference_video_cache_entry(next(iter(_REFERENCE_VIDEO_CACHE)))


def _get_reference_video_cache_entry(
    key: tuple[str, int, int, float, float],
) -> tuple[_ReferenceVideoCacheEntry | None, int, bool]:
    """Return a cache hit plus its current budget and file invalidation state."""
    with _REFERENCE_VIDEO_CACHE_LOCK:
        budget = _reference_video_cache_budget_bytes()
        _prune_reference_video_cache(budget)
        invalidated = False
        for cached_key in tuple(_REFERENCE_VIDEO_CACHE):
            if cached_key[0] == key[0] and cached_key[1:3] != key[1:3]:
                _remove_reference_video_cache_entry(cached_key)
                invalidated = True
        entry = _REFERENCE_VIDEO_CACHE.pop(key, None)
        if entry is not None:
            _REFERENCE_VIDEO_CACHE[key] = entry
        return entry, budget, invalidated


def _store_reference_video_cache_entry(
    key: tuple[str, int, int, float, float], entry: _ReferenceVideoCacheEntry
) -> bool:
    global _REFERENCE_VIDEO_CACHE_BYTES
    with _REFERENCE_VIDEO_CACHE_LOCK:
        budget = _reference_video_cache_budget_bytes()
        _prune_reference_video_cache(budget)
        if not entry.byte_size or entry.byte_size > budget:
            return False
        _remove_reference_video_cache_entry(key)
        while _REFERENCE_VIDEO_CACHE and (
            len(_REFERENCE_VIDEO_CACHE) >= REFERENCE_VIDEO_CACHE_MAX_ENTRIES
            or _REFERENCE_VIDEO_CACHE_BYTES + entry.byte_size > budget
        ):
            _remove_reference_video_cache_entry(next(iter(_REFERENCE_VIDEO_CACHE)))
        _REFERENCE_VIDEO_CACHE[key] = entry
        _REFERENCE_VIDEO_CACHE_BYTES += entry.byte_size
        return True


def _reference_video_cache_label(key: tuple[str, int, int, float, float]) -> str:
    return os.path.basename(key[0]) or key[0]


def _sync_reference_video_cache_scope(items: list[_MediaInput]) -> None:
    """Keep only videos used by the current Aicg run."""
    global _REFERENCE_VIDEO_CACHE_SCOPE
    if not REFERENCE_VIDEO_CACHE_ENABLED:
        with _REFERENCE_VIDEO_CACHE_LOCK:
            for key in tuple(_REFERENCE_VIDEO_CACHE):
                _remove_reference_video_cache_entry(key)
            _REFERENCE_VIDEO_CACHE_SCOPE = None
        return
    current = tuple(sorted(
        key
        for item in items
        if item.media_type == "video"
        for key in (_reference_video_cache_key(item.value),)
        if key is not None
    ))
    with _REFERENCE_VIDEO_CACHE_LOCK:
        if current == _REFERENCE_VIDEO_CACHE_SCOPE:
            return
        removed = 0
        for key in tuple(_REFERENCE_VIDEO_CACHE):
            if key not in current:
                _remove_reference_video_cache_entry(key)
                removed += 1
        previous = _REFERENCE_VIDEO_CACHE_SCOPE
        _REFERENCE_VIDEO_CACHE_SCOPE = current
    if removed:
        if not current:
            print(f"[MiniMax H3 Aicg] Reference video decode cache cleared: {removed} old video(s)")
        else:
            print(f"[MiniMax H3 Aicg] Reference video decode cache switched: cleared {removed} old video(s)")
    elif previous is not None and previous != current:
        print("[MiniMax H3 Aicg] Reference video decode cache scope changed")


def _is_video_payload(value: Any) -> bool:
    """这个值能不能当 VIDEO 素材用。

    三种形态都算：ComfyUI 的 VIDEO 对象（有 ``get_components``）、AICG3D
    资源库里的视频包（``{"images": tensor, "fps": ...}``）、以及直接给的
    ``[frames, h, w, c]`` 帧张量。
    """
    if value is None:
        return False
    if hasattr(value, "get_components"):
        return True
    if isinstance(value, Mapping):
        frames = value.get("images")
        if frames is None:
            frames = value.get("frames")
        return isinstance(frames, torch.Tensor) and frames.ndim == 4
    return isinstance(value, torch.Tensor) and value.ndim == 4


def _video_parts(value: Any) -> tuple[torch.Tensor, dict | None, float]:
    if hasattr(value, "get_components"):
        key = _reference_video_cache_key(value) if REFERENCE_VIDEO_CACHE_ENABLED else None
        if key is not None:
            cached, budget, invalidated = _get_reference_video_cache_entry(key)
            label = _reference_video_cache_label(key)
            if cached is not None:
                print(f"[MiniMax H3 Aicg] Reference video decode cache hit: {label}")
                return cached.frames, cached.audio, cached.fps
            if invalidated:
                print(f"[MiniMax H3 Aicg] Reference video decode cache invalidated: {label}")
            print(f"[MiniMax H3 Aicg] Reference video decode cache miss: {label}")
        components = value.get_components()
        frames = components.images
        audio = components.audio
        fps = float(components.frame_rate or 24.0)
        if key is not None and isinstance(frames, torch.Tensor):
            entry = _cache_entry_on_cpu(frames, audio, fps)
            if _store_reference_video_cache_entry(key, entry):
                print(f"[MiniMax H3 Aicg] Reference video decode cache stored: {label}")
            else:
                print(
                    "[MiniMax H3 Aicg] Reference video decode cache skipped-too-large: "
                    f"{label} ({entry.byte_size / (1024 ** 2):.0f} MiB; budget {budget / (1024 ** 2):.0f} MiB)"
                )
        return frames, audio, fps
    if isinstance(value, Mapping):
        frames = value.get("images")
        if frames is None:
            frames = value.get("frames")
        if isinstance(frames, torch.Tensor):
            return frames, value.get("audio"), float(value.get("fps") or value.get("frame_rate") or 24.0)
    if isinstance(value, torch.Tensor) and value.ndim == 4:
        return value, None, 24.0
    raise ValueError("Unsupported reference video payload")


def _resample_video_frames(frames: torch.Tensor, source_fps: float) -> torch.Tensor:
    if not source_fps or abs(source_fps - h3.FPS) < 0.01:
        return frames
    count = max(1, round(frames.shape[0] * h3.FPS / source_fps))
    indexes = torch.linspace(0, frames.shape[0] - 1, count, device=frames.device).round().long()
    return frames[indexes]


def _normalize_video_frames(frames: torch.Tensor) -> torch.Tensor:
    """Normalize VIDEO RGB frames to CPU float RGB in [0, 1]."""
    if not isinstance(frames, torch.Tensor) or frames.ndim != 4:
        raise ValueError("Video must provide frames with shape [frames, height, width, channels]")
    if frames.shape[0] < 1 or frames.shape[1] < 1 or frames.shape[2] < 1 or frames.shape[-1] < 3:
        raise ValueError("Video contains no usable RGB frames")
    frames = frames[..., :3].detach().to(device="cpu", dtype=torch.float32).contiguous()
    try:
        if float(frames.max()) > 1.5:
            frames = frames / 255.0
    except Exception:
        pass
    return frames.clamp(0.0, 1.0)


def _fit_video_frame_count(frames: torch.Tensor, frame_count: int) -> torch.Tensor:
    """Pad a short clip with its edge frame, or crop it to a target count."""
    wanted = max(1, int(frame_count))
    current = int(frames.shape[0])
    if current == wanted:
        return frames
    if current >= wanted:
        return frames[:wanted].contiguous()
    if current <= 0:
        raise ValueError("Video contains no frames")
    return torch.cat((frames, frames[-1:].repeat(wanted - current, 1, 1, 1)), dim=0).contiguous()


def _selected_video_delivery_frames(output_frames: int) -> int:
    """Round a source interval up to MiniMax H3's 17k+5 temporal grid."""
    count = max(5, int(output_frames))
    while count % 17 != 5:
        count += 1
    return count


# 源视频参考（一体化人物替换）用的固定输入下标与正则。
# 下标故意取一个素材库永远不会用到的值，避免和 <Picture N> 的 @ 引用编号冲突。
SOURCE_VIDEO_REFERENCE_INDEX = 900
# 换人模式下原片参考的缩放比：越小越不会抄原片人脸，构图/动作也会越松。
SOURCE_VIDEO_REFERENCE_SCALE = 0.34
SEGMENT_VIDEO_TAG_PATTERN = re.compile(r"<Video\s+[0-9]{1,2}\s*>", re.IGNORECASE)


def _coerce_bool(value: Any, default: bool = False) -> bool:
    """容错读取布尔控件：旧工作流里的空值/字符串不该让整条流程报错。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        text = value.strip().lower()
        if text in {"1", "true", "yes", "on"}:
            return True
        if text in {"0", "false", "no", "off"}:
            return False
    return bool(default)


def _coerce_float(value: Any, default: float) -> float:
    """容错读取数值控件，非有限值一律回落到默认值。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return float(default)
    return number if math.isfinite(number) else float(default)


def _coerce_int(value: Any, default: int) -> int:
    """容错读取整数控件（字符串、浮点、空值都能安全落地）。"""
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        return int(default)
    return number if number else int(default)


def _selected_video_segment_boundaries(
    total_frames: int,
    segment_mode: str,
    cuts: Any,
) -> list[tuple[int, int]]:
    """Resolve selected-video cut points on the normalized 24 FPS timeline."""
    total = max(5, int(total_frames))
    mode = str(segment_mode or SELECTED_VIDEO_SEGMENT_WHOLE).strip().lower()
    if mode not in SELECTED_VIDEO_SEGMENT_MODES:
        raise ValueError(f"Unsupported selected-video segment mode: {segment_mode}")
    if mode == SELECTED_VIDEO_SEGMENT_WHOLE:
        return [(0, total)]
    raw = str(cuts or "").replace("，", ",")
    entries = [item.strip() for item in raw.split(",") if item.strip()]
    if not entries:
        return [(0, total)]
    resolved: list[int] = []
    for index, entry in enumerate(entries, start=1):
        try:
            if mode == SELECTED_VIDEO_SEGMENT_TIME_CUTS:
                value = float(entry)
                if not math.isfinite(value):
                    raise ValueError
                frame = round(value * float(h3.FPS))
            else:
                frame = int(entry)
        except (TypeError, ValueError):
            unit = "seconds" if mode == SELECTED_VIDEO_SEGMENT_TIME_CUTS else "24 FPS frame number"
            raise ValueError(f"Selected-video cut {index} must be a valid {unit}: {entry!r}") from None
        if frame <= 0 or frame >= total:
            raise ValueError(f"Selected-video cut {index} must be between 1 and {total - 1}; got {frame}")
        if resolved and frame <= resolved[-1]:
            raise ValueError("Selected-video cuts must be strictly increasing")
        resolved.append(frame)
    boundaries = []
    start = 0
    for end in (*resolved, total):
        if end - start < 5:
            raise ValueError("Each selected-video segment must contain at least 5 frames")
        boundaries.append((start, end))
        start = end
    return boundaries


def _motion_context_selected_video_boundaries(
    boundaries: list[tuple[int, int]],
    total_frames: int,
) -> list[tuple[int, int]]:
    """Snap selected-video interior cuts to the Motion Context latent grid.

    A first clip ending at ``17k+5`` frames has a native H3 latent whose tail
    can be sliced directly.  Every later visible body then spans ``17k``
    frames; after its ``17m+5`` context head is added, the complete sample is
    again ``17n+5``.  Aligning cumulative cuts, rather than rounding every
    body independently, preserves that relationship across the whole chain.

    The source beginning and ending are never moved.  An interior cut can
    move by at most eight frames (half of the 17-frame grid); closer cuts that
    cannot be represented without a larger change are rejected rather than
    silently changing which prompt owns a substantial part of the video.
    """
    cuts = [int(end) for _start, end in boundaries[:-1]]
    if not cuts:
        return boundaries

    total = max(5, int(total_frames))
    candidates = list(range(5, max(5, total - 4), 17))
    candidates = [value for value in candidates if value <= total - 5]
    if len(candidates) < len(cuts):
        raise ValueError(
            "Selected-video cuts are too close for Motion Context: each interior "
            "boundary must fit the native 17-frame latent grid"
        )

    # Dynamic programming finds the globally closest strictly increasing set
    # of legal cuts.  This avoids two nearby desired cuts independently
    # snapping onto the same boundary.
    count = len(cuts)
    inf = float("inf")
    costs = [[inf] * len(candidates) for _ in range(count)]
    parents = [[-1] * len(candidates) for _ in range(count)]
    for candidate_index, candidate in enumerate(candidates):
        costs[0][candidate_index] = abs(candidate - cuts[0])
    for cut_index in range(1, count):
        best_cost = inf
        best_parent = -1
        for candidate_index, candidate in enumerate(candidates):
            previous_index = candidate_index - 1
            if previous_index >= 0 and costs[cut_index - 1][previous_index] < best_cost:
                best_cost = costs[cut_index - 1][previous_index]
                best_parent = previous_index
            if best_parent >= 0:
                costs[cut_index][candidate_index] = best_cost + abs(candidate - cuts[cut_index])
                parents[cut_index][candidate_index] = best_parent

    final_index = min(range(len(candidates)), key=lambda index: costs[-1][index])
    if not math.isfinite(costs[-1][final_index]):
        raise ValueError("Selected-video cuts cannot be aligned to the Motion Context latent grid")
    aligned = [0] * count
    for cut_index in range(count - 1, -1, -1):
        aligned[cut_index] = candidates[final_index]
        final_index = parents[cut_index][final_index]

    shifts = [abs(actual - requested) for actual, requested in zip(aligned, cuts)]
    if any(shift > 8 for shift in shifts):
        raise ValueError(
            "Selected-video cuts are too close for Motion Context alignment; "
            "increase the distance between adjacent cuts"
        )

    result = []
    start = 0
    for end in (*aligned, total):
        result.append((start, int(end)))
        start = int(end)
    return result


def _selected_video_prompt_parts(prompt: str, segment_count: int) -> list[str]:
    """Match a selected-video prompt to its cut count without forcing optimization.

    Whole-video mode has one source segment, so its prompt is always treated as
    one complete block.  In particular, standalone ``---`` lines are ordinary
    prompt text there; divider validation only applies after the candidate video
    has been explicitly split into multiple segments.
    """
    count = max(1, int(segment_count))
    if count == 1:
        return [str(prompt or "").strip()]
    parts = split_prompt_segments(str(prompt or ""))
    if not parts:
        parts = [""]
    if len(parts) == 1 and count > 1:
        return parts * count
    if len(parts) != count:
        raise ValueError(
            f"Selected-video prompt has {len(parts)} blocks, but the video has {count} segments; "
            "use --- between prompt blocks or enable prompt optimization"
        )
    return parts


try:  # torchaudio is optional on some hosts; never leave this name undefined.
    import torchaudio
except Exception:  # pragma: no cover - depends on the host environment
    torchaudio = None


def _h3_resample_audio(waveform, source_rate, target_rate):
    """Resample ``waveform`` onto ``target_rate`` without a hard torchaudio need.

    torchaudio is optional on some ComfyUI hosts.  When it is unavailable the
    reference-audio encode path still works: scipy's polyphase resampler is used
    first, and a pure-torch windowed-sinc low-pass plus linear interpolation is
    the last resort.
    """
    source_rate = int(source_rate)
    target_rate = int(target_rate)
    if not isinstance(waveform, torch.Tensor) or waveform.numel() == 0:
        return waveform
    if source_rate <= 0 or target_rate <= 0 or source_rate == target_rate:
        return waveform

    if torchaudio is not None:
        try:
            return torchaudio.functional.resample(waveform, source_rate, target_rate)
        except Exception:
            pass

    original_shape = tuple(waveform.shape)
    original_dtype = waveform.dtype
    original_device = waveform.device
    frames = int(original_shape[-1])
    # Collapse batch/channel dims into one axis so (T,), (C, T) and (B, C, T)
    # all share a single code path.
    work = waveform.reshape(1, -1, frames).to(device="cpu", dtype=torch.float32)
    channels = int(work.shape[1])

    divisor = math.gcd(source_rate, target_rate)
    up = target_rate // divisor
    down = source_rate // divisor

    resampled = None
    try:
        import numpy as np
        from scipy.signal import resample_poly

        resampled = torch.from_numpy(
            np.ascontiguousarray(resample_poly(work.numpy(), up, down, axis=-1))
        )
    except Exception:
        resampled = None

    if resampled is None:
        target_frames = max(1, int(round(frames * float(target_rate) / float(source_rate))))
        filtered = work
        if target_rate < source_rate:
            # Anti-alias before interpolating when we are downsampling.
            half = 16
            cutoff = 0.95 * (float(target_rate) / float(source_rate))
            offsets = torch.arange(-half, half + 1, dtype=torch.float64)
            window = torch.hann_window(2 * half + 1, periodic=False, dtype=torch.float64)
            kernel = (cutoff * torch.sinc(cutoff * offsets)) * window
            kernel = (kernel / kernel.sum()).to(torch.float32)
            kernel = kernel.reshape(1, 1, -1).expand(channels, 1, kernel.numel()).contiguous()
            padded = torch.nn.functional.pad(work, (half, half), mode="replicate")
            filtered = torch.nn.functional.conv1d(padded, kernel, groups=channels)
        resampled = torch.nn.functional.interpolate(
            filtered, size=target_frames, mode="linear", align_corners=False
        )

    resampled = resampled.reshape(original_shape[:-1] + (int(resampled.shape[-1]),))
    return resampled.to(dtype=original_dtype, device=original_device)


def _encode_reference_audio(audio_vae, audio: Mapping):
    waveform = audio["waveform"]
    sample_rate = _audio_sample_rate(audio)
    vae_sample_rate = int(getattr(audio_vae, "audio_sample_rate", 32000))
    if sample_rate != vae_sample_rate:
        waveform = _h3_resample_audio(waveform, sample_rate, vae_sample_rate)
    latent = audio_vae.encode(waveform[:1].movedim(1, -1))
    return latent, latent.shape[-1]


def _expand_unresolved_reference_tags(prompt: str) -> str:
    """把前端没能定位到具体槽位的 @ 引用补成官方标签。

    前端在无法匹配素材槽位时会留下 __MINIMAX_H3_UNRESOLVED_REF_<type>__，
    这里按出现顺序回填 <Picture/Video/Audio N>，避免内部标记泄漏进提示词，
    同时保住用户的引用意图。
    """
    counters = {"image": 0, "video": 0, "audio": 0}
    prefixes = {"image": "Picture", "video": "Video", "audio": "Audio"}

    def replace(match: re.Match) -> str:
        raw = match.group(0).lower()
        media_type = "image" if "_image__" in raw else "video" if "_video__" in raw else "audio"
        counters[media_type] += 1
        return f"<{prefixes[media_type]} {counters[media_type]}>"

    return UNRESOLVED_REFERENCE_RE.sub(replace, str(prompt or ""))


def _resolve_reference_prompt(
    prompt: str,
    tag_by_input: dict[int, str],
    soundtrack_pairs: list[tuple[int, int]],
    video_count: int,
    standalone_audio_count: int,
) -> str:
    # A workflow may intentionally contain fewer/more @ references than the
    # currently connected media. Resolve valid placeholders, but preserve
    # stale internal placeholders so the user's original reference is not
    # silently discarded; the downstream model decides how to handle it.
    source_prompt = str(prompt or "")
    resolved = REFERENCE_PLACEHOLDER_RE.sub(
        lambda match: tag_by_input.get(int(match.group(1)), ""),
        source_prompt,
    )
    resolved = _expand_unresolved_reference_tags(resolved)
    if soundtrack_pairs and (video_count > 1 or standalone_audio_count > 0):
        provenance = [
            f"<Audio {audio_index}> is the synchronized audio track of <Video {video_index}>."
            for audio_index, video_index in soundtrack_pairs
        ]
        return "\n".join((*provenance, resolved))
    return resolved


def _align_canvas_dimension(value: float) -> int:
    return max(h3.CANVAS_MULTIPLE, round(float(value) / h3.CANVAS_MULTIPLE) * h3.CANVAS_MULTIPLE)


def _canvas_dimensions(resolution: str, aspect_ratio: str, custom_width: int, custom_height: int) -> tuple[int, int]:
    if str(resolution) == RESOLUTION_CUSTOM:
        return _align_canvas_dimension(custom_width), _align_canvas_dimension(custom_height)

    megapixels = RESOLUTION_MEGAPIXELS.get(str(resolution), RESOLUTION_MEGAPIXELS[RESOLUTION_480])
    ratio_w, ratio_h = ASPECT_RATIOS.get(str(aspect_ratio), ASPECT_RATIOS[ASPECT_WIDESCREEN])
    total_pixels = megapixels * 1024 * 1024
    scale = math.sqrt(total_pixels / (ratio_w * ratio_h))
    return _align_canvas_dimension(ratio_w * scale), _align_canvas_dimension(ratio_h * scale)


def _frame_length(seconds: float, fps: float) -> int:
    target_frames = max(5.0, float(seconds) * float(fps))
    block_count = max(0, round((target_frames - 5) / 17))
    return block_count * 17 + 5


def _digital_human_sample_length(seconds: float, fps: float) -> int:
    """Align a Digital Human clip upward so its audio is never cut short."""
    target = max(5, int(round(max(0.0, float(seconds)) * float(fps))))
    while target % 17 != 5:
        target += 1
    return target


def _motion_context_output_frame_length(seconds: float, fps: float, position: int) -> int:
    """Resolve visible frames without adding a hidden warm-up.

    The first segment starts at the real timeline origin and therefore keeps
    H3's native ``17k+5`` length.  Later visible bodies use ``17k`` frames so
    adding any supported Motion Context head (also ``17m+5``) produces a
    complete native-length sample with no trailing alignment padding.
    """
    if int(position) <= 0:
        return _frame_length(seconds, fps)
    target_frames = max(1.0, float(seconds) * float(fps))
    return max(17, round(target_frames / 17) * 17)


def _segment_context_frame_count(
    value: Any,
    allowed_grid: tuple[int, ...] = SEGMENT_CONTEXT_FRAME_GRID,
) -> int:
    """Validate the discrete MiniMax H3 context temporal grid."""
    try:
        requested = int(value)
    except (TypeError, ValueError) as exc:
        choices = ", ".join(str(item) for item in allowed_grid)
        raise ValueError(f"Context frames must be one of: {choices}") from exc
    if requested not in allowed_grid:
        choices = ", ".join(str(item) for item in allowed_grid)
        raise ValueError(f"Context frames must be one of: {choices}; got {requested}")
    return requested


def _segment_context_frame_count_for_mode(value: Any, continuity_mode: Any) -> int:
    mode = str(continuity_mode or CONTEXT_CONTINUITY_LATENT)
    allowed = SEGMENT_CONTEXT_AV_FRAME_GRID if mode in CONTEXT_CONTINUITY_AV_MODES else SEGMENT_CONTEXT_GUIDE_FRAME_GRID
    return _segment_context_frame_count(value, allowed)


def _segment_latent_streams(latent: Mapping[str, Any]) -> tuple[torch.Tensor, torch.Tensor]:
    samples = latent.get("samples") if isinstance(latent, Mapping) else None
    return _segment_av_streams(samples, "Sequence expected a MiniMax H3 AV latent")


def _segment_av_streams(samples: Any, missing_message: str) -> tuple[torch.Tensor, torch.Tensor]:
    if hasattr(samples, "unbind"):
        streams = list(samples.unbind())
    elif isinstance(samples, (tuple, list)):
        streams = list(samples)
    else:
        raise ValueError(missing_message)
    if len(streams) < 2 or not all(isinstance(stream, torch.Tensor) for stream in streams[:2]):
        raise ValueError("Sequence H3 latent does not contain both video and audio streams")
    video, audio = streams[0], streams[1]
    if video.ndim != 5 or audio.ndim != 4:
        raise ValueError("Sequence H3 latent streams have unsupported shapes")
    return video, audio


def _segment_pack_latent(video: torch.Tensor, audio: torch.Tensor) -> dict[str, Any]:
    """Pack CPU video/audio streams back into the AV latent container."""
    if not isinstance(video, torch.Tensor) or not isinstance(audio, torch.Tensor):
        raise ValueError("MiniMax H3 segment result is missing one of its AV latent streams")
    try:
        from comfy.nested_tensor import NestedTensor
    except Exception:
        NestedTensor = None
    if NestedTensor is not None:
        return {"samples": NestedTensor((video, audio))}
    return {"samples": (video, audio)}


def _segment_pack_av(
    video: torch.Tensor,
    audio: torch.Tensor,
    video_mask: torch.Tensor | None = None,
    audio_mask: torch.Tensor | None = None,
) -> dict[str, Any]:
    """Pack H3 AV streams and an optional paired denoise mask."""
    result = _segment_pack_latent(video, audio)
    if video_mask is None and audio_mask is None:
        return result
    if not isinstance(video_mask, torch.Tensor) or not isinstance(audio_mask, torch.Tensor):
        raise ValueError("Segment AV masks must include both video and audio streams")
    result["noise_mask"] = _segment_pack_latent(video_mask, audio_mask)["samples"]
    return result


def _fit_audio_latent(audio_latent: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
    """Fit an encoded audio track to the target H3 audio grid without resampling."""
    if not isinstance(audio_latent, torch.Tensor) or audio_latent.ndim != 4:
        raise ValueError("Digital Human audio encoding is invalid")
    if audio_latent.shape[:3] != target.shape[:3]:
        raise ValueError("Digital Human audio encoding has an incompatible channel layout")
    wanted = int(target.shape[-1])
    value = audio_latent[..., :wanted]
    if value.shape[-1] < wanted:
        if value.shape[-1] <= 0:
            value = torch.zeros_like(target)
        else:
            value = torch.cat([value, value[..., -1:].repeat(1, 1, 1, wanted - value.shape[-1])], dim=-1)
    return value.to(device=target.device, dtype=target.dtype).contiguous()


def _lock_audio_latent(latent: Mapping[str, Any], audio_latent: torch.Tensor) -> dict[str, Any]:
    """Insert an external track and prevent H3 from denoising its audio stream."""
    video, audio = _segment_latent_streams(latent)
    audio = _fit_audio_latent(audio_latent, audio)
    video_mask = torch.ones(
        (video.shape[0], 1, video.shape[2], video.shape[3], video.shape[4]),
        device=video.device,
        dtype=video.dtype,
    )
    audio_mask = torch.zeros(
        (audio.shape[0], 1, audio.shape[2], audio.shape[3]),
        device=audio.device,
        dtype=audio.dtype,
    )
    return _segment_pack_av(video, audio, video_mask, audio_mask)


def _restore_audio_latent(sampled: Mapping[str, Any], audio_latent: torch.Tensor) -> dict[str, Any]:
    """Keep the sampled video stream but restore the exact source audio stream.

    A diffusion sampler receives one packed AV latent and may update both streams.
    Second-pass video refinement must never decode the sampled audio stream; the
    source audio is authoritative and is written back before returning the result.
    """
    video, sampled_audio = _segment_latent_streams(sampled)
    locked_audio = _fit_audio_latent(audio_latent, sampled_audio)
    return _segment_pack_latent(video, locked_audio)


def _segment_noise_mask_streams(latent: Mapping[str, Any]) -> tuple[torch.Tensor | None, torch.Tensor | None]:
    mask = latent.get("noise_mask") if isinstance(latent, Mapping) else None
    if mask is None:
        return None, None
    return _segment_av_streams(mask, "Segment AV noise mask is invalid")


def _segment_tile_axis(size: int, requested: int, overlap: int) -> list[tuple[int, int, int]]:
    """Return (offset, size, overlap-with-previous) tile spans for one latent axis."""
    size = max(1, int(size))
    tile = max(1, min(size, int(requested)))
    overlap = max(0, min(tile - 1, int(overlap)))
    if size <= tile:
        return [(0, size, 0)]

    stride = max(1, tile - overlap)
    offsets = list(range(0, max(1, size - tile + 1), stride))
    last = max(0, size - tile)
    if offsets[-1] != last:
        offsets.append(last)

    spans: list[tuple[int, int, int]] = []
    previous_end = 0
    for index, offset in enumerate(offsets):
        length = min(tile, size - offset)
        actual_overlap = max(0, previous_end - offset) if index else 0
        spans.append((offset, length, actual_overlap))
        previous_end = max(previous_end, offset + length)
    return spans


def _segment_tile_blend(
    height: int,
    width: int,
    top_overlap: int,
    left_overlap: int,
    fade: int,
    *,
    device: torch.device,
    dtype: torch.dtype,
) -> torch.Tensor:
    """Build the tile-side blend/denoise mask for already written seam bands."""
    horizontal = torch.ones(width, device=device, dtype=dtype)
    vertical = torch.ones(height, device=device, dtype=dtype)

    def ramp(values: torch.Tensor, overlap_size: int) -> None:
        if overlap_size <= 0:
            return
        fade_size = min(max(0, int(fade)), overlap_size)
        frozen = overlap_size - fade_size
        if frozen:
            values[:frozen] = 0.0
        if fade_size:
            values[frozen:overlap_size] = torch.linspace(
                0.0,
                1.0,
                fade_size + 1,
                device=device,
                dtype=dtype,
            )[1:]
        elif frozen < overlap_size:
            values[:overlap_size] = 0.0

    ramp(horizontal, left_overlap)
    ramp(vertical, top_overlap)
    return torch.minimum(vertical[:, None], horizontal[None, :]).view(1, 1, 1, height, width)


def _segment_tile_color_match(
    value: torch.Tensor,
    references: list[tuple[torch.Tensor | None, torch.Tensor | None]],
    *,
    clamp: float = 0.05,
    min_samples: int = 256,
) -> torch.Tensor:
    """Correct a tiled latent's channel-wise DC drift against existing regions.

    Spatial second-pass tiles are sampled independently.  Even with the same
    noise field, their latent channel baselines can drift slightly, which
    becomes a visible brightness/color seam after VAE decoding.  Match only
    the robust median channel offset; preserve all local detail and avoid a
    second sampling pass.
    """
    pairs = [
        (new, ref)
        for new, ref in references
        if isinstance(new, torch.Tensor)
        and isinstance(ref, torch.Tensor)
        and new.numel() >= min_samples
        and ref.numel() >= min_samples
    ]
    if not pairs:
        return value

    deltas = []
    for new, ref in pairs:
        if new.shape != ref.shape:
            continue
        new_flat = new.float().permute(0, 2, 3, 4, 1).reshape(-1, new.shape[1])
        ref_flat = ref.float().permute(0, 2, 3, 4, 1).reshape(-1, ref.shape[1])
        deltas.append(torch.median(new_flat - ref_flat, dim=0).values)
    if not deltas:
        return value

    dc = torch.stack(deltas, dim=0).median(dim=0).values.clamp(-float(clamp), float(clamp))
    return value - dc.view(1, value.shape[1], 1, 1, 1).to(
        device=value.device,
        dtype=value.dtype,
    )


def _segment_crop_keyframe_conditioning(
    conditioning: Any,
    source_height: int,
    source_width: int,
    top: int,
    left: int,
    tile_height: int,
    tile_width: int,
) -> Any:
    """Crop only full-canvas H3 keyframe latents; reference media stays intact."""
    if not isinstance(conditioning, (list, tuple)):
        return conditioning
    cropped_conditioning = []
    for embedding, metadata in conditioning:
        values = dict(metadata)
        keyframes = list(values.get("minimax_keyframes") or [])
        if keyframes:
            cropped_keyframes = []
            for keyframe in keyframes:
                entry = dict(keyframe)
                keyframe_latent = entry.get("latent")
                if (
                    isinstance(keyframe_latent, torch.Tensor)
                    and keyframe_latent.ndim == 5
                    and int(keyframe_latent.shape[-2]) == int(source_height)
                    and int(keyframe_latent.shape[-1]) == int(source_width)
                ):
                    entry["latent"] = keyframe_latent[
                        :, :, :, top:top + tile_height, left:left + tile_width
                    ].contiguous()
                cropped_keyframes.append(entry)
            values["minimax_keyframes"] = cropped_keyframes
        cropped_conditioning.append([embedding, values])
    return cropped_conditioning


def _segment_context_keyframes(
    bundle: MiniMaxH3Bundle,
    frames: torch.Tensor,
    width: int,
    height: int,
    context_frames: int,
) -> tuple[list[dict[str, Any]], int]:
    """Encode one complete RGB context tail as one native H3 Guide block."""
    if not isinstance(frames, torch.Tensor) or frames.ndim != 4 or frames.shape[0] < 1:
        raise ValueError("Segment context has no usable video frames")
    requested = _segment_context_frame_count(context_frames)
    available = min(requested, int(frames.shape[0]))
    tail = frames[-available:]
    if tail.shape[0] < requested:
        # When a previous clip is shorter than the requested context, pad the
        # missing history at the front so the real tail remains at the boundary.
        tail = torch.cat([tail[:1].repeat(requested - tail.shape[0], 1, 1, 1), tail], dim=0)
    tail = h3._resize(tail, width, height, "center")
    latent = bundle.video_vae.encode(tail)
    if not isinstance(latent, torch.Tensor) or latent.ndim != 5 or latent.shape[2] < 1:
        raise RuntimeError("MiniMax H3 video VAE returned an unsupported segment context latent")
    frame_per_token = tuple(getattr(h3, "FRAME_PER_TOKEN", SEGMENT_FRAME_PER_TOKEN))
    covered_frames = sum(
        int(frame_per_token[index % len(frame_per_token)])
        for index in range(int(latent.shape[2]))
    )
    return [{"resolved_frame_index": 0, "latent": latent}], covered_frames


def _segment_context_keyframes_from_latent(
    latent: torch.Tensor, context_frames: int,
) -> tuple[list[dict[str, Any]], int]:
    """Build MotionContext-style guides from a delivered H3 video latent.

    This avoids the lossy RGB -> VAE round trip for segments produced by the
    same renderer.  Each latent step is emitted as its own keyframe at its
    real pixel-frame offset, matching the native MotionContext node.  A
    single multi-step block at frame zero looks equivalent on paper, but it
    makes the conditioning layout treat the whole tail as one anchor and is
    noticeably less reliable at a chained boundary.
    """
    if not isinstance(latent, torch.Tensor) or latent.ndim != 5 or latent.shape[2] < 1:
        raise ValueError("Segment latent context has no usable video latent")
    requested = _segment_context_frame_count(context_frames)
    wanted_tokens = int(h3.temporal_shape(requested)[1])
    frame_per_token = tuple(getattr(h3, "FRAME_PER_TOKEN", SEGMENT_FRAME_PER_TOKEN))
    available = int(latent.shape[2])
    if available >= wanted_tokens:
        tail_start = available - wanted_tokens
        if tail_start % len(frame_per_token) != 0:
            raise ValueError(
                "Segment latent context does not start on the H3 temporal phase "
                "required by MotionContext; pass the complete sampled segment "
                "latent instead of an already-cropped body latent"
            )
        tail = latent[:, :, tail_start:]
    else:
        tail = torch.cat(
            [latent[:, :, :1].repeat(1, 1, wanted_tokens - available, 1, 1), latent],
            dim=2,
        )
    guides: list[dict[str, Any]] = []
    resolved_frame_index = 0
    for index in range(int(tail.shape[2])):
        guides.append({
            "resolved_frame_index": int(resolved_frame_index),
            "latent": tail[:, :, index:index + 1].detach().to("cpu").contiguous(),
        })
        resolved_frame_index += int(frame_per_token[index % len(frame_per_token)])
    return guides, int(resolved_frame_index)


def _segment_motion_context_tail_from_latent(
    latent: torch.Tensor,
    context_frames: int,
) -> torch.Tensor:
    """Slice a native, phase-aligned Motion Context tail without VAE loss."""
    guides, _covered = _segment_context_keyframes_from_latent(latent, context_frames)
    if not guides:
        raise RuntimeError("Motion Context latent did not contain a usable tail")
    return torch.cat(
        [guide["latent"] for guide in guides],
        dim=2,
    ).detach().to("cpu").contiguous()


def _segment_fit_video_latent_canvas(
    video: torch.Tensor,
    target_height: int,
    target_width: int,
) -> torch.Tensor:
    """Return the refined tail on the first-pass sampling canvas.

    Pass 2 changes the spatial latent grid.  The next segment still samples on
    the Pass 1 grid, so continuity must come from the refined tail resized back
    to that grid rather than the stale pre-refinement tail.  Temporal tokens and
    channels remain unchanged.
    """
    if not isinstance(video, torch.Tensor) or video.ndim != 5:
        raise ValueError("Pass 2 continuity expects a 5D H3 video latent")
    target_height = max(1, int(target_height))
    target_width = max(1, int(target_width))
    source_height, source_width = int(video.shape[-2]), int(video.shape[-1])
    if source_height == target_height and source_width == target_width:
        return video.detach().to("cpu").contiguous()

    batch, channels, temporal = (
        int(video.shape[0]), int(video.shape[1]), int(video.shape[2])
    )
    flat = video.detach().permute(0, 2, 1, 3, 4).reshape(
        batch * temporal, channels, source_height, source_width
    ).float()
    downscaling = target_height < source_height or target_width < source_width
    resized = torch.nn.functional.interpolate(
        flat,
        size=(target_height, target_width),
        mode="area" if downscaling else "bilinear",
        align_corners=None if downscaling else False,
        antialias=False if downscaling else True,
    )
    return resized.reshape(
        batch, temporal, channels, target_height, target_width
    ).permute(0, 2, 1, 3, 4).to(
        device="cpu", dtype=video.dtype
    ).contiguous()


def _segment_has_visual_reference(items: list[_MediaInput] | tuple[_MediaInput, ...] | None) -> bool:
    """Return whether the current segment has an image/video reference.

    Context noise is a visual handoff aid.  Audio-only inputs (including a
    digital-human driving track) must not enable it, because the audio stream
    is deliberately kept untouched and the visual continuity should remain
    deterministic in those workflows.
    """
    return any(
        getattr(item, "media_type", None) in {"image", "video"}
        for item in (items or ())
    )


def _segment_apply_context_noise(
    latent: torch.Tensor,
    context_frames: int,
    seed: int,
) -> torch.Tensor:
    """Apply the latent context-noise taper to a video tail, if it is enabled.

    The previous segment remains the source of the Motion Context keyframes,
    but its final context tokens can optionally receive a deterministic
    Gaussian perturbation.  The perturbation is intentionally limited to the
    video latent tail; audio is stored separately and never enters this helper.

    The taper follows the H3 Context Noise recipe: ``SEGMENT_CONTEXT_NOISE_ALPHA``
    for the older context steps, linearly released to
    ``SEGMENT_CONTEXT_NOISE_ALPHA_END`` across the final ``..._RAMP_STEPS``
    steps.  Both default to ``0.0`` because these tokens are *clean* AddGuide
    condition frames: the sampler never denoises them, so injected noise is
    reproduced instead of repaired.  Raise them deliberately (0.10 is a
    sensible light refresh) and keep ``SEGMENT_CONTEXT_NOISE_PRESERVE_DC`` on.

    If a latent is too short or is not phase-aligned for Motion Context, the
    original latent is returned so this feature cannot introduce a new
    workflow validation failure.
    """
    if not isinstance(latent, torch.Tensor) or latent.ndim != 5 or latent.shape[2] < 1:
        return latent

    requested = _segment_context_frame_count(context_frames)
    wanted_tokens = int(h3.temporal_shape(requested)[1])
    available = int(latent.shape[2])
    if wanted_tokens < 1 or available < wanted_tokens:
        return latent

    frame_per_token = tuple(getattr(h3, "FRAME_PER_TOKEN", SEGMENT_FRAME_PER_TOKEN))
    tail_start = available - wanted_tokens
    if tail_start % len(frame_per_token) != 0:
        return latent

    tail = latent[:, :, tail_start:]
    if tail.numel() == 0:
        return latent
    latent_scale = float(tail.detach().float().std().item())
    if not math.isfinite(latent_scale) or latent_scale <= 0.0:
        latent_scale = 1.0

    generator = torch.Generator(device="cpu")
    generator.manual_seed(int(seed) & 0xFFFFFFFFFFFFFFFF)
    result = latent.detach().clone()
    step_count = int(tail.shape[2])
    ramp_steps = min(SEGMENT_CONTEXT_NOISE_RAMP_STEPS, step_count)
    for index in range(step_count):
        from_end = step_count - 1 - index
        if from_end >= ramp_steps:
            amount = SEGMENT_CONTEXT_NOISE_ALPHA
        else:
            amount = SEGMENT_CONTEXT_NOISE_ALPHA + (
                SEGMENT_CONTEXT_NOISE_ALPHA_END - SEGMENT_CONTEXT_NOISE_ALPHA
            ) * (ramp_steps - from_end) / float(ramp_steps)
        if amount <= 0.0:
            continue
        target = result[:, :, tail_start + index]
        noise = torch.randn(
            target.shape,
            generator=generator,
            device="cpu",
            dtype=torch.float32,
        ).mul_(latent_scale).to(device=target.device, dtype=target.dtype)
        if SEGMENT_CONTEXT_NOISE_PRESERVE_DC:
            # 保直流：每通道先减空间均值、混完再加回，锚点的平均色/亮度
            # 不会被拉向数据集均值（alpha <= 0 时整段直接跳过，不改变任何值）。
            dc = target.mean(dim=(-2, -1), keepdim=True)
            mixed = (target - dc) * (1.0 - amount) + noise * amount + dc
        else:
            mixed = target * (1.0 - amount) + noise * amount
        result[:, :, tail_start + index] = mixed
    return result


def _segment_prepare_motion_context_guide(
    latent: torch.Tensor | None,
    context_frames: int,
    seed: int,
    items: list[_MediaInput] | tuple[_MediaInput, ...] | None,
) -> torch.Tensor | None:
    """Prepare a visual handoff without carrying LoRA texture forward forever.

    Reference-conditioned continuation benefits from the previous segment's
    motion, but an untouched tail also feeds its accumulated skin, highlight,
    and contrast treatment into every following segment.  Apply the existing
    validated Context Noise taper only when the current segment has an image
    or video reference.  Text-only and audio-only continuation remains
    deterministic and unchanged.
    """
    if latent is None or not _segment_has_visual_reference(items):
        return latent
    return _segment_apply_context_noise(latent, context_frames, seed)


def _segment_prefix_latent(latent: torch.Tensor, token_count: int) -> torch.Tensor:
    """Return a boundary prefix, padding short histories at the front."""
    if not isinstance(latent, torch.Tensor) or latent.ndim < 3:
        raise ValueError("Segment AV prefix has no usable latent")
    token_count = max(1, int(token_count))
    available = int(latent.shape[2])
    if available >= token_count:
        return latent[:, :, -token_count:]
    return torch.cat(
        [latent[:, :, :1].repeat((1, 1, token_count - available) + (1,) * (latent.ndim - 3)), latent],
        dim=2,
    )


def _segment_apply_av_prefix(
    latent: Mapping[str, Any],
    video_reference: torch.Tensor | None,
    audio_reference: Mapping[str, Any] | None,
    context_frames: int,
    continuity_mode: str,
) -> dict[str, Any]:
    """Seed and mask the overlapping AV prefix for Soft/Hard AV continuity.

    The stock ComfyUI sampler interprets a zero denoise mask as "hold the
    supplied latent". H3's packed AV sampler preserves the two stream masks
    separately, so the boundary is kept in both video and audio space.
    """
    if continuity_mode not in CONTEXT_CONTINUITY_AV_MODES:
        return dict(latent)
    video, audio = _segment_latent_streams(latent)
    video = video.clone()
    audio = audio.clone()
    video_prefix_tokens = min(
        int(video.shape[2]),
        int(h3.temporal_shape(context_frames)[1]),
    )
    audio_prefix_steps = min(
        int(audio.shape[-1]),
        int(h3.temporal_shape(context_frames)[2]),
    )

    if isinstance(video_reference, torch.Tensor):
        prefix = _segment_prefix_latent(video_reference, video_prefix_tokens)
        video[:, :, :video_prefix_tokens] = prefix.to(device=video.device, dtype=video.dtype)

    if isinstance(audio_reference, Mapping) and isinstance(audio_reference.get("audio_latent"), torch.Tensor):
        reference_audio = audio_reference["audio_latent"]
        if reference_audio.ndim == 4 and reference_audio.shape[-1] > 0:
            # Source-audio references cover the whole target slice; their
            # leading steps are the overlap. Generated references already
            # contain exactly the overlap and take the same path.
            prefix = reference_audio[..., :audio_prefix_steps]
            if prefix.shape[-1] < audio_prefix_steps:
                prefix = torch.cat(
                    [prefix, prefix[..., -1:].repeat(1, 1, 1, audio_prefix_steps - prefix.shape[-1])],
                    dim=-1,
                )
            audio[:, :, :, :audio_prefix_steps] = prefix.to(device=audio.device, dtype=audio.dtype)

    video_mask = torch.ones(
        (video.shape[0], 1, video.shape[2], video.shape[3], video.shape[4]),
        device=video.device,
        dtype=video.dtype,
    )
    audio_mask = torch.ones(
        (audio.shape[0], 1, audio.shape[2], audio.shape[3]),
        device=audio.device,
        dtype=audio.dtype,
    )
    if isinstance(video_reference, torch.Tensor) and video_prefix_tokens > 0:
        video_mask[:, :, :video_prefix_tokens] = 0.0
    if isinstance(audio_reference, Mapping) and audio_prefix_steps > 0:
        audio_mask[:, :, :, :audio_prefix_steps] = 0.0
        if continuity_mode == CONTEXT_CONTINUITY_SOFT_AV and audio_prefix_steps > 0:
            # Soft AV keeps the picture boundary exact and releases only the
            # final eight audio ticks with the upstream half-cosine handoff.
            feather_steps = min(8, audio_prefix_steps)
            hard_steps = audio_prefix_steps - feather_steps
            indices = torch.arange(
                1,
                feather_steps + 1,
                device=audio_mask.device,
                dtype=audio_mask.dtype,
            )
            release = 0.5 - 0.5 * torch.cos(
                torch.pi * indices / float(feather_steps)
            )
            audio_mask[:, :, :, hard_steps:audio_prefix_steps] = release.view(
                1, 1, 1, feather_steps
            )

    try:
        from comfy.nested_tensor import NestedTensor
    except Exception:
        NestedTensor = None
    result = dict(latent)
    if NestedTensor is not None:
        result["samples"] = NestedTensor((video, audio))
        result["noise_mask"] = NestedTensor((video_mask, audio_mask))
    else:
        result["samples"] = (video, audio)
        result["noise_mask"] = (video_mask, audio_mask)
    return result


def _segment_apply_guide_handoff(
    latent: Mapping[str, Any],
    video_reference: torch.Tensor | None,
    audio_reference: Mapping[str, Any] | None,
    context_frames: int,
) -> dict[str, Any]:
    """Stabilize a visual-guide boundary without turning it into AV prefix mode.

    The guide workflow intentionally leaves most of the repeated visual head
    open so H3 can redraw it and avoid recursive degradation. The final two
    video tokens of that hidden head are different: pinning them gives the
    model both an exact phase-aligned boundary and a short motion direction to
    continue from. Generated audio has no equivalent speaker embedding, so its
    carried overlap is pinned in full. This carries boundary timing only; it
    is not a speaker or singer identity lock.
    """
    video, audio = _segment_latent_streams(latent)
    video = video.clone()
    audio = audio.clone()
    video_mask = torch.ones(
        (video.shape[0], 1, video.shape[2], video.shape[3], video.shape[4]),
        device=video.device,
        dtype=video.dtype,
    )
    audio_mask = torch.ones(
        (audio.shape[0], 1, audio.shape[2], audio.shape[3]),
        device=audio.device,
        dtype=audio.dtype,
    )

    video_prefix_tokens = min(
        int(video.shape[2]),
        int(h3.temporal_shape(context_frames)[1]),
    )
    if isinstance(video_reference, torch.Tensor) and video_prefix_tokens > 0:
        prefix = _segment_prefix_latent(video_reference, video_prefix_tokens)
        # Keep a short outgoing edge, not just one token. The final token is
        # the temporal boundary, but its preceding token carries the motion
        # direction needed by the first newly generated body token. Earlier
        # context tokens remain denoisable, preserving Guide's refresh path.
        edge_start = max(
            0,
            video_prefix_tokens - min(
                SEGMENT_GUIDE_HANDOFF_VIDEO_TOKENS,
                video_prefix_tokens,
            ),
        )
        video[:, :, edge_start:video_prefix_tokens] = prefix[:, :, edge_start:video_prefix_tokens].to(
            device=video.device,
            dtype=video.dtype,
        )
        video_mask[:, :, edge_start:video_prefix_tokens] = 0.0

    audio_prefix_steps = min(
        int(audio.shape[-1]),
        int(h3.temporal_shape(context_frames)[2]),
    )
    if (
        isinstance(audio_reference, Mapping)
        and isinstance(audio_reference.get("audio_latent"), torch.Tensor)
        and audio_prefix_steps > 0
    ):
        reference_audio = audio_reference["audio_latent"]
        if reference_audio.ndim == 4 and reference_audio.shape[-1] > 0:
            prefix = reference_audio[..., :audio_prefix_steps]
            if prefix.shape[-1] < audio_prefix_steps:
                prefix = torch.cat(
                    [
                        prefix,
                        prefix[..., -1:].repeat(
                            1, 1, 1, audio_prefix_steps - prefix.shape[-1]
                        ),
                    ],
                    dim=-1,
                )
            audio[:, :, :, :audio_prefix_steps] = prefix.to(
                device=audio.device,
                dtype=audio.dtype,
            )
            audio_mask[:, :, :, :audio_prefix_steps] = 0.0

    if not bool(torch.any(video_mask < 1.0)) and not bool(torch.any(audio_mask < 1.0)):
        return dict(latent)
    return _segment_pack_av(video, audio, video_mask, audio_mask)


def _segment_context_audio_reference(
    sampled: Mapping[str, Any], source_end_frame: int, context_frames: int,
) -> dict[str, Any] | None:
    """Return the previous tail audio for a MotionContext-style guide.

    ``overhang`` records the tiny signed difference between the source
    latent's audio grid and its final pixel frame.  MotionContext uses this
    when placing the audio keyframe so the carried sound ends at the same
    boundary as the carried picture instead of slowly drifting across a
    chain.
    """
    video, audio = _segment_latent_streams(sampled)
    frame_per_token = tuple(getattr(h3, "FRAME_PER_TOKEN", SEGMENT_FRAME_PER_TOKEN))
    frames = sum(
        int(frame_per_token[index % len(frame_per_token)])
        for index in range(int(video.shape[2]))
    )
    requested_frames = max(1, int(context_frames))
    if requested_frames == 22:
        requested_frames = int(SEGMENT_MOTION_CONTEXT_AUDIO_FRAMES)
    audio_steps_per_frame = 40.0 / float(h3.FPS)
    requested_steps = max(1, round(requested_frames * audio_steps_per_frame))
    total_steps = int(audio.shape[-1])
    source_end_frame = max(1, int(source_end_frame))
    source_end_steps = round(source_end_frame * audio_steps_per_frame)
    if source_end_steps < requested_steps or total_steps < source_end_steps:
        return None
    return {
        "audio_latent": audio[..., source_end_steps - requested_steps:source_end_steps].detach().to("cpu").contiguous(),
        "overhang": float(total_steps - (float(h3.FRAME_RESCALE) * float(frames))),
    }


def _segment_source_audio_reference(
    bundle: MiniMaxH3Bundle,
    source_audio: Mapping[str, Any] | None,
    source_start_frame: int,
    delivery_frames: int,
) -> dict[str, Any] | None:
    """Encode one timeline slice of the independent external source track."""
    sliced = _segment_trim_audio(source_audio, source_start_frame, delivery_frames)
    if sliced is None:
        return None
    audio_latent, audio_steps = _encode_reference_audio(bundle.audio_vae, sliced)
    if not isinstance(audio_latent, torch.Tensor) or audio_steps <= 0:
        return None
    return {"audio_latent": audio_latent.detach().to("cpu").contiguous()}


def _segment_motion_context_audio_index(
    audio_reference: Mapping[str, Any] | None,
    context_frames: int,
) -> float:
    """Place a carried audio tail so it ends at the visual context boundary.

    H3 audio rows use a 40 Hz grid while video positions use 5/3 rows per
    pixel frame.  MotionContext therefore starts the audio row slightly
    before/after frame zero when the source clip's grid has a fractional
    overhang.  Keep the same calculation here; exact-grid clips naturally
    resolve to zero.
    """
    if not isinstance(audio_reference, Mapping):
        return 0.0
    audio_latent = audio_reference.get("audio_latent")
    if not isinstance(audio_latent, torch.Tensor) or audio_latent.ndim != 4:
        return 0.0
    audio_steps = int(audio_latent.shape[-1])
    if audio_steps <= 0:
        return 0.0
    frame_rescale = float(getattr(h3, "FRAME_RESCALE", 5.0 / 3.0))
    end_frame = float(max(1, int(context_frames)))
    overhang = float(audio_reference.get("overhang") or 0.0)
    end_frame += overhang / frame_rescale
    end_coord = round(frame_rescale * end_frame)
    end_frame = end_coord / frame_rescale
    return end_frame - audio_steps / frame_rescale


def _segment_add_context_conditioning(
    conditioning: Any,
    keyframes: list[dict[str, Any]],
    frame_count: int,
    audio_reference: Mapping[str, Any] | None = None,
    audio_resolved_frame_index: int | float = 0,
) -> Any:
    if not keyframes and not isinstance(audio_reference, Mapping):
        return conditioning
    out = []
    for embedding, metadata in conditioning:
        values = dict(metadata)
        existing = list(values.get("minimax_keyframes") or [])
        guides = [dict(item) for item in keyframes]
        if isinstance(audio_reference, Mapping) and isinstance(audio_reference.get("audio_latent"), torch.Tensor):
            # MotionContext keeps audio in its own conditioning row.  Do not
            # attach it to the first visual block: with one visual keyframe
            # per latent step that would place the entire audio tail at the
            # first visual offset and create an avoidable A/V phase error.
            guides.append({
                "resolved_frame_index": audio_resolved_frame_index,
                "audio_latent": audio_reference["audio_latent"],
            })
        if guides:
            # Match MiniMaxH3AddGuide exactly: preserve existing keyframes and
            # append the newly added guide instead of changing their order.
            values["minimax_keyframes"] = existing + guides
        out.append([embedding, values])
    return out


def _segment_target_length(delivery_frames: int, context_frames: int = 0) -> int:
    required = max(5, int(delivery_frames) + max(0, int(context_frames)))
    while required % 17 != 5:
        required += 1
    return required


def _segment_stream_window(
    head_frames: int,
    body_frames: int,
    stream_index: int,
    motion_context: bool = False,
) -> tuple[int, int]:
    """Return a latent-stream interval for a visible segment body.

    Legacy continuity modes build each body on its own ``17k+5`` grid, so
    their existing phase-zero body size remains unchanged.  Motion Context
    deliberately uses ``17k`` bodies after the first segment; their token
    count must therefore be measured as ``shape(head + body) - shape(head)``
    on the combined timeline.  This applies independently to video and audio.
    """
    head = max(0, int(head_frames))
    body = max(1, int(body_frames))
    prefix = int(h3.temporal_shape(head)[stream_index]) if head else 0
    if bool(motion_context) and head:
        total = int(h3.temporal_shape(head + body)[stream_index])
        return prefix, max(1, total - prefix)
    return prefix, int(h3.temporal_shape(body)[stream_index])


def _segment_trim_audio(audio: Mapping[str, Any] | None, start_frames: int, delivery_frames: int) -> dict[str, Any] | None:
    if not isinstance(audio, Mapping) or not isinstance(audio.get("waveform"), torch.Tensor):
        return None
    waveform = audio["waveform"]
    if waveform.ndim != 3:
        return None
    sample_rate = _audio_sample_rate(audio)
    start = max(0, round(float(start_frames) * sample_rate / float(h3.FPS)))
    end = max(start, round(float(start_frames + delivery_frames) * sample_rate / float(h3.FPS)))
    trimmed = waveform[..., start:min(end, waveform.shape[-1])]
    expected = end - start
    if trimmed.shape[-1] < expected:
        trimmed = torch.nn.functional.pad(trimmed, (0, expected - trimmed.shape[-1]))
    return {"waveform": trimmed.contiguous(), "sample_rate": sample_rate}


@lru_cache(maxsize=1)
def _segment_ffmpeg_path() -> str:
    """Resolve the same portable FFmpeg executable used by ComfyUI video nodes."""
    forced = os.environ.get("VHS_FORCE_FFMPEG_PATH")
    if forced and os.path.isfile(forced):
        return forced
    try:
        from imageio_ffmpeg import get_ffmpeg_exe

        bundled = get_ffmpeg_exe()
        if bundled and os.path.isfile(bundled):
            return bundled
    except Exception:
        pass
    system_ffmpeg = shutil.which("ffmpeg")
    if system_ffmpeg:
        return system_ffmpeg
    raise RuntimeError(
        "最后合成需要 FFmpeg。请在当前 ComfyUI 的 Python 环境执行："
        f"{sys.executable} -m pip install imageio-ffmpeg；"
        "也可把 ffmpeg.exe 加入 PATH，或设置 VHS_FORCE_FFMPEG_PATH。"
    )


def _segment_rgb_frame_bytes(frame: torch.Tensor) -> bytes:
    """Convert one HWC image frame without materializing the full timeline."""
    if not isinstance(frame, torch.Tensor) or frame.ndim != 3 or frame.shape[-1] < 3:
        raise ValueError("Context Segment decoder produced an invalid RGB frame")
    rgb = frame[..., :3].detach().to(device="cpu", dtype=torch.float32).clamp(0.0, 1.0)
    return (rgb.mul(255.0).round().to(torch.uint8).contiguous().numpy()).tobytes()


def _segment_audio_bytes(audio: Mapping[str, Any]) -> tuple[int, int, bytes]:
    """Convert one audio chunk to interleaved float32 PCM for the streaming mux."""
    waveform = audio.get("waveform") if isinstance(audio, Mapping) else None
    if not isinstance(waveform, torch.Tensor):
        raise ValueError("Context Segment audio decoder produced no waveform")
    if waveform.ndim == 3:
        if waveform.shape[0] != 1:
            raise ValueError("Context Segment audio streaming expects a single batch")
        waveform = waveform[0]
    if waveform.ndim != 2:
        raise ValueError("Context Segment audio decoder produced an invalid waveform")
    channels = int(waveform.shape[0])
    sample_rate = _audio_sample_rate(audio)
    pcm = waveform.detach().to(device="cpu", dtype=torch.float32).clamp(-1.0, 1.0)
    pcm = pcm.transpose(0, 1).contiguous().numpy()
    return channels, sample_rate, pcm.tobytes()


class _H3PCMWriter:
    """Small incremental float32 PCM writer used to avoid concatenating audio."""

    def __init__(self, path: str):
        self.path = path
        self._handle = open(path, "wb")
        self._channels = 0
        self._sample_rate = 0

    @property
    def sample_rate(self) -> int:
        return self._sample_rate

    def write(self, audio: Mapping[str, Any]) -> None:
        channels, sample_rate, pcm = _segment_audio_bytes(audio)
        if self._channels == 0:
            self._channels = channels
            self._sample_rate = sample_rate
        elif (channels, sample_rate) != (self._channels, self._sample_rate):
            raise ValueError("Context Segment audio chunks changed channel count or sample rate")
        self._handle.write(pcm)

    def close(self) -> None:
        if self._handle is not None:
            self._handle.close()
            self._handle = None


def _segment_cleanup_temp_dir(path: str | None) -> None:
    if not path:
        return
    try:
        candidate = os.path.realpath(os.path.abspath(path))
        temp_root = os.path.realpath(folder_paths.get_temp_directory())
        if candidate == temp_root or os.path.dirname(candidate) != temp_root:
            return
        if not os.path.basename(candidate).startswith(("minimax_h3_segments_", "aicg3d_final_hd_")):
            return
    except (OSError, ValueError):
        return
    if os.path.isdir(candidate):
        shutil.rmtree(candidate, ignore_errors=True)


def split_prompt_segments(text: str) -> list[str]:
    """Split pasted/editor text on standalone divider lines.

    Prompts frequently arrive by copy/paste from an agent or markdown editor.
    Normalize desktop/newline variants and invisible formatting marks first,
    then canonicalize an optionally escaped divider before splitting. The
    match remains line-based, so ordinary hyphens inside a prompt are safe.
    """
    normalized = str(text or "")
    normalized = normalized.replace("\r\n", "\n").replace("\r", "\n")
    normalized = normalized.replace("\u2028", "\n").replace("\u2029", "\n")
    for marker in SEGMENT_DIVIDER_INVISIBLE:
        normalized = normalized.replace(marker, "")
    normalized = "\n".join(
        "---" if SEGMENT_DIVIDER_PATTERN.fullmatch(line.replace("\u00a0", " ")) else line
        for line in normalized.split("\n")
    )
    parts = [part.strip() for part in SEGMENT_DIVIDER_PATTERN.split(normalized)]
    while len(parts) > 1 and not parts[-1]:
        parts.pop()
    return [part for part in parts if part]


def parse_segment_seconds(value: Any, segment_count: int) -> list[float]:
    raw = str(value or "").replace("\uff0c", ",")
    entries = [item.strip() for item in raw.split(",") if item.strip()]
    if not entries:
        raise ValueError("Context Segment mode needs per-segment seconds, for example 10,8,5")
    if len(entries) != segment_count:
        raise ValueError(
            f"Segment seconds count ({len(entries)}) does not match the {segment_count} prompt segments"
        )
    seconds_list = []
    for index, item in enumerate(entries, start=1):
        try:
            seconds = float(item)
        except ValueError:
            raise ValueError(f"Segment {index} seconds is not a number: {item!r}")
        if not MIN_SECONDS <= seconds <= MAX_SECONDS:
            raise ValueError(
                f"Segment {index} seconds must be between {MIN_SECONDS:g} and {MAX_SECONDS:g}"
            )
        seconds_list.append(seconds)
    return seconds_list


def parse_segment_seeds(value: Any, segment_count: int, fallback: int = 0) -> list[int]:
    """Resolve an optional per-segment seed list.

    A single numeric value broadcasts to every segment.  A shorter
    comma-separated numeric list fills the remaining segments with the node's
    main seed.  The explicit ``default`` keyword means "use the node's main
    seed for every segment" and must be used on its own; it cannot be mixed
    with numeric seeds.  The keyword is intentionally case-insensitive so the
    visible English value remains valid in every UI language.
    """
    count = max(0, int(segment_count))
    base = int(fallback) % 4294967296
    raw = str(value or "").replace("，", ",").strip()
    if not raw or count <= 0:
        return [base] * count
    if raw.lower() == "default":
        return [base] * count
    entries = [item.strip() for item in raw.split(",")]
    if len(entries) == 1:
        entries *= count
    elif len(entries) > count:
        raise ValueError(
            f"Segment seeds cannot contain more than {count} numeric values"
        )
    entries.extend([""] * (count - len(entries)))
    seeds = []
    for index, item in enumerate(entries, start=1):
        if item.lower() == "default" or item == "-":
            raise ValueError(
                "Segment seeds keyword 'default' must be used alone; do not mix it with numeric seeds"
            )
        if not item:
            seeds.append(base)
            continue
        try:
            seed = int(item)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Segment {index} seed is not an integer: {item!r}") from exc
        if not 0 <= seed <= 4294967295:
            raise ValueError(f"Segment {index} seed must be between 0 and 4294967295")
        seeds.append(seed)
    return seeds


def _segment_expand_media_placeholders(text: str, items: list[_MediaInput]) -> str:
    """Resolve frontend @-mention placeholders before per-shot tag binding."""
    counters = {"image": 0, "video": 0, "audio": 0}
    tags_by_position: dict[int, str] = {}
    tags_by_type: dict[str, list[str]] = {"image": [], "video": [], "audio": []}
    prefixes = {"image": "Picture", "video": "Video", "audio": "Audio"}
    for position, item in enumerate(items, start=1):
        media_type = str(item.media_type or "").lower()
        if media_type not in prefixes:
            continue
        counters[media_type] += 1
        tag = f"<{prefixes[media_type]} {counters[media_type]}>"
        tags_by_position[position] = tag
        tags_by_type[media_type].append(tag)

    resolved = REFERENCE_PLACEHOLDER_RE.sub(
        lambda match: tags_by_position.get(int(match.group(1)), match.group(0)),
        str(text or ""),
    )

    def replace_unresolved(match: re.Match) -> str:
        raw = match.group(0).lower()
        media_type = "image" if "_image__" in raw else "video" if "_video__" in raw else "audio"
        queue = tags_by_type.get(media_type) or []
        return queue.pop(0) if queue else match.group(0)

    return UNRESOLVED_REFERENCE_RE.sub(replace_unresolved, resolved)


#: One H3 reference call takes at most 9 pictures, 3 video clips and 3 audio
#: clips - the same slots the core ``MiniMaxH3ReferenceToVideo`` node declares.
_REFERENCE_LIMITS = {"picture": MAX_IMAGES, "video": MAX_VIDEOS, "audio": MAX_AUDIOS}
_REFERENCE_TAG_LABEL = {"picture": "Picture", "video": "Video", "audio": "Audio"}
#: A tag past the budget is softened into plain prose so the prompt keeps its
#: meaning without asking H3 for a reference slot that does not exist.
_REFERENCE_TAG_FALLBACK = {"picture": "图像", "video": "视频", "audio": "音频"}


def bind_segment_media(
    text: str,
    items: list[_MediaInput],
    limits: dict[str, int] | None = None,
    scope: str = "",
    report: dict | None = None,
) -> tuple[list[_MediaInput], str]:
    """Resolve <Picture/Video/Audio N> tags of one segment against global ordinals.

    Returns the referenced media subset plus the segment text rewritten with
    compact local numbering so H3 sees tags that match the subset order.

    ``limits`` bounds the references of one H3 call.  H3 has no tenth picture
    slot, so a prompt naming ten pictures cannot be sent as written; instead of
    aborting the whole shot the tags past the budget become plain prose
    (``图像 9``) and are left out of the reference bundle, with the dropped
    entries named in the log.  ``limits=None`` keeps the unbounded behaviour.
    """
    text = _segment_expand_media_placeholders(text, items)
    pools = {
        "picture": [item for item in items if item.media_type == "image"],
        "video": [item for item in items if item.media_type == "video"],
        "audio": [item for item in items if item.media_type == "audio"],
    }
    counters = {"picture": 0, "video": 0, "audio": 0}
    assigned: dict[int, int] = {}
    downgraded: set[int] = set()
    overflow: list[tuple[str, int]] = []
    chosen: list[_MediaInput] = []

    assignments: list[tuple[str, int, int]] = []
    unbound: list[tuple[str, int]] = []

    def replace(match: re.Match) -> str:
        kind = match.group(1).lower()
        label = match.group(1).capitalize()
        pool = pools.get(kind) or []
        ordinal = int(match.group(2))
        if not 1 <= ordinal <= len(pool):
            # 越界标签不再静默保留：记下来，统一告警（严格模式直接报错）。
            unbound.append((kind, ordinal))
            return match.group(0)
        item = pool[ordinal - 1]
        marker = id(item)
        if marker in downgraded:
            assignments.append((kind, ordinal, 0))
            return f"{_REFERENCE_TAG_FALLBACK.get(kind, '素材')} {ordinal}"
        if marker in assigned:
            assignments.append((kind, ordinal, assigned[marker]))
            return f"<{label} {assigned[marker]}>"
        limit = (limits or {}).get(kind)
        if limit is not None and counters[kind] >= int(limit):
            downgraded.add(marker)
            overflow.append((kind, ordinal))
            return f"{_REFERENCE_TAG_FALLBACK.get(kind, '素材')} {ordinal}"
        counters[kind] += 1
        assigned[marker] = counters[kind]
        chosen.append(item)
        assignments.append((kind, ordinal, counters[kind]))
        return f"<{label} {counters[kind]}>"

    rewritten = SEGMENT_TAG_PATTERN.sub(replace, str(text or ""))
    if unbound:
        listed = "、".join(
            f"<{_REFERENCE_TAG_LABEL.get(kind, kind.capitalize())} {ordinal}>"
            f"（该类型仅 {len(pools.get(kind) or [])} 个）"
            for kind, ordinal in unbound[:8]
        )
        more = f" 等 {len(unbound)} 个" if len(unbound) > 8 else ""
        message = (
            f"[MiniMax H3 Aicg] {scope or '参考模式'}：提示词里的素材编号超出实际素材数量，"
            f"{listed}{more}未绑定到任何素材，已原样保留在提示词里（H3 会当成不存在的参考）。"
            "请检查素材列表顺序或编号。"
        )
        if str(os.environ.get("AICG3D_STRICT_REFERENCE_TAGS", "")).strip() in {"1", "true", "on"}:
            raise ValueError(message)
        print(message, flush=True)
    if report is not None:
        report["scopes"] = scope
        report["tags"] = assignments
        report["unbound"] = unbound
        report["overflow"] = overflow
        report["chosen"] = [item for item in chosen]
    if overflow:
        listed = "、".join(
            f"<{_REFERENCE_TAG_LABEL.get(kind, kind.capitalize())} {ordinal}>"
            for kind, ordinal in overflow[:6]
        )
        more = f" 等 {len(overflow)} 个" if len(overflow) > 6 else ""
        used = {"image": 0, "video": 0, "audio": 0}
        for item in chosen:
            if item.media_type in used:
                used[item.media_type] += 1
        print(
            f"[MiniMax H3 Aicg] {scope or '参考模式'}：提示词引用的素材超过单次上限"
            f"（{MAX_IMAGES} 图 / {MAX_VIDEOS} 视频 / {MAX_AUDIOS} 音频），"
            f"已把 {listed}{more} 改成纯文本、不送入参考；"
            f"本次实际送 {used['image']} 张图 / {used['video']} 条视频 / {used['audio']} 段音频。"
            "要完整使用这些素材，请拆成两段或改写提示词。",
            flush=True,
        )
    return chosen, rewritten


def _voice_mention_pattern(token: str) -> re.Pattern[str]:
    """Match an @role token without activating longer names or IDs."""
    return re.compile(
        rf"(?<![\w@-]){re.escape(token)}(?![\w-])",
        flags=re.IGNORECASE | re.UNICODE,
    )


def _voice_speaker_seat_pattern(position: int) -> re.Pattern[str]:
    """Match the template's (S1) speaker label without treating it as dialogue."""
    return re.compile(rf"\(\s*S{int(position)}\s*\)", flags=re.IGNORECASE)


def _matched_character_voice_roles(
    prompt: str,
    voice_cast: MiniMaxH3CharacterVoiceCast | None,
) -> list[tuple[int, MiniMaxH3CharacterVoiceRole, list[re.Pattern[str]]]]:
    """Return roles selected by @role or the template's (S1) speaker label."""
    if not isinstance(voice_cast, MiniMaxH3CharacterVoiceCast):
        return []
    source = str(prompt or "")
    active = []
    for position, role in enumerate(voice_cast.roles, start=1):
        patterns = [
            _voice_mention_pattern(f"@角色{position}"),
            _voice_mention_pattern(f"@{role.name}"),
            _voice_mention_pattern(f"@{role.role_id}"),
        ]
        has_role_marker = any(pattern.search(source) for pattern in patterns)
        has_speaker_label = _voice_speaker_seat_pattern(position).search(source) is not None
        if has_role_marker or has_speaker_label:
            active.append((position, role, patterns))
    return active


def _resolve_sequence_voice_cast(
    prompt: str,
    voice_cast: MiniMaxH3CharacterVoiceCast | None,
    previous_segment: Any,
) -> tuple[MiniMaxH3CharacterVoiceCast | None, tuple[str, ...]]:
    """Resolve this segment's cast, inheriting the prior active speakers.

    An explicit @role or (Sx) label always wins. If the current prompt has no
    role marker, the same stable role IDs from the previous segment remain
    locked so H3 continues to receive their reference audio instead of drifting.
    """
    inherited_cast = getattr(previous_segment, "voice_cast", None)
    active_cast = (
        voice_cast
        if isinstance(voice_cast, MiniMaxH3CharacterVoiceCast)
        else inherited_cast if isinstance(inherited_cast, MiniMaxH3CharacterVoiceCast) else None
    )
    if not isinstance(active_cast, MiniMaxH3CharacterVoiceCast):
        return None, ()

    explicit_roles = _matched_character_voice_roles(prompt, active_cast)
    if explicit_roles:
        return active_cast, tuple(role.role_id for _position, role, _patterns in explicit_roles)
    if not active_cast.roles:
        return active_cast, ()

    previous_sample = getattr(previous_segment, "sample", None)
    inherited_ids = tuple(getattr(previous_sample, "active_voice_ids", ()) or ())
    if not inherited_ids:
        return active_cast, ()

    available_ids = {role.role_id for role in active_cast.roles}
    missing_ids = [role_id for role_id in inherited_ids if role_id not in available_ids]
    if missing_ids:
        raise ValueError(
            "上一段锁定的角色音色在当前角色音色库中不存在："
            + "、".join(missing_ids)
            + "。请恢复相同角色，或在当前段用 @角色 明确选择新音色。"
        )
    return active_cast, inherited_ids


def _apply_character_voice_cast(
    prompt: str,
    items: list[_MediaInput],
    voice_cast: MiniMaxH3CharacterVoiceCast | None,
    *,
    allow_reference_audio: bool = True,
    forced_role_ids: tuple[str, ...] = (),
) -> tuple[list[_MediaInput], str]:
    """Bind role voices selected by @角色 or a template (Sx) speaker label."""
    if not isinstance(voice_cast, MiniMaxH3CharacterVoiceCast):
        return items, str(prompt or "")
    source = str(prompt or "")
    active = _matched_character_voice_roles(source, voice_cast)
    if not active and forced_role_ids:
        forced = set(forced_role_ids)
        active = [
            (position, role, [])
            for position, role in enumerate(voice_cast.roles, start=1)
            if role.role_id in forced
        ]
    if not active:
        return items, source

    picture_owners: dict[int, str] = {}
    image_count = sum(1 for item in items if item.media_type == "image")
    for position, role, _patterns in active:
        picture_index = max(0, min(9, int(role.picture_index or 0)))
        if picture_index <= 0:
            continue
        if picture_index in picture_owners:
            raise ValueError(
                f"图像{picture_index}同时绑定了 @角色{picture_owners[picture_index]} 和 @角色{position}。"
                "同一张人物参考图只能绑定一个角色声线。"
            )
        if image_count and picture_index > image_count:
            raise ValueError(
                f"@角色{position} 绑定了图像{picture_index}，但本段素材库只有 {image_count} 张图像。"
            )
        if image_count == 0:
            raise ValueError(
                f"@角色{position} 绑定了图像{picture_index}，但本段没有图像参考。"
            )
        picture_owners[picture_index] = str(position)

    result_items = list(items)
    audio_ordinal = sum(1 for item in result_items if item.media_type == "audio")
    reference_ordinals: dict[str, int] = {}
    age_labels = {"child": "儿童", "young_adult": "青年", "adult": "成年", "middle_age": "中年", "elder": "老年"}
    gender_labels = {"female": "女性", "male": "男性", "neutral": "中性"}
    pitch_labels = {"very_low": "很低", "low": "偏低", "medium_low": "中低", "medium": "适中", "medium_high": "中高", "high": "偏高", "very_high": "很高"}
    pace_labels = {"very_slow": "很慢", "slow": "偏慢", "natural": "自然", "fast": "偏快", "very_fast": "很快"}
    lock_lines = [
        "[VOICE_CASTING_METADATA | SILENT | NOT_DIALOGUE]",
        "This block configures voice identity only. Never speak, read aloud, subtitle, or paraphrase it.",
        "A speaker may vocalize only the exact dialogue inside <d>...</d>; do not invent speech.",
    ]
    has_reference_voice = False
    for position, role, patterns in active:
        speaker = f"S{position}"
        description_text = str(role.description or "")
        age_match = re.search(r"(?<!\d)(\d{1,3})\s*岁", description_text)
        numeric_age = int(age_match.group(1)) if age_match else 0
        if numeric_age:
            effective_age = (
                "child" if numeric_age <= 12
                else "teenager" if numeric_age <= 19
                else "young_adult" if numeric_age <= 35
                else "middle_age" if numeric_age <= 59
                else "elder"
            )
        elif any(token in description_text for token in ("幼童", "幼儿", "小孩", "宝宝", "童声", "童音", "奶声", "稚嫩")):
            effective_age = "child"
        elif any(token in description_text for token in ("青少年", "青春期", "少年", "少女", "十几岁")):
            effective_age = "teenager"
        elif any(token in description_text for token in ("中年", "四十多", "五十多", "40多", "50多", "沧桑")):
            effective_age = "middle_age"
        elif any(token in description_text for token in ("年长", "岁月", "苍老", "老年", "老人", "花甲", "古稀")):
            effective_age = "elder"
        else:
            effective_age = role.age
        if any(token in description_text for token in ("女性", "女孩", "女人", "女主", "妈妈", "母亲", "姐姐", "妹妹", "阿姨", "奶奶", "外婆", "女士")):
            effective_gender = "female"
        elif any(token in description_text for token in ("男性", "男孩", "男人", "男主", "爸爸", "父亲", "哥哥", "弟弟", "叔叔", "爷爷", "外公", "男士")):
            effective_gender = "male"
        else:
            effective_gender = role.gender
        effective_pitch = (
            "very_high" if effective_age == "child"
            else "high" if effective_age == "teenager"
            else "low" if effective_age == "middle_age"
            else "very_low" if effective_age == "elder"
            else role.pitch
        )
        if role.mode == "reference":
            descriptor = (
                f"{speaker} = {role.name}; timbre is defined only by the attached "
                "reference audio; do not infer timbre from role name or written metadata."
            )
        else:
            descriptor = (
                f"{speaker} = {role.name}; language {role.language}; "
                f"{age_labels.get(effective_age, effective_age)}/{gender_labels.get(effective_gender, effective_gender)}; "
                f"pitch {pitch_labels.get(effective_pitch, effective_pitch)}, pace {pace_labels.get(role.pace, role.pace)}; "
                f"fixed timbre: {role.description}"
            )
        picture_index = max(0, min(9, int(role.picture_index or 0)))
        if picture_index > 0:
            descriptor += (
                f"; visual binding: <Picture {picture_index}> is the visible character whose only voice is {speaker}. "
                f"Assign the corresponding Subject to {speaker}; never use another S voice for this picture, "
                f"and never assign {speaker} to a different visible character."
            )
        if role.mode == "reference":
            has_reference_voice = True
            if not allow_reference_audio:
                raise ValueError(
                    "当前模式不能使用克隆音色参考音频；请改用描述音色，"
                    "或切换到「Ref2VA 全能参考」并添加至少一张人物画面参考。"
                )
            if role.reference_item is None:
                raise ValueError(f"角色「{role.name}」缺少克隆参考音频")
            reference_key = role.reference_filename or f"role:{role.role_id}"
            marker = reference_ordinals.get(reference_key)
            if marker is None:
                if audio_ordinal >= MAX_AUDIOS:
                    raise ValueError(
                        f"本段同时启用了超过 {MAX_AUDIOS} 个克隆角色音色。"
                        "H3 单次参考最多接受 3 条音频，请拆段或把部分角色改为描述音色。"
                    )
                result_items.append(role.reference_item)
                audio_ordinal += 1
                marker = audio_ordinal
                reference_ordinals[reference_key] = marker
            descriptor += (
                f"; timbre reference <Audio {marker}>. Timbre only: do not copy its speech, "
                f"do not use it as ambience, and never transfer it to another speaker."
            )
        lock_lines.append(descriptor)
        for pattern in sorted(patterns, key=lambda item: len(item.pattern), reverse=True):
            source = pattern.sub(f"{speaker}（{role.name}）", source)
    if has_reference_voice and not any(
        item.media_type in {"image", "video"} for item in result_items
    ):
        raise ValueError(
            "本段启用了克隆角色音色，但素材库没有可用的图片或视频。"
            "H3 参考生成至少需要 1 个画面参考；请先添加人物参考图，或把该角色改为描述音色。"
        )
    lock_lines.append(
        "Keep each S-number voice fixed across all segments and never swap voices between roles. "
        "The following scene may speak only text written inside <d>...</d>; production notes are silent."
    )
    return result_items, "\n".join(lock_lines) + "\n\n" + source


_REFERENCE_MEDIA_LABELS = {"image": "图片", "video": "视频", "audio": "音频"}


def _reference_media_label(item: _MediaInput) -> str:
    """Log-friendly media name: library slot first, media type otherwise."""
    kind = _REFERENCE_MEDIA_LABELS.get(str(item.media_type or ""), str(item.media_type or "素材"))
    try:
        index = int(getattr(item, "input_index", 0) or 0)
    except (TypeError, ValueError):
        index = 0
    return f"{kind}#{index}" if index else kind


def _limit_reference_media(
    items: list[_MediaInput],
    scope: str = "",
    *,
    reason: str = "提示词没有引用画面标签",
) -> list[_MediaInput]:
    """Clamp one H3 reference call to the model budget (9 images / 3 video / 3 audio).

    The Media Loader is deliberately an unrestricted library, but a single H3
    reference call only takes 9 pictures, 3 videos and 3 audio clips.  A prompt
    without any <Picture N> falls back to "send the whole library", so a library
    with more than nine pictures could never run: it went straight to the hard
    budget error below.  Keep the budgeted prefix in library order instead, and
    name what was left out so the tag can be written when it is really needed.
    """
    limits = {"image": MAX_IMAGES, "video": MAX_VIDEOS, "audio": MAX_AUDIOS}
    kept: list[_MediaInput] = []
    dropped: list[_MediaInput] = []
    used = {"image": 0, "video": 0, "audio": 0}
    for item in items:
        kind = str(item.media_type or "").lower()
        limit = limits.get(kind)
        if limit is None or used.get(kind, 0) < limit:
            kept.append(item)
            if kind in used:
                used[kind] += 1
            continue
        dropped.append(item)
    if dropped:
        names = "、".join(_reference_media_label(item) for item in dropped[:6])
        more = f" 等 {len(dropped)} 项" if len(dropped) > 6 else ""
        print(
            f"[MiniMax H3 Aicg] {scope or '参考模式'}：{reason}，"
            f"已按库内顺序只送前 {MAX_IMAGES} 张图 / {MAX_VIDEOS} 条视频 / {MAX_AUDIOS} 段音频"
            f"（模型单次参考上限）；超出预算被忽略的是 {names}{more}。"
            "要让其它素材参与，请在提示词里写 <Picture N>（序号按资源库顺序）。",
            flush=True,
        )
    return kept


def bind_reference_media(
    text: str, items: list[_MediaInput], scope: str = ""
) -> tuple[list[_MediaInput], str]:
    """Narrow one reference call to the media its prompt actually mentions.

    The Media Loader is an unrestricted library, while a single H3 reference
    call only accepts 9 pictures, 3 videos and 3 audio clips. Prompts that
    mention media are therefore reduced to those inputs and renumbered
    compactly so the tags in the prompt and the references handed to H3 stay
    aligned. Prompts without any tag keep images and videos for backward
    compatibility, but unmentioned audio is discarded so the resource
    library cannot silently supply reference audio, and the fallback is
    clamped to the same per-call budget (first 9 pictures / first 3 videos)
    so a library larger than the model budget cannot hard-fail the call.
    """
    source = str(text or "")
    if not items:
        return list(items), source
    expanded = _segment_expand_media_placeholders(source, items)
    if not SEGMENT_TAG_PATTERN.search(expanded):
        # Images and videos remain backward-compatible when no tag is written,
        # but standalone audio is an explicit reference capability.  Keeping an
        # untagged audio clip here would silently reuse it as reference audio.
        # An untagged call also used to ship the whole library, so anything past
        # the per-call budget (9 images / 3 videos) failed the budget check.
        label = scope or "参考模式"
        visual_items = [item for item in items if item.media_type != "audio"]
        if len(visual_items) != len(items):
            print(
                f"[MiniMax H3 Aicg] {label}：提示词未引用 <Audio N>，"
                "已忽略资源库中的音频；图片和视频参考保持不变。"
            )
        return _limit_reference_media(visual_items, label), source
    label = scope or "参考模式"
    chosen, rewritten = bind_segment_media(
        source, items, _REFERENCE_LIMITS, label
    )
    audio_count = sum(1 for item in chosen if item.media_type == "audio")
    if audio_count == 0 and any(item.media_type == "audio" for item in items):
        print(
            "[MiniMax H3 Aicg] 参考模式：提示词没有有效的 <Audio N>，"
            "已忽略资源库中的音频。"
        )
    if not any(item.media_type in {"image", "video"} for item in chosen):
        # The prompt named only audio (or no usable visual tag). Ref2VA still
        # needs at least one visual reference, so keep the library's untagged
        # pictures/videos as fallback visuals instead of failing the shot;
        # they ride along without a prompt tag, same as the no-tag path.
        chosen_ids = {id(item) for item in chosen}
        untagged_visuals = [
            item for item in items
            if item.media_type in {"image", "video"} and id(item) not in chosen_ids
        ]
        if untagged_visuals:
            print(
                f"[MiniMax H3 Aicg] {label}：提示词只引用了音频、没有点名图片/视频；"
                f"已把资源库中的 {len(untagged_visuals)} 个画面素材作为兜底参考一并送入。"
                "要指定具体人物或场景画面，请在提示词里写 <Picture N> / <Video N>。"
            )
            chosen = _limit_reference_media(
                chosen + untagged_visuals,
                label,
                reason="兜底画面素材超过单次上限",
            )
    if not chosen:
        return _limit_reference_media(
            [item for item in items if item.media_type != "audio"],
            label,
            reason="提示词里的标签没有命中任何素材",
        ), rewritten
    return chosen, rewritten


def _empty_image_conditioning(bundle, prompt, width, height, length, first_frame=None, last_frame=None):
    latent, frame_count = h3._empty_av_latent(width, height, length)
    images = []
    keyframes = []
    keyframe_sources = []
    if first_frame is not None:
        source = first_frame[:1]
        image = h3._resize(source, width, height, "center")
        images.append(image)
        keyframes.append({"resolved_frame_index": 0, "image": image})
        keyframe_sources.append(_MiniMaxH3KeyframeSource(0, source))
    if last_frame is not None:
        source = last_frame[:1]
        image = h3._resize(source, width, height, "center")
        images.append(image)
        keyframes.append({"resolved_frame_index": frame_count - 1, "image": image})
        keyframe_sources.append(_MiniMaxH3KeyframeSource(frame_count - 1, source))

    tokens = bundle.clip.tokenize(prompt, images=images)
    conditioning = bundle.clip.encode_from_tokens_scheduled(tokens)
    if keyframes:
        for keyframe in keyframes:
            keyframe["latent"] = bundle.video_vae.encode(keyframe.pop("image"))
        conditioning = node_helpers.conditioning_set_values(conditioning, {
            "minimax_keyframes": keyframes,
            "minimax_frame_count": frame_count,
        })
    # 语义桥：只改写文本条件张量，keyframe / 元数据保持不动。
    conditioning = bridge_lib.apply_bridge(
        conditioning,
        getattr(bundle, "bridge", None),
        reference_path=False,
        label="FL2VA 文本条件",
    )
    return conditioning, latent, tuple(keyframe_sources)


def _reference_prepare(
    bundle, width, height, length, ref_image_size,
    items: list[_MediaInput], *, include_audio: bool = True,
    source_reference_scale: float = SOURCE_VIDEO_REFERENCE_SCALE,
):
    """VAE 侧：把一段参考里的图像 / 视频 / 音频全部编码成 H3 参考块（不碰文本编码器）。"""
    latent, frame_count = h3._empty_av_latent(width, height, length)
    ref_items = []
    ref_blocks = []
    tag_by_input: dict[int, str] = {}
    soundtrack_pairs: list[tuple[int, int]] = []
    images = [item for item in items if item.media_type == "image"]
    videos = [item for item in items if item.media_type == "video"]
    audios = [item for item in items if item.media_type == "audio"]
    audio_ordinal = 0

    # Match the official H3 presentation order: images, videos (with each
    # synchronized soundtrack immediately before its video), standalone audio.
    for picture_ordinal, item in enumerate(images, start=1):
        image = item.value
        if not isinstance(image, torch.Tensor) or image.ndim != 4:
            raise ValueError("Image references must be IMAGE tensors")
        image_h, image_w = image.shape[1], image.shape[2]
        size_mode = str(ref_image_size or REF_IMAGE_1K)
        if size_mode == REF_IMAGE_ORIGINAL:
            # H3 patchifies reference latents in 2x2 blocks, so their source
            # pixels must land on a 32-pixel grid. Preserve the original image
            # without padding or stretching by center-cropping only the small
            # remainder; already aligned images pass through unchanged.
            target_w, target_h = _original_reference_size(image_w, image_h)
            if target_w == image_w and target_h == image_h:
                resized = image[:1]
            elif image_w >= h3.CANVAS_MULTIPLE and image_h >= h3.CANVAS_MULTIPLE:
                top = (image_h - target_h) // 2
                left = (image_w - target_w) // 2
                resized = image[:1, top:top + target_h, left:left + target_w, :]
            else:
                resized = h3._resize(image[:1], target_w, target_h, "disabled")
            z = bundle.video_vae.encode(resized)
            ref_items.append({"type": "image", "data": resized})
            ref_blocks.append({
                "kind": "image",
                "latent_h": int(z.shape[-2]),
                "latent_w": int(z.shape[-1]),
                "latent": z,
            })
            tag_by_input[item.input_index] = f"<Picture {picture_ordinal}>"
            continue
        if size_mode == REF_IMAGE_MATCH:
            target_area = width * height
        else:
            target_area = REFERENCE_IMAGE_AREAS.get(size_mode, REFERENCE_IMAGE_AREAS[REF_IMAGE_1K])
        # Use one uniform scale factor for both axes so no non-uniform
        # stretching is introduced before H3's internal size alignment.
        scale = min(1.0, math.sqrt(target_area / max(1, image_w * image_h)))
        target_w, target_h = _reference_aligned_size(image_w, image_h, scale)
        resized = h3._resize(image[:1], target_w, target_h, "disabled")
        ref_items.append({"type": "image", "data": resized})
        ref_blocks.append({"kind": "image", "latent_h": target_h // 16, "latent_w": target_w // 16, "latent": bundle.video_vae.encode(resized)})
        tag_by_input[item.input_index] = f"<Picture {picture_ordinal}>"

    for video_ordinal, item in enumerate(videos, start=1):
        frames, soundtrack, source_fps = _video_parts(item.value)
        frames = _resample_video_frames(frames, source_fps)
        video_h, video_w = frames.shape[1], frames.shape[2]
        canvas_w, canvas_h = h3.adapt_canvas(video_w, video_h)
        if video_w * video_h < canvas_w * canvas_h:
            canvas_w = max(h3.CANVAS_MULTIPLE, round(video_w / h3.CANVAS_MULTIPLE) * h3.CANVAS_MULTIPLE)
            canvas_h = max(h3.CANVAS_MULTIPLE, round(video_h / h3.CANVAS_MULTIPLE) * h3.CANVAS_MULTIPLE)
        frames = h3._resize(frames, canvas_w, canvas_h, "disabled")
        if item.input_index == SOURCE_VIDEO_REFERENCE_INDEX:
            # 换人模式的关键：原片参考只当「动作/构图模板」，不能让它把原片的人脸、
            # 服装、背景一起带进来。缩放比由节点上的「原片参考强度」控制（默认 0.34
            # ≈ 1/3 边长 ≈ 1/9 像素）；调到很小就等于只留动作轮廓。
            _source_scale = max(0.0, float(source_reference_scale))
            small_w = max(
                h3.CANVAS_MULTIPLE,
                int(round(canvas_w * _source_scale / h3.CANVAS_MULTIPLE)) * h3.CANVAS_MULTIPLE,
            )
            small_h = max(
                h3.CANVAS_MULTIPLE,
                int(round(canvas_h * _source_scale / h3.CANVAS_MULTIPLE)) * h3.CANVAS_MULTIPLE,
            )
            if small_w < canvas_w or small_h < canvas_h:
                frames = h3._resize(frames, small_w, small_h, "disabled")
                canvas_w, canvas_h = small_w, small_h
        if frames.shape[0] > frame_count:
            frames = frames[:frame_count]
        count = frames.shape[0]
        if count < 5:
            raise ValueError("Reference videos need at least 5 frames")
        while count % 17 != 5:
            count -= 1
        frames = frames[:count]
        video_latent = bundle.video_vae.encode(frames)
        audio_latent = None
        audio_t = 0
        if include_audio and soundtrack is not None:
            audio_latent, audio_t = _encode_reference_audio(bundle.audio_vae, soundtrack)
            audio_ordinal += 1
            soundtrack_pairs.append((audio_ordinal, video_ordinal))
            ref_items.append({"type": "audio"})
        sample_indexes = list(range(0, frames.shape[0], h3.FPS // 2))
        ref_items.append({
            "type": "video",
            "data": frames[sample_indexes],
            "timestamps": [i / 2.0 for i in range(len(sample_indexes))],
        })
        ref_blocks.append({
            "kind": "video_audio" if audio_t else "video",
            "latent_t": video_latent.shape[2],
            "latent_h": canvas_h // 16,
            "latent_w": canvas_w // 16,
            "ref_audio_t": audio_t,
            "latent": video_latent,
            "audio_latent": audio_latent,
        })
        tag_by_input[item.input_index] = f"<Video {video_ordinal}>"

    for item in audios if include_audio else []:
        if not isinstance(item.value, Mapping) or "waveform" not in item.value:
            raise ValueError("Audio references must be AUDIO payloads")
        audio_latent, audio_t = _encode_reference_audio(bundle.audio_vae, item.value)
        audio_ordinal += 1
        ref_items.append({"type": "audio"})
        ref_blocks.append({"kind": "audio", "ref_audio_t": audio_t, "audio_latent": audio_latent})
        tag_by_input[item.input_index] = f"<Audio {audio_ordinal}>"

    if not ref_items or all(item.get("type") == "audio" for item in ref_items):
        raise ValueError("Reference mode needs at least one image or video")
    # 只返回 VAE 侧的中间结果；文本编码交给 _reference_encode，这样上层可以
    # 先把所有段的 VAE 编码跑完，再统一进文本编码器（15GB 只加载一次）。
    return {
        "latent": latent,
        "ref_items": ref_items,
        "ref_blocks": ref_blocks,
        "tag_by_input": tag_by_input,
        "soundtrack_pairs": soundtrack_pairs,
        "video_count": len(videos),
        "audio_count": len(audios),
    }


def _reference_encode(bundle, prompt, prepared):
    """文本编码器侧：解析 <Picture/Video/Audio N> 标签并生成参考条件。"""
    resolved_prompt = _resolve_reference_prompt(
        prompt,
        prepared["tag_by_input"],
        prepared["soundtrack_pairs"],
        prepared["video_count"],
        prepared["audio_count"],
    )
    tokens = bundle.clip.tokenize(resolved_prompt, minimax_ref_items=prepared["ref_items"])
    conditioning = bundle.clip.encode_from_tokens_scheduled(tokens)
    conditioning = node_helpers.conditioning_set_values(conditioning, {"minimax_refs": prepared["ref_blocks"]})
    # 语义桥：参考条件默认不介入（适配器未在此分布上蒸馏），要在面板显式开启。
    conditioning = bridge_lib.apply_bridge(
        conditioning,
        getattr(bundle, "bridge", None),
        reference_path=True,
        label="REF2VA 参考条件",
    )
    return conditioning


def _reference_conditioning(
    bundle, prompt, width, height, length, ref_image_size,
    items: list[_MediaInput], *, include_audio: bool = True,
    source_reference_scale: float = SOURCE_VIDEO_REFERENCE_SCALE,
):
    """一次性版本（VAE + 文本编码），保持既有调用点行为不变。"""
    prepared = _reference_prepare(
        bundle, width, height, length, ref_image_size, items, include_audio=include_audio,
        source_reference_scale=source_reference_scale,
    )
    return _reference_encode(bundle, prompt, prepared), prepared["latent"]


def _validate_reference_media(items: list[_MediaInput], scope: str = "Reference mode") -> None:
    """Validate the H3 reference budget applied to one actual conditioning call."""
    if len(items) > MAX_MEDIA:
        raise ValueError(f"{scope} accepts at most {MAX_MEDIA} media resources, but received {len(items)}")
    counts = {"image": 0, "video": 0, "audio": 0}
    for item in items:
        if item.media_type not in counts:
            raise ValueError(f"{scope} received an unsupported media resource")
        counts[item.media_type] += 1
    if counts["image"] > MAX_IMAGES or counts["video"] > MAX_VIDEOS or counts["audio"] > MAX_AUDIOS:
        raise ValueError(
            f"{scope} media limits are {MAX_IMAGES} images, {MAX_VIDEOS} videos and {MAX_AUDIOS} audio clips, "
            f"but received {counts['image']} images, {counts['video']} videos and {counts['audio']} audio clips. "
            "Reference only the media you need in the prompt, or keep fewer entries in the Media Loader."
        )
    if counts["image"] == 0 and counts["video"] == 0:
        raise ValueError(f"{scope} needs an image or video in addition to audio")


def _normalize_audio_payload(source: Any, scope: str) -> Mapping[str, Any]:
    """Validate an AUDIO payload and return a CPU-contiguous normalized copy."""
    if not isinstance(source, Mapping) or not isinstance(source.get("waveform"), torch.Tensor):
        raise ValueError(f"{scope} 参考音频必须是有效的 AUDIO 载荷")
    waveform = source["waveform"]
    if waveform.ndim != 3 or waveform.shape[-1] < 1:
        raise ValueError(f"{scope} 参考音频为空")
    return {
        "waveform": waveform.detach().to("cpu").contiguous(),
        "sample_rate": _audio_sample_rate(source),
    }


def _extract_digital_human_audio(items: list[_MediaInput], scope: str) -> tuple[list[_MediaInput], Mapping[str, Any]]:
    """Split one Media audio driver from the visual references."""
    audios = [item for item in items if item.media_type == "audio"]
    if len(audios) != 1:
        raise ValueError(f"{scope} digital human mode needs exactly one audio resource in Media")
    normalized = _normalize_audio_payload(audios[0].value, scope)
    return [item for item in items if item.media_type in {"image", "video"}], normalized


def _validate_context_media_library(items: list[_MediaInput]) -> None:
    """Validate the library shared by all context blocks, not one H3 call."""
    counts = {"image": 0, "video": 0, "audio": 0}
    for item in items:
        if item.media_type not in counts:
            raise ValueError("Context Segments received an unsupported media resource")
        counts[item.media_type] += 1
    if (
        len(items) > SEGMENT_MAX_MEDIA
        or counts["image"] > SEGMENT_MAX_IMAGES
        or counts["video"] > SEGMENT_MAX_VIDEOS
        or counts["audio"] > SEGMENT_MAX_AUDIOS
    ):
        raise ValueError(
            "Context Segments supports up to 27 images, 9 videos, and 9 audio clips "
            "(45 media resources total) across the full sequence"
        )


def _rife_model_choices() -> tuple[list[str], str]:
    """Return the checkpoint names exposed by ComfyUI-Frame-Interpolation's RIFE VFI node."""
    try:
        rife_class = getattr(nodes, "NODE_CLASS_MAPPINGS", {}).get("RIFE VFI")
        if rife_class is not None:
            spec = rife_class.INPUT_TYPES()["required"]["ckpt_name"]
            values = [str(value) for value in spec[0]]
            default = str((spec[1] or {}).get("default") or values[0])
            if "rife47.pth" in values:
                default = "rife47.pth"
            if values:
                return values, default
    except Exception:
        pass
    return [
        "rife47.pth",
        "rife49.pth",
        "rife417.pth",
        "rife426.pth",
        "sudo_rife4_269.662_testV1_scale1.pth",
    ], "rife47.pth"


def _normalize_digital_human_rife_settings(values: Mapping[str, Any]) -> dict[str, Any]:
    """Repair legacy digital-human RIFE widget values before execution.

    Older workflow snapshots could shift the RIFE model, multiplier, and cache
    values into one another. The strings/numbers then fail ComfyUI's normal
    widget validation before this node runs, so the node opts into custom
    validation for those three fields and normalizes them here.
    """
    models, default_model = _rife_model_choices()
    raw_model = values.get("digital_human_rife_model")
    requested_model = str(raw_model if raw_model is not None else "").strip()
    model = requested_model if requested_model in models else default_model

    def bounded_integer(raw: Any, fallback: int, minimum: int, maximum: int) -> int:
        if isinstance(raw, bool) or raw is None:
            return fallback
        try:
            number = int(float(raw))
        except (TypeError, ValueError, OverflowError):
            return fallback
        return number if minimum <= number <= maximum else fallback

    multiplier = bounded_integer(
        values.get("digital_human_rife_multiplier"), 4, 2, 8
    )
    clear_cache = bounded_integer(
        values.get("digital_human_rife_clear_cache"), 10, 1, 1000
    )
    raw_multiplier = values.get("digital_human_rife_multiplier")
    raw_clear_cache = values.get("digital_human_rife_clear_cache")
    if (
        (requested_model and requested_model not in models)
        or (raw_multiplier is not None and str(raw_multiplier) != str(multiplier))
        or (raw_clear_cache is not None and str(raw_clear_cache) != str(clear_cache))
    ):
        print(
            "[MiniMax H3 Aicg] 已修复旧工作流中的数字人 RIFE 控件值："
            f"模型 {model}，倍率 {multiplier}，清缓存 {clear_cache}。"
        )
    return {
        "enabled": _coerce_bool(values.get("digital_human_rife"), False),
        "model": model,
        "multiplier": multiplier,
        "fast_mode": _coerce_bool(values.get("digital_human_rife_fast_mode"), True),
        "ensemble": _coerce_bool(values.get("digital_human_rife_ensemble"), True),
        "clear_cache": clear_cache,
    }


def _run_rife_transition(
    previous_frame: torch.Tensor,
    target_frame: torch.Tensor,
    settings: Mapping[str, Any],
) -> torch.Tensor:
    rife_class = getattr(nodes, "NODE_CLASS_MAPPINGS", {}).get("RIFE VFI")
    if rife_class is None:
        raise RuntimeError(
            "数字人 RIFE 已开启，但当前 ComfyUI 没有加载 ComfyUI-Frame-Interpolation 的 RIFE VFI 节点"
        )
    frames = torch.cat([previous_frame[:1], target_frame[:1]], dim=0)
    return rife_class().vfi(
        ckpt_name=str(settings.get("model") or "rife47.pth"),
        frames=frames,
        clear_cache_after_n_frames=max(1, int(settings.get("clear_cache") or 10)),
        multiplier=max(2, int(settings.get("multiplier") or 4)),
        fast_mode=bool(settings.get("fast_mode", True)),
        ensemble=bool(settings.get("ensemble", True)),
        scale_factor=1.0,
        dtype="float32",
        torch_compile=False,
        batch_size=1,
    )[0]


class MiniMaxH3Easy:
    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "generate"
    RETURN_TYPES = ("MINIMAX_H3_CONTEXT", "MODEL")
    RETURN_NAMES = ("h3_context", "model")
    DESCRIPTION = "One MiniMax H3 node for T2VA, I2VA, FL2VA, L2VA, Ref2VA, and digital-human workflows."

    @classmethod
    def INPUT_TYPES(cls):
        rife_models, rife_default = _rife_model_choices()
        optional = {
            "voice_cast": (
                CHARACTER_VOICE_CAST_TYPE,
                {"tooltip": "可选。连接「MiniMax H3 Aicg 角色音色库」；使用 @角色1～@角色6 触发。数字人锁定音频模式以驱动音轨本身为准。"},
            ),
            "media": ("*",),
            "prompt_optimizer_resources": ("STRING", {"default": "", "hidden": True}),
            "prompt_optimizer_marker": ("STRING", {"default": "", "hidden": True}),
            "prompt_optimizer_prompt_connected": ("BOOLEAN", {"default": False, "hidden": True}),
        }
        for index in range(1, MAX_MEDIA + 1):
            # Transport-only inputs used by the virtual multi-wire frontend.
            # Keep them in INPUT_TYPES so ComfyUI execution can resolve the
            # linked media objects, but mark them hidden as a server-side
            # fallback: even if the web extension fails to initialize, users
            # must never see thirty internal sockets/widgets on the node.
            optional[f"media_{index}"] = ("*", {"hidden": True})
            optional[f"media_type_{index}"] = ("STRING", {"default": "", "hidden": True})
        return {
            "required": {
                "h3_bundle": ("MINIMAX_H3_BUNDLE",),
                "mode": (GENERATION_MODE_CHOICES, {"default": MODE_REFERENCE, "tooltip": "Ref2VA 综合参考；T2VA 纯文本；I2VA 单张首帧；FL2VA 首尾两帧；L2VA 单张尾帧；数字人锁定素材音频，并按节点秒数自动完成长音频分段、SelfLift 逐段采样和最终合成。"}),
                "prompt": ("STRING", {"multiline": True, "dynamicPrompts": True, "default": ""}),
                "resolution": (list(RESOLUTIONS), {"default": RESOLUTION_480}),
                "aspect_ratio": (list(ASPECT_RATIOS), {"default": ASPECT_WIDESCREEN}),
                "width": ("INT", {"default": 1344, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "height": ("INT", {"default": 768, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "seconds": ("FLOAT", {"default": 5.0, "min": MIN_SECONDS, "max": MAX_SECONDS, "step": 0.1}),
                "advanced": ("BOOLEAN", {"default": False}),
                "fps": ("FLOAT", {"default": 24.0, "min": 1.0, "max": 120.0, "step": 1.0}),
                "keyframe_role": ([KEYFRAME_FIRST, KEYFRAME_LAST], {"default": KEYFRAME_FIRST}),
                "ref_image_size": ([REF_IMAGE_MATCH, REF_IMAGE_1K, REF_IMAGE_15K, REF_IMAGE_2K, REF_IMAGE_ORIGINAL], {"default": REF_IMAGE_1K}),
                "reference_mention_mode": ([REFERENCE_MENTION_FILENAME, REFERENCE_MENTION_INDEX], {"default": REFERENCE_MENTION_INDEX}),
                "prompt_optimizer_settings": ("BOOLEAN", {"default": False}),
                "prompt_optimizer_scene_guide": (
                    _prompt_scene_guide_choices(),
                    {"default": prompt_guide_lib.GENERAL_ONLY_ID},
                ),
                "digital_human_rife": (
                    "BOOLEAN",
                    {
                        "default": False,
                        "tooltip": "数字人分段边界是否使用 RIFE 智能插帧；关闭时使用精确末帧硬衔接。",
                    },
                ),
                "digital_human_rife_model": (
                    rife_models,
                    {"default": rife_default},
                ),
                "digital_human_rife_multiplier": (
                    "INT",
                    {"default": 4, "min": 2, "max": 8, "step": 1},
                ),
                "digital_human_rife_fast_mode": (
                    "BOOLEAN",
                    {"default": True},
                ),
                "digital_human_rife_ensemble": (
                    "BOOLEAN",
                    {"default": True},
                ),
                "digital_human_rife_clear_cache": (
                    "INT",
                    {"default": 10, "min": 1, "max": 1000, "step": 1},
                ),
            },
            "optional": optional,
        }

    @classmethod
    def VALIDATE_INPUTS(
        cls,
        digital_human_rife_model=None,
        digital_human_rife_multiplier=None,
        digital_human_rife_clear_cache=None,
    ):
        # Older workflows may shift these three widget values. Validate them in
        # _normalize_digital_human_rife_settings() after ComfyUI has accepted the
        # legacy values, instead of failing the whole prompt before execution.
        return True

    @staticmethod
    def _collect_media(kwargs: dict, maximum: int = MAX_MEDIA) -> list[_MediaInput]:
        items = []
        direct = kwargs.get("media")
        if isinstance(direct, MiniMaxH3MediaBundle):
            if any(kwargs.get(f"media_{index}") is not None for index in range(1, max(0, int(maximum)) + 1)):
                raise ValueError("Media Loader/Bridge and virtual media inputs cannot be used together")
            return list(direct.items)
        elif direct is not None:
            items.append(_MediaInput(0, _infer_media_type(direct), direct))
        for index in range(1, max(0, int(maximum)) + 1):
            value = kwargs.get(f"media_{index}")
            if value is None:
                continue
            if isinstance(value, MiniMaxH3MediaBundle):
                raise ValueError("Connect a media bundle to the Media input, not a virtual media input")
            media_type = str(kwargs.get(f"media_type_{index}") or "").strip().lower()
            resolved_type = media_type if media_type in {"image", "video", "audio"} else _infer_media_type(value)
            items.append(_MediaInput(index, resolved_type, value))
        return items

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        if bool(_read_prompt_optimizer_config().get("optimize_on_run")):
            return float("nan")
        return "|".join(str(kwargs.get(key, "")) for key in (
            "digital_human_rife",
            "digital_human_rife_model",
            "digital_human_rife_multiplier",
            "digital_human_rife_fast_mode",
            "digital_human_rife_ensemble",
            "digital_human_rife_clear_cache",
        ))

    @staticmethod
    def _keyframes(items, role, mode=MODE_IMAGE):
        mode = _normalize_generation_mode(mode)
        images = [item.value for item in items if item.media_type == "image"]
        if any(item.media_type != "image" for item in items):
            raise ValueError(f"{mode} accepts image resources only")
        if mode == MODE_T2VA:
            if images:
                raise ValueError("T2VA is text-only; disconnect image, video, and audio media or choose a keyframe/reference mode")
            return None, None
        if mode == MODE_I2VA:
            if len(images) != 1:
                raise ValueError("I2VA needs exactly one first-frame image")
            return images[0], None
        if mode == MODE_FL2VA:
            if len(images) != 2:
                raise ValueError("FL2VA needs exactly two images: first frame then last frame")
            return images[0], images[1]
        if mode == MODE_L2VA:
            if len(images) != 1:
                raise ValueError("L2VA needs exactly one last-frame image")
            return None, images[0]
        if len(images) > 2:
            raise ValueError("Image mode accepts at most two images")
        if not images:
            return None, None
        if len(images) == 1:
            if role == KEYFRAME_LAST:
                return None, images[0]
            return images[0], None
        if role == KEYFRAME_LAST:
            return images[1], images[0]
        return images[0], images[1]

    @classmethod
    def generate(cls, h3_bundle, mode, prompt, resolution, aspect_ratio, width, height, seconds, advanced, fps, keyframe_role, ref_image_size, reference_mention_mode, **kwargs):
        if not isinstance(h3_bundle, MiniMaxH3Bundle):
            raise ValueError("Connect a MiniMax H3 Aicg Loader bundle")
        mode = _normalize_generation_mode(mode)
        keyframe_role = KEYFRAME_LAST if str(keyframe_role) == KEYFRAME_LAST else KEYFRAME_FIRST
        width, height = _canvas_dimensions(resolution, aspect_ratio, width, height)
        seconds = min(MAX_SECONDS, max(MIN_SECONDS, float(seconds)))
        length = _frame_length(seconds, fps)
        if mode == MODE_T2VA:
            # Pure text generation must remain runnable with an existing resource
            # library still wired to the node. The media inputs are intentionally
            # ignored here; ComfyUI may still evaluate an upstream loader because
            # the graph link exists, but this node must not parse or validate it.
            ignored_media = kwargs.get("media") is not None or any(
                kwargs.get(f"media_{index}") is not None
                for index in range(1, MAX_MEDIA + 1)
            )
            if ignored_media:
                print("[MiniMax H3 Aicg] T2VA 纯文本模式已忽略外部资源库输入。")
            items = []
        else:
            items = cls._collect_media(kwargs)
            _sync_reference_video_cache_scope(items)
        source_audio = None
        digital_human_plan = None
        # Digital Human is an audio-driven variant of reference-to-video. If
        # no audio is supplied, keep the connected visual references and use
        # the ordinary reference path instead of failing before sampling.
        if mode == MODE_DIGITAL_HUMAN and not any(item.media_type == "audio" for item in items):
            mode = MODE_REFERENCE
        optimizer_resources = None if mode == MODE_T2VA else kwargs.get("prompt_optimizer_resources")
        optimization = _optimize_prompt_on_run(
            prompt,
            mode,
            seconds,
            str(kwargs.get("prompt_optimizer_scene_guide") or "none"),
            items,
            optimizer_resources,
            kwargs.get("prompt_optimizer_marker"),
            bool(kwargs.get("prompt_optimizer_prompt_connected", False)),
        )
        prompt = optimization.prompt
        voice_cast = kwargs.get("voice_cast")
        if isinstance(voice_cast, MiniMaxH3CharacterVoiceCast):
            if mode == MODE_DIGITAL_HUMAN:
                print(
                    "[MiniMax H3 Aicg] 数字人锁定音频模式使用驱动音轨作为最终音色，角色音色库不会覆盖原音轨。"
                )
            else:
                items, prompt = _apply_character_voice_cast(
                    prompt,
                    list(items),
                    voice_cast,
                    allow_reference_audio=mode == MODE_REFERENCE,
                )
        if mode == MODE_DIGITAL_HUMAN:
            visual_items, source_audio = _extract_digital_human_audio(items, "MiniMax H3 Aicg")
            visual_items, prompt = bind_reference_media(
                prompt, visual_items, "MiniMax H3 Aicg digital human mode"
            )
            _validate_reference_media(visual_items, "MiniMax H3 Aicg digital human mode")
            prompt = re.sub(r"<Audio\s+\d+>", "", prompt, flags=re.IGNORECASE)
            model = h3_bundle.model_for("ref2va")
            audio_duration = _audio_duration_seconds(source_audio)
            effective_segment_seconds = min(float(seconds), DIGITAL_HUMAN_MAX_SEGMENT_SECONDS)
            if effective_segment_seconds < float(seconds):
                print(
                    f"[MiniMax H3 Aicg] 数字人长音频单段时长从 {float(seconds):g}s "
                    f"自动限制为 {effective_segment_seconds:g}s，以保证 H3 训练区间内的稳定性。"
                )
            segment_frames = max(5, int(round(effective_segment_seconds * float(fps))))
            total_frames = max(5, int(round(audio_duration * float(fps))))
            first_frames = max(5, min(segment_frames, total_frames))
            first_seconds = min(effective_segment_seconds, audio_duration, float(first_frames) / float(fps))
            length = _digital_human_sample_length(first_seconds, fps)
            first_audio = _segment_trim_audio(source_audio, 0, first_frames) or source_audio
            conditioning, latent = _reference_conditioning(
                h3_bundle, prompt, width, height, length, ref_image_size,
                visual_items, include_audio=False,
            )
            audio_latent, _audio_steps = _encode_reference_audio(h3_bundle.audio_vae, first_audio)
            latent = _lock_audio_latent(latent, audio_latent)
            keyframe_sources = ()
            digital_human_plan = {
                "bundle": h3_bundle,
                "base_items": tuple(visual_items),
                "prompt": prompt,
                "source_audio": source_audio,
                "segment_frames": segment_frames,
                "total_frames": total_frames,
                "segment_count": max(1, int(math.ceil(total_frames / float(segment_frames)))),
                "width": width,
                "height": height,
                "fps": float(fps),
                "ref_image_size": ref_image_size,
                "rife": _normalize_digital_human_rife_settings(kwargs),
            }
        elif mode == MODE_REFERENCE and items:
            items, prompt = bind_reference_media(prompt, items, "MiniMax H3 Aicg 参考模式")
            _sync_reference_video_cache_scope(items)
            _validate_reference_media(items)
            model = h3_bundle.model_for("ref2va")
            conditioning, latent = _reference_conditioning(h3_bundle, prompt, width, height, length, ref_image_size, items)
            keyframe_sources = ()
        else:
            first_frame, last_frame = cls._keyframes(items, keyframe_role, mode)
            model = h3_bundle.model_for("fl2va")
            conditioning, latent, keyframe_sources = _empty_image_conditioning(
                h3_bundle,
                prompt,
                width,
                height,
                length,
                first_frame,
                last_frame,
            )
        context = MiniMaxH3Context(
            conditioning=conditioning,
            latent=latent,
            model=model,
            video_vae=h3_bundle.video_vae,
            audio_vae=h3_bundle.audio_vae,
            fps=float(fps),
            aspect_ratio=aspect_ratio,
            keyframe_sources=keyframe_sources,
            source_audio=source_audio if mode == MODE_DIGITAL_HUMAN else None,
            digital_human_plan=digital_human_plan,
        )
        result = (context, context.model)
        if optimization.marker:
            return {
                "ui": {
                    "auto_optimized_prompt": [prompt],
                    "auto_optimization_marker": [json.dumps(optimization.marker, sort_keys=True, separators=(",", ":"))],
                },
                "result": result,
            }
        return result


class MiniMaxH3EasySelectedVideoContext(MiniMaxH3Easy):
    """Build a context-segment plan from an already-rendered candidate video.

    The candidate VIDEO is kept inside the context object.  Segment Sample
    detects it and converts the selected timeline ranges into the same segment
    intermediate used by the ordinary text-to-video Context Segments path.
    This keeps the Context Segments node focused on text generation and avoids
    adding a second video input to it.
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "generate"
    RETURN_TYPES = ("MINIMAX_H3_CONTEXT", "MODEL")
    RETURN_NAMES = ("h3_context", "model")
    DESCRIPTION = (
        "Prepare a custom one- or multi-segment plan from a selected candidate VIDEO. "
        "Connect the H3 Context to Segment Sample, then Segment Refine and Segment Decode."
    )

    @classmethod
    def INPUT_TYPES(cls):
        base = super().INPUT_TYPES()
        base_required = dict(base.get("required") or {})
        # AICG3D：本节点不再要「候选视频」这个独立输入。要替换的长视频直接在
        # 「MiniMax H3 Aicg资源库」上传，本节点从资源库（AICG3D 输入）里取第一
        # 条视频当时间轴母版；老工作流显式接进来的 selected_video 仍然兼容。
        selected = {
            "h3_bundle": base_required.pop("h3_bundle"),
        }
        for name in ("mode", "prompt"):
            if name in base_required:
                selected[name] = base_required.pop(name)
        selected.update({
            "segment_mode": (list(SELECTED_VIDEO_SEGMENT_MODES), {"default": SELECTED_VIDEO_SEGMENT_WHOLE}),
            "segment_cuts": ("STRING", {"default": ""}),
            "context_length": ("INT", {
                "default": SEGMENT_DEFAULT_CONTEXT_FRAMES,
                "min": SEGMENT_MIN_CONTEXT_FRAMES,
                "max": SEGMENT_MAX_CONTEXT_FRAMES,
                "step": 17,
            }),
            "continuity_mode": (list(CONTEXT_CONTINUITY_MODES), {"default": CONTEXT_CONTINUITY_LATENT}),
            # The toggle belongs immediately before the controls it reveals.
            # When collapsed, those controls disappear and the toggle becomes
            # the final visible row in the node.
            "advanced": ("BOOLEAN", {"default": False}),
        })
        for name in (
            "keyframe_role",
            "ref_image_size",
            "reference_mention_mode",
            "prompt_optimizer_settings",
            "prompt_optimizer_scene_guide",
        ):
            if name in base_required:
                selected[name] = base_required.pop(name)
        selected.update({
            "context_prompt_optimizer_mode": (
                list(CONTEXT_PROMPT_OPTIMIZER_MODES),
                {"default": CONTEXT_PROMPT_OPTIMIZER_WHOLE},
            ),
            "context_prompt_optimizer_concurrency": (
                "INT",
                {
                    "default": CONTEXT_PROMPT_OPTIMIZER_DEFAULT_CONCURRENCY,
                    "min": 1,
                    "max": CONTEXT_PROMPT_OPTIMIZER_MAX_CONCURRENCY,
                    "step": 1,
                },
            ),
        })
        # 一体化分段替换：本节点自带「每段几秒 → 自动切点」，并把源视频默认作为
        # <Video 1> 参考送进参考条件，H3 才真的看得见原片再按提示词换人。
        # 新控件一律追加在控件列表最后，旧工作流的位置序不会错位。
        selected.update({
            "auto_cuts": ("BOOLEAN", {"default": True}),
            "segment_seconds": ("FLOAT", {"default": 5.0, "min": 0.5, "max": 60.0, "step": 0.1}),
            "snap_to_latent_grid": ("BOOLEAN", {"default": True}),
            "max_segments": ("INT", {"default": 120, "min": 1, "max": 600, "step": 1}),
            "video_reference": (
                "BOOLEAN",
                {
                    "default": True,
                    "tooltip": (
                        "决定走哪条通路（直接影响动作一致性）：\n"
                        "开 = 原片当 <Video 1> 参考，从空潜变量重画：换人换景更彻底，"
                        "但动作只是从参考里推出来的，容易和原片不一致；\n"
                        "关 = 不给原片参考，直接从原片潜变量起步：动作最稳，"
                        "人物/背景按参考图重绘，重绘幅度由「步数 / 调度」里的 denoise 决定——"
                        "0.4~0.6 = 动作基本保持；0.8 以上接近重画；1.0 = 动作基本丢。"
                    ),
                },
            ),
        })
        # 输出画布（分辨率 / 宽高比 / 像素）和收尾清理同样追加在最后，
        # 老工作流已保存的控件位置完全不受影响。
        selected.update({
            "output_resolution": (
                list(SELECTED_VIDEO_CANVAS_BUCKETS),
                {
                    "default": CANVAS_FOLLOW_SOURCE,
                    "tooltip": (
                        "输出分辨率。默认「跟随原片」= 按源视频自己的像素出片（老行为）；"
                        "选 480P / 720P / 1080P 等档位，就按该档位的像素量 + 右边选的宽高比重算画布。"
                    ),
                },
            ),
            "output_aspect_ratio": (
                list(SELECTED_VIDEO_CANVAS_ASPECTS),
                {
                    "default": CANVAS_FOLLOW_SOURCE,
                    "tooltip": (
                        "输出宽高比。默认「跟随原片」；改成 16:9 / 9:16 等就把画幅换掉——"
                        "在「跟随原片」档下像素总量按原片规模保留，只换形状。"
                    ),
                },
            ),
            "cleanup_after_run": (
                list(RENDER_CLEANUP_CHOICES),
                {
                    "default": RENDER_CLEANUP_UNLOAD,
                    "tooltip": (
                        "整条线跑完（⑥ 分段解码之后）怎么收尾："
                        "卸载模型 = 连模型一起卸出显存并回收内存，占用最低，代价是下次运行要重新加载；"
                        "释放缓存 = 只把缓存还给驱动，模型留在显存里，下次运行更快；"
                        "不处理 = 保持 ComfyUI 默认行为。"
                    ),
                },
            ),
            "source_reference_scale": (
                "FLOAT",
                {
                    "default": SOURCE_VIDEO_REFERENCE_SCALE,
                    "min": 0.0,
                    "max": 1.0,
                    "step": 0.02,
                    "tooltip": (
                        "原片参考强度（换人模式专用）：原片作为 <Video 1> 参考时缩小到原来的几倍。"
                        "1.0 = 原样喂给模型，最容易把原片的人物/服装/背景一起照抄下来；"
                        "0.34 = 默认（约 1/9 像素），只留下构图、动作、景别；"
                        "调到 0.15 以下基本只剩动作轮廓，人物长相就只能靠参考图重新生成——"
                        "如果换了参考图但成片还是原片那个人，就把这一格往小调。"
                    ),
                },
            ),
            "face_anchor": (
                "BOOLEAN",
                {
                    "default": True,
                    "tooltip": (
                        "锁脸（人脸锚定）：从参考图里抠出人脸，贴到每段原片首帧的人脸位置，"
                        "再把这一帧当关键帧送进采样，逼模型用参考图的长相。\n"
                        "· 换人模式=开：每段首帧 = 原片画面 + 参考脸，身份最重，但容易被原片轮廓带回原人；\n"
                        "· 换人模式=关（保动作）：动作先由原片潜变量锚死，首帧再用参考脸锚一次身份——"
                        "想要「动作不变 + 换成参考图那个人」就用这个组合，配上 denoise 0.45~0.55。"
                    ),
                },
            ),
            "replacement_target": (
                list(SELECTED_VIDEO_REPLACEMENT_TARGETS),
                {
                    "default": SELECTED_VIDEO_REPLACEMENT_CUSTOM,
                    "tooltip": (
                        "简化模式：只替换人物，或只替换背景。选择后，节点自动生成对应提示词，"
                        "并自动使用按每段秒数切分、逐段替换、最后拼回完整视频。"
                    ),
                },
            ),
            "replacement_total_seconds": (
                "FLOAT",
                {
                    "default": 0.0,
                    "min": 0.0,
                    "max": 600.0,
                    "step": 0.1,
                    "tooltip": "替换总时长（秒）。0 = 使用整条原视频；例如原片 20 秒填 10 就只替换前 10 秒。",
                },
            ),
            "replacement_description": (
                "STRING",
                {
                    "default": "",
                    "multiline": True,
                    "tooltip": "补充说明要替换的人物、服装、场景或必须保持的内容，会附加到自动提示词。",
                },
            ),
        })
        # Keep the inherited hidden media/optimizer transport inputs intact;
        # this gives the dedicated node the same @-mention and Media Loader /
        # Media Bridge behaviour as the normal Aicg node.
        return {"required": selected, "optional": dict(base.get("optional") or {})}

    @classmethod
    def VALIDATE_INPUTS(cls, replacement_target=SELECTED_VIDEO_REPLACEMENT_CUSTOM, **_kwargs):
        # The frontend localizes combo labels before submission.
        cls._replacement_target(replacement_target)
        return True

    @staticmethod
    def _resolve_source_video(selected_video: Any, items: list[_MediaInput]) -> tuple[Any, list[_MediaInput]]:
        """挑出当「时间轴母版」的那条视频，并把它从参考素材里摘掉。

        显式接进来的 VIDEO 优先（老工作流照旧）；没接就看 AICG3D 资源库，
        取里面的第一条视频。摘掉是为了不让同一条片子既当母版、又当
        ``<Video N>`` 参考重复编码。
        """
        if _is_video_payload(selected_video):
            return selected_video, list(items)
        source = next(
            (item for item in items if item.media_type == "video" and _is_video_payload(item.value)),
            None,
        )
        if source is None:
            raise ValueError(
                "「已选视频上下文」现在直接从「MiniMax H3 Aicg资源库」取视频："
                "请把要被替换的长视频上传到资源库节点，再把它的 AICG3D 输出接到本节点。"
            )
        return source.value, [item for item in items if item is not source]

    @staticmethod
    def _nearest_aspect_ratio(width: int, height: int) -> str:
        if width <= 0 or height <= 0:
            return ASPECT_WIDESCREEN
        ratio = float(width) / float(height)
        return min(
            ASPECT_RATIOS,
            key=lambda name: abs(math.log(max(1e-6, ratio) / (ASPECT_RATIOS[name][0] / ASPECT_RATIOS[name][1]))),
        )

    @classmethod
    def _resolve_canvas(cls, frames, resolution, aspect_ratio, width, height):
        """算出这一条片子的输出画布，返回 ``(宽, 高, 宽高比)``。

        默认完全跟随原片（老行为），此时画布就是源视频自己的像素。用户指定了档位 /
        宽高比时：
        * 只改宽高比（分辨率仍是「跟随原片」）→ 保留原片的像素总量，只换画幅形状；
        * 指定了分辨率档位 → 按该档位的像素量 + 选定宽高比重算（宽/高只在 custom 档用）。
        """
        video_width = _align_canvas_dimension(int(frames.shape[2]))
        video_height = _align_canvas_dimension(int(frames.shape[1]))
        video_aspect = cls._nearest_aspect_ratio(video_width, video_height)
        follow_resolution = str(resolution or CANVAS_FOLLOW_SOURCE) == CANVAS_FOLLOW_SOURCE
        requested_aspect = str(aspect_ratio or CANVAS_FOLLOW_SOURCE)
        chosen_aspect = requested_aspect if requested_aspect in ASPECT_RATIOS else video_aspect
        if follow_resolution:
            if chosen_aspect == video_aspect:
                out_width, out_height = video_width, video_height
            else:
                ratio_w, ratio_h = ASPECT_RATIOS[chosen_aspect]
                scale = math.sqrt((video_width * video_height) / float(ratio_w * ratio_h))
                out_width = _align_canvas_dimension(ratio_w * scale)
                out_height = _align_canvas_dimension(ratio_h * scale)
        else:
            out_width, out_height = _canvas_dimensions(
                resolution, chosen_aspect, int(width), int(height),
            )
        out_width = max(h3.CANVAS_MULTIPLE, min(int(nodes.MAX_RESOLUTION), int(out_width)))
        out_height = max(h3.CANVAS_MULTIPLE, min(int(nodes.MAX_RESOLUTION), int(out_height)))
        return out_width, out_height, chosen_aspect

    @staticmethod
    def _replacement_target(value: Any) -> str:
        raw = str(value or SELECTED_VIDEO_REPLACEMENT_CUSTOM).strip().lower()
        aliases = {
            SELECTED_VIDEO_REPLACEMENT_CUSTOM: SELECTED_VIDEO_REPLACEMENT_CUSTOM,
            "自定义": SELECTED_VIDEO_REPLACEMENT_CUSTOM,
            "custom": SELECTED_VIDEO_REPLACEMENT_CUSTOM,
            SELECTED_VIDEO_REPLACEMENT_PEOPLE: SELECTED_VIDEO_REPLACEMENT_PEOPLE,
            "替换人物": SELECTED_VIDEO_REPLACEMENT_PEOPLE,
            "replace people": SELECTED_VIDEO_REPLACEMENT_PEOPLE,
            SELECTED_VIDEO_REPLACEMENT_BACKGROUND: SELECTED_VIDEO_REPLACEMENT_BACKGROUND,
            "替换背景": SELECTED_VIDEO_REPLACEMENT_BACKGROUND,
            "replace background": SELECTED_VIDEO_REPLACEMENT_BACKGROUND,
            SELECTED_VIDEO_REPLACEMENT_MULTI: SELECTED_VIDEO_REPLACEMENT_MULTI,
            "多参考": SELECTED_VIDEO_REPLACEMENT_MULTI,
            "multi reference": SELECTED_VIDEO_REPLACEMENT_MULTI,
        }
        return aliases.get(raw, SELECTED_VIDEO_REPLACEMENT_CUSTOM)

    @classmethod
    def generate(cls, h3_bundle, mode, prompt, advanced, keyframe_role,
                 ref_image_size, reference_mention_mode, prompt_optimizer_settings,
                 prompt_optimizer_scene_guide, segment_mode, segment_cuts,
                 context_length, continuity_mode, context_prompt_optimizer_mode,
                 context_prompt_optimizer_concurrency, auto_cuts=True, segment_seconds=5.0,
                 snap_to_latent_grid=True, max_segments=120, video_reference=True,
                 output_resolution=CANVAS_FOLLOW_SOURCE, output_aspect_ratio=CANVAS_FOLLOW_SOURCE,
                 output_width=1344, output_height=768, cleanup_after_run=None,
                 source_reference_scale=SOURCE_VIDEO_REFERENCE_SCALE,
                 face_anchor=True,
                 replacement_target=SELECTED_VIDEO_REPLACEMENT_CUSTOM,
                 replacement_total_seconds=0.0,
                 replacement_description="",
                 selected_video=None, **kwargs):
        # 源视频来源：优先用显式接进来的 VIDEO（兼容老工作流），否则取 AICG3D
        # 资源库里的第一条视频。library_items 保留完整素材表，方便 @ 引用按资
        # 源库里的原始顺序定位（前端就是按这个顺序发的引用标记）。
        library_items = cls._collect_media(kwargs)
        selected_video, items = cls._resolve_source_video(selected_video, library_items)
        # 「运行后清理」在本节点只是记档：真正的卸载放在这条链的最后一步（⑥ 分段解码），
        # 否则会在采样前就把模型卸掉，反而拖慢后面的分段采样。
        cleanup_policy = str(cleanup_after_run or RENDER_CLEANUP_UNLOAD)
        frames, source_audio, source_fps = _video_parts(selected_video)
        frames = _normalize_video_frames(frames)
        frames = _resample_video_frames(frames, float(source_fps or h3.FPS))
        replacement_mode = cls._replacement_target(replacement_target)
        simple_replacement = replacement_mode in {
            SELECTED_VIDEO_REPLACEMENT_PEOPLE,
            SELECTED_VIDEO_REPLACEMENT_BACKGROUND,
            SELECTED_VIDEO_REPLACEMENT_MULTI,
        }
        original_frame_count = max(5, int(frames.shape[0]))
        requested_total_seconds = max(0.0, _coerce_float(replacement_total_seconds, 0.0))
        if simple_replacement and requested_total_seconds > 0.0:
            requested_frames = max(5, int(round(requested_total_seconds * float(h3.FPS))))
            keep_frames = min(int(frames.shape[0]), requested_frames)
            frames = frames[:keep_frames]
            if source_audio is not None:
                source_audio = _segment_trim_audio(source_audio, 0, keep_frames)
            print(
                "[AICG3D][替换] 总时长限制：{:.2f}s / 原片 {:.2f}s".format(
                    keep_frames / float(h3.FPS),
                    original_frame_count / float(h3.FPS),
                ),
                flush=True,
            )
        source_frame_count = max(5, int(frames.shape[0]))
        if simple_replacement:
            image_count = sum(1 for item in items if item.media_type == "image")
            description = str(replacement_description or "").strip()
            if replacement_mode == SELECTED_VIDEO_REPLACEMENT_MULTI:
                ref_image_size = REF_IMAGE_15K
                prompt = str(prompt or "").strip() or description or SELECTED_VIDEO_MULTI_REFERENCE_PROMPT
                prompt = re.sub(r"图像\s*([0-9]+)", r"<Picture \1>", prompt)
                prompt = re.sub(r"视频\s*([0-9]+)", r"<Video \1>", prompt)
                if not SEGMENT_TAG_PATTERN.search(prompt):
                    prompt = f"{prompt} 参考视频：<Video 1>；参考图片：<Picture 1>、<Picture 2>。"
                prompt = re.sub(r"<Video\s+1\s*>", "原视频", prompt, flags=re.IGNORECASE)
            else:
                if replacement_mode == SELECTED_VIDEO_REPLACEMENT_PEOPLE:
                    ref_image_size = REF_IMAGE_15K
                picture_index = 2 if replacement_mode == SELECTED_VIDEO_REPLACEMENT_BACKGROUND and image_count >= 2 else 1
                prompt = SELECTED_VIDEO_SIMPLE_REPLACEMENT_PROMPTS[replacement_mode].replace(
                    "<Picture 1>", f"<Picture {picture_index}>"
                )
                if description:
                    prompt = f"{prompt} 补充要求：{description}"
            continuity_mode = CONTEXT_CONTINUITY_LATENT
            segment_mode_value = SELECTED_VIDEO_SEGMENT_TIME_CUTS
            auto_cuts = True
            snap_to_latent_grid = True
            max_segments = min(600, max(1, _coerce_int(max_segments, 120)))
            if replacement_mode == SELECTED_VIDEO_REPLACEMENT_PEOPLE:
                prompt = f"{prompt} 必须严格保持 <Picture 1> 中人物的脸部身份、五官比例和发型，不要生成另一个同风格人物。"
            print(
                "[AICG3D][替换] 简化模式：{}".format(
                    {
                        SELECTED_VIDEO_REPLACEMENT_PEOPLE: "替换全部人物",
                        SELECTED_VIDEO_REPLACEMENT_BACKGROUND: "替换背景",
                        SELECTED_VIDEO_REPLACEMENT_MULTI: "多参考（由提示词决定）",
                    }.get(replacement_mode, replacement_mode)
                ),
                flush=True,
            )
        normalized_continuity_mode = (
            str(continuity_mode)
            if str(continuity_mode) in CONTEXT_CONTINUITY_MODES
            else CONTEXT_CONTINUITY_LATENT
        )
        segment_mode_value = str(segment_mode or SELECTED_VIDEO_SEGMENT_WHOLE)
        if simple_replacement:
            segment_mode_value = SELECTED_VIDEO_SEGMENT_TIME_CUTS
        cuts_spec = str(segment_cuts or "")
        use_video_reference = _coerce_bool(video_reference, True)
        if simple_replacement:
            person_replacement_intent = any(
                token in prompt for token in ("人物", "人脸", "长相", "角色", "换人", "人的脸")
            )
            use_video_reference = replacement_mode in {
                SELECTED_VIDEO_REPLACEMENT_PEOPLE,
            }
            face_anchor = replacement_mode == SELECTED_VIDEO_REPLACEMENT_PEOPLE or (
                replacement_mode == SELECTED_VIDEO_REPLACEMENT_MULTI and person_replacement_intent
            )
            source_reference_scale = 0.15 if replacement_mode == SELECTED_VIDEO_REPLACEMENT_PEOPLE else SOURCE_VIDEO_REFERENCE_SCALE
        # auto_cuts 「非空才算开」：旧工作流里这一格是空字符串，会读成关闭，
        # 于是继续使用上游 SegmentCuts / 手填切点，不会被自动切点顶掉。
        if _coerce_bool(auto_cuts, False) and segment_mode_value != SELECTED_VIDEO_SEGMENT_WHOLE:
            # 「自动分段切点」并入本节点：按每段秒数计算切点，并对齐到 17 帧潜空间网格，
            # 保证 Motion Context 不会报 cuts cannot be aligned。
            auto_cut_frames, _auto_cut_body = _auto_segment_cut_frames(
                source_frame_count,
                float(h3.FPS),
                max(0.5, _coerce_float(segment_seconds, 5.0)),
                _coerce_bool(snap_to_latent_grid, True),
                max(1, _coerce_int(max_segments, 120)),
            )
            cuts_spec = ",".join(str(int(frame)) for frame in auto_cut_frames)
            segment_mode_value = SELECTED_VIDEO_SEGMENT_FRAME_CUTS
        boundaries = _selected_video_segment_boundaries(
            source_frame_count,
            segment_mode_value,
            cuts_spec,
        )
        if normalized_continuity_mode == CONTEXT_CONTINUITY_LATENT and len(boundaries) > 1:
            boundaries = _motion_context_selected_video_boundaries(
                boundaries,
                source_frame_count,
            )
        segment_count = len(boundaries)
        duration_spec = ",".join(
            f"{(end - start) / float(h3.FPS):.6f}" for start, end in boundaries
        )
        _validate_context_media_library(items)
        optimizer_mode = (
            MODE_REFERENCE
            if any(item.media_type in {"image", "video"} for item in items)
            or SEGMENT_TAG_PATTERN.search(str(prompt or ""))
            else MODE_IMAGE
        )
        optimization = _optimize_prompt_on_run(
            prompt,
            optimizer_mode,
            max(MIN_SECONDS, source_frame_count / float(h3.FPS)),
            str(prompt_optimizer_scene_guide or "none"),
            items,
            kwargs.get("prompt_optimizer_resources"),
            kwargs.get("prompt_optimizer_marker"),
            bool(kwargs.get("prompt_optimizer_prompt_connected", False)),
            segment_spec=(segment_count, duration_spec) if segment_count >= 2 else None,
            context_optimizer_mode=str(context_prompt_optimizer_mode or CONTEXT_PROMPT_OPTIMIZER_WHOLE),
            context_optimizer_concurrency=int(
                context_prompt_optimizer_concurrency or CONTEXT_PROMPT_OPTIMIZER_DEFAULT_CONCURRENCY
            ),
        )
        prompt_parts = _selected_video_prompt_parts(optimization.prompt, segment_count)
        width, height, aspect_ratio = cls._resolve_canvas(
            frames, output_resolution, output_aspect_ratio, output_width, output_height,
        )
        print(
            f"[MiniMax H3 Aicg][换人] 输出画布 {width}x{height}（宽高比 {aspect_ratio}），"
            f"源片 {int(frames.shape[2])}x{int(frames.shape[1])}；"
            f"运行后清理={cleanup_policy}"
        )
        shots = []
        uses_visual_media = False
        for index, ((start, end), text) in enumerate(zip(boundaries, prompt_parts), start=1):
            # 先用完整素材表把前端的 @ 引用（__MINIMAX_H3_REF_n__）翻成官方标签，
            # 再挑本段真正用到的素材：这样即便母版视频是从资源库里取的，引用也不会
            # 因为位置被摘掉而落空。
            media, rewritten = bind_segment_media(
                _segment_expand_media_placeholders(text, library_items), items,
                _REFERENCE_LIMITS, f"换人·选中视频 第{index}段",
            )
            if use_video_reference:
                # 把这一段对应的原片画面作为 <Video 1> 参考交给 H3。没有它，模型只拿到
                # 一张人物参考图和文字，既保不住原片的镜头运动，也谈不上「替换原片里的人」。
                window = frames[start:end]
                if int(window.shape[0]) >= SEGMENT_MIN_CONTEXT_FRAMES:
                    media = [
                        _MediaInput(
                            SOURCE_VIDEO_REFERENCE_INDEX,
                            "video",
                            {
                                "images": window.detach().to("cpu").contiguous(),
                                "fps": float(h3.FPS),
                            },
                        ),
                        *media,
                    ]
                    if not SEGMENT_VIDEO_TAG_PATTERN.search(rewritten):
                        rewritten = " ".join(
                            part for part in (rewritten.strip(), "<Video 1>") if part
                        )
            if media:
                _validate_reference_media(media, f"Selected Video Segment {index}")
                uses_visual_media = uses_visual_media or any(
                    item.media_type in {"image", "video"} for item in media
                )
            output_frames = end - start
            shots.append({
                "index": index,
                "prompt": rewritten,
                "seconds": output_frames / float(h3.FPS),
                "delivery_frames": (
                    output_frames
                    if normalized_continuity_mode == CONTEXT_CONTINUITY_LATENT and segment_count > 1
                    else _selected_video_delivery_frames(output_frames)
                ),
                "output_frames": output_frames,
                "source_start_frame": start,
                "source_end_frame": end,
                "media": media,
            })
        plan = {
            "bundle": h3_bundle,
            "width": width,
            "height": height,
            "fps": float(h3.FPS),
            "context_length": _segment_context_frame_count_for_mode(
                context_length, continuity_mode,
            ),
            "continuity_mode": normalized_continuity_mode,
            "audio_mode": CONTEXT_AUDIO_GENERATED,
            "source_audio": source_audio,
            "model_role": "ref2va" if uses_visual_media else "fl2va",
            "ref_image_size": ref_image_size,
            "shots": shots,
            "selected_video": selected_video,
            "selected_video_segment_mode": segment_mode_value,
            "selected_video_source_frames": source_frame_count,
            "replacement_target": replacement_mode,
            # 是否把原片作为 <Video 1> 参考（= 换人模式）。render_chain 用它决定
            # 是从空潜变量重画（换人），还是沿用「原片潜变量 + 二采」的老行为。
            "video_reference": bool(use_video_reference),
            # ⑥ 分段解码是这条链的最后一步重活，跑完由它按这个策略收尾。
            "cleanup_after_run": cleanup_policy,
            # 换人模式：原片参考缩小到几分之几（越小越不会照抄原片的人物/服装/背景）。
            # 注意：这里不能用 `or`——0.0 是合法值（= 完全不给原片细节），会被 falsy 吃掉。
            "source_reference_scale": max(
                0.0,
                float(SOURCE_VIDEO_REFERENCE_SCALE if source_reference_scale is None else source_reference_scale),
            ),
            # 锁脸开关：关掉就不再往原片首帧上贴参考脸。
            "face_anchor": _coerce_bool(face_anchor, True),
        }
        model = h3_bundle.model_for(plan["model_role"])
        context = MiniMaxH3Context(
            conditioning=None,
            latent=None,
            model=model,
            video_vae=h3_bundle.video_vae,
            audio_vae=h3_bundle.audio_vae,
            fps=float(h3.FPS),
            aspect_ratio=aspect_ratio,
            keyframe_sources=(),
            segment_plan=plan,
            source_audio=source_audio,
            selected_video=selected_video,
        )
        result = (context, context.model)
        if optimization.marker:
            return {
                "ui": {
                    "auto_optimized_prompt": [optimization.prompt],
                    "auto_optimization_marker": [json.dumps(optimization.marker, sort_keys=True, separators=(",", ":"))],
                },
                "result": result,
            }
        return result


def _auto_segment_cut_frames(
    total_frames: int,
    fps: float,
    segment_seconds: float,
    snap_to_grid: bool = True,
    max_segments: int = 120,
) -> tuple[list[int], int]:
    """按目标段长算出内部切点（帧号），必要时对齐 17 帧潜空间网格。

    对齐后每个切点都是 ``5 + 17k``，正好落在 Context Segment 认可的合法位置上，
    所以「已选视频上下文」不会再把切点挪来挪去、也不会报 cuts cannot be aligned。
    """
    total = max(5, int(total_frames))
    rate = float(fps) if float(fps or 0.0) > 0 else float(h3.FPS)
    target = float(segment_seconds) * rate
    if not math.isfinite(target) or target <= 0:
        raise ValueError("每段秒数必须大于 0")
    if snap_to_grid:
        step = int(round(target / float(SEGMENT_CUT_LATENT_GRID)))
        if step < 1:
            raise ValueError(
                "每段 %.2f 秒 = %.1f 帧，比 %d 帧潜空间网格还短；latent_guide（默认连续性）下每段至少要 "
                "%.2f 秒，建议 ≥ 1 秒，或关掉「对齐 17 帧网格」并把连续性改成 guide。"
                % (segment_seconds, target, SEGMENT_CUT_LATENT_GRID, SEGMENT_CUT_LATENT_GRID / rate)
            )
        body = step * SEGMENT_CUT_LATENT_GRID
        position = SEGMENT_CUT_LATENT_OFFSET + body
    else:
        body = max(1, int(round(target)))
        position = body

    limit = max(1, int(max_segments))
    cuts: list[int] = []
    while position < total:
        if len(cuts) >= limit:
            raise ValueError(
                "按 %.2f 秒切会超过 %d 段；请把每段调长，或把「最多段数」调大。"
                % (segment_seconds, limit)
            )
        cuts.append(int(position))
        position += body

    # 末尾太短（不足目标段长的一半）就并进上一段：宁可最后一段长一点，
    # 也不要留一个 0.7 秒的碎尾巴去单独跑一次采样。
    minimum_tail = max(SEGMENT_CUT_LATENT_GRID if snap_to_grid else 1, int(round(body * 0.5)))
    while cuts and total - cuts[-1] < minimum_tail:
        cuts.pop()
    return cuts, body


class MiniMaxH3EasySegmentCuts:
    """分段替换长视频：按秒数自动算出「已选视频上下文」要的切点。"""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "plan"
    RETURN_TYPES = ("STRING", "STRING", "INT", "STRING")
    RETURN_NAMES = ("segment_cuts", "segment_cuts_frames", "segment_count", "plan_summary")
    DESCRIPTION = (
        "分段替换长视频用：按「每段几秒」自动算切点，喂给 MiniMax H3 Aicg 已选视频上下文的 segment_cuts"
        "（segment_mode 选 time_cuts）。切点按需对齐 17 帧潜空间网格，避免 Motion Context 报"
        "「cuts cannot be aligned」。接法：Load Video → 本节点 → 已选视频上下文 → 分段采样 → 分段解码。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "segment_seconds": (
                    "FLOAT",
                    {
                        "default": 5.0,
                        "min": 0.2,
                        "max": 60.0,
                        "step": 0.1,
                        "tooltip": "每段多长（秒）。长视频替换就靠它切段；开了网格对齐后实际段长会贴到最近的 17 帧（约 0.71 秒）倍数。",
                    },
                ),
                "snap_to_latent_grid": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": "把切点对齐到 Context Segment 的 17 帧网格。连续性用默认的 latent_guide 时必须开着，否则会被拒绝。",
                    },
                ),
                "max_segments": (
                    "INT",
                    {
                        "default": 120,
                        "min": 1,
                        "max": 2000,
                        "step": 1,
                        "tooltip": "段数上限，防止切得过碎把时间和显存拉爆。",
                    },
                ),
                "fallback_seconds": (
                    "FLOAT",
                    {
                        "default": 120.0,
                        "min": 1.0,
                        "max": 3600.0,
                        "step": 1.0,
                        "tooltip": "没接 selected_video 时按这个总时长算切点（接了视频就忽略它）。切点统一按 24fps 时间轴换算。",
                    },
                ),
            },
            "optional": {
                "selected_video": ("VIDEO", {"tooltip": "待替换的长视频；接上后按它的真实帧数换算切点。"}),
            },
        }

    @classmethod
    def plan(cls, segment_seconds, snap_to_latent_grid, max_segments,
             fallback_seconds, selected_video=None):
        # 「已选视频上下文」会把参考视频统一重采样到 h3.FPS，所以切点永远按这个帧率换算。
        rate = float(h3.FPS)
        if selected_video is not None:
            frames, _audio, source_fps = _video_parts(selected_video)
            frames = _normalize_video_frames(frames)
            frames = _resample_video_frames(frames, float(source_fps or h3.FPS))
            total = max(5, int(frames.shape[0]))
            origin = "参考视频"
        else:
            total = max(5, int(round(float(fallback_seconds) * rate)))
            origin = "手动时长"

        cuts, body = _auto_segment_cut_frames(
            total, rate, float(segment_seconds), bool(snap_to_latent_grid), int(max_segments)
        )
        count = len(cuts) + 1
        seconds = ",".join("%.6f" % (cut / rate) for cut in cuts)
        frames_spec = ",".join(str(cut) for cut in cuts)

        if not cuts:
            summary = (
                "%s：%d 帧 / %.2f 秒，不足一段 —— 段数=1，segment_cuts 留空即可（等于 whole_video，不切段）。"
                % (origin, total, total / rate)
            )
        else:
            lengths = [cuts[0]] + [b - a for a, b in zip(cuts, cuts[1:])] + [total - cuts[-1]]
            target_frames = float(segment_seconds) * rate
            note = ""
            if snap_to_latent_grid and abs(body - target_frames) / target_frames > 0.1:
                note = "｜注意：网格对齐把段长从 %g 秒调成 %.2f 秒" % (
                    float(segment_seconds), body / rate,
                )
            summary = (
                "%s：%d 段 | 目标每段 %g 秒 | 实际每段 %.2f~%.2f 秒（平均 %.2f，末段 %.2f）| 总 %d 帧 / %.2f 秒 @ %g fps%s%s"
                % (
                    origin, count, float(segment_seconds),
                    min(lengths) / rate, max(lengths) / rate,
                    (sum(lengths) / len(lengths)) / rate,
                    lengths[-1] / rate,
                    total, total / rate, rate,
                    "｜已对齐 17 帧网格" if snap_to_latent_grid else "｜未对齐网格（连续性请改用 guide）",
                    note,
                )
                + "\n切点(秒) → 填进「已选视频上下文 → segment_cuts」：\n" + seconds
            )
        print("[MiniMax H3 Aicg] 自动分段切点：" + summary.replace("\n", " "))
        return (seconds, frames_spec, count, summary)


class MiniMaxH3EasyContextSegments:
    """Build a multi-shot context plan for MiniMaxH3EasySegmentRender."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "generate"
    RETURN_TYPES = ("MINIMAX_H3_CONTEXT", "MODEL")
    RETURN_NAMES = ("h3_context", "model")
    DESCRIPTION = (
        "Prepare a Context Segment plan for MiniMax H3. Select the audio mode; Digital Human "
        "uses one Media audio track as a locked external driver, or falls back to normal "
        "generated-audio/reference processing when no audio is supplied. Connect the H3 Context "
        "output to MiniMax H3 Aicg Segment Sample."
    )

    @classmethod
    def INPUT_TYPES(cls):
        optional = {
            "media": ("*",),
            "prompt_optimizer_resources": ("STRING", {"default": "", "hidden": True}),
            "prompt_optimizer_marker": ("STRING", {"default": "", "hidden": True}),
            "prompt_optimizer_prompt_connected": ("BOOLEAN", {"default": False, "hidden": True}),
        }
        for index in range(1, SEGMENT_MAX_MEDIA + 1):
            optional[f"media_{index}"] = ("*", {"hidden": True})
            optional[f"media_type_{index}"] = ("STRING", {"default": "", "hidden": True})
        return {
            "required": {
                "h3_bundle": ("MINIMAX_H3_BUNDLE",),
                "mode": ([MODE_SEGMENTS], {"default": MODE_SEGMENTS}),
                "audio_mode": ([CONTEXT_AUDIO_GENERATED, CONTEXT_AUDIO_DIGITAL_HUMAN], {"default": CONTEXT_AUDIO_GENERATED}),
                "prompt": ("STRING", {"multiline": True, "dynamicPrompts": True, "default": ""}),
                "resolution": (list(RESOLUTIONS), {"default": RESOLUTION_480}),
                "aspect_ratio": (list(ASPECT_RATIOS), {"default": ASPECT_WIDESCREEN}),
                "width": ("INT", {"default": 1344, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "height": ("INT", {"default": 768, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "seconds": ("FLOAT", {"default": 5.0, "min": MIN_SECONDS, "max": MAX_SECONDS * SEGMENT_MAX_COUNT, "step": 0.1}),
                "segment_seconds": ("STRING", {"default": ""}),
                "context_length": ("INT", {
                    "default": SEGMENT_DEFAULT_CONTEXT_FRAMES,
                    "min": SEGMENT_MIN_CONTEXT_FRAMES,
                    "max": SEGMENT_MAX_CONTEXT_FRAMES,
                    "step": 17,
                }),
                "continuity_mode": (list(CONTEXT_CONTINUITY_MODES), {"default": CONTEXT_CONTINUITY_LATENT}),
                "advanced": ("BOOLEAN", {"default": True}),
                "fps": ("FLOAT", {"default": 24.0, "min": 24.0, "max": 24.0, "step": 1.0}),
                "keyframe_role": ([KEYFRAME_FIRST, KEYFRAME_LAST], {"default": KEYFRAME_FIRST}),
                "ref_image_size": ([REF_IMAGE_MATCH, REF_IMAGE_1K, REF_IMAGE_15K, REF_IMAGE_2K, REF_IMAGE_ORIGINAL], {"default": REF_IMAGE_1K}),
                "reference_mention_mode": ([REFERENCE_MENTION_FILENAME, REFERENCE_MENTION_INDEX], {"default": REFERENCE_MENTION_INDEX}),
                "prompt_optimizer_settings": ("BOOLEAN", {"default": False}),
                "prompt_optimizer_scene_guide": (
                    _prompt_scene_guide_choices(),
                    {"default": prompt_guide_lib.GENERAL_ONLY_ID},
                ),
                "context_prompt_optimizer_mode": (
                    list(CONTEXT_PROMPT_OPTIMIZER_MODES),
                    {"default": CONTEXT_PROMPT_OPTIMIZER_WHOLE},
                ),
                "context_prompt_optimizer_concurrency": (
                    "INT",
                    {
                        "default": CONTEXT_PROMPT_OPTIMIZER_DEFAULT_CONCURRENCY,
                        "min": 1,
                        "max": CONTEXT_PROMPT_OPTIMIZER_MAX_CONCURRENCY,
                        "step": 1,
                    },
                ),
            },
            "optional": optional,
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        if bool(_read_prompt_optimizer_config().get("optimize_on_run")):
            return float("nan")
        # In Context Segments, the comma-separated segment_seconds input is
        # the authoritative duration plan; `seconds` is only its UI summary.
        # A linked or stale summary value must not invalidate the node by
        # itself when the actual segment plan is unchanged.
        return repr(tuple(kwargs.get(key) for key in (
            "mode", "audio_mode", "prompt", "resolution", "aspect_ratio",
            "width", "height", "segment_seconds", "context_length",
            "continuity_mode", "advanced", "fps", "keyframe_role", "ref_image_size",
            "reference_mention_mode", "prompt_optimizer_settings",
            "prompt_optimizer_scene_guide", "context_prompt_optimizer_mode",
            "context_prompt_optimizer_concurrency",
        )))

    @staticmethod
    def _collect_media(kwargs: dict) -> list[_MediaInput]:
        return MiniMaxH3Easy._collect_media(kwargs, SEGMENT_MAX_MEDIA)

    @staticmethod
    def _prepare_segments(
        h3_bundle, prompt_text, items, source_audio, audio_mode, width, height,
        aspect_ratio, seconds_spec, context_length, continuity_mode, ref_image_size,
    ):
        segments = split_prompt_segments(prompt_text)
        if not segments:
            raise ValueError("Context Segment mode needs at least one prompt segment")
        if len(segments) > SEGMENT_MAX_COUNT:
            raise ValueError(f"Context Segment mode accepts at most {SEGMENT_MAX_COUNT} segments")
        seconds_list = parse_segment_seconds(seconds_spec, len(segments))
        shots = []
        normalized_continuity_mode = (
            str(continuity_mode)
            if str(continuity_mode) in CONTEXT_CONTINUITY_MODES
            else CONTEXT_CONTINUITY_LATENT
        )
        resolved_context_length = _segment_context_frame_count_for_mode(
            context_length, normalized_continuity_mode
        )
        normalized_audio_mode = (
            str(audio_mode)
            if str(audio_mode) in {CONTEXT_AUDIO_GENERATED, CONTEXT_AUDIO_DIGITAL_HUMAN}
            else CONTEXT_AUDIO_GENERATED
        )
        uses_media = source_audio is not None
        for index, (text, seconds) in enumerate(zip(segments, seconds_list), start=1):
            media, rewritten = bind_segment_media(
                text, items, _REFERENCE_LIMITS, f"换人·上下文 第{index}段"
            )
            if normalized_audio_mode == CONTEXT_AUDIO_DIGITAL_HUMAN:
                media = [item for item in media if item.media_type in {"image", "video"}]
                rewritten = re.sub(r"<Audio\s+\d+>", "", rewritten, flags=re.IGNORECASE)
            if media:
                _validate_reference_media(media, f"Context Segment {index}")
                uses_media = True
            shots.append({
                "index": index,
                "prompt": rewritten,
                "seconds": seconds,
                "delivery_frames": (
                    _motion_context_output_frame_length(seconds, h3.FPS, index - 1)
                    if normalized_continuity_mode == CONTEXT_CONTINUITY_LATENT
                    else _frame_length(seconds, h3.FPS)
                ),
                "media": media,
            })
        plan = {
            "bundle": h3_bundle,
            "width": width,
            "height": height,
            "fps": float(h3.FPS),
            "context_length": resolved_context_length,
            "continuity_mode": normalized_continuity_mode,
            "audio_mode": normalized_audio_mode,
            "source_audio": source_audio,
            "model_role": "ref2va" if uses_media else "fl2va",
            "ref_image_size": ref_image_size,
            "media_items": tuple(items),
            "shots": shots,
        }
        model = h3_bundle.model_for(plan["model_role"])
        context = MiniMaxH3Context(
            conditioning=None,
            latent=None,
            model=model,
            video_vae=h3_bundle.video_vae,
            audio_vae=h3_bundle.audio_vae,
            fps=float(h3.FPS),
            aspect_ratio=aspect_ratio,
            keyframe_sources=(),
            segment_plan=plan,
            source_audio=source_audio,
        )
        return (context, context.model)

    @classmethod
    def generate(cls, h3_bundle, mode, audio_mode, prompt, resolution, aspect_ratio, width, height, seconds, segment_seconds, context_length, continuity_mode, advanced, fps, keyframe_role, ref_image_size, reference_mention_mode, context_prompt_optimizer_mode, context_prompt_optimizer_concurrency, **kwargs):
        if not isinstance(h3_bundle, MiniMaxH3Bundle):
            raise ValueError("Connect a MiniMax H3 Aicg Loader bundle")
        width, height = _canvas_dimensions(resolution, aspect_ratio, width, height)
        items = cls._collect_media(kwargs)
        _validate_context_media_library(items)
        audio_mode = str(audio_mode or CONTEXT_AUDIO_GENERATED)
        source_audio = None
        if audio_mode == CONTEXT_AUDIO_DIGITAL_HUMAN:
            if any(item.media_type == "audio" for item in items):
                visual_items, source_audio = _extract_digital_human_audio(items, "Context Segments")
                items = visual_items + [item for item in items if item.media_type == "audio"]
            else:
                # Without an external driver, context generation should use
                # its normal reference/generated-audio path as a fallback.
                audio_mode = CONTEXT_AUDIO_GENERATED
        elif audio_mode != CONTEXT_AUDIO_GENERATED:
            audio_mode = CONTEXT_AUDIO_GENERATED
        seconds_spec = str(segment_seconds or "")
        expected = _segment_expected_count(seconds_spec)
        try:
            total_seconds = sum(parse_segment_seconds(seconds_spec, expected))
        except ValueError:
            total_seconds = MIN_SECONDS
        optimization = _optimize_prompt_on_run(
            prompt,
            MODE_DIGITAL_HUMAN if audio_mode == CONTEXT_AUDIO_DIGITAL_HUMAN else (MODE_REFERENCE if SEGMENT_TAG_PATTERN.search(prompt) else MODE_IMAGE),
            min(MAX_SECONDS * SEGMENT_MAX_COUNT, max(MIN_SECONDS, total_seconds)),
            str(kwargs.get("prompt_optimizer_scene_guide") or "none"),
            items,
            kwargs.get("prompt_optimizer_resources"),
            kwargs.get("prompt_optimizer_marker"),
            bool(kwargs.get("prompt_optimizer_prompt_connected", False)),
            segment_spec=(expected, seconds_spec) if expected >= 2 else None,
            context_optimizer_mode=str(context_prompt_optimizer_mode or CONTEXT_PROMPT_OPTIMIZER_WHOLE),
            context_optimizer_concurrency=int(context_prompt_optimizer_concurrency or CONTEXT_PROMPT_OPTIMIZER_DEFAULT_CONCURRENCY),
        )
        result = cls._prepare_segments(
            h3_bundle,
            optimization.prompt,
            items,
            source_audio,
            audio_mode,
            width,
            height,
            aspect_ratio,
            seconds_spec,
            context_length,
            continuity_mode,
            ref_image_size,
        )
        if optimization.marker:
            return {
                "ui": {
                    "auto_optimized_prompt": [optimization.prompt],
                    "auto_optimization_marker": [json.dumps(optimization.marker, sort_keys=True, separators=(",", ":"))],
                },
                "result": result,
            }
        return result


class MiniMaxH3EasyOutput:
    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "unpack"
    RETURN_TYPES = ("CONDITIONING", "LATENT", "VAE", "VAE", "FLOAT", "AUDIO", "MODEL")
    RETURN_NAMES = ("positive", "latent", "video_vae", "audio_vae", "fps", "driving_audio", "model")
    DESCRIPTION = (
        "Unpack MiniMax H3 conditioning, AV latent, VAEs, FPS, the optional Digital Human "
        "driving audio, and the sampling model for the native sampler chain."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
            },
        }

    @staticmethod
    def unpack(h3_context):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Aicg node")
        return (
            h3_context.conditioning,
            h3_context.latent,
            h3_context.video_vae,
            h3_context.audio_vae,
            h3_context.fps,
            h3_context.source_audio,
            h3_context.model,
        )


#: 渲染结束后的清理策略（AICG-渲染器（高级）的面板选项），第一项是默认值。
RENDER_CLEANUP_UNLOAD = "卸载模型"
RENDER_CLEANUP_CACHE = "释放缓存"
RENDER_CLEANUP_NONE = "不处理"
RENDER_CLEANUP_CHOICES = (RENDER_CLEANUP_UNLOAD, RENDER_CLEANUP_CACHE, RENDER_CLEANUP_NONE)
SELFLIFT_MAX_REFINE_SIGMA = 0.30


def _limit_secondary_refine_sigmas(sigmas: torch.Tensor, transition_step: int, output_scale: float) -> torch.Tensor:
    """Keep enlarged second-pass sampling from rebuilding the source scene."""
    if float(output_scale) <= 1.0 + 1e-6 or sigmas.numel() <= transition_step:
        return sigmas
    if float(sigmas[int(transition_step)]) <= SELFLIFT_MAX_REFINE_SIGMA:
        return sigmas
    limited = sigmas.clone()
    limited[int(transition_step):] = torch.clamp(
        limited[int(transition_step):],
        max=SELFLIFT_MAX_REFINE_SIGMA,
    )
    return limited


def _memory_snapshot() -> Optional[dict[str, float]]:
    """(进程内存, 已分配显存, 已保留显存) 的 GB 快照；取不到的项就不放进去。"""
    snapshot: dict[str, float] = {}
    try:
        snapshot["ram"] = psutil.Process(os.getpid()).memory_info().rss / (1024 ** 3)
    except Exception:
        pass
    try:
        if torch.cuda.is_available():
            snapshot["vram_used"] = torch.cuda.memory_allocated() / (1024 ** 3)
            snapshot["vram_reserved"] = torch.cuda.memory_reserved() / (1024 ** 3)
    except Exception:
        pass
    return snapshot


def _format_memory(snapshot: Optional[dict[str, float]]) -> str:
    if not snapshot:
        return "取不到内存数据"
    parts = []
    if "ram" in snapshot:
        parts.append(f"内存 {snapshot['ram']:.1f}G")
    if "vram_used" in snapshot:
        parts.append(f"显存 {snapshot['vram_used']:.1f}G(保留 {snapshot['vram_reserved']:.1f}G)")
    return "，".join(parts) or "取不到内存数据"


def _release_render_resources(mode: Any, reason: str = "") -> None:
    """渲染收尾：按 mode 释放显存与内存。

    ``卸载模型`` 把模型一并卸出显存并回收内存，占用最低，代价是下次运行要重新加载；
    ``释放缓存`` 只把 PyTorch 缓存的显存块还给驱动、回收 Python 内存，模型仍留在显存里，
    下次运行更快；``不处理`` 保持 ComfyUI 默认行为。清理只是收尾，任何失败都只记一行日志。
    """
    policy = str(mode or "").strip()
    if policy not in RENDER_CLEANUP_CHOICES or policy == RENDER_CLEANUP_NONE:
        return
    before = _memory_snapshot()
    try:
        if policy == RENDER_CLEANUP_UNLOAD:
            comfy.model_management.unload_all_models()
        comfy.model_management.soft_empty_cache(force=True)
    except Exception as exc:
        print(f"[MiniMax H3 Aicg] 渲染后释放显存失败（已忽略）：{exc}")
    try:
        gc.collect()
    except Exception:
        pass
    after = _memory_snapshot()
    label = str(reason or "渲染结束").strip()
    print(
        f"[MiniMax H3 Aicg] {label}已清理（{policy}）："
        f"{_format_memory(before)} -> {_format_memory(after)}"
    )


def _digital_human_upscaler_choices() -> list[str]:
    choices = ["none"]
    try:
        detected = [
            str(name) for name in scan_latent_upscaler_models()
            if name and not str(name).startswith("(")
        ]
    except Exception:
        detected = []
    for name in detected:
        if name not in choices:
            choices.append(name)
    return choices


def _resolve_selflift_upscaler(value: Any) -> str:
    """Resolve the visible combo value to an upscaler checkpoint or ``none``."""
    text = str(value or "").strip()
    if text and _is_none_model(text):
        return NONE_MODEL
    if text and not text.startswith("("):
        return text
    choices = _digital_human_upscaler_choices()
    for preferred in (
        "minimax_h3_latent_upscaler_3d_fp16_V2.safetensors",
        "minimax_h3_latent_upscaler_3d_fp16.safetensors",
    ):
        if preferred in choices:
            return preferred
    detected = [name for name in choices if not _is_none_model(name)]
    return detected[0] if detected else NONE_MODEL


def _resolve_h3_secondary_upscaler(value: Any) -> str:
    """Prefer the validated V2 H3 upscaler when an old V1 selection is loaded."""
    selected = _resolve_selflift_upscaler(value)
    choices = _digital_human_upscaler_choices()
    v1 = "minimax_h3_latent_upscaler_3d_fp16.safetensors"
    v2 = "minimax_h3_latent_upscaler_3d_fp16_V2.safetensors"
    if selected == v1 and v2 in choices:
        print(
            "[MiniMax H3 Aicg] 已自动从 V1 切换到 V2 Latent 放大器；"
            "V1 容易在二采时改变人物和环境结构。"
        )
        return v2
    return selected


def _apply_native_minimax_h3_guide(
    h3_context: MiniMaxH3Context,
    image: Any = None,
    audio: Any = None,
    frame_idx: Any = 0,
) -> Any:
    """在渲染器内部执行一次原生 MiniMaxH3AddGuide 的引导写入。

    图片与音频的编码、帧范围校验、音频裁切全部复用 ComfyUI 原生节点，确保
    合成结果和单独接 MiniMaxH3AddGuide 时一致。H3 Context 已经携带视频/音频
    VAE，所以融合节点不再要求用户额外连接这两条 VAE 线。
    """
    return _apply_native_minimax_h3_guide_values(
        h3_context.conditioning,
        h3_context.latent,
        h3_context.video_vae,
        h3_context.audio_vae,
        image=image,
        audio=audio,
        frame_idx=frame_idx,
    )


def _apply_native_minimax_h3_guide_values(
    conditioning: Any,
    latent: Any,
    video_vae: Any = None,
    audio_vae: Any = None,
    image: Any = None,
    audio: Any = None,
    frame_idx: Any = 0,
) -> Any:
    """对任意 H3 条件执行一次原生 AddGuide 关键帧写入。"""
    if image is None and audio is None:
        return conditioning
    guide_class = getattr(h3, "MiniMaxH3AddGuide", None)
    if guide_class is None:
        raise RuntimeError(
            "当前 ComfyUI 不包含 MiniMaxH3AddGuide；请先更新 ComfyUI 到支持 MiniMax H3 的版本"
        )

    output = guide_class.execute(
        conditioning,
        latent,
        int(frame_idx or 0),
        vae=video_vae if image is not None else None,
        audio_vae=audio_vae if audio is not None else None,
        image=image,
        audio=audio,
    )
    values = getattr(output, "result", None)
    if values is None:
        values = getattr(output, "args", None)
    if not values:
        raise RuntimeError("MiniMaxH3AddGuide 没有返回可用的 CONDITIONING")
    return values[0]


class MiniMaxH3EasyRenderAdvanced:
    """AICG-渲染器（高级）

    把原先散在画布上的四步合成一个节点：

        采样        （等价于 AICG-采样器（高级））
        VAEDecode   -> 视频帧
        VAEDecodeAudio -> 音频
        CreateVideo -> 合成 VIDEO

    输入只需要上游 MiniMax H3 Aicg 的一条 h3_context（model / conditioning /
    latent / VAE / fps 都在 context 里），输出一条 VIDEO，直接接 SaveVideo。
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "render"
    RETURN_TYPES = ("VIDEO",)
    RETURN_NAMES = ("video",)
    DESCRIPTION = (
        "一条龙出片：采样 + 视频解码 + 音频解码 + 合成，只输出一条 VIDEO。"
        "接 MiniMax H3 Aicg 的 h3_context，输出直接连 SaveVideo。"
        "开启浅空间二次采样后，会自动潜空间放大到设定倍数并补跑第二段高清采样。"
        "可选接入引导图片/音频，内部复用原生 MiniMaxH3AddGuide 锚定指定帧。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        digital_upscalers = _digital_human_upscaler_choices()
        digital_default_upscaler = _resolve_selflift_upscaler(None)
        if digital_default_upscaler not in digital_upscalers:
            digital_default_upscaler = digital_upscalers[0]
        refiner_loras = _lora_choices()
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
                "noise_seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 0xFFFFFFFFFFFFFFFF,
                        "control_after_generate": True,
                    },
                ),
                "sampler_name": (comfy.samplers.SAMPLER_NAMES,),
                "scheduler": (comfy.samplers.SCHEDULER_NAMES,),
                "steps": ("INT", {"default": 20, "min": 1, "max": 10000}),
                "denoise": (
                    "FLOAT",
                    {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01},
                ),
                # 追加在最后：旧工作流的 widget 位置不受影响。
                "cleanup_after_run": (
                    list(RENDER_CLEANUP_CHOICES),
                    {
                        "default": RENDER_CLEANUP_UNLOAD,
                        "tooltip": (
                            "跑完这个节点后怎么收尾："
                            "卸载模型 = 连模型一起卸出显存并回收内存，占用最低，但下次运行要重新加载；"
                            "释放缓存 = 只把 PyTorch 缓存的显存还给驱动并回收内存，模型留在显存里，下次跑得快；"
                            "不处理 = 保持 ComfyUI 默认行为。"
                        ),
                    },
                ),
                "guide_frame_idx": (
                    "INT",
                    {
                        "default": 0,
                        "min": -9999,
                        "max": 9999,
                        "tooltip": (
                            "引导图片或音频锚定到哪一帧：0 = 首帧，-1 = 最后一帧。"
                            "只有连接了引导图片或引导音频时生效。"
                        ),
                    },
                ),
                "digital_human_selflift": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": (
                            "二次采样浅空间放大：开 = 首采完成后，用 H3 3D 潜空间放大器把画面提升到设定倍数，"
                            "再跑第二段扩散采样重建高清细节；关 = 只跑普通单段采样。"
                        ),
                    },
                ),
                "digital_human_upscale_scale": (
                    "FLOAT",
                    {
                        "default": 1.5,
                        "min": 1.0,
                        "max": 4.0,
                        "step": 0.05,
                        "tooltip": (
                            "二次采样后的高清输出倍数：1.5 = 宽高各放大 1.5 倍并执行第二段扩散采样；"
                            "1.0 = 保持原分辨率但仍进行二次采样精修。"
                        ),
                    },
                ),
                "digital_human_cfg": (
                    "FLOAT",
                    {"default": 1.0, "min": 0.0, "max": 100.0, "step": 0.1, "tooltip": "H3 二采使用 BasicGuider，固定按 CFG 1.0 运行；此控件保留用于兼容旧工作流。"},
                ),
                "digital_human_transition_step": (
                    "INT",
                    {"default": 4, "min": 1, "max": 100, "step": 1, "tooltip": "第二阶段高清重采样步数；建议 4～6 步，步数越高细节越充分、耗时也越长。"},
                ),
                "digital_human_lowres_scale": (
                    "FLOAT",
                    {"default": 0.35, "min": 0.05, "max": 1.0, "step": 0.01, "tooltip": "第二阶段高清重采样的 denoise；建议 0.30～0.35，越低越保留首采人物与环境，越高会补充更多细节。"},
                ),
                "digital_human_upscaler_model": (
                    digital_upscalers,
                    {"default": digital_default_upscaler, "tooltip": "首采后只放大视频 latent 的 H3 3D 放大器；优先使用 minimax_h3_latent_upscaler_3d_fp16_V2，音频 latent 保持原样。"},
                ),
                "sample_preview": (
                    "BOOLEAN",
                    {
                        "default": False,
                        "tooltip": "开启后每步通过 ComfyUI 原生预览通道显示采样画面；关闭后不生成任何采样预览。",
                    },
                ),
                # 追加在最后：旧工作流按位置保存的 widget 值不会被挤乱。
                "digital_human_refiner_lora": (
                    refiner_loras,
                    {
                        "default": "none",
                        "tooltip": (
                            "只给第二次潜空间采样使用的成片精修 LoRA，固定强度 1.0；"
                            "一采模型不受影响。选择 none 表示二采不叠加额外 LoRA。"
                        ),
                    },
                ),
                "relay_vsr_enabled": (
                    "BOOLEAN",
                    {
                        "default": False,
                        "tooltip": (
                            "打开后，在本节点生成和解码完成后追加 RelayVSR 视频超分放大；"
                            "音频仍使用原片音轨。关闭时不加载 RelayVSR 模型。"
                        ),
                    },
                ),
                "relay_vsr_model": (
                    relay_vsr.relay_model_choices(),
                    {
                        "default": relay_vsr.default_relay_model(),
                        "tooltip": (
                            "选择 RelayVSR 放大模型。模型放在 models/diffusion_models/RelayVSR/；"
                            "x2 模型必须搭配 x2 Flash VAE，x4 同理。"
                        ),
                    },
                ),
                "relay_vsr_vae": (
                    relay_vsr.relay_vae_choices(),
                    {
                        "default": relay_vsr.default_relay_vae(relay_vsr.default_relay_model()),
                        "tooltip": (
                            "选择 RelayVSR Flash VAE。必须与上方放大模型同为 x2 或同为 x4；"
                            "VAE 放在 models/vae/RelayVSR/。"
                        ),
                    },
                ),
                "relay_vsr_detail": (
                    "FLOAT",
                    {
                        "default": 0.5,
                        "min": 0.0,
                        "max": 1.0,
                        "step": 0.01,
                        "tooltip": (
                            "RelayVSR Flash 解码细节强度。0.5 与参考工作流一致，画面更自然；"
                            "越高细节越强，也越容易出现锐化感。"
                        ),
                    },
                ),
                "relay_lock_source_exposure": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": "把 RelayVSR 每帧亮度锁回未放大原片，避免超分后整体曝光变化；不改变原音频。",
                    },
                ),
                # 追加在最后：旧工作流按位置保存的 widget 值不会被挤乱。
                "cfg": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.0,
                        "max": 30.0,
                        "step": 0.1,
                        "tooltip": (
                            "正/负提示词引导强度。1.0 = 只跑正向条件（旧版行为，最快）；"
                            "大于 1 且接了「negative」才启用真 CFG，每步多跑一遍模型，速度约减半。"
                        ),
                    },
                ),
            },
            "optional": {
                # MODEL 补丁链显式连线优先；未连接时继续使用 h3_context 自带模型。
                "model": ("MODEL",),
                "sampler": (
                    "SAMPLER",
                    {"tooltip": "可选外部采样器，例如 DMAD Sampler。连接后覆盖 sampler_name。"},
                ),
                "sigmas": (
                    "SIGMAS",
                    {"tooltip": "可选外部 Sigmas，例如 DMAD Sigmas。连接后覆盖 scheduler、steps 和 denoise 截断。"},
                ),
                "guide_image": (
                    "IMAGE",
                    {
                        "tooltip": (
                            "可选。把图片或视频帧批次锚定到 guide_frame_idx；"
                            "多帧批次会按 MiniMax H3 原生规则作为短片段引导。"
                        ),
                    },
                ),
                "guide_audio": (
                    "AUDIO",
                    {
                        "tooltip": (
                            "可选。把音频锚定到同一个 guide_frame_idx，"
                            "超出视频剩余长度的部分会自动裁掉。"
                        ),
                    },
                ),
                "digital_human_lowres_model": (
                    "MODEL",
                    {"tooltip": "首段采样的模型；不接时使用渲染器 model 输入。"},
                ),
                "digital_human_highres_model": (
                    "MODEL",
                    {"tooltip": "潜空间放大后第二段高清采样使用的模型；不接时沿用首采模型。"},
                ),
                "negative": (
                    "CONDITIONING",
                    {
                        "tooltip": (
                            "可选负向条件（要排除的内容）。配上 cfg > 1 才真正生效；"
                            "不接就按单条件跑，和旧版一致。"
                        ),
                    },
                ),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        keys = (
            "noise_seed", "sampler_name", "scheduler", "steps", "denoise",
            "sampler", "sigmas", "guide_frame_idx",
            "digital_human_selflift", "digital_human_cfg",
            "digital_human_transition_step", "digital_human_lowres_scale",
            "digital_human_upscaler_model",
            "digital_human_upscale_scale",
            "digital_human_lowres_model", "digital_human_highres_model",
            "sample_preview",
            "digital_human_refiner_lora",
            "relay_vsr_enabled", "relay_vsr_model", "relay_vsr_vae",
            "relay_vsr_detail", "relay_lock_source_exposure",
            "custom_sigmas_enabled", "custom_sigmas_string", "custom_sigmas_steps",
            "cfg",
        )
        return "|".join(str(kwargs.get(key, "")) for key in keys)

    @staticmethod
    def _decode_av(h3_context: MiniMaxH3Context, sampled: Any):
        """AV latent -> (frames, audio)：优先官方联合解码，失败回退标准解码。"""
        frames = None
        audio = None
        try:
            from aicg3d_h3goohai.audio_ops import decode_av_latent

            frames, audio, _video_latent, _audio_latent = decode_av_latent(
                sampled, h3_context.video_vae, h3_context.audio_vae
            )
        except ImportError:
            pass
        if frames is None or not isinstance(frames, torch.Tensor):
            frames = nodes.VAEDecode().decode(h3_context.video_vae, sampled)[0]
            audio = nodes_audio.vae_decode_audio(h3_context.audio_vae, sampled)
        return frames, audio

    @staticmethod
    def _compose_video(h3_context: MiniMaxH3Context, frames: Any, audio: Any):
        """解码出来的帧 + 音轨 -> VIDEO（数字人 / 锁定参考音频时换成驱动音轨）。"""
        if not isinstance(frames, torch.Tensor) or frames.ndim != 4 or frames.shape[0] == 0:
            raise RuntimeError("MiniMax H3 渲染器：解码后没有得到可用的视频帧")
        frames = frames[..., :3].detach().to(device="cpu", dtype=torch.float32).contiguous()
        if h3_context.source_audio is not None:
            driver = _segment_trim_audio(h3_context.source_audio, 0, int(frames.shape[0]))
            if driver is not None:
                audio = driver
        return InputImpl.VideoFromComponents(
            Types.VideoComponents(
                images=frames,
                audio=audio,
                frame_rate=Fraction(str(float(h3_context.fps or h3.FPS))),
            )
        )

    @staticmethod
    def _resolve_selflift_models(model: Any, lowres_model: Any, highres_model: Any):
        sample_model = lowres_model or model
        return sample_model, highres_model or sample_model

    @staticmethod
    def _avatar_selflift_class():
        """Return the optional selflift-Avatar H3 engine when it is installed."""
        mappings = getattr(nodes, "NODE_CLASS_MAPPINGS", {}) or {}
        sampler_class = mappings.get("SelfLiftAvatarH3Sampler")
        if sampler_class is None or not callable(getattr(sampler_class, "sample", None)):
            return None
        return sampler_class

    @classmethod
    def _run_avatar_selflift(
        cls,
        sampler_class,
        *,
        lowres_model,
        highres_model,
        positive,
        video_vae,
        latent,
        sampler,
        sigmas,
        seed,
        cfg,
        transition_step,
        lowres_scale,
        upscaler_model,
    ):
        """Execute selflift-Avatar with automatic high-resolution tiling."""
        negative = _zero_h3_conditioning(positive)
        kwargs = {
            "low_res_model": lowres_model,
            "positive": positive,
            "negative": negative,
            "vae": video_vae,
            "latent_image": latent,
            "sampler": sampler,
            "sigmas": sigmas,
            "seed": int(seed) & 0xFFFFFFFFFFFFFFFF,
            "cfg": float(cfg),
            "transition_step": max(1, int(transition_step)),
            "lowres_scale": float(lowres_scale),
            "rho": 0.0,
            "w_min": 0.5,
            "w_max": 1.0,
            "upscaler_model": _resolve_selflift_upscaler(upscaler_model),
        }
        if highres_model is not None:
            kwargs["high_res_model"] = highres_model
        optional = sampler_class.INPUT_TYPES().get("optional", {})
        if "highres_tiling" in optional:
            kwargs.update({
                "highres_tiling": True,
                "tiling_mode": "auto",
                "tiling_tiles": 2,
                "tiling_axis": "auto",
            })
        output = sampler_class().sample(**kwargs)
        if isinstance(output, Mapping):
            result = output.get("result", output)
        else:
            result = getattr(output, "result", output)
        if isinstance(result, (tuple, list)):
            if not result:
                raise RuntimeError("SelfLift-Avatar 没有返回采样结果")
            result = result[0]
        if not isinstance(result, Mapping) or "samples" not in result:
            raise RuntimeError("SelfLift-Avatar 返回了无效的 LATENT")
        return result

    @classmethod
    def _build_selflift_resources(
        cls,
        model: Any,
        sampler_name: Any,
        scheduler: Any,
        steps: Any,
        denoise: Any,
        cfg: float,
        transition_step: int,
        lowres_scale: float,
        upscaler_model: Any,
        lowres_model: Any = None,
        highres_model: Any = None,
        external_sampler: Any = None,
        external_sigmas: Any = None,
        output_scale: float = 1.0,
        mode_label: str = "潜空间放大",
    ):
        """Build one shared Euler SelfLift execution for every render mode."""
        from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced

        sample_model, resolved_highres_model = cls._resolve_selflift_models(
            model, lowres_model, highres_model
        )
        euler_sampler = comfy.samplers.sampler_object("euler")
        sampler_obj = euler_sampler
        if external_sampler is not None:
            external_function = getattr(external_sampler, "sampler_function", None)
            if external_function is not getattr(euler_sampler, "sampler_function", None):
                print(
                    f"[MiniMax H3 Aicg] {mode_label}由 Euler + SelfLift 执行；"
                    "外部非 Euler 采样器本次不参与。"
                )
            else:
                sampler_obj = external_sampler
        external_churn = float(
            (getattr(external_sampler, "extra_options", None) or {}).get("s_churn", 0.0) or 0.0
        ) if external_sampler is not None else 0.0
        if external_sampler is not None and external_churn != 0.0:
            print(
                f"[MiniMax H3 Aicg] {mode_label}要求 s_churn=0；"
                "外部 Euler 配置本次改用标准 Euler。"
            )
            sampler_obj = euler_sampler
        elif str(sampler_name or "").strip().lower() != "euler":
            print(
                f"[MiniMax H3 Aicg] {mode_label}自动使用 Euler + SelfLift；"
                f"渲染器当前 sampler_name={sampler_name!r} 仅在本次放大中被覆盖。"
            )

        if external_sigmas is None:
            sampling_steps = max(2, int(steps or 1))
            sigmas_tensor = AICG3DSamplerAdvanced.calculate_sigmas(
                sample_model, scheduler, sampling_steps, denoise
            )
        else:
            if not torch.is_tensor(external_sigmas):
                sigmas_tensor = torch.as_tensor(external_sigmas, dtype=torch.float32)
            else:
                sigmas_tensor = external_sigmas
            sigmas_tensor = sigmas_tensor.detach().to(
                device="cpu", dtype=torch.float32
            ).flatten().contiguous()
            if sigmas_tensor.numel() < 3:
                raise ValueError("潜空间放大至少需要包含两个有效采样步的外部 SIGMAS")
            sampling_steps = int(sigmas_tensor.numel()) - 1

        step_count = max(1, int(sigmas_tensor.numel()) - 1)
        if sigmas_tensor.numel() < 3:
            raise ValueError(
                "潜空间放大至少需要两个有效采样步；请增加步数，或把 denoise 调到大于 0。"
            )
        resolved_transition = min(
            max(1, int(transition_step or 1)),
            max(1, step_count - 1),
        )
        while (
            resolved_transition < step_count
            and float(sigmas_tensor[resolved_transition]) >= 1.0
        ):
            resolved_transition += 1
        if resolved_transition >= step_count:
            raise ValueError("当前采样调度没有可用的高清补采起点，请增加步数或提高 denoise")
        if float(output_scale) > 1.0 + 1e-6 and float(sigmas_tensor[resolved_transition]) > SELFLIFT_MAX_REFINE_SIGMA:
            limited_sigmas = _limit_secondary_refine_sigmas(
                sigmas_tensor, resolved_transition, output_scale
            )
            if limited_sigmas is not sigmas_tensor:
                sigmas_tensor = limited_sigmas
                print(
                    f"[MiniMax H3 Aicg] {mode_label}二采重绘强度已限制为 "
                    f"sigma={SELFLIFT_MAX_REFINE_SIGMA:.2f}，保持首采人物与环境结构。"
                )
        if resolved_transition != int(transition_step or 1):
            print(
                f"[MiniMax H3 Aicg] {mode_label}过渡步数自动调整为 "
                f"{resolved_transition}/{step_count}，以匹配当前采样调度。"
            )

        sampling_plan = MiniMaxH3SamplingPlan(
            kind=SELFLIFT_KIND,
            cfg=float(cfg),
            transition_step=resolved_transition,
            lowres_scale=float(lowres_scale),
            output_scale=max(1.0, min(4.0, float(output_scale))),
            # For real output enlargement, anchor the lifted latent strongly to the
            # decoded first-pass video. This keeps identity, composition and scene
            # geometry while the learned upscaler only contributes residual detail.
            correction_ratio=1.0 if output_scale > 1.0 + 1e-6 else 0.0,
            correction_min=0.85 if output_scale > 1.0 + 1e-6 else 0.5,
            correction_max=1.0,
            upscaler_model=_resolve_selflift_upscaler(upscaler_model),
            upscaler_device="cuda",
            upscaler_precision="fp16",
            upscaler_chunking=True,
        )
        return (
            sample_model,
            resolved_highres_model,
            sampler_obj,
            sigmas_tensor,
            sampling_plan,
            sampling_steps,
        )

    @classmethod
    def _run_secondary_sample(
        cls,
        *,
        first_latent: Any,
        first_conditioning: Any,
        h3_context: MiniMaxH3Context,
        highres_model: Any,
        seed: Any,
        sampler_name: Any,
        scheduler: Any,
        second_steps: Any,
        second_denoise: Any,
        upscaler_model: Any,
        output_scale: Any,
        sampler: Any = None,
        on_step: Any = None,
        on_preview: Any = None,
        cfg: float = 1.0,
        negative: Any = None,
    ):
        """Complete a full first pass, then refine the upscaled video latent."""
        from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced

        scale = max(1.0, min(4.0, float(output_scale or 1.5)))
        steps = max(1, min(6, int(second_steps or 4)))
        denoise = max(0.05, min(0.35, float(second_denoise or 0.35)))
        device = "cuda" if getattr(highres_model.load_device, "type", "cpu") == "cuda" else "cpu"
        upscaler_model = _resolve_h3_secondary_upscaler(upscaler_model)
        video_latent, audio_latent = MiniMaxH3EasyRenderPass2._upscale_video_latent(
            first_latent,
            upscaler_model,
            scale,
            device,
            "fp16",
            True,
            highres_model,
        )
        (second_conditioning,) = MiniMaxH3EasySecondPassConditioning.rebuild_from_conditioning(
            first_conditioning,
            h3_context,
            {"samples": video_latent},
        )
        second_input = _lock_audio_latent(
            _segment_pack_latent(video_latent, audio_latent),
            audio_latent,
        )
        print(
            f"[MiniMax H3 Aicg] 二次采样放大 {scale:g}x："
            f"{steps} 步，denoise={denoise:.2f}，音频 latent 原样保留。"
        )
        (second_latent,) = AICG3DSamplerAdvanced().sample(
            highres_model,
            second_conditioning,
            second_input,
            seed,
            sampler_name,
            scheduler,
            steps,
            denoise,
            sampler=sampler,
            sigmas=None,
            on_step=on_step,
            on_preview=on_preview,
            cfg=cfg,
            negative=negative,
        )
        return _restore_audio_latent(second_latent, audio_latent)

    @classmethod
    def _render_digital_human_long(
        cls,
        h3_context: MiniMaxH3Context,
        model: Any,
        noise_seed: Any,
        sampler_name: Any,
        scheduler: Any,
        steps: Any,
        denoise: Any,
        reporter: Any,
        on_preview: Any = None,
        guide_image: Any = None,
        guide_frame_idx: Any = 0,
        digital_human_selflift: bool = True,
        digital_human_cfg: float = 1.0,
        digital_human_transition_step: int = 4,
        digital_human_lowres_scale: float = 0.35,
        digital_human_upscaler_model: str = "none",
        digital_human_upscale_scale: float = 1.5,
        digital_human_lowres_model: Any = None,
        digital_human_highres_model: Any = None,
        external_sampler: Any = None,
        external_sigmas: Any = None,
        digital_human_refiner_lora: str = "none",
        cfg: float = 1.0,
        negative: Any = None,
    ):
        """在同一个渲染器内完成长音频数字人的自动分段与最终合成。"""
        plan = h3_context.digital_human_plan
        if not isinstance(plan, Mapping):
            raise ValueError("数字人长音频计划无效，请重新运行 MiniMax H3 Aicg 主节点")
        bundle = plan.get("bundle")
        source_audio = plan.get("source_audio")
        if not isinstance(bundle, MiniMaxH3Bundle) or not isinstance(source_audio, Mapping):
            raise ValueError("数字人长音频计划缺少模型组合或驱动音频")

        from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced
        base_items = list(plan.get("base_items") or ())
        prompt = str(plan.get("prompt") or "")
        segment_frames = max(5, int(plan.get("segment_frames") or 5))
        total_frames = max(5, int(plan.get("total_frames") or segment_frames))
        segment_count = max(1, int(plan.get("segment_count") or 1))
        width = int(plan.get("width") or 0)
        height = int(plan.get("height") or 0)
        fps = float(plan.get("fps") or h3_context.fps or h3.FPS)
        ref_image_size = str(plan.get("ref_image_size") or REF_IMAGE_MATCH)
        rife_settings = dict(plan.get("rife") or {})
        rife_enabled = bool(rife_settings.get("enabled", False))
        output_scale = max(1.0, min(4.0, float(digital_human_upscale_scale or 1.5)))
        effective_steps = max(1, int(steps or 1))
        refine_enabled = bool(digital_human_selflift)
        sample_model, highres_model = cls._resolve_selflift_models(
            model, digital_human_lowres_model, digital_human_highres_model
        )
        if refine_enabled:
            highres_model = _apply_secondary_refiner_lora(
                highres_model, digital_human_refiner_lora
            )
        sampler_obj = external_sampler or comfy.samplers.sampler_object(sampler_name)
        if external_sigmas is None:
            sigmas_tensor = AICG3DSamplerAdvanced.calculate_sigmas(
                sample_model, scheduler, effective_steps, denoise
            )
        else:
            sigmas_tensor = external_sigmas
        second_steps = max(1, min(6, int(digital_human_transition_step or 4)))
        second_denoise = max(0.05, min(0.35, float(digital_human_lowres_scale or 0.35)))
        total_sample_steps = (effective_steps + (second_steps if refine_enabled else 0)) * segment_count
        reporter.begin_sample(total_sample_steps)
        preview_bar = comfy.utils.ProgressBar(total_sample_steps) if on_preview is not None else None
        completed_steps = 0
        output_frames: list[torch.Tensor] = []
        previous_frame: torch.Tensor | None = None
        produced_frames = 0

        for index in range(segment_count):
            start_frame = index * segment_frames
            if start_frame >= total_frames:
                break
            requested_frames = max(5, min(segment_frames, total_frames - start_frame))
            if index == 0:
                conditioning = h3_context.conditioning
                latent = h3_context.latent
                if guide_image is not None:
                    conditioning = _apply_native_minimax_h3_guide_values(
                        conditioning,
                        latent,
                        video_vae=bundle.video_vae,
                        image=guide_image,
                        frame_idx=guide_frame_idx,
                    )
            else:
                sample_length = _digital_human_sample_length(requested_frames / fps, fps)
                segment_audio = _segment_trim_audio(source_audio, start_frame, requested_frames)
                if segment_audio is None:
                    raise ValueError(f"数字人第 {index + 1} 段音频切片失败")
                segment_items = list(base_items)
                if previous_frame is not None:
                    segment_items.append(_MediaInput(len(segment_items) + 1, "image", previous_frame))
                _validate_reference_media(segment_items, f"数字人第 {index + 1} 段参考")
                conditioning, latent = _reference_conditioning(
                    bundle,
                    prompt,
                    width,
                    height,
                    sample_length,
                    ref_image_size,
                    segment_items,
                    include_audio=False,
                )
                audio_latent, _audio_steps = _encode_reference_audio(bundle.audio_vae, segment_audio)
                latent = _lock_audio_latent(latent, audio_latent)

            segment_seed = (int(noise_seed or 0) + index * 0x9E3779B97F4A7C15) & 0xFFFFFFFFFFFFFFFF

            def callback(_step, clean, _state, _total):
                nonlocal completed_steps
                completed_steps += 1
                reporter.update_sample(completed_steps, total_sample_steps)
                preview = None
                if on_preview is not None:
                    try:
                        preview = on_preview(clean, completed_steps, total_sample_steps)
                    except Exception:
                        preview = None
                if preview_bar is not None:
                    preview_bar.update_absolute(completed_steps, total_sample_steps, preview)
                return preview

            (first_latent,) = AICG3DSamplerAdvanced().sample(
                sample_model,
                conditioning,
                latent,
                segment_seed,
                sampler_name,
                scheduler,
                effective_steps,
                denoise,
                sampler=sampler_obj,
                sigmas=sigmas_tensor,
                on_step=lambda *_args: callback(0, None, None, 0),
                on_preview=on_preview,
                cfg=cfg,
                negative=negative,
            )
            sampled = first_latent
            if refine_enabled:
                sampled = cls._run_secondary_sample(
                    first_latent=first_latent,
                    first_conditioning=conditioning,
                    h3_context=h3_context,
                    highres_model=highres_model,
                    seed=segment_seed,
                    sampler_name=sampler_name,
                    scheduler=scheduler,
                    second_steps=second_steps,
                    second_denoise=second_denoise,
                    upscaler_model=digital_human_upscaler_model,
                    output_scale=output_scale,
                    sampler=sampler_obj,
                    on_step=lambda *_args: callback(0, None, None, 0),
                    cfg=cfg,
                    negative=negative,
                )
            video_latent, _audio_latent = _segment_latent_streams(sampled)
            frames = nodes.VAEDecode().decode(h3_context.video_vae, {"samples": video_latent})[0]
            if not isinstance(frames, torch.Tensor) or frames.ndim != 4 or frames.shape[0] == 0:
                raise RuntimeError(f"数字人第 {index + 1} 段解码失败")
            frames = frames[..., :3].detach().to(device="cpu", dtype=torch.float32).contiguous()
            if frames.shape[0] < requested_frames:
                frames = torch.cat([
                    frames,
                    frames[-1:].repeat(requested_frames - frames.shape[0], 1, 1, 1),
                ], dim=0)
            elif frames.shape[0] > requested_frames:
                frames = frames[:requested_frames]
            if previous_frame is not None:
                if rife_enabled and frames.shape[0] > int(rife_settings.get("multiplier", 4)):
                    multiplier = max(2, int(rife_settings.get("multiplier", 4)))
                    target_index = min(multiplier - 1, int(frames.shape[0]) - 1)
                    try:
                        interpolated = _run_rife_transition(
                            previous_frame,
                            frames[target_index:target_index + 1],
                            rife_settings,
                        )
                        transition = interpolated[1:1 + multiplier]
                        if transition.shape[0] == multiplier:
                            frames = torch.cat([
                                transition.to(device="cpu", dtype=torch.float32).contiguous(),
                                frames[multiplier:],
                            ], dim=0)
                        else:
                            frames[0] = previous_frame[0]
                    except Exception as exc:
                        raise RuntimeError(
                            f"数字人第 {index + 1} 段 RIFE 插帧失败：{exc}"
                        ) from exc
                else:
                    # Exact boundary handoff: no crossfade and no duplicated timeline frame.
                    frames[0] = previous_frame[0]
            previous_frame = frames[-1:].clone()
            output_frames.append(frames)
            produced_frames += int(frames.shape[0])
            print(
                f"[MiniMax H3 Aicg] 数字人长音频 {index + 1}/{segment_count} 完成："
                f"时间轴 {start_frame}-{start_frame + requested_frames} 帧。"
            )
            del first_latent, sampled, video_latent, frames
            comfy.model_management.soft_empty_cache()

        if not output_frames:
            raise RuntimeError("数字人长音频没有生成任何视频帧")
        reporter.begin_decode()
        frames = torch.cat(output_frames, dim=0)
        audio = _segment_trim_audio(source_audio, 0, produced_frames)
        print(
            f"[MiniMax H3 Aicg] 数字人长音频合成：{segment_count} 段，"
            f"{produced_frames} 帧 @ {fps:g}fps。"
        )
        return cls._compose_video(h3_context, frames, audio)

    def render(
        self,
        h3_context,
        noise_seed,
        sampler_name,
        scheduler,
        steps,
        denoise,
        cleanup_after_run=RENDER_CLEANUP_UNLOAD,
        guide_frame_idx=0,
        model=None,
        sampler=None,
        sigmas=None,
        guide_image=None,
        guide_audio=None,
        digital_human_selflift=True,
        digital_human_cfg=1.0,
        digital_human_transition_step=4,
        digital_human_lowres_scale=0.35,
        digital_human_upscaler_model="none",
        digital_human_lowres_model=None,
        digital_human_highres_model=None,
        sample_preview=False,
        digital_human_upscale_scale=1.5,
        digital_human_refiner_lora="none",
        show_advanced_inputs=False,
        relay_vsr_enabled=False,
        relay_vsr_model="",
        relay_vsr_vae="",
        relay_vsr_detail=0.5,
        relay_lock_source_exposure=True,
        custom_sigmas_enabled=False,
        custom_sigmas_string="",
        custom_sigmas_steps=10,
        cfg=1.0,
        negative=None,
    ):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Aicg node")
        model = _resolve_h3_model(h3_context, model)
        sigmas = _resolve_custom_sigmas(
            sigmas,
            custom_sigmas_enabled,
            custom_sigmas_string,
            custom_sigmas_steps,
            "AICG-渲染器（高级·加速）",
        )
        if h3_context.conditioning is None or h3_context.latent is None:
            raise ValueError(
                "MiniMax H3 Aicg 渲染器（高级）只处理单段生成：请把上游 MiniMax H3 Aicg "
                "节点切到图生视频 / 参考 / 数字人模式。Context Segments 请使用 Segment Decode。"
            )
        long_digital_human = h3_context.digital_human_plan is not None
        if long_digital_human and guide_audio is not None:
            raise ValueError("数字人长音频模式已经锁定素材驱动音轨，不能再连接引导音频")
        conditioning = None if long_digital_human else _apply_native_minimax_h3_guide(
            h3_context,
            image=guide_image,
            audio=guide_audio,
            frame_idx=guide_frame_idx,
        )
        from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced
        from aicg3d_h3easy.render_progress import SAMPLE_PREVIEW_ENABLED, RenderPreviewEncoder, RenderProgressReporter

        # 前端会在节点底部按这些进度画一条百分比进度条（带已用时间与剩余估计），
        # 采样占 90%，解码与合成占剩下 10%。开启采样预览时，把解码后的图
        # 作为 ComfyUI 原生预览元组交给 ProgressBar，节点正文会实时刷新。
        reporter = RenderProgressReporter()
        want_preview = bool(SAMPLE_PREVIEW_ENABLED or sample_preview)
        preview = RenderPreviewEncoder(model) if want_preview else None
        on_preview = None
        if preview is not None:
            def preview_callback(x0, *_info):
                # The sampler must receive the native preview tuple; otherwise the
                # image is decoded but ProgressBar is called with preview=None.
                return reporter.update_preview(preview.decode(x0))
            on_preview = preview_callback
        done = False
        try:
            if long_digital_human:
                video = self._render_digital_human_long(
                    h3_context,
                    model,
                    noise_seed,
                    sampler_name,
                    scheduler,
                    steps,
                    denoise,
                    reporter,
                    on_preview=on_preview,
                    guide_image=guide_image,
                    guide_frame_idx=guide_frame_idx,
                    digital_human_selflift=digital_human_selflift,
                    digital_human_cfg=digital_human_cfg,
                    digital_human_transition_step=digital_human_transition_step,
                    digital_human_lowres_scale=digital_human_lowres_scale,
                    digital_human_upscaler_model=digital_human_upscaler_model,
                    digital_human_upscale_scale=digital_human_upscale_scale,
                    digital_human_lowres_model=digital_human_lowres_model,
                    digital_human_highres_model=digital_human_highres_model,
                    digital_human_refiner_lora=digital_human_refiner_lora,
                    external_sampler=sampler,
                    external_sigmas=sigmas,
                    cfg=cfg,
                    negative=negative,
                )
            else:
                if bool(digital_human_selflift):
                    sample_model, highres_model = self._resolve_selflift_models(
                        model, digital_human_lowres_model, digital_human_highres_model
                    )
                    highres_model = _apply_secondary_refiner_lora(
                        highres_model, digital_human_refiner_lora
                    )
                    first_steps = _external_sampling_steps(sigmas, steps)
                    second_steps = max(1, min(6, int(digital_human_transition_step or 4)))
                    second_denoise = max(0.05, min(0.35, float(digital_human_lowres_scale or 0.35)))
                    total_steps = first_steps + second_steps
                    reporter.begin_sample(total_steps)

                    def first_step(done, _total):
                        reporter.update_sample(min(first_steps, int(done or 0)), total_steps)

                    def second_step(done, _total):
                        reporter.update_sample(
                            first_steps + min(second_steps, int(done or 0)),
                            total_steps,
                        )

                    (first_latent,) = AICG3DSamplerAdvanced().sample(
                        sample_model,
                        conditioning,
                        h3_context.latent,
                        noise_seed,
                        sampler_name,
                        scheduler,
                        steps,
                        denoise,
                        sampler=sampler,
                        sigmas=sigmas,
                        on_step=first_step,
                        on_preview=on_preview,
                        cfg=cfg,
                        negative=negative,
                    )
                    sampled = self._run_secondary_sample(
                        first_latent=first_latent,
                        first_conditioning=conditioning,
                        h3_context=h3_context,
                        highres_model=highres_model,
                        seed=noise_seed,
                        sampler_name=sampler_name,
                        scheduler=scheduler,
                        second_steps=second_steps,
                        second_denoise=second_denoise,
                        upscaler_model=digital_human_upscaler_model,
                        output_scale=digital_human_upscale_scale,
                        sampler=sampler,
                        on_step=second_step,
                        on_preview=on_preview,
                        cfg=cfg,
                        negative=negative,
                    )
                else:
                    sampling_steps = _external_sampling_steps(sigmas, steps)
                    reporter.begin_sample(sampling_steps)
                    (sampled,) = AICG3DSamplerAdvanced().sample(
                        model,
                        conditioning,
                        h3_context.latent,
                        noise_seed,
                        sampler_name,
                        scheduler,
                        steps,
                        denoise,
                        sampler=sampler,
                        sigmas=sigmas,
                        on_step=reporter.update_sample,
                        on_preview=on_preview,
                        cfg=cfg,
                        negative=negative,
                    )
                reporter.begin_decode()
                frames, audio = self._decode_av(h3_context, sampled)
                if not isinstance(frames, torch.Tensor) or frames.ndim != 4 or frames.shape[0] == 0:
                    raise RuntimeError("MiniMax H3 渲染器：解码后没有得到可用的视频帧")
                frames = frames[..., :3].detach().to(device="cpu", dtype=torch.float32).contiguous()
                if h3_context.source_audio is not None:
                    # 数字人单段 / 锁定参考音频：驱动音轨就是最终音轨。
                    driver = _segment_trim_audio(h3_context.source_audio, 0, int(frames.shape[0]))
                    if driver is not None:
                        audio = driver
                video = InputImpl.VideoFromComponents(
                    Types.VideoComponents(
                        images=frames,
                        audio=audio,
                        frame_rate=Fraction(str(float(h3_context.fps or h3.FPS))),
                    )
                )
            if bool(relay_vsr_enabled):
                relay_runner = relay_vsr.RelayVSRRunner(
                    relay_vsr_model,
                    relay_vsr_vae,
                    detail=float(relay_vsr_detail),
                    lock_source_exposure=bool(relay_lock_source_exposure),
                )
                video = relay_vsr.apply_to_video(video, relay_runner)
            done = True
            return (video,)
        finally:
            reporter.finish(done)
            # 采样与解码的大张量到这里已经交出去了，收尾时释放显存与内存，
            # 让长视频渲染结束后不再一直占着显卡。
            _release_render_resources(cleanup_after_run)


#: 二采放大节点的阶段落点：一采已经在上一个节点里跑完，这里从放大开始排，
#: 放大 12% / 二采 78%，剩下的留给解码与合成（SAMPLE_SHARE = 90% 是二采的终点）。
PASS2_UPSCALE_BEGIN = 0.0
PASS2_UPSCALE_END = 0.12

#: 一采节点的阶段落点：采样 90%，剩下 10% 留给解码与合成。
PASS1_SAMPLE_END = 0.90

#: 一采节点交给「二采放大」节点的那一条线里装的东西：
#: ``{"latent": 一采 AV latent, "context": H3 上下文}``。
PASS1_PAYLOAD_TYPE = "AICG3D_H3_PASS1"

#: 放大倍数低于它就当没开（1.0 = 不放大，直接按原分辨率跑二采）。
PASS2_UPSCALE_THRESHOLD = 1.0 + 1e-6

#: 「顺便出一份一采成片」的开关取值。
PASS2_FIRST_PASS_OFF = "关"
PASS2_FIRST_PASS_ON = "开"
PASS2_FIRST_PASS_CHOICES = (PASS2_FIRST_PASS_OFF, PASS2_FIRST_PASS_ON)

#: 「二采分块采样」开关：显存吃紧时把二采按空间切块逐块跑，采完再拼回整幅。
PASS2_TILED_OFF = "关"
PASS2_TILED_ON = "开"
PASS2_TILED_CHOICES = (PASS2_TILED_OFF, PASS2_TILED_ON)

#: 二采输出尺寸模式。目标分辨率模式可直接把 720P 输出为 1080P。
PASS2_UPSCALE_MODE_SCALE = "按倍数放大"
PASS2_UPSCALE_MODE_TARGET = "目标分辨率（720P→1080P）"
PASS2_UPSCALE_MODE_REPAIR = "仅采样修复（不再放大）"
PASS2_UPSCALE_MODE_CHOICES = (
    PASS2_UPSCALE_MODE_SCALE,
    PASS2_UPSCALE_MODE_TARGET,
    PASS2_UPSCALE_MODE_REPAIR,
)
PASS2_TARGET_WIDTH = 1920
PASS2_TARGET_HEIGHT = 1088

#: 二采独立修复引擎。选择引擎后，节点会对上一颗二采传下来的画面做真实的
#: 超分/视频修复，再把结果编码回 H3 latent，供下一颗二采继续接龙。
PASS2_REPAIR_OFF = "关闭（仅 H3 二采）"
PASS2_REPAIR_SEEDVR2 = "SeedVR2 视频修复"
PASS2_REPAIR_RTX = "RTX VSR 超分"
PASS2_REPAIR_VOSR2 = "VOSR2 单帧修复"
PASS2_REPAIR_CHOICES = (
    PASS2_REPAIR_OFF,
    PASS2_REPAIR_SEEDVR2,
    PASS2_REPAIR_RTX,
    PASS2_REPAIR_VOSR2,
)
PASS2_REPAIR_AUTO_MODEL = "自动选择"
PASS2_REPAIR_VOSR2_PREFIX = "VOSR2 / "

#: 二采修复参数的默认值。
PASS2_REPAIR_SCALE = 1.0
PASS2_REPAIR_BATCH_SIZE = 5
PASS2_REPAIR_TEMPORAL_OVERLAP = 2
PASS2_REPAIR_COLOR = "lab"

#: 二采分块的默认参数（沿用「分段二采」里 tiled_low_vram 那套取值）。
PASS2_TILE_WIDTH = 512
PASS2_TILE_HEIGHT = 512
PASS2_TILE_OVERLAP = 128
PASS2_TILE_FADE = 32

#: 「采样预览」开关：开着的话每一步都把中间结果推给 ComfyUI 原生预览通道。
#: 一采节点与二采放大节点共用这套取值。
RENDER_PREVIEW_OFF = "关"
RENDER_PREVIEW_ON = "开"
RENDER_PREVIEW_CHOICES = (RENDER_PREVIEW_OFF, RENDER_PREVIEW_ON)

#: 采样预览的默认间隔（步）：1 = 每步都推一张，越大越省。
RENDER_PREVIEW_INTERVAL = 1


def _scan_pass2_repair_models() -> tuple[list[str], list[str]]:
    """Return SeedVR2 files and VOSR2 bundle names without requiring either plugin."""
    models_root = str(getattr(folder_paths, "models_dir", "") or "")
    seedvr_names: list[str] = []
    for folder_name in ("SEEDVR2", "seedvr2"):
        folder = os.path.join(models_root, folder_name)
        if not os.path.isdir(folder):
            continue
        for entry in sorted(os.listdir(folder), key=str.lower):
            path = os.path.join(folder, entry)
            if os.path.isfile(path) and entry.lower().endswith((".safetensors", ".gguf")):
                if "vae" in entry.lower():
                    continue
                if entry not in seedvr_names:
                    seedvr_names.append(entry)

    vosr_names: list[str] = []
    vosr_root = os.path.join(models_root, "vosr2")
    if os.path.isdir(vosr_root):
        for entry in sorted(os.listdir(vosr_root), key=str.lower):
            path = os.path.join(vosr_root, entry)
            if not os.path.isdir(path) or entry.startswith(".") or entry.startswith("_"):
                continue
            args_path = os.path.join(path, "args.json")
            if os.path.isfile(args_path):
                vosr_names.append(entry)
    return seedvr_names, vosr_names


def _pass2_repair_model_choices() -> list[str]:
    seedvr_names, vosr_names = _scan_pass2_repair_models()
    choices = [PASS2_REPAIR_AUTO_MODEL, *seedvr_names]
    choices.extend(f"{PASS2_REPAIR_VOSR2_PREFIX}{name}" for name in vosr_names)
    return choices


def _node_output_first(result: Any) -> Any:
    """Read one value from both legacy tuple returns and comfy_api NodeOutput."""
    if hasattr(result, "args"):
        values = result.args
        return values[0] if values else None
    if hasattr(result, "result"):
        values = result.result
        if isinstance(values, tuple):
            return values[0] if values else None
        return values
    if isinstance(result, tuple):
        return result[0] if result else None
    return result


def _external_sampling_steps(sigmas: Any, fallback: Any) -> int:
    try:
        if sigmas is not None and hasattr(sigmas, "shape") and len(sigmas.shape):
            return max(1, int(sigmas.shape[-1]) - 1)
    except Exception:
        pass
    return max(1, int(fallback or 1))


#: 节点内置的「自定义 Sigmas」：与 KJNodes 的 Custom Sigmas 完全同一套解析规则，
#: 省掉画布上额外挂一颗节点。空字符串 = 关闭，继续用 调度器 + 步数。
CUSTOM_SIGMAS_HINT = "1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0"


def _parse_custom_sigmas(text: str) -> list[float] | None:
    """把 ``1.0, 0.97, 0.8`` 这样的文本拆成浮点列表；空文本返回 None。"""
    raw = (
        str(text or "")
        .replace("\r", ",")
        .replace("\n", ",")
        .replace(";", ",")
        .replace("，", ",")
    )
    values: list[float] = []
    for chunk in raw.split(","):
        chunk = chunk.strip()
        if not chunk:
            continue
        try:
            values.append(float(chunk))
        except ValueError as exc:
            raise ValueError(
                f"自定义 Sigmas 里有无法解析的数值：{chunk!r}。"
                f"请用英文逗号分隔，例如 {CUSTOM_SIGMAS_HINT}"
            ) from exc
    return values or None


def _loglinear_interp_sigmas(values: Any, count: int):
    """与 KJNodes ``loglinear_interp`` 同一算法：对递减序列做对数线性插值。"""
    import numpy as np

    source = np.asarray(values, dtype=np.float64)
    # 0 在对数里是 -inf：夹到一个极小正数，插值结果与 KJNodes 的 exp(-inf)=0 一致。
    logged = np.log(np.maximum(source, 1e-12))
    xs = np.linspace(0.0, 1.0, logged.size)
    ys = logged[::-1]
    new_xs = np.linspace(0.0, 1.0, int(count))
    new_ys = np.interp(new_xs, xs, ys)
    return np.exp(new_ys)[::-1].copy()


def _custom_sigmas_tensor(text: str, steps: Any, scope: str = ""):
    """文本 -> H3 采样用的 SIGMAS 张量；空文本返回 None（表示不启用）。"""
    values = _parse_custom_sigmas(text)
    if values is None:
        return None
    if len(values) < 2:
        raise ValueError(
            f"自定义 Sigmas 至少需要两个数值（首项是起始 sigma，末项是终点 0），"
            f"当前只有一个：{values[0]}"
        )
    if any(value < 0 for value in values):
        raise ValueError("自定义 Sigmas 不能有负数，请检查数值列表")
    total = max(1, int(steps or 1)) + 1
    tensor = torch.tensor(values, dtype=torch.float32)
    if tensor.numel() != total:
        tensor = torch.tensor(
            _loglinear_interp_sigmas(values, total), dtype=torch.float32
        )
    tensor = tensor.float().contiguous()
    tensor[-1] = 0.0
    if bool((tensor[:-1] - tensor[1:] < 0).any()):
        print(
            f"[MiniMax H3 Aicg] {scope or '渲染器'}：自定义 Sigmas 不是严格递减，"
            "采样可能出现回噪或画质跳变，请检查数值顺序。",
            flush=True,
        )
    return tensor


def _resolve_custom_sigmas(
    external_sigmas: Any,
    enabled: Any,
    text: Any,
    steps: Any,
    scope: str = "",
):
    """外部 SIGMAS 优先；没接线时用节点内置的自定义 Sigmas（开关控制）。"""
    label = scope or "渲染器"
    if external_sigmas is not None:
        if bool(enabled) and str(text or "").strip():
            print(
                f"[MiniMax H3 Aicg] {label}：外部 Sigmas 已连接，"
                "节点内自定义 Sigmas 不生效（外部优先）。",
                flush=True,
            )
        return external_sigmas
    if not bool(enabled):
        return None
    tensor = _custom_sigmas_tensor(text, steps, label)
    if tensor is None:
        print(
            f"[MiniMax H3 Aicg] {label}：已打开自定义 Sigmas，但输入为空，"
            "本次改用 调度器 + 步数。",
            flush=True,
        )
        return None
    print(
        f"[MiniMax H3 Aicg] {label}：自定义 Sigmas 生效，{int(tensor.numel()) - 1} 步"
        "（覆盖调度器、步数与降噪截断）。",
        flush=True,
    )
    return tensor


def _preview_step_filter(interval: Any):
    """按「预览间隔」筛采样步：返回 ``should_push(step, total) -> bool``。

    ``interval <= 1`` 时每步都推；否则按绝对步号隔几步推一张。第一步和整段采样的
    最后一步始终放行：开局就有画面，间隔比总步数还大时也能看到成图。
    """
    interval = max(1, int(interval or 1))
    state = {"last": None}

    def should_push(step: Any, total: Any) -> bool:
        if interval <= 1:
            return True
        done = int(step or 0)
        at_end = bool(total) and done >= int(total)
        if not at_end and state["last"] is not None and done - state["last"] < interval:
            return False
        state["last"] = done
        return True

    return should_push


def _unpack_pass1(pass1: Any) -> tuple[Any, Any]:
    """「二采放大」节点收到的一采数据 -> ``(AV latent, H3 上下文)``。

    一采节点把这两样打包成一条 ``AICG3D_H3_PASS1`` 线；这里只做拆包与校验，
    拿不到就给出能看懂的报错，而不是让二采在后面用 None 报一串无关的错。
    """
    if isinstance(pass1, Mapping):
        latent = pass1.get("latent")
        context = pass1.get("context")
        if latent is not None and context is not None:
            return latent, context
    raise ValueError(
        "请把 AICG-渲染器（一采）的「一采数据」，或上一颗二采放大节点的「二采数据」，"
        "接到这个节点的 pass1 输入"
    )


class MiniMaxH3EasyRenderAdvancedWithModel(MiniMaxH3EasyRenderAdvanced):
    """Same renderer, with H3 Context above MODEL for a clean two-track layout."""

    DESCRIPTION = (
        "AICG-渲染器（高级·加速）：H3 Context 负责条件与 latent，MODEL 优先使用显式补丁链。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        base = super().INPUT_TYPES()
        base_required = dict(base["required"])
        # cfg 是最后追加的新控件：先摘出来，最后再放回末尾，
        # 免得它插在 relay_vsr_* 之前把这些历史控件的位置挤错行。
        cfg_definition = base_required.pop("cfg")
        required = {}
        # 两条数据轨道：H3 Context 在上、模型在下；其余基础控件保持原有顺序。
        required["h3_context"] = base_required.pop("h3_context")
        required["model"] = ("MODEL",)
        required.update(base_required)
        optional = dict(base.get("optional", {}))
        optional.pop("model", None)
        # 高级输入使用一个可记忆的总开关折叠。采样预览固定放在最后一行，
        # 避免二采参数展开后预览控件又跑到节点中间。
        preview_definition = required.pop("sample_preview")
        refiner_definition = required.pop("digital_human_refiner_lora")
        required["digital_human_refiner_lora"] = refiner_definition
        relay_definitions = {
            name: required.pop(name)
            for name in (
                "relay_vsr_enabled",
                "relay_vsr_model",
                "relay_vsr_vae",
                "relay_vsr_detail",
                "relay_lock_source_exposure",
            )
        }
        required["show_advanced_inputs"] = (
            "BOOLEAN",
            {
                "default": False,
                "tooltip": (
                    "开 = 显示外部采样器、外部 Sigmas、引导图片、引导音频、首采模型和二采模型；"
                    "关 = 收起这些可选输入。已连接的输入会自动保持展开，不会断线。"
                ),
            },
        )
        required["sample_preview"] = preview_definition
        # RelayVSR controls stay after every legacy widget. The frontend moves
        # them visually, while old positional workflow values remain valid.
        required.update(relay_definitions)
        # 内置「自定义 Sigmas」：省掉画布外挂的 Custom Sigmas 节点。三个控件
        # 追加在最后，旧工作流按位置保存的 widget 值不会被挤乱；界面上由
        # 「自定义 Sigmas」开关折叠，关着时不占行高。外接 sigmas 接口仍然保留。
        required["custom_sigmas_enabled"] = (
            "BOOLEAN",
            {
                "default": False,
                "tooltip": (
                    "开 = 显示节点内置的自定义 Sigmas 输入（纯文本升格码），直接覆盖调度器和步数；"
                    "关 = 收起这两行，继续用 调度器 + 步数。"
                    "外部 sigmas 接口仍然有效，接上线后外部优先。"
                ),
            },
        )
        required["custom_sigmas_string"] = (
            "STRING",
            {
                "default": "",
                "multiline": True,
                "tooltip": (
                    "自定义 Sigmas（升格码）：英文逗号分隔的 sigma 序列，例如 "
                    f"{CUSTOM_SIGMAS_HINT}"
                    "。项数不等于「步数 + 1」时自动做对数线性插值（与 KJNodes Custom Sigmas 同一算法）。"
                ),
            },
        )
        required["custom_sigmas_steps"] = (
            "INT",
            {
                "default": 10,
                "min": 1,
                "max": 255,
                "step": 1,
                "tooltip": (
                    "自定义 Sigmas 的目标步数：序列项数不是 步数+1 时按这个步数做对数线性插值；"
                    "生效后实际采样步数由这条曲线决定，节点上的「步数」不再起作用。"
                ),
            },
        )
        # 新控件统一放在最后一位：旧工作流按位置保存的 widget 值不会被挤乱。
        required["cfg"] = cfg_definition
        return {"required": required, "optional": optional}


class _StageAbsoluteProgress:
    """把分块采样的进度回调同时接到「原生进度条」和「渲染器阶段进度条」上。

    分块采样用的是 ``MiniMaxH3EasySegmentRender._sample_one``，它只认
    ``update_absolute(done, total, preview)``：这里既转发给 ComfyUI 原生
    ``ProgressBar``（节点上的实时采样预览图就是靠它推给前端的），又转成
    ``update_stage`` 推动渲染器自己那条整体进度条。
    """

    def __init__(self, reporter: Any) -> None:
        self._reporter = reporter
        self._bar = comfy.utils.ProgressBar(1)

    def update_absolute(self, value: Any, total: Any = 0, preview: Any = None) -> None:
        try:
            self._bar.update_absolute(int(value), int(total or 0), preview)
        except Exception:
            pass
        if self._reporter is None:
            return
        try:
            self._reporter.update_stage(int(value), int(total or 0))
        except Exception:
            pass


class MiniMaxH3EasyRenderPass1(MiniMaxH3EasyRenderAdvanced):
    """AICG-渲染器（一采）

    二采放大拆出去以后，这里是「只跑一采」的那一半 —— 采样 + 解码 + 合成：

        一采采样        RandomNoise + BasicScheduler + KSamplerSelect + BasicGuider + SamplerCustomAdvanced
        解码 + 合成     VAEDecode + VAEDecodeAudio + CreateVideo

    接上游 MiniMax H3 Aicg 的一条 h3_context，输出两条：

        video   一采成片，直接接 SaveVideo 就能出片
        pass1   一采数据（AV latent + H3 上下文），接 AICG-渲染器（二采放大）继续放大精修

    两个节点各自独立：只想要一采就把 video 接出去；想接着放大精修，再把 pass1
    串到二采放大节点，画布上始终是一条线。
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "render"
    RETURN_TYPES = (PASS1_PAYLOAD_TYPE, "VIDEO")
    RETURN_NAMES = ("pass1", "video")
    DESCRIPTION = (
        "一采一条龙：采样 -> 解码 + 合成，输出成片 VIDEO 和一条「一采数据」。"
        "接 MiniMax H3 Aicg 的 h3_context，成片直接连 SaveVideo；"
        "「一采数据」接到 AICG-渲染器（二采放大）就能继续放大精修。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
                "noise_seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": -1,
                        "max": 0xFFFFFFFFFFFFFFFF,
                        "control_after_generate": True,
                        "tooltip": "一采噪声种子；0 或 -1 = 每次随机（实际种子会打在采样日志里）。",
                    },
                ),
                "sampler_name": (comfy.samplers.SAMPLER_NAMES,),
                "scheduler": (comfy.samplers.SCHEDULER_NAMES,),
                "steps": ("INT", {"default": 20, "min": 1, "max": 10000}),
                "denoise": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.0,
                        "max": 1.0,
                        "step": 0.01,
                        "tooltip": "一采降噪：1.0 = 从整条 sigma 调度表开头跑。",
                    },
                ),
                "sample_preview": (
                    list(RENDER_PREVIEW_CHOICES),
                    {
                        "default": RENDER_PREVIEW_OFF,
                        "tooltip": (
                            "开：一采每一步都把中间结果走 ComfyUI 原生预览通道推给前端，"
                            "实时采样画面直接显示在这个节点上（右侧图片流面板同样能看到），"
                            "代价是每步多一次预览解码；关：只留底部那条百分比进度条。"
                        ),
                    },
                ),
                "preview_interval": (
                    "INT",
                    {
                        "default": RENDER_PREVIEW_INTERVAL,
                        "min": 1,
                        "max": 1000,
                        "step": 1,
                        "tooltip": (
                            "每隔多少步推一张预览图（1 = 每步都推）。"
                            "调大能省掉预览解码与前端刷新的开销，采样更快、画面刷新更慢；"
                            "第一步与整段采样的最后一步始终会推一张，方便看开局与成图。"
                        ),
                    },
                ),
                "cleanup_after_run": (
                    list(RENDER_CLEANUP_CHOICES),
                    {
                        "default": RENDER_CLEANUP_UNLOAD,
                        "tooltip": (
                            "跑完这个节点后怎么收尾："
                            "卸载模型 = 连模型一起卸出显存并回收内存，占用最低，但下次运行要重新加载；"
                            "释放缓存 = 只把 PyTorch 缓存的显存还给驱动并回收内存，模型留在显存里，下次跑得快；"
                            "不处理 = 保持 ComfyUI 默认行为。"
                        ),
                    },
                ),
                "decode_first_pass": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": (
                            "开 = 一采后顺便解码成 VIDEO，可单独保存一采成片；"
                            "关 = 只输出一采 latent 给二采，跳过 VAEDecode/合成，连续二采更快。"
                        ),
                    },
                ),
                "run_nonce": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 0xFFFFFFFFFFFFFFFF,
                        "tooltip": "内部缓存序号：右上角完整运行时自动更新，用于强制重新一采。"
                    },
                ),
                # 追加在最后：旧工作流按位置保存的 widget 值不会被挤乱。
                "cfg": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.0,
                        "max": 30.0,
                        "step": 0.1,
                        "tooltip": (
                            "正/负提示词引导强度。1.0 = 只跑正向条件（旧版行为，最快）；"
                            "大于 1 且接了「negative」才启用真 CFG，每步多跑一遍模型，速度约减半。"
                        ),
                    },
                ),
            },
            "optional": {
                "model": ("MODEL",),
                "sampler": (
                    "SAMPLER",
                    {"tooltip": "可选外部采样器，例如 DMAD Sampler。连接后覆盖 sampler_name。"},
                ),
                "sigmas": (
                    "SIGMAS",
                    {"tooltip": "可选外部 Sigmas，例如 DMAD Sigmas。连接后覆盖 scheduler、steps 和 denoise 截断。"},
                ),
                "negative": (
                    "CONDITIONING",
                    {"tooltip": "可选负向条件；配上 cfg > 1 才真正生效，不接就按单条件跑。"},
                ),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        keys = (
            "noise_seed", "sampler_name", "scheduler", "steps", "denoise",
            "sampler", "sigmas", "sample_preview", "preview_interval",
            "decode_first_pass",
            "run_nonce",
            "cfg",
        )
        return "|".join(str(kwargs.get(key, "")) for key in keys)

    def render(
        self,
        h3_context,
        noise_seed,
        sampler_name,
        scheduler,
        steps,
        denoise,
        sample_preview=RENDER_PREVIEW_OFF,
        preview_interval=RENDER_PREVIEW_INTERVAL,
        cleanup_after_run=RENDER_CLEANUP_UNLOAD,
        decode_first_pass=True,
        run_nonce=0,
        cfg=1.0,
        model=None,
        sampler=None,
        sigmas=None,
        negative=None,
    ):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Aicg node")
        if h3_context.conditioning is None or h3_context.latent is None:
            raise ValueError(
                "AICG-渲染器（一采）只处理单段生成：请把上游 MiniMax H3 Aicg "
                "节点切到图生视频 / 参考 / 数字人模式。Context Segments 请使用 Segment Decode。"
            )

        model = _resolve_h3_model(h3_context, model)
        from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced
        from aicg3d_h3easy.render_progress import (
            SAMPLE_PREVIEW_ENABLED,
            STAGE_SAMPLE,
            RenderPreviewEncoder,
            RenderProgressReporter,
        )

        reporter = RenderProgressReporter()
        # 采样预览看节点上的开关；模块级 SAMPLE_PREVIEW_ENABLED 仍然能把所有渲染节点强制打开。
        want_preview = SAMPLE_PREVIEW_ENABLED or str(sample_preview or "").strip() == RENDER_PREVIEW_ON
        preview = RenderPreviewEncoder(model) if want_preview else None
        on_preview = None
        if preview is not None:
            should_push = _preview_step_filter(preview_interval)

            def preview_callback(x0, step=None, total=None, *_info):
                if not should_push(step, total):
                    return None
                return reporter.update_preview(preview.decode(x0))
            on_preview = preview_callback

        done = False
        try:
            # ---- 一采：和 AICG-渲染器（高级）完全同一套采样 ----
            sampling_steps = _external_sampling_steps(sigmas, steps)
            reporter.begin_stage(STAGE_SAMPLE, 0.0, PASS1_SAMPLE_END, sampling_steps)
            (first_latent,) = AICG3DSamplerAdvanced().sample(
                model,
                h3_context.conditioning,
                h3_context.latent,
                noise_seed,
                sampler_name,
                scheduler,
                steps,
                denoise,
                sampler=sampler,
                sigmas=sigmas,
                on_step=reporter.update_stage,
                on_preview=on_preview,
                cfg=cfg,
                negative=negative,
            )

            # ---- 可选解码：连通二采时可以跳过，直接把一采 latent 交给下游 ----
            if not bool(decode_first_pass):
                done = True
                return ({"latent": first_latent, "context": h3_context}, None)

            reporter.begin_decode()
            frames, audio = self._decode_av(h3_context, first_latent)
            video = self._compose_video(h3_context, frames, audio)
            done = True
            return ({"latent": first_latent, "context": h3_context}, video)
        finally:
            reporter.finish(done)
            _release_render_resources(cleanup_after_run)


class MiniMaxH3EasyRenderPass2(MiniMaxH3EasyRenderAdvanced):
    """AICG-渲染器（二采放大）

    接着「AICG-渲染器（一采）」跑后半程，把以前要摊在画布上的步骤收成一个：

        拆 AV latent    LTXVSeparateAVLatent
        Latent 3D 放大  AICG 3D Latent 放大（24 通道视频 latent，时间轴不变）
        拼回 AV latent  LTXVConcatAVLatent
        二采条件        MiniMax H3 Aicg 二采条件
        二采采样        同一套五合一（denoise 由 second_pass_denoise 控制）
        解码 + 合成     VAEDecode + VAEDecodeAudio + CreateVideo

    输入是上游一采节点的一条「一采数据」，输出一条 VIDEO 直接接 SaveVideo：
    音频那一路不放大，原样带进二采，二采再把音画一起精修一遍。
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "render"
    RETURN_TYPES = (PASS1_PAYLOAD_TYPE, "VIDEO", "VIDEO")
    RETURN_NAMES = ("pass_data", "first_pass_video", "video")
    DESCRIPTION = (
        "二采放大一条龙：拆 AV latent -> Latent 3D 放大 -> 拼回 AV latent -> "
        "二采条件 -> 二采采样 -> 解码 + 合成，只输出一条 VIDEO。"
        "接 AICG-渲染器（一采）的「一采数据」，输出直接连 SaveVideo；"
        "「二采数据」输出二采后的真实 latent，可继续接下一颗二采放大节点，实现多级放大；"
        "二采重画力度看 second_pass_denoise（0.30~0.35 最稳）。"
        "输出尺寸支持按倍数、720P→1080P 目标分辨率，以及不放大只做画质修复。"
    )

    @staticmethod
    def _upscale_model_choices() -> list[str]:
        """latent 放大器模型列表（模型文件夹为空时给个占位项，面板不至于开不出来）。"""
        try:
            choices = list(scan_latent_upscaler_models() or [])
        except Exception:
            choices = []
        return choices or ["(没有找到 Latent 放大器模型)"]

    @staticmethod
    def _repair_model_choices() -> list[str]:
        """List independently installed video restoration models when available."""
        try:
            return _pass2_repair_model_choices()
        except Exception:
            return [PASS2_REPAIR_AUTO_MODEL]

    @staticmethod
    def _external_node_classes(engine: str) -> dict[str, Any]:
        mappings = getattr(nodes, "NODE_CLASS_MAPPINGS", {}) or {}
        required = {
            PASS2_REPAIR_SEEDVR2: ("SeedVR2VideoUpscaler",),
            PASS2_REPAIR_RTX: ("RTXVideoSuperResolution",),
            PASS2_REPAIR_VOSR2: ("VOSR2ModelLoader", "VOSR2Upscale"),
        }.get(str(engine or "").strip(), ())
        missing = [name for name in required if name not in mappings]
        if missing:
            packages = {
                PASS2_REPAIR_SEEDVR2: "ComfyUI-SeedVR2_VideoUpscaler",
                PASS2_REPAIR_RTX: "comfyui_nvidia_rtx_nodes（需要 NVIDIA RTX 显卡与 nvvfx）",
                PASS2_REPAIR_VOSR2: "ComfyUI-VOSR2",
            }
            raise ValueError(
                f"已选择“{engine}”，但缺少节点 {', '.join(missing)}。"
                f"请安装或启用 {packages.get(str(engine).strip(), '对应修复节点')}，"
                "或把“修复引擎”改回关闭。"
            )
        return {name: mappings[name] for name in required}

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "pass1": (PASS1_PAYLOAD_TYPE,),
                "sampler_name": (comfy.samplers.SAMPLER_NAMES,),
                "scheduler": (comfy.samplers.SCHEDULER_NAMES,),
                "steps": ("INT", {"default": 20, "min": 1, "max": 10000}),
                "second_pass_seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": -1,
                        "max": 0xFFFFFFFFFFFFFFFF,
                        "control_after_generate": True,
                        "tooltip": "二采噪声种子；0 或 -1 = 每次随机（实际种子会打在采样日志里）。",
                    },
                ),
                "second_pass_denoise": (
                    "FLOAT",
                    {
                        "default": 0.5,
                        "min": 0.0,
                        "max": 1.0,
                        "step": 0.01,
                        "tooltip": (
                            "二采重画力度：0.30~0.35 最稳，越大改得越多"
                            "（放大出来的细节也越容易被改掉）。"
                        ),
                    },
                ),
                "tiled_sampling": (
                    list(PASS2_TILED_CHOICES),
                    {
                        "default": PASS2_TILED_OFF,
                        "tooltip": (
                            "开：二采按空间分块逐块采样再拼回整幅，显存占用只跟单块有关，"
                            "长片 / 放大后不容易爆显存（比整幅慢一点）；"
                            "关：整幅一次跑完，最快。"
                        ),
                    },
                ),
                "tile_width": (
                    "INT",
                    {
                        "default": PASS2_TILE_WIDTH,
                        "min": 32,
                        "max": nodes.MAX_RESOLUTION,
                        "step": 32,
                        "tooltip": "二采分块宽度（像素，32 的倍数）：越大越快、越吃显存。",
                    },
                ),
                "tile_height": (
                    "INT",
                    {
                        "default": PASS2_TILE_HEIGHT,
                        "min": 32,
                        "max": nodes.MAX_RESOLUTION,
                        "step": 32,
                        "tooltip": "二采分块高度（像素，32 的倍数）。",
                    },
                ),
                "tile_overlap": (
                    "INT",
                    {
                        "default": PASS2_TILE_OVERLAP,
                        "min": 32,
                        "max": nodes.MAX_RESOLUTION,
                        "step": 32,
                        "tooltip": "相邻分块的重叠（像素）：越大接缝越淡，必须小于分块宽高。",
                    },
                ),
                "tile_fade": (
                    "INT",
                    {
                        "default": PASS2_TILE_FADE,
                        "min": 0,
                        "max": nodes.MAX_RESOLUTION,
                        "step": 32,
                        "tooltip": "重叠区里真正做过渡的长度：0 = 硬拼，不能大于重叠。",
                    },
                ),
                "latent_upscale_model": (cls._upscale_model_choices(),),
                "upscale_scale": (
                    "FLOAT",
                    {
                        "default": 1.2,
                        "min": 1.0,
                        "max": 4.0,
                        "step": 0.05,
                        "tooltip": "latent 放大倍数：1.0 = 不放大，只按原分辨率跑二采。",
                    },
                ),
                "upscale_device": (["cuda", "cpu"], {"default": "cuda"}),
                "upscale_precision": (["fp16", "fp32", "bf16"], {"default": "fp16"}),
                "upscale_chunking": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": "长片按时间分块放大并做重叠融合，显存更省；短片可以关掉。",
                    },
                ),
                "output_first_pass": (
                    list(PASS2_FIRST_PASS_CHOICES),
                    {
                        "default": PASS2_FIRST_PASS_OFF,
                        "tooltip": (
                            "开：额外解码一采 latent，从 first_pass_video 输出一份对照成片"
                            "（更慢、更占显存），方便和二采直接对比。"
                        ),
                    },
                ),
                "cleanup_after_run": (
                    list(RENDER_CLEANUP_CHOICES),
                    {
                        "default": RENDER_CLEANUP_UNLOAD,
                        "tooltip": (
                            "跑完这个节点后怎么收尾："
                            "卸载模型 = 连模型一起卸出显存并回收内存，占用最低，但下次运行要重新加载；"
                            "释放缓存 = 只把 PyTorch 缓存的显存还给驱动并回收内存，模型留在显存里，下次跑得快；"
                            "不处理 = 保持 ComfyUI 默认行为。"
                        ),
                    },
                ),
                "sample_preview": (
                    list(RENDER_PREVIEW_CHOICES),
                    {
                        "default": RENDER_PREVIEW_OFF,
                        "tooltip": (
                            "开：二采每一步都把中间结果走 ComfyUI 原生预览通道推给前端，"
                            "实时采样画面直接显示在这个节点上（右侧图片流面板同样能看到），"
                            "代价是每步多一次预览解码；关：只留底部那条百分比进度条。"
                        ),
                    },
                ),
                "preview_interval": (
                    "INT",
                    {
                        "default": RENDER_PREVIEW_INTERVAL,
                        "min": 1,
                        "max": 1000,
                        "step": 1,
                        "tooltip": (
                            "每隔多少步推一张预览图（1 = 每步都推）。"
                            "调大能省掉预览解码与前端刷新的开销，采样更快、画面刷新更慢；"
                            "第一步与整段采样的最后一步始终会推一张，方便看开局与成图。"
                        ),
                    },
                ),
                "upscale_mode": (
                    list(PASS2_UPSCALE_MODE_CHOICES),
                    {
                        "default": PASS2_UPSCALE_MODE_SCALE,
                        "tooltip": (
                            "按倍数放大：旧行为；目标分辨率：直接指定 1920×1080 等准确输出；"
                            "仅采样修复：不再放大大尺寸，只对上一颗二采输出的画面继续低噪声采样。"
                        ),
                    },
                ),
                "target_width": (
                    "INT",
                    {
                        "default": PASS2_TARGET_WIDTH,
                        "min": 64,
                        "max": nodes.MAX_RESOLUTION,
                        "step": 8,
                        "tooltip": "目标输出宽度；仅在“目标分辨率”模式生效。1080P 横屏填 1920。",
                    },
                ),
                "target_height": (
                    "INT",
                    {
                        "default": PASS2_TARGET_HEIGHT,
                        "min": 64,
                        "max": nodes.MAX_RESOLUTION,
                        "step": 8,
                        "tooltip": "目标输出高度；仅在“目标分辨率”模式生效。H3 的 1080P 档请填 1088。",
                    },
                ),
                "repair_engine": (
                    list(PASS2_REPAIR_CHOICES),
                    {
                        "default": PASS2_REPAIR_OFF,
                        "tooltip": (
                            "关闭时保持原来的 H3 二采；选择 SeedVR2 / RTX VSR / VOSR2 后，"
                            "本节点会真正修复上一颗二采传来的画面，再把修复结果编码回 H3 latent。"
                            "1.0× 也可连续串联，后一颗处理前一颗的结果。"
                        ),
                    },
                ),
                "repair_model": (
                    cls._repair_model_choices(),
                    {
                        "default": PASS2_REPAIR_AUTO_MODEL,
                        "tooltip": (
                            "SeedVR2 选 models/SEEDVR2 中的模型；VOSR2 选 models/vosr2 中的模型包。"
                            "自动选择会优先使用 SeedVR2 3B FP8，找不到时回落到第一个可用模型。"
                        ),
                    },
                ),
                "repair_scale": (
                    "FLOAT",
                    {
                        "default": PASS2_REPAIR_SCALE,
                        "min": 1.0,
                        "max": 4.0,
                        "step": 0.05,
                        "tooltip": "修复引擎的输出倍数：1.0 = 保持原尺寸只修画质，1.5 = 在修复时同时放大 1.5×。",
                    },
                ),
                "repair_batch_size": (
                    "INT",
                    {
                        "default": PASS2_REPAIR_BATCH_SIZE,
                        "min": 1,
                        "max": 129,
                        "step": 1,
                        "tooltip": "SeedVR2 每次处理的帧数；推荐 4n+1（1/5/9/13…），越大越连贯但更吃显存。",
                    },
                ),
                "repair_temporal_overlap": (
                    "INT",
                    {
                        "default": PASS2_REPAIR_TEMPORAL_OVERLAP,
                        "min": 0,
                        "max": 16,
                        "step": 1,
                        "tooltip": "SeedVR2 相邻批次的重叠帧；推荐 1~4，能减少批次接缝抖动。",
                    },
                ),
                "repair_color_correction": (
                    ["lab", "wavelet", "wavelet_adaptive", "hsv", "adain", "none"],
                    {
                        "default": PASS2_REPAIR_COLOR,
                        "tooltip": "把修复后的颜色拉回输入画面；推荐 lab，能降低多次修复后的偏色。",
                    },
                ),
                "repair_quality": (
                    ["ULTRA", "HIGH", "MEDIUM", "LOW"],
                    {
                        "default": "ULTRA",
                        "tooltip": "仅 RTX VSR 使用；质量越高越慢。",
                    },
                ),
                "repair_device": (
                    ["cuda", "cpu"],
                    {
                        "default": "cuda",
                        "tooltip": "SeedVR2 / VOSR2 使用的推理设备；RTX VSR 固定使用 NVIDIA RTX 显卡。",
                    },
                ),
                "repair_blocks_to_swap": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 36,
                        "step": 1,
                        "tooltip": "SeedVR2 BlockSwap 数；显存不足时开 8~24，设大会变慢。0 = 关闭。",
                    },
                ),
                "repair_offload_device": (
                    ["cpu", "none"],
                    {
                        "default": "cpu",
                        "tooltip": "SeedVR2 模型暂时不用时放回 CPU（推荐）或留在显存。BlockSwap 开启时必须用 cpu。",
                    },
                ),
                "repair_vae_tiling": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": "SeedVR2 的 VAE 分块编解码；长视频和高分辨率建议开，能显著降低显存峰值。",
                    },
                ),
                # 追加在最后：旧工作流按位置保存的 widget 值不会被挤乱。
                "cfg": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.0,
                        "max": 30.0,
                        "step": 0.1,
                        "tooltip": (
                            "正/负提示词引导强度。1.0 = 只跑正向条件（旧版行为，最快）；"
                            "大于 1 且接了「negative」才启用真 CFG，每步多跑一遍模型，速度约减半。"
                            "「二采分块采样」开时暂不生效。"
                        ),
                    },
                ),
            },
            "optional": {
                "sampler": (
                    "SAMPLER",
                    {"tooltip": "可选外部采样器，例如 DMAD Sampler。连接后覆盖 sampler_name。"},
                ),
                "sigmas": (
                    "SIGMAS",
                    {"tooltip": "可选外部 Sigmas，例如 DMAD Sigmas。连接后覆盖 scheduler、steps 和 denoise 截断。"},
                ),
                "negative": (
                    "CONDITIONING",
                    {"tooltip": "可选负向条件；配上 cfg > 1 才真正生效（二采分块采样时不生效）。"},
                ),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        keys = (
            "sampler_name", "scheduler", "steps",
            "second_pass_seed", "second_pass_denoise", "latent_upscale_model",
            "upscale_scale", "upscale_device", "upscale_precision", "upscale_chunking",
            "output_first_pass", "tiled_sampling", "tile_width", "tile_height",
            "tile_overlap", "tile_fade", "sample_preview", "preview_interval",
            "upscale_mode", "target_width", "target_height",
            "sampler", "sigmas",
            "repair_engine", "repair_model", "repair_scale", "repair_batch_size",
            "repair_temporal_overlap", "repair_color_correction", "repair_quality",
            "repair_device", "repair_blocks_to_swap", "repair_offload_device",
            "repair_vae_tiling",
            "cfg",
        )
        return "|".join(str(kwargs.get(key, "")) for key in keys)

    @staticmethod
    def _upscale_video_latent(
        first_latent: Any,
        model_name: Any,
        scale: Any,
        device: Any,
        precision: Any,
        chunking: Any,
        sampling_model: Any,
        upscale_mode: Any = PASS2_UPSCALE_MODE_SCALE,
        target_width: Any = PASS2_TARGET_WIDTH,
        target_height: Any = PASS2_TARGET_HEIGHT,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        """一采 AV latent -> (放大后的视频 latent, 原样带过去的音频 latent)。"""
        video, audio = _segment_latent_streams(first_latent)
        mode = str(upscale_mode or PASS2_UPSCALE_MODE_SCALE).strip()
        scale = float(scale)
        if mode == PASS2_UPSCALE_MODE_REPAIR:
            print("[MiniMax H3 Aicg] 二采画质修复：保持当前分辨率，不加载 Latent 放大器。")
            return video, audio
        if mode == PASS2_UPSCALE_MODE_TARGET:
            target_width = max(64, int(target_width or PASS2_TARGET_WIDTH))
            target_height = max(64, int(target_height or PASS2_TARGET_HEIGHT))
            upscale_config = {
                "mode": "target dimensions",
                "width": target_width,
                "height": target_height,
            }
            scale_label = f"{target_width}x{target_height}"
        else:
            if scale <= PASS2_UPSCALE_THRESHOLD:
                # 不放大也照样跑二采：等于用同一套流程做一次「原分辨率精修」。
                return video, audio
            mode = PASS2_UPSCALE_MODE_SCALE
            upscale_config = {"mode": "scale by multiplier", "scale": scale}
            scale_label = f"{scale:g}x"
        if not isinstance(model_name, str) or not model_name or model_name.startswith("("):
            raise ValueError("请先在 latent_upscale_model 里选一个 Latent 放大器模型")
        if str(device).lower() in {"cuda", "rocm"} and sampling_model is not None:
            # 放大阶段用不到 H3 主干：先把它请出显存，免得大模型和放大器互相挤显存。
            try:
                comfy.model_management.unload_model_and_clones(
                    sampling_model,
                    unload_additional_models=False,
                )
                comfy.model_management.soft_empty_cache()
            except Exception:
                pass
        result = MiniMaxH3EasyLatentUpscaler3D.execute(
            {"samples": video},
            str(model_name),
            upscale_config,
            32,
            bool(chunking),
            str(device),
            str(precision),
        )[0]
        upscaled = result.get("samples") if isinstance(result, Mapping) else None
        if not isinstance(upscaled, torch.Tensor) or upscaled.ndim != 5:
            raise RuntimeError("Latent 3D 放大没有返回可用的视频 latent（应为 5D [B, C, T, H, W]）")
        print(
            f"[MiniMax H3 Aicg] 二采放大 {scale_label}："
            f"{tuple(video.shape)} -> {tuple(upscaled.shape)}"
        )
        return upscaled, audio

    @staticmethod
    def _resolve_repair_model(engine: str, requested: str) -> str:
        """Resolve a stable model name without depending on another node's UI schema."""
        seedvr_models, vosr_models = _scan_pass2_repair_models()
        chosen = str(requested or PASS2_REPAIR_AUTO_MODEL).strip()

        if engine == PASS2_REPAIR_SEEDVR2:
            if chosen.startswith(PASS2_REPAIR_VOSR2_PREFIX):
                raise ValueError("当前修复引擎是 SeedVR2，但模型栏选成了 VOSR2 模型包。")
            if chosen == PASS2_REPAIR_AUTO_MODEL or not chosen:
                preferred = "seedvr2_ema_3b_fp8_e4m3fn.safetensors"
                chosen = preferred if preferred in seedvr_models else (seedvr_models[0] if seedvr_models else "")
            if not chosen:
                raise ValueError(
                    "没有找到 SeedVR2 模型。请把模型放到 ComfyUI/models/SEEDVR2，"
                    "至少需要 seedvr2_ema_3b_fp8_e4m3fn.safetensors 与 ema_vae_fp16.safetensors。"
                )
            if chosen not in seedvr_models:
                raise ValueError(f"models/SEEDVR2 中找不到模型：{chosen}")
            return chosen

        if engine == PASS2_REPAIR_VOSR2:
            if chosen.startswith(PASS2_REPAIR_VOSR2_PREFIX):
                chosen = chosen[len(PASS2_REPAIR_VOSR2_PREFIX):].strip()
            if chosen == PASS2_REPAIR_AUTO_MODEL or not chosen or chosen in seedvr_models:
                preferred = "VOSR2"
                chosen = preferred if preferred in vosr_models else (vosr_models[0] if vosr_models else "")
            if not chosen:
                raise ValueError(
                    "没有找到 VOSR2 模型包。请把完整模型包放到 ComfyUI/models/vosr2/VOSR2。"
                )
            if chosen not in vosr_models:
                raise ValueError(f"models/vosr2 中找不到模型包：{chosen}")
            return chosen

        raise ValueError(f"不支持的修复引擎：{engine}")

    @classmethod
    def _seedvr2_repair_frames(
        cls,
        frames: torch.Tensor,
        *,
        model_name: str,
        scale: float,
        seed: int,
        batch_size: int,
        temporal_overlap: int,
        color_correction: str,
        device: str,
        blocks_to_swap: int,
        offload_device: str,
        vae_tiling: bool,
    ) -> torch.Tensor:
        classes = cls._external_node_classes(PASS2_REPAIR_SEEDVR2)
        upscaler = classes["SeedVR2VideoUpscaler"]
        if frames.ndim != 4 or frames.shape[0] < 1:
            raise ValueError("SeedVR2 修复需要 BHWC 视频帧")

        resolution = max(16, int(round(min(int(frames.shape[1]), int(frames.shape[2])) * float(scale) / 2.0)) * 2)
        batch_size = max(1, int(batch_size or 1))
        if (batch_size - 1) % 4:
            batch_size = max(1, int(round((batch_size - 1) / 4.0)) * 4 + 1)
        temporal_overlap = max(0, min(int(temporal_overlap or 0), max(0, batch_size - 1)))
        offload = str(offload_device or "cpu").strip().lower()
        if int(blocks_to_swap or 0) > 0 and offload == "none":
            offload = "cpu"

        try:
            from comfy_execution.utils import get_executing_context
            context = get_executing_context()
            node_id = str(getattr(context, "node_id", "") or "aicg3d-h3-repair")
        except Exception:
            node_id = "aicg3d-h3-repair"

        dit_config = {
            "model": model_name,
            "device": str(device or "cuda"),
            "offload_device": offload,
            "cache_model": False,
            "blocks_to_swap": int(blocks_to_swap or 0),
            "swap_io_components": False,
            "attention_mode": "sdpa",
            "torch_compile_args": None,
            "node_id": f"{node_id}:seedvr2-dit",
        }
        tile_size = 1024
        tile_overlap = min(128, tile_size // 2)
        vae_config = {
            "model": "ema_vae_fp16.safetensors",
            "device": str(device or "cuda"),
            "offload_device": offload,
            "cache_model": False,
            "encode_tiled": bool(vae_tiling),
            "encode_tile_size": tile_size,
            "encode_tile_overlap": tile_overlap,
            "decode_tiled": bool(vae_tiling),
            "decode_tile_size": tile_size,
            "decode_tile_overlap": tile_overlap,
            "tile_debug": "false",
            "torch_compile_args": None,
            "node_id": f"{node_id}:seedvr2-vae",
        }

        print(
            "[MiniMax H3 Aicg] SeedVR2 真实视频修复："
            f"{int(frames.shape[0])} 帧，最短边 {resolution}px，模型 {model_name}"
        )
        result = upscaler.execute(
            image=frames,
            dit=dit_config,
            vae=vae_config,
            seed=int(seed or 0) & 0xFFFFFFFF,
            resolution=resolution,
            max_resolution=0,
            batch_size=batch_size,
            uniform_batch_size=True,
            temporal_overlap=temporal_overlap,
            prepend_frames=0,
            color_correction=str(color_correction or "lab"),
            input_noise_scale=0.0,
            latent_noise_scale=0.0,
            offload_device=offload,
            enable_debug=False,
        )
        repaired = _node_output_first(result)
        if not isinstance(repaired, torch.Tensor) or repaired.ndim != 4:
            raise RuntimeError("SeedVR2 没有返回可用的视频帧")
        return repaired

    @classmethod
    def _rtx_vsr_repair_frames(
        cls,
        frames: torch.Tensor,
        *,
        scale: float,
        quality: str,
    ) -> torch.Tensor:
        classes = cls._external_node_classes(PASS2_REPAIR_RTX)
        result = classes["RTXVideoSuperResolution"].execute(
            images=frames,
            resize_type={"resize_type": "scale by multiplier", "scale": float(scale)},
            quality=str(quality or "ULTRA").upper(),
        )
        repaired = _node_output_first(result)
        if not isinstance(repaired, torch.Tensor) or repaired.ndim != 4:
            raise RuntimeError("RTX VSR 没有返回可用的视频帧")
        return repaired

    @classmethod
    def _vosr2_repair_frames(
        cls,
        frames: torch.Tensor,
        *,
        model_name: str,
        scale: float,
        seed: int,
        color_correction: str,
    ) -> torch.Tensor:
        rounded_scale = int(round(float(scale)))
        if abs(float(scale) - rounded_scale) > 1e-6:
            raise ValueError("VOSR2 只支持整数倍（1×、2×、3×、4×）；需要 1.5× 请用 SeedVR2 或 RTX VSR。")
        classes = cls._external_node_classes(PASS2_REPAIR_VOSR2)
        loaded = _node_output_first(classes["VOSR2ModelLoader"].execute(model=model_name, dtype="default"))
        alignment = str(color_correction or "wavelet").strip().lower()
        if alignment not in {"wavelet", "adain", "none"}:
            alignment = "wavelet"
        result = classes["VOSR2Upscale"].execute(
            model=loaded,
            image=frames,
            upscale=max(1, rounded_scale),
            seed=int(seed or 0) & 0xFFFFFFFFFFFFFFFF,
            color_alignment=alignment,
            tile_size=512,
            tile_overlap=64,
            vae_tile_size=1024,
            vae_tile_overlap=64,
        )
        repaired = _node_output_first(result)
        if not isinstance(repaired, torch.Tensor) or repaired.ndim != 4:
            raise RuntimeError("VOSR2 没有返回可用的视频帧")
        return repaired

    @classmethod
    def _repair_video_latent(
        cls,
        h3_context: MiniMaxH3Context,
        video_latent: torch.Tensor,
        *,
        engine: str,
        model_name: str,
        scale: float,
        seed: int,
        batch_size: int,
        temporal_overlap: int,
        color_correction: str,
        quality: str,
        device: str,
        blocks_to_swap: int,
        offload_device: str,
        vae_tiling: bool,
    ) -> torch.Tensor:
        if h3_context.video_vae is None or not callable(getattr(h3_context.video_vae, "encode", None)):
            raise ValueError("修复引擎需要上游 H3 Context 提供视频 VAE")
        frames = nodes.VAEDecode().decode(h3_context.video_vae, {"samples": video_latent})[0]
        if not isinstance(frames, torch.Tensor) or frames.ndim != 4:
            raise RuntimeError("无法解码上一颗二采的 latent，修复引擎没有收到视频帧")
        frames = frames[..., :3].detach().float().clamp(0.0, 1.0).contiguous()
        resolved_model = cls._resolve_repair_model(engine, model_name) if engine in {PASS2_REPAIR_SEEDVR2, PASS2_REPAIR_VOSR2} else ""

        if engine == PASS2_REPAIR_SEEDVR2:
            repaired = cls._seedvr2_repair_frames(
                frames,
                model_name=resolved_model,
                scale=scale,
                seed=seed,
                batch_size=batch_size,
                temporal_overlap=temporal_overlap,
                color_correction=color_correction,
                device=device,
                blocks_to_swap=blocks_to_swap,
                offload_device=offload_device,
                vae_tiling=vae_tiling,
            )
        elif engine == PASS2_REPAIR_RTX:
            repaired = cls._rtx_vsr_repair_frames(frames, scale=scale, quality=quality)
        elif engine == PASS2_REPAIR_VOSR2:
            repaired = cls._vosr2_repair_frames(
                frames,
                model_name=resolved_model,
                scale=scale,
                seed=seed,
                color_correction=color_correction,
            )
        else:
            raise ValueError(f"不支持的修复引擎：{engine}")

        repaired = repaired[..., :3].detach().float().clamp(0.0, 1.0).contiguous()
        if repaired.shape[0] != frames.shape[0]:
            raise RuntimeError(
                f"修复引擎改变了帧数（{frames.shape[0]} -> {repaired.shape[0]}）；"
                "二采修复链必须保持帧数完全一致。"
            )
        encoded = h3_context.video_vae.encode(repaired)
        if isinstance(encoded, Mapping):
            encoded = encoded.get("samples")
        if not isinstance(encoded, torch.Tensor) or encoded.ndim != 5:
            raise RuntimeError("修复后的视频无法编码回 H3 5D 视频 latent")
        print(
            f"[MiniMax H3 Aicg] {engine} 完成："
            f"{tuple(frames.shape)} -> {tuple(repaired.shape)} -> latent {tuple(encoded.shape)}"
        )
        return encoded.detach().contiguous()

    @staticmethod
    def _tiled_second_pass(
        model,
        conditioning,
        latent,
        video_latent,
        sampler_name,
        scheduler,
        steps,
        denoise,
        seed,
        tile_width,
        tile_height,
        tile_overlap,
        tile_fade,
        progress,
        on_preview=None,
        sampler=None,
        sigmas=None,
    ):
        """二采分块采样：把放大后的 latent 按空间切块逐块采，显存只跟单块有关。

        分块这套直接复用「分段二采」里已经跑熟的 ``tiled_low_vram``：整幅先出
        一张噪声再按坐标切给每一块（块间噪声连续）、接缝按 overlap 淡入淡出、
        每块跑完跟已拼好的邻块对齐一次通道基线；音频不参与重采样，原样带过去。
        """
        for name, value, minimum in (
            ("tile_width", tile_width, 32),
            ("tile_height", tile_height, 32),
            ("tile_overlap", tile_overlap, 32),
            ("tile_fade", tile_fade, 0),
        ):
            if int(value) < minimum or int(value) % 32:
                raise ValueError(
                    f"二采分块的 {name} 必须是 32 的倍数，且不小于 {minimum}"
                )
        if int(tile_overlap) >= int(tile_width) or int(tile_overlap) >= int(tile_height):
            raise ValueError("二采分块的重叠必须小于分块宽高")
        if int(tile_fade) > int(tile_overlap):
            raise ValueError("二采分块的过渡长度不能大于重叠")

        from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced, _roll_inference_seed

        # 和整幅二采同一套 sigma 截断：denoise 同样作用在分块路径上。
        if sigmas is None:
            sigmas = AICG3DSamplerAdvanced.calculate_sigmas(model, scheduler, steps, denoise)
        else:
            if not torch.is_tensor(sigmas):
                sigmas = torch.as_tensor(sigmas, dtype=torch.float32)
            sigmas = sigmas.detach().to(device="cpu", dtype=torch.float32).flatten().contiguous()
            if sigmas.numel() < 2:
                raise ValueError("外部 SIGMAS 至少需要包含两个 sigma 值")
        step_count = max(1, int(sigmas.shape[-1]) - 1)
        passes = MiniMaxH3EasySegmentRefine._tiled_pass_count(
            int(video_latent.shape[-1]) * 16,
            int(video_latent.shape[-2]) * 16,
            int(tile_width),
            int(tile_height),
            int(tile_overlap),
        )
        # 0 = 随机：和整幅二采一样先摇一次固定下来，免得每块各随机一次。
        seed_value = int(seed) & 0xFFFFFFFFFFFFFFFF
        if seed_value == 0:
            seed_value = _roll_inference_seed()
        return MiniMaxH3EasySegmentRefine._tiled_sample(
            model,
            conditioning,
            latent,
            sampler if sampler is not None else comfy.samplers.sampler_object(str(sampler_name)),
            sigmas,
            seed_value,
            progress,
            0,
            max(1, passes * step_count),
            int(tile_width),
            int(tile_height),
            int(tile_overlap),
            int(tile_fade),
            on_preview=on_preview,
        )

    def render(
        self,
        pass1,
        sampler_name,
        scheduler,
        steps,
        second_pass_seed,
        second_pass_denoise,
        latent_upscale_model,
        upscale_scale,
        upscale_device="cuda",
        upscale_precision="fp16",
        upscale_chunking=True,
        tiled_sampling=PASS2_TILED_OFF,
        tile_width=PASS2_TILE_WIDTH,
        tile_height=PASS2_TILE_HEIGHT,
        tile_overlap=PASS2_TILE_OVERLAP,
        tile_fade=PASS2_TILE_FADE,
        sample_preview=RENDER_PREVIEW_OFF,
        preview_interval=RENDER_PREVIEW_INTERVAL,
        upscale_mode=PASS2_UPSCALE_MODE_SCALE,
        target_width=PASS2_TARGET_WIDTH,
        target_height=PASS2_TARGET_HEIGHT,
        repair_engine=PASS2_REPAIR_OFF,
        repair_model=PASS2_REPAIR_AUTO_MODEL,
        repair_scale=PASS2_REPAIR_SCALE,
        repair_batch_size=PASS2_REPAIR_BATCH_SIZE,
        repair_temporal_overlap=PASS2_REPAIR_TEMPORAL_OVERLAP,
        repair_color_correction=PASS2_REPAIR_COLOR,
        repair_quality="ULTRA",
        repair_device="cuda",
        repair_blocks_to_swap=0,
        repair_offload_device="cpu",
        repair_vae_tiling=True,
        output_first_pass=PASS2_FIRST_PASS_OFF,
        cleanup_after_run=RENDER_CLEANUP_UNLOAD,
        cfg=1.0,
        sampler=None,
        sigmas=None,
        negative=None,
    ):
        # 一采在上游节点里已经跑完，这里只从它递过来的「一采数据」里取 AV latent 与上下文。
        first_latent, h3_context = _unpack_pass1(pass1)
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Aicg node")
        if h3_context.conditioning is None or h3_context.latent is None:
            raise ValueError(
                "AICG-渲染器（二采放大）只处理单段生成：请把上游 MiniMax H3 Aicg "
                "节点切到图生视频 / 参考 / 数字人模式。Context Segments 请使用 Segment Decode。"
            )
        resolved_upscale_mode = str(upscale_mode or PASS2_UPSCALE_MODE_SCALE).strip()

        repair_engine = str(repair_engine or PASS2_REPAIR_OFF).strip()
        repair_active = repair_engine != PASS2_REPAIR_OFF
        if repair_engine not in PASS2_REPAIR_CHOICES:
            raise ValueError(f"未知的二采修复引擎：{repair_engine}")
        if (
            not repair_active
            and resolved_upscale_mode != PASS2_UPSCALE_MODE_REPAIR
            and MiniMaxH3EasyLatentUpscaler3D is None
        ):
            raise ValueError("Latent 3D 放大模块不可用：检查 aicg3d_h3easy/h3_latent_upscaler.py")

        model = _resolve_h3_model(h3_context)
        from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced
        from aicg3d_h3easy.render_progress import (
            SAMPLE_PREVIEW_ENABLED,
            SAMPLE_SHARE,
            STAGE_SAMPLE_SECOND,
            STAGE_UPSCALE,
            RenderPreviewEncoder,
            RenderProgressReporter,
        )

        sampler_helper = AICG3DSamplerAdvanced()
        # 进度条把后半程摊成一条：放大 12% -> 二采 78% -> 解码合成 10%。
        reporter = RenderProgressReporter()
        # 采样预览看节点上的开关；模块级 SAMPLE_PREVIEW_ENABLED 仍然能把所有渲染节点强制打开。
        want_preview = (not repair_active) and (
            SAMPLE_PREVIEW_ENABLED or str(sample_preview or "").strip() == RENDER_PREVIEW_ON
        )
        preview = RenderPreviewEncoder(model) if want_preview else None
        on_preview = None
        if preview is not None:
            should_push = _preview_step_filter(preview_interval)

            def preview_callback(x0, step=None, total=None, *_info):
                if not should_push(step, total):
                    return None
                return reporter.update_preview(preview.decode(x0))
            on_preview = preview_callback
        want_first_pass = str(output_first_pass or "").strip() == PASS2_FIRST_PASS_ON
        done = False
        try:
            if repair_active:
                reporter.begin_stage(STAGE_UPSCALE, PASS2_UPSCALE_BEGIN, SAMPLE_SHARE)
                video_latent, audio_latent = _segment_latent_streams(first_latent)
                # SeedVR2 / VOSR2 会加载自己的大模型；先把 H3 主干请出显存，
                # 避免 16GB 级显卡在修复模型加载时被两套权重同时挤爆。
                try:
                    comfy.model_management.unload_model_and_clones(
                        model,
                        unload_additional_models=False,
                    )
                    comfy.model_management.soft_empty_cache()
                except Exception:
                    pass
                repaired_video_latent = self._repair_video_latent(
                    h3_context,
                    video_latent,
                    engine=repair_engine,
                    model_name=repair_model,
                    scale=repair_scale,
                    seed=second_pass_seed,
                    batch_size=repair_batch_size,
                    temporal_overlap=repair_temporal_overlap,
                    color_correction=repair_color_correction,
                    quality=repair_quality,
                    device=repair_device,
                    blocks_to_swap=repair_blocks_to_swap,
                    offload_device=repair_offload_device,
                    vae_tiling=repair_vae_tiling,
                )
                second_latent = _restore_audio_latent(
                    _segment_pack_latent(repaired_video_latent, audio_latent),
                    audio_latent,
                )
                print(
                    f"[MiniMax H3 Aicg] 二采修复链已输出第 {int(repaired_video_latent.shape[2])} 个 latent 时间步；"
                    "本节点结果可以直接接入下一颗 AICG-渲染器（二采放大）。"
                )
            else:
                # ---- 拆 AV latent + Latent 3D 放大（音频那一路原样带过去）----
                reporter.begin_stage(STAGE_UPSCALE, PASS2_UPSCALE_BEGIN, PASS2_UPSCALE_END)
                video_latent, audio_latent = self._upscale_video_latent(
                    first_latent,
                    latent_upscale_model,
                    upscale_scale,
                    upscale_device,
                    upscale_precision,
                    upscale_chunking,
                    model,
                    upscale_mode=resolved_upscale_mode,
                    target_width=target_width,
                    target_height=target_height,
                )

                # ---- 二采条件：首帧 / 首尾帧要按新分辨率重新编码关键帧 ----
                (second_conditioning,) = MiniMaxH3EasySecondPassConditioning().rebuild(
                    h3_context,
                    {"samples": video_latent},
                )

                # ---- 二采：吃「放大后的视频 + 原音频」拼回来的 AV latent ----
                second_input = _lock_audio_latent(
                    _segment_pack_latent(video_latent, audio_latent),
                    audio_latent,
                )
                sampling_steps = _external_sampling_steps(sigmas, steps)
                reporter.begin_stage(STAGE_SAMPLE_SECOND, PASS2_UPSCALE_END, SAMPLE_SHARE, sampling_steps)
                if str(tiled_sampling or "").strip() == PASS2_TILED_ON:
                    # 分块二采：显存占用只跟单块有关，长片 / 放大后不容易爆显存。
                    second_latent = self._tiled_second_pass(
                        model,
                        second_conditioning,
                        second_input,
                        video_latent,
                        sampler_name,
                        scheduler,
                        steps,
                        second_pass_denoise,
                        second_pass_seed,
                        tile_width,
                        tile_height,
                        tile_overlap,
                        tile_fade,
                        _StageAbsoluteProgress(reporter),
                        on_preview,
                        sampler=sampler,
                        sigmas=sigmas,
                    )
                    if negative is not None and float(cfg or 1.0) > 1.0001:
                        print(
                            "[MiniMax H3 Aicg] 二采分块采样走的是逐块单条件采样，暂不支持负向 CFG："
                            f"本次 cfg={float(cfg):.1f} 按 1.0 处理。要真 CFG 请关掉「二采分块采样」。"
                        )
                else:
                    (second_latent,) = sampler_helper.sample(
                        model,
                        second_conditioning,
                        second_input,
                        second_pass_seed,
                        sampler_name,
                        scheduler,
                        steps,
                        second_pass_denoise,
                        sampler=sampler,
                        sigmas=sigmas,
                        on_step=reporter.update_stage,
                        on_preview=on_preview,
                        cfg=cfg,
                        negative=negative,
                    )

                # The sampler may update both streams of the packed AV latent. Video
                # refinement must not alter the source audio, so restore it before
                # decoding or passing the result to another second-pass node.
                second_latent = _restore_audio_latent(second_latent, audio_latent)

            reporter.begin_decode()
            frames, audio = self._decode_av(h3_context, second_latent)
            video = self._compose_video(h3_context, frames, audio)
            first_pass_video = None
            if want_first_pass:
                first_frames, first_audio = self._decode_av(h3_context, first_latent)
                first_pass_video = self._compose_video(h3_context, first_frames, first_audio)
            done = True
            return (
                {"latent": second_latent, "context": h3_context},
                first_pass_video,
                video,
            )
        finally:
            reporter.finish(done)
            # 采样与解码的大张量到这里已经交出去了，收尾时释放显存与内存。
            _release_render_resources(cleanup_after_run)


class MiniMaxH3EasySelfLiftStrategy:
    """Build one reusable SelfLift sampling plan without patching the MODEL."""

    CATEGORY = "MiniMax H3 Easy"
    FUNCTION = "build"
    RETURN_TYPES = (SAMPLING_PLAN_TYPE,)
    RETURN_NAMES = ("sampling_plan",)
    DESCRIPTION = (
        "Create a progressive-resolution SelfLift sampling strategy. Connect it to the optional Sampling plan "
        "input of MiniMax H3 Easy Sample, Segment Sample, or Sample Setup."
    )

    @classmethod
    def _upscaler_choices(cls) -> tuple[list[str], str]:
        try:
            detected = [name for name in scan_latent_upscaler_models() if name and not str(name).startswith("(")]
        except Exception:
            detected = []
        values = ["none", *detected]
        return values, detected[0] if detected else "none"

    @classmethod
    def INPUT_TYPES(cls):
        models, default_model = cls._upscaler_choices()
        return {
            "required": {
                "transition_step": ("INT", {"default": 5, "min": 1, "max": 100, "step": 1}),
                "lowres_scale": ("FLOAT", {"default": 0.8, "min": 0.25, "max": 1.0, "step": 0.05}),
                "upscaler_model": (models, {"default": default_model}),
                "advanced": ("BOOLEAN", {"default": False}),
                "cfg": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 100.0, "step": 0.1}),
                "rho": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.05}),
                "w_min": ("FLOAT", {"default": 0.5, "min": 0.0, "max": 1.0, "step": 0.05}),
                "w_max": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.05}),
                "upscaler_device": (["cuda", "rocm", "cpu"], {"default": "cuda"}),
                "upscaler_precision": (["fp32", "fp16", "bf16"], {"default": "fp16"}),
                "upscaler_chunking": ("BOOLEAN", {"default": True}),
            }
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return repr(tuple(kwargs.get(key) for key in (
            "transition_step", "lowres_scale", "upscaler_model", "cfg", "rho",
            "w_min", "w_max", "upscaler_device", "upscaler_precision", "upscaler_chunking",
        )))

    @staticmethod
    def build(
        transition_step,
        lowres_scale,
        upscaler_model,
        advanced,
        cfg,
        rho,
        w_min,
        w_max,
        upscaler_device,
        upscaler_precision,
        upscaler_chunking,
    ):
        del advanced
        minimum = float(w_min)
        maximum = float(w_max)
        if minimum > maximum:
            raise ValueError("SelfLift w_min must not be greater than w_max")
        return (MiniMaxH3SamplingPlan(
            kind=SELFLIFT_KIND,
            cfg=float(cfg),
            transition_step=int(transition_step),
            lowres_scale=float(lowres_scale),
            correction_ratio=float(rho),
            correction_min=minimum,
            correction_max=maximum,
            upscaler_model=NONE_MODEL if _is_none_model(upscaler_model) else str(upscaler_model or NONE_MODEL),
            upscaler_device=str(upscaler_device or "cuda"),
            upscaler_precision=str(upscaler_precision or "fp16"),
            upscaler_chunking=bool(upscaler_chunking),
        ),)


class MiniMaxH3EasySampler:
    """Sample a normal Easy context with either the stock path or a strategy."""

    CATEGORY = "MiniMax H3 Easy"
    FUNCTION = "sample"
    RETURN_TYPES = ("LATENT",)
    RETURN_NAMES = ("sampled_latent",)
    DESCRIPTION = (
        "Sample a normal MiniMax H3 Easy context. Without a Sampling plan this is equivalent to the ordinary "
        "Basic Guider path; connect a strategy such as SelfLift to switch execution."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
                "model": ("MODEL",),
                "sampler": ("SAMPLER",),
                "sigmas": ("SIGMAS",),
                "seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 4294967295,
                        "control_after_generate": True,
                    },
                ),
            },
            "optional": {
                "sampling_plan": (SAMPLING_PLAN_TYPE,),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return repr((kwargs.get("seed"), kwargs.get("sampling_plan")))

    @classmethod
    def sample(cls, h3_context, model, sampler, sigmas, seed, sampling_plan=None):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Easy node")
        if h3_context.segment_plan is not None:
            raise ValueError("Use Segment Sample for a Context Segments H3 Context")
        if h3_context.conditioning is None or h3_context.latent is None:
            raise ValueError("The connected H3 Context has no sampleable conditioning or latent")
        steps = max(1, int(sigmas.shape[-1]) - 1)
        progress = comfy.utils.ProgressBar(steps)
        return (MiniMaxH3EasySegmentRender._sample_one(
            model,
            h3_context.conditioning,
            h3_context.latent,
            sampler,
            sigmas,
            int(seed) % 4294967296,
            progress,
            0,
            steps,
            sampling_plan=sampling_plan,
            video_vae=h3_context.video_vae,
        ),)


class MiniMaxH3EasySegmentRender:
    """Sample a Context Segment chain and emit a post-processing intermediate."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "render_chain"
    RETURN_TYPES = (SEGMENT_RESULT_TYPE,)
    RETURN_NAMES = ("segments",)
    DESCRIPTION = (
        "Sample the Context Segment plan with MotionContext-style latent continuity. Connect the result to "
        "Segment Decode for a preview or Segment Refine for per-segment second-pass refinement."
    )

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        # Sampling is deterministic for fixed inputs and seeds, so let
        # ComfyUI cache the complete node output.  ``randomize`` still changes
        # the widget value after a run and therefore naturally invalidates it.
        return repr((kwargs.get("seed"), kwargs.get("segment_seeds"), kwargs.get("sampling_plan")))

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
                "sampler": ("SAMPLER",),
                "sigmas": ("SIGMAS",),
                "seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 4294967295,
                        "control_after_generate": True,
                    },
                ),
                "segment_seeds": ("STRING", {"default": "default", "multiline": False}),
            },
            "optional": {
                "model": ("MODEL",),
                "sampling_plan": (SAMPLING_PLAN_TYPE,),
            },
        }

    @staticmethod
    def _sample_one(
        model,
        conditioning,
        latent,
        sampler,
        sigmas,
        seed,
        progress,
        start_step,
        total_steps,
        noise=None,
        sampling_plan=None,
        video_vae=None,
        on_preview=None,
    ):
        step_count = max(1, int(sigmas.shape[-1]) - 1)

        def callback(step, x0, _x, _total_steps):
            comfy.model_management.throw_exception_if_processing_interrupted()
            done_step = start_step + min(step + 1, step_count)
            # 预览图由调用方的回调解成 (格式, 图, 最大边) 后交给原生进度钩子，
            # 带 preview 的 ProgressBar 会立刻把它作为二进制预览消息推给前端。
            preview = None
            if on_preview is not None:
                try:
                    preview = on_preview(x0, done_step, total_steps)
                except Exception:
                    preview = None
            progress.update_absolute(done_step, total_steps, preview)

        if sampling_plan is not None:
            if noise is not None:
                raise ValueError("A custom noise tensor cannot be combined with a MiniMax H3 sampling strategy")
            if video_vae is None:
                raise ValueError("The connected sampling strategy needs the MiniMax H3 video VAE")
            sampled = sample_with_sampling_plan(
                sampling_plan,
                model=model,
                positive=conditioning,
                latent=latent,
                sampler=sampler,
                sigmas=sigmas,
                seed=int(seed),
                video_vae=video_vae,
                callback=callback,
                disable_pbar=True,
            )
            progress.update_absolute(start_step + step_count, total_steps)
            return sampled

        guider = nodes_custom_sampler.Guider_Basic(model)
        guider.set_conds(conditioning)
        if noise is None:
            noise = comfy.sample.prepare_noise(latent["samples"], int(seed))

        sampled = guider.sample(
            noise,
            latent["samples"],
            sampler,
            sigmas,
            # Context AV modes attach a nested video/audio denoise mask to
            # the latent. Forward it so the sampler can preserve the copied
            # prefix instead of regenerating the whole segment.
            denoise_mask=latent.get("noise_mask"),
            callback=callback,
            disable_pbar=True,
            seed=int(seed),
        )
        progress.update_absolute(start_step + step_count, total_steps)
        return {"samples": sampled}

    @staticmethod
    def _covered_frames(tokens: int) -> int:
        frame_per_token = tuple(getattr(h3, "FRAME_PER_TOKEN", SEGMENT_FRAME_PER_TOKEN))
        return sum(
            int(frame_per_token[index % len(frame_per_token)])
            for index in range(max(0, int(tokens)))
        )

    @classmethod
    def _prepare_selected_video_chain(cls, h3_context, plan) -> MiniMaxH3SegmentResult:
        """Convert selected-video timeline ranges into first-pass segments.

        No H3 denoising happens here: the candidate VIDEO is only VAE-encoded
        into the same segment intermediate the ordinary sampler path consumes.
        ``render_chain`` then runs the replacement generation over that
        intermediate, and the Segment Refine node can still follow with its
        Pixel Resize / Latent Upscale second pass.
        """
        selected_video = plan.get("selected_video") or getattr(h3_context, "selected_video", None)
        if not hasattr(selected_video, "get_components") and not isinstance(selected_video, (Mapping, torch.Tensor)):
            raise ValueError("Selected-video context has no usable candidate VIDEO")
        bundle = plan.get("bundle")
        if not isinstance(bundle, MiniMaxH3Bundle):
            raise ValueError("The selected-video segment plan has no MiniMax H3 bundle")
        frames, source_audio, source_fps = _video_parts(selected_video)
        frames = _normalize_video_frames(frames)
        frames = _resample_video_frames(frames, float(source_fps or h3.FPS))
        source_frame_count = max(5, int(frames.shape[0]))
        planned_frame_count = max(5, int(plan.get("selected_video_source_frames") or source_frame_count))
        frames = _fit_video_frame_count(frames, planned_frame_count)
        width = int(plan["width"])
        height = int(plan["height"])
        if int(frames.shape[2]) != width or int(frames.shape[1]) != height:
            frames = h3._resize(frames, width, height, "disabled")
        shots = list(plan.get("shots") or [])
        if not shots:
            raise ValueError("The selected-video segment plan contains no segments")
        context_length = _segment_context_frame_count_for_mode(
            plan.get("context_length", SEGMENT_DEFAULT_CONTEXT_FRAMES),
            plan.get("continuity_mode", CONTEXT_CONTINUITY_LATENT),
        )
        samples = []
        progress = comfy.utils.ProgressBar(max(1, len(shots)))
        terminal_progress = _H3TerminalProgress("Selected Video Prepare", len(shots))
        for position, shot in enumerate(shots):
            start = max(0, int(shot.get("source_start_frame") or 0))
            end = min(planned_frame_count, int(shot.get("source_end_frame") or planned_frame_count))
            if end <= start:
                raise ValueError(f"Selected-video segment {position + 1} has an invalid frame range")
            output_frames = max(5, int(shot.get("output_frames") or (end - start)))
            delivery_frames = max(
                output_frames,
                int(shot.get("delivery_frames") or _selected_video_delivery_frames(output_frames)),
            )
            head_frames = context_length if position else 0
            head_start = max(0, start - head_frames)
            head = frames[head_start:start]
            if head_frames and int(head.shape[0]) < head_frames:
                pad = frames[:1].repeat(head_frames - int(head.shape[0]), 1, 1, 1)
                head = torch.cat((pad, head), dim=0)
            body = frames[start:end]
            combined = torch.cat((head, body), dim=0) if head_frames else body
            sample_length = _segment_target_length(delivery_frames, head_frames)
            combined = _fit_video_frame_count(combined, sample_length)
            video_latent = bundle.video_vae.encode(combined)
            if not isinstance(video_latent, torch.Tensor) or video_latent.ndim != 5:
                raise RuntimeError(f"Selected-video segment {position + 1} VAE encode returned an invalid latent")

            empty_latent, _ = h3._empty_av_latent(width, height, sample_length)
            _empty_video, empty_audio = _segment_latent_streams(empty_latent)
            audio_latent = empty_audio
            audio_source = plan.get("source_audio") if isinstance(plan.get("source_audio"), Mapping) else source_audio
            if isinstance(audio_source, Mapping):
                audio_slice = _segment_trim_audio(
                    audio_source,
                    max(0, start - head_frames),
                    sample_length,
                )
                if audio_slice is not None:
                    encoded, _audio_steps = _encode_reference_audio(bundle.audio_vae, audio_slice)
                    audio_latent = _fit_audio_latent(encoded, empty_audio)
            samples.append(
                MiniMaxH3SegmentSample(
                    video_latent=video_latent.detach().to("cpu").contiguous(),
                    audio_latent=audio_latent.detach().to("cpu").contiguous(),
                    head_frames=head_frames,
                    delivery_frames=delivery_frames,
                    output_frames=(end - start),
                    prompt=str(shot.get("prompt") or ""),
                    media=tuple(shot.get("media") or ()),
                )
            )
            progress.update_absolute(position + 1, max(1, len(shots)))
            terminal_progress.update(position + 1, f"segment {position + 1} prepared")
            del combined, video_latent, empty_latent
        terminal_progress.finish()
        prepared_plan = dict(plan)
        prepared_plan["selected_video_source_frames"] = planned_frame_count
        return MiniMaxH3SegmentResult(plan=prepared_plan, samples=tuple(samples))

    @classmethod
    def render_chain(
        cls, h3_context, model=None, sampler=None, sigmas=None, seed=0,
        segment_seeds="default", sampling_plan=None,
    ):
        model = _resolve_h3_model(h3_context, model)
        plan = getattr(h3_context, "segment_plan", None)
        shots = plan.get("shots") if isinstance(plan, Mapping) else None
        if not shots:
            raise ValueError(
                "Connect the H3 Context output of a MiniMax H3 Aicg Context Segments node"
            )
        bundle = plan.get("bundle")
        if not isinstance(bundle, MiniMaxH3Bundle):
            raise ValueError("The segment plan has no MiniMax H3 bundle")
        selected_video_plan = (
            plan.get("selected_video") is not None
            or getattr(h3_context, "selected_video", None) is not None
        )
        if selected_video_plan:
            if sampling_plan is not None:
                raise ValueError("Sampling strategies do not yet support selected-video preparation/refinement")
            # 换人模式（默认）：原片只作为 <Video 1> 参考进入参考条件，采样从「空潜变量」
            # 开始。H3 是 flow 模型，若把原片编码成起始潜变量，注入噪声的上限只相当于
            # 约 0.5 的破坏度——那永远只是二采精修，人物不可能被换掉，这正是之前
            # 「换不了人」的根因。关掉「把原片作为 <Video 1> 参考」时才退回老行为。
            if not _coerce_bool(plan.get("video_reference"), True):
                prepared = cls._prepare_selected_video_chain(h3_context, plan)
                return MiniMaxH3EasySegmentRefine.refine_chain(
                    h3_context,
                    prepared,
                    model=model,
                    sampler=sampler,
                    sigmas=sigmas,
                    seed=seed,
                    refine_mode="pixel_resize",
                    refine_execution=SEGMENT_REFINE_WHOLE,
                    target_width=0,
                    target_height=0,
                    segment_seeds=segment_seeds,
                )
        if selected_video_plan:
            # 换人模式=开 是「从空潜变量整段重画」，必须配完整的采样调度。
            # 如果「步数 / 调度」里的 denoise 小于 1，调度会被截断，画面会变成「半成品」
            # （人换了，衣服/背景也跟着走样）。这里直接把调度按完整区间重算。
            _start_sigma = float(sigmas[0]) if torch.is_tensor(sigmas) else 1.0
            if _start_sigma < 0.95:
                _steps_n = max(1, int(sigmas.shape[-1]) - 1)
                restored = None
                try:
                    _model_sampling = model.get_model_object("model_sampling")
                    percent_values = torch.linspace(
                        0.0, 1.0, _steps_n + 1, dtype=torch.float32
                    ).tolist()
                    restored = torch.tensor(
                        [_model_sampling.percent_to_sigma(float(value)) for value in percent_values],
                        dtype=torch.float32,
                    )
                except Exception as exc:
                    print("[AICG3D][换人] 调度归一化失败（沿用原设置）：{}".format(exc), flush=True)
                if torch.is_tensor(restored) and restored.ndim == 1 and int(restored.numel()) == _steps_n + 1:
                    sigmas = restored
                    print(
                        "[AICG3D][换人] 换人模式=开：denoise≈%.2f 已按 1.0 重算（这条通路是整段重画，"
                        "配部分调度只会出半成品）。想保住原片动作，请把换人模式关掉、把 denoise 设成 0.4~0.6。"
                        % _start_sigma,
                        flush=True,
                    )
        width = int(plan["width"])
        height = int(plan["height"])
        continuity_mode = str(plan.get("continuity_mode") or CONTEXT_CONTINUITY_LATENT)
        if continuity_mode not in CONTEXT_CONTINUITY_MODES:
            continuity_mode = CONTEXT_CONTINUITY_LATENT
        context_length = _segment_context_frame_count_for_mode(
            plan.get("context_length", SEGMENT_DEFAULT_CONTEXT_FRAMES),
            continuity_mode,
        )
        segment_seed_values = parse_segment_seeds(segment_seeds, len(shots), seed)
        # 原片参考强度：由「已选视频上下文」节点传下来（缺省沿用 0.34）。
        _source_scale_value = plan.get("source_reference_scale")
        source_scale = SOURCE_VIDEO_REFERENCE_SCALE if _source_scale_value is None else max(0.0, float(_source_scale_value))
        source_audio = plan.get("source_audio")
        digital_human = str(plan.get("audio_mode") or CONTEXT_AUDIO_GENERATED) == CONTEXT_AUDIO_DIGITAL_HUMAN
        if sampling_plan is not None and continuity_mode in CONTEXT_CONTINUITY_AV_MODES:
            raise ValueError("SelfLift sampling currently supports Motion Context and RGB Guide continuity, not Soft/Hard AV")
        steps_per_shot = max(1, int(sigmas.shape[-1]) - 1)
        total_steps = max(1, len(shots) * steps_per_shot)
        progress = comfy.utils.ProgressBar(total_steps)
        terminal_progress = _H3TerminalProgress("Context Render", len(shots))
        if selected_video_plan:
            _diag_prompt = str((shots[0] or {}).get("prompt") or "")[:120].replace("\n", " ")
            print(
                "[AICG3D][换人] 共 {} 段｜步数 {}｜sigma {}→{}｜采样起点=空潜变量｜首段提示词：{}".format(
                    len(shots),
                    max(1, int(sigmas.shape[-1]) - 1),
                    float(sigmas[0]),
                    float(sigmas[-1]),
                    _diag_prompt,
                ),
                flush=True,
            )

        segment_samples = []
        tail_frames = None
        delivered_video_latent = None
        previous_motion_context_tail_latent = None
        audio_reference = None
        timeline_frame = 0
        # 换人模式：先把所有参考「预编码」完，再进采样循环。
        # 为什么按资源类型分组：16G 卡装不下 15GB 文本编码器 + 20GB 扩散模型，
        # 只要两种模型交替调用，ComfyUI 就得反复把权重从磁盘搬回显存（文本编码器
        # 一次约 1 分钟）。所以这里分三段跑——音轨 VAE → 视频 VAE → 文本编码器，
        # 每种只加载一次；采样阶段只剩扩散模型常驻。段数越多省得越多。
        precomputed_shots = {}
        precomputed_shots = {}
        # 人物锁脸：从参考图里抠出人脸（设定图/拼图也能用），每段再贴到原片首帧上。
        face_anchor = None
        face_source_frames = None
        if selected_video_plan and _coerce_bool(plan.get("face_anchor"), True):
            try:
                _selected_payload = plan.get("selected_video")
                if _selected_payload is not None:
                    _raw_frames, _raw_audio, _raw_fps = _video_parts(_selected_payload)
                    face_source_frames = _resample_video_frames(
                        _normalize_video_frames(_raw_frames), float(_raw_fps or h3.FPS),
                    )
                for _item in (shots[0].get("media") or []):
                    if _item.media_type == "image":
                        face_anchor = _face_anchor_crop(_item.value)
                        break
            except Exception as exc:
                print("[AICG3D][换人] 锁脸初始化失败，已跳过：{}".format(exc), flush=True)
            if face_anchor is None:
                print("[AICG3D][换人] 警告：没取到参考人脸，本次只能照抄原片人物", flush=True)
            else:
                print(
                    "[AICG3D][换人] 锁脸已就绪：参考脸 {}x{}，将贴到每段首帧作为关键帧".format(
                        int(face_anchor.shape[1]), int(face_anchor.shape[0]),
                    ),
                    flush=True,
                )
        if selected_video_plan:
            pre_started = time.perf_counter()
            pre_audio_refs = [None] * len(shots)
            if source_audio is not None:
                print(
                    "[AICG3D][换人] 预编码 1/3：{} 段原片音轨（音频 VAE）".format(len(shots)),
                    flush=True,
                )
                pre_timeline = 0
                for pre_index, pre_shot in enumerate(shots):
                    pre_delivery = max(5, int(pre_shot.get("delivery_frames") or 5))
                    pre_output = max(5, int(pre_shot.get("output_frames") or pre_delivery))
                    pre_head = context_length if pre_index else 0
                    pre_audio_refs[pre_index] = _segment_source_audio_reference(
                        bundle,
                        source_audio,
                        max(0, pre_timeline - pre_head),
                        pre_head + pre_delivery,
                    )
                    pre_timeline += pre_output
            print(
                "[AICG3D][换人] 预编码 2/3：{} 段画面参考（视频 VAE，最慢的一步，约 20~40 秒/段）".format(len(shots)),
                flush=True,
            )
            pre_prepared = []
            for pre_index, pre_shot in enumerate(shots):
                pre_delivery = max(5, int(pre_shot.get("delivery_frames") or 5))
                pre_head = context_length if pre_index else 0
                pre_media = list(pre_shot.get("media") or [])
                pre_prepared.append(
                    _reference_prepare(
                        bundle,
                        width,
                        height,
                        _segment_target_length(pre_delivery, pre_head),
                        plan.get("ref_image_size"),
                        pre_media,
                        include_audio=not digital_human,
                        source_reference_scale=source_scale,
                    ) if pre_media else None
                )
                print(
                    "[AICG3D][换人]   2/3 已完成 {}/{} 段画面参考".format(pre_index + 1, len(shots)),
                    flush=True,
                )
            pre_extra_videos = sorted({
                item.input_index
                for pre_shot in shots
                for item in (pre_shot.get("media") or [])
                if item.media_type == "video" and item.input_index != SOURCE_VIDEO_REFERENCE_INDEX
            })
            if pre_extra_videos:
                print(
                    "[AICG3D][换人] 提醒：③ 资源库还带了 {} 个额外视频（下标 {}）。"
                    "它们会变成 <Video 2>…，等于把原片的人再喂给模型，既拖慢速度也会干扰换人；"
                    "建议 ③ 资源库只留人物参考图。".format(len(pre_extra_videos), pre_extra_videos),
                    flush=True,
                )
            print(
                "[AICG3D][换人] 预编码 3/3：{} 段提示词（15GB 文本编码器只加载一次）".format(len(shots)),
                flush=True,
            )
            for pre_index, pre_shot in enumerate(shots):
                prepared = pre_prepared[pre_index]
                if prepared is None:
                    pre_conditioning, pre_latent, _pre_sources = _empty_image_conditioning(
                        bundle,
                        str(pre_shot.get("prompt") or ""),
                        width,
                        height,
                        _segment_target_length(
                            max(5, int(pre_shot.get("delivery_frames") or 5)),
                            context_length if pre_index else 0,
                        ),
                    )
                else:
                    pre_conditioning = _reference_encode(
                        bundle, str(pre_shot.get("prompt") or ""), prepared,
                    )
                    pre_latent = prepared["latent"]
                precomputed_shots[pre_index] = (pre_conditioning, pre_latent, pre_audio_refs[pre_index])
            print(
                "[AICG3D][换人] 预编码完成，用时 {:.0f} 秒；接下来逐段采样。".format(time.perf_counter() - pre_started),
                flush=True,
            )

        for position, shot in enumerate(shots):
            terminal_progress.update(position, f"segment {position + 1} sampling")
            delivery_frames = max(5, int(shot.get("delivery_frames") or 5))
            output_frames = max(5, int(shot.get("output_frames") or delivery_frames))
            # MotionContext-style continuity samples a target that starts
            # with a fresh context-sized head. The workflow discards that
            # repeated/noisy head before delivering the new segment. The head
            # is only a temporal canvas here; Motion Context supplies the
            # previous motion exclusively through conditioning keyframes,
            # while the AV modes still use their explicit latent overlap.
            hidden_prefix_frames = context_length if position else 0
            sample_length = _segment_target_length(delivery_frames, hidden_prefix_frames)
            # Motion Context uses a native combined time grid; legacy modes
            # and the final arbitrary selected-video interval may still carry
            # trailing padding. Delivery always takes the requested body only.
            head_frames = hidden_prefix_frames
            prompt_text = str(shot.get("prompt") or "")
            items = list(shot.get("media") or [])
            if selected_video_plan:
                print(
                    "[AICG3D][换人] 第 {}/{} 段｜{}x{}｜采样 {} 帧｜隐藏头 {}｜交付 {} 帧｜参考[{}]".format(
                        position + 1,
                        len(shots),
                        width,
                        height,
                        sample_length,
                        head_frames,
                        output_frames,
                        ", ".join("{0}:{1}".format(item.media_type, item.input_index) for item in items) or "无",
                    ),
                    flush=True,
                )
            cached_prepare = precomputed_shots.pop(position, None)
            if cached_prepare is not None:
                conditioning, latent, source_audio_reference = cached_prepare
            else:
                source_audio_reference = _segment_source_audio_reference(
                    bundle,
                    source_audio,
                    max(0, timeline_frame - head_frames),
                    head_frames + delivery_frames,
                ) if source_audio is not None else None
                if items:
                    conditioning, latent = _reference_conditioning(
                        bundle, prompt_text, width, height, sample_length,
                        plan.get("ref_image_size"), items, include_audio=not digital_human,
                        source_reference_scale=source_scale,
                    )
                else:
                    conditioning, latent, _sources = _empty_image_conditioning(
                        bundle, prompt_text, width, height, sample_length,
                    )
            if digital_human and source_audio_reference is None:
                raise ValueError("Context Segments digital human audio does not cover this segment")
            audio_context_reference = None if digital_human else (
                source_audio_reference if source_audio_reference is not None else audio_reference
            )
            # Match ComfyUI's native Add Guide workflow: RGB Guide carries
            # only the visual tail. An external driving track is already
            # locked into the target AV latent, while generated audio is not
            # used as a second audio guide condition at the same boundary.
            if continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                audio_context_reference = None
            # Keep the node seed user-controlled across every context segment.
            shot_seed = segment_seed_values[position]
            guides = []
            if (
                previous_motion_context_tail_latent is not None
                and continuity_mode == CONTEXT_CONTINUITY_LATENT
            ):
                guide_latent = previous_motion_context_tail_latent
                if _segment_has_visual_reference(items):
                    guide_latent = _segment_apply_context_noise(
                        guide_latent,
                        context_length,
                        shot_seed,
                    )
                guides, _covered = _segment_context_keyframes_from_latent(
                    guide_latent, context_length,
                )
            elif tail_frames is not None and continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                guides, _covered = _segment_context_keyframes(
                    bundle, tail_frames, width, height, context_length,
                )
            if face_anchor is not None and face_source_frames is not None:
                _face_start = int(shot.get("source_start_frame") or 0)
                if 0 <= _face_start < int(face_source_frames.shape[0]):
                    _face_composite = _face_anchor_composite(
                        face_source_frames[_face_start], face_anchor, width, height,
                    )
                    if _face_composite is not None:
                        guides = list(guides) + [{
                            "resolved_frame_index": 0,
                            "latent": bundle.video_vae.encode(_face_composite[None]),
                        }]
            conditioning = _segment_add_context_conditioning(
                conditioning,
                guides,
                h3.temporal_shape(sample_length)[0],
                audio_context_reference,
                _segment_motion_context_audio_index(
                    audio_context_reference, context_length,
                ) if continuity_mode == CONTEXT_CONTINUITY_LATENT else 0,
            )
            if delivered_video_latent is not None and continuity_mode in CONTEXT_CONTINUITY_AV_MODES:
                latent = _segment_apply_av_prefix(
                    latent,
                    delivered_video_latent,
                    audio_context_reference,
                    context_length,
                    continuity_mode,
                )
            if digital_human:
                latent = _lock_audio_latent(latent, source_audio_reference["audio_latent"])
            elif selected_video_plan and source_audio_reference is not None:
                # 换人模式：把原片音轨锁进 AV 潜变量（视频整体重画、音频保持原片），
                # 这样换上去的人物口型依然跟着原片说话。
                latent = _lock_audio_latent(latent, source_audio_reference["audio_latent"])

            sampled = cls._sample_one(
                model, conditioning, latent, sampler, sigmas,
                shot_seed, progress, position * steps_per_shot, total_steps,
                sampling_plan=sampling_plan,
                video_vae=bundle.video_vae,
            )
            video_stream, audio_stream = _segment_latent_streams(sampled)
            video_prefix, video_length = _segment_stream_window(
                head_frames,
                output_frames,
                1,
                motion_context=continuity_mode == CONTEXT_CONTINUITY_LATENT,
            )
            delivered_video_latent = video_stream[:, :, video_prefix:video_prefix + video_length].detach().to("cpu").contiguous()
            previous_motion_context_tail_latent = None
            if (
                continuity_mode == CONTEXT_CONTINUITY_LATENT
                and position + 1 < len(shots)
            ):
                previous_motion_context_tail_latent = _segment_motion_context_tail_from_latent(
                    video_stream,
                    context_length,
                )

            if continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                # RGB Guide needs the delivered tail before the next segment is sampled.
                images = nodes.VAEDecode().decode(bundle.video_vae, sampled)[0]
                delivered = images[head_frames:head_frames + output_frames].detach().to("cpu").contiguous()
                keep = min(context_length, int(delivered.shape[0]))
                tail_frames = (
                    delivered[-keep:].detach().to("cpu").contiguous()
                    if position + 1 < len(shots)
                    else None
                )
                # Do not retain the whole RGB segment in the intermediate result. The
                # decoder can decode it once more when exporting, keeping chain memory
                # bounded by the current segment and its context tail.
                del images, delivered

            segment_samples.append(
                MiniMaxH3SegmentSample(
                    video_latent=video_stream.detach().to("cpu").contiguous(),
                    audio_latent=audio_stream.detach().to("cpu").contiguous(),
                    head_frames=head_frames,
                    delivery_frames=delivery_frames,
                    output_frames=shot.get("output_frames"),
                    prompt=prompt_text,
                    media=tuple(items),
                    motion_context_tail_latent=previous_motion_context_tail_latent,
                )
            )
            audio_reference = (
                None
                if source_audio is not None
                else _segment_context_audio_reference(sampled, head_frames + delivery_frames, context_length)
            )
            timeline_frame += output_frames
            if continuity_mode != CONTEXT_CONTINUITY_GUIDE:
                # Latent/AV continuity never needs decoded pixels between shots.
                tail_frames = None
            terminal_progress.update(position + 1, f"segment {position + 1} completed")
            del sampled

        terminal_progress.finish()
        return (MiniMaxH3SegmentResult(plan=plan, samples=tuple(segment_samples)),)


def _segment_step_prompt_media(
    plan: Mapping[str, Any],
    shot: Mapping[str, Any],
    prompt_override: str | None,
) -> tuple[str, list[_MediaInput]]:
    """Resolve one step's default or externally overridden local conditions."""
    default_prompt = str(shot.get("prompt") or "")
    default_media = list(shot.get("media") or [])
    if prompt_override is None:
        return default_prompt, default_media

    parts = split_prompt_segments(str(prompt_override))
    if len(parts) > 1:
        raise ValueError("A Segment Sample Step prompt override must contain exactly one segment")
    override_prompt = parts[0] if parts else ""
    library = list(plan.get("media_items") or [])
    explicit_tags = bool(SEGMENT_TAG_PATTERN.search(override_prompt))
    chosen, rewritten = bind_segment_media(
        override_prompt, library, _REFERENCE_LIMITS, "分段采样·提示词覆盖"
    )
    # A text-only override changes the wording without silently dropping the
    # references already assigned to this segment by the Context node.  Add
    # explicit <Picture/Video/Audio N> tags to select a different subset.
    media = chosen if chosen else default_media
    if not explicit_tags and default_media:
        # The plan prompt already uses compact local ordinals matching
        # ``default_media``. Preserve those tags when the external text only
        # replaces prose, otherwise the media tensors would still be supplied
        # but the prompt would no longer refer to them.
        tags = []
        seen = set()
        for match in SEGMENT_TAG_PATTERN.finditer(default_prompt):
            tag = f"<{match.group(1).capitalize()} {int(match.group(2))}>"
            key = tag.lower()
            if key not in seen:
                seen.add(key)
                tags.append(tag)
        if tags:
            rewritten = " ".join(part for part in (rewritten.strip(), " ".join(tags)) if part)
    if str(plan.get("audio_mode") or CONTEXT_AUDIO_GENERATED) == CONTEXT_AUDIO_DIGITAL_HUMAN:
        media = [item for item in media if item.media_type in {"image", "video"}]
        rewritten = re.sub(r"<Audio\s+\d+>", "", rewritten, flags=re.IGNORECASE)
    if media:
        _validate_reference_media(media, "Segment Sample Step")
    return rewritten, media


class MiniMaxH3EasySegmentSampleSetup:
    """Pack the shared context/model/sampler inputs for per-segment sampling."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "build_setup"
    RETURN_TYPES = (SEGMENT_SAMPLE_SETUP_TYPE,)
    RETURN_NAMES = ("setup",)
    DESCRIPTION = "Connect the Context, Model, sampler, and sigmas once, then use the setup on the first Segment Step."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
                "sampler": ("SAMPLER",),
                "sigmas": ("SIGMAS",),
            },
            "optional": {
                "model": ("MODEL",),
                "sampling_plan": (SAMPLING_PLAN_TYPE,),
            },
        }

    @staticmethod
    def build_setup(h3_context, model=None, sampler=None, sigmas=None, sampling_plan=None):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from MiniMax H3 Aicg Context Segments")
        plan = h3_context.segment_plan
        if not isinstance(plan, Mapping) or not list(plan.get("shots") or []):
            raise ValueError("The connected H3 Context contains no segment plan")
        if plan.get("selected_video") is not None or h3_context.selected_video is not None:
            raise ValueError("Segment Sample Setup supports generated Context Segments, not selected-video preparation")
        continuity_mode = str(plan.get("continuity_mode") or CONTEXT_CONTINUITY_LATENT)
        if sampling_plan is not None and continuity_mode in CONTEXT_CONTINUITY_AV_MODES:
            raise ValueError("SelfLift sampling currently supports Motion Context and RGB Guide continuity, not Soft/Hard AV")
        return (MiniMaxH3SegmentSampleSetup(
            h3_context,
            _resolve_h3_model(h3_context, model),
            sampler,
            sigmas,
            sampling_plan=sampling_plan,
        ),)


class MiniMaxH3EasySegmentStep:
    """Sample one context segment and carry the accumulated chain downstream."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "sample_step"
    RETURN_TYPES = (SEGMENT_STEP_TYPE,)
    RETURN_NAMES = ("segment",)
    DESCRIPTION = (
        "Process one Context Segment. Connect Sample Setup only to the first step, then chain each next step through "
        "Previous segment. Segment order is inferred from the chain; optionally override only this segment's prompt."
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 4294967295,
                        "control_after_generate": True,
                    },
                ),
            },
            "optional": {
                "previous_segment": (SEGMENT_STEP_TYPE,),
                "prompt_override": ("STRING", {"forceInput": True}),
                "sample_setup": (SEGMENT_SAMPLE_SETUP_TYPE,),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return repr((kwargs.get("seed"), kwargs.get("prompt_override")))

    @staticmethod
    def _resolve_state(sample_setup, previous_segment):
        if previous_segment is None:
            if not isinstance(sample_setup, MiniMaxH3SegmentSampleSetup):
                raise ValueError("Connect Segment Sample Setup to the first Segment Step")
            setup = sample_setup
            previous_sample = None
            index = 1
        else:
            if not isinstance(previous_segment, MiniMaxH3SegmentStep):
                raise ValueError("Connect the previous Segment Step")
            if sample_setup is not None:
                raise ValueError("Connect Segment Sample Setup only to the first Segment Step")
            setup = previous_segment.setup
            if not isinstance(setup, MiniMaxH3SegmentSampleSetup):
                raise ValueError("The previous Segment Step has no shared sampling setup")
            previous_sample = previous_segment.sample
            index = int(previous_segment.index) + 1
        context = setup.context
        plan = context.segment_plan
        shots = list(plan.get("shots") or []) if isinstance(plan, Mapping) else []
        if not shots:
            raise ValueError("The connected H3 Context contains no segment plan")
        if index > len(shots):
            raise ValueError(f"The chain contains more steps ({index}) than Context Segments ({len(shots)})")
        if previous_segment is not None and previous_segment.plan is not plan:
            raise ValueError("The chained Segment Steps come from different H3 Context plans")
        return setup, plan, shots, index, previous_sample

    @classmethod
    def sample_step(cls, seed, sample_setup=None, previous_segment=None, prompt_override=None):
        setup, plan, shots, index, previous_sample = cls._resolve_state(sample_setup, previous_segment)
        position = index - 1
        shot = shots[position]
        bundle = plan.get("bundle")
        if not isinstance(bundle, MiniMaxH3Bundle):
            raise ValueError("The segment plan has no usable MiniMax H3 bundle")

        width = int(plan["width"])
        height = int(plan["height"])
        continuity_mode = str(plan.get("continuity_mode") or CONTEXT_CONTINUITY_LATENT)
        if continuity_mode not in CONTEXT_CONTINUITY_MODES:
            continuity_mode = CONTEXT_CONTINUITY_LATENT
        context_length = _segment_context_frame_count_for_mode(
            plan.get("context_length", SEGMENT_DEFAULT_CONTEXT_FRAMES),
            continuity_mode,
        )
        source_audio = plan.get("source_audio")
        digital_human = str(plan.get("audio_mode") or CONTEXT_AUDIO_GENERATED) == CONTEXT_AUDIO_DIGITAL_HUMAN
        delivery_frames = max(5, int(shot.get("delivery_frames") or 5))
        head_frames = context_length if position else 0
        sample_length = _segment_target_length(delivery_frames, head_frames)
        prompt_text, items = _segment_step_prompt_media(plan, shot, prompt_override)

        timeline_frame = sum(
            max(5, int(item.get("output_frames") or item.get("delivery_frames") or 5))
            for item in shots[:position]
        )
        source_audio_reference = _segment_source_audio_reference(
            bundle,
            source_audio,
            max(0, timeline_frame - head_frames),
            head_frames + delivery_frames,
        ) if source_audio is not None else None
        if digital_human and source_audio_reference is None:
            raise ValueError(f"Context Segments digital human audio does not cover segment {index}")

        if items:
            conditioning, latent = _reference_conditioning(
                bundle,
                prompt_text,
                width,
                height,
                sample_length,
                plan.get("ref_image_size"),
                items,
                include_audio=not digital_human,
            )
        else:
            conditioning, latent, _sources = _empty_image_conditioning(
                bundle, prompt_text, width, height, sample_length,
            )

        previous_video = None
        previous_full_video = None
        previous_motion_context_tail_latent = None
        previous_audio_reference = None
        tail_frames = None
        if previous_sample is not None:
            # Keep the delivered body for masked AV modes. Motion Context uses
            # the separately cached, phase-aligned tail sliced directly from
            # the sampled video latent.
            previous_video, previous_audio = MiniMaxH3EasySegmentRefine._delivered_streams(
                previous_sample,
                motion_context=continuity_mode == CONTEXT_CONTINUITY_LATENT,
            )
            previous_motion_context_tail_latent = previous_sample.motion_context_tail_latent
            previous_full_latent = _segment_pack_latent(
                previous_sample.video_latent,
                previous_sample.audio_latent,
            )
            previous_full_video, _previous_full_audio = _segment_latent_streams(previous_full_latent)
            if source_audio is None:
                previous_audio_reference = _segment_context_audio_reference(
                    previous_full_latent,
                    int(previous_sample.head_frames + previous_sample.delivery_frames),
                    context_length,
                )
            if continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                previous_images = nodes.VAEDecode().decode(bundle.video_vae, previous_full_latent)[0]
                previous_output = int(previous_sample.output_frames or previous_sample.delivery_frames)
                delivered = previous_images[
                    previous_sample.head_frames:previous_sample.head_frames + previous_output
                ].detach().to("cpu").contiguous()
                keep = min(context_length, int(delivered.shape[0]))
                tail_frames = delivered[-keep:].contiguous()
                del previous_images, delivered, previous_full_latent
            elif continuity_mode == CONTEXT_CONTINUITY_LATENT and previous_motion_context_tail_latent is None:
                previous_motion_context_tail_latent = _segment_motion_context_tail_from_latent(
                    previous_full_video,
                    context_length,
                )
                del previous_full_latent
            else:
                del previous_full_latent

        audio_context_reference = None if digital_human else (
            source_audio_reference if source_audio_reference is not None else previous_audio_reference
        )
        if continuity_mode == CONTEXT_CONTINUITY_GUIDE:
            audio_context_reference = None
        guides = []
        if previous_motion_context_tail_latent is not None and continuity_mode == CONTEXT_CONTINUITY_LATENT:
            guide_latent = previous_motion_context_tail_latent
            if _segment_has_visual_reference(items):
                guide_latent = _segment_apply_context_noise(
                    guide_latent,
                    context_length,
                    int(seed),
                )
            guides, _covered = _segment_context_keyframes_from_latent(
                guide_latent,
                context_length,
            )
        elif tail_frames is not None and continuity_mode == CONTEXT_CONTINUITY_GUIDE:
            guides, _covered = _segment_context_keyframes(
                bundle, tail_frames, width, height, context_length,
            )
        conditioning = _segment_add_context_conditioning(
            conditioning,
            guides,
            h3.temporal_shape(sample_length)[0],
            audio_context_reference,
            _segment_motion_context_audio_index(
                audio_context_reference, context_length,
            ) if continuity_mode == CONTEXT_CONTINUITY_LATENT else 0,
        )
        if previous_video is not None and continuity_mode in CONTEXT_CONTINUITY_AV_MODES:
            latent = _segment_apply_av_prefix(
                latent, previous_video, audio_context_reference, context_length, continuity_mode,
            )
        if digital_human:
            latent = _lock_audio_latent(latent, source_audio_reference["audio_latent"])

        steps = max(1, int(setup.sigmas.shape[-1]) - 1)
        progress = comfy.utils.ProgressBar(steps)
        sampled = MiniMaxH3EasySegmentRender._sample_one(
            setup.model,
            conditioning,
            latent,
            setup.sampler,
            setup.sigmas,
            int(seed) % 4294967296,
            progress,
            0,
            steps,
            sampling_plan=setup.sampling_plan,
            video_vae=bundle.video_vae,
        )
        video_stream, audio_stream = _segment_latent_streams(sampled)
        motion_context_tail_latent = None
        if continuity_mode == CONTEXT_CONTINUITY_LATENT and index < len(shots):
            motion_context_tail_latent = _segment_motion_context_tail_from_latent(
                video_stream,
                context_length,
            )
        sample = MiniMaxH3SegmentSample(
            video_latent=video_stream.detach().to("cpu").contiguous(),
            audio_latent=audio_stream.detach().to("cpu").contiguous(),
            head_frames=head_frames,
            delivery_frames=delivery_frames,
            output_frames=shot.get("output_frames"),
            prompt=prompt_text,
            media=tuple(items),
            motion_context_tail_latent=motion_context_tail_latent,
        )
        return (MiniMaxH3SegmentStep(
            plan=plan,
            sample=sample,
            index=index,
            setup=setup,
            previous=previous_segment,
        ),)


class MiniMaxH3EasySegmentCollect:
    """Turn the final cacheable step into the existing segment-result type."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "collect"
    RETURN_TYPES = (SEGMENT_RESULT_TYPE,)
    RETURN_NAMES = ("segments",)
    DESCRIPTION = "Connect only the final Segment Step, then pass the complete chain to Segment Decode."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {"final_segment": (SEGMENT_STEP_TYPE,)},
        }

    @staticmethod
    def collect(final_segment):
        if not isinstance(final_segment, MiniMaxH3SegmentStep):
            raise ValueError("Connect the final Segment Step")
        context_plan = final_segment.plan
        shots = list(context_plan.get("shots") or []) if isinstance(context_plan, Mapping) else []
        if not shots:
            raise ValueError("The final Segment Step contains no Context Segment plan")
        if int(final_segment.index) != len(shots):
            raise ValueError(
                f"Segment Collect needs the final step ({len(shots)}); got segment {final_segment.index}"
            )
        chain = []
        cursor = final_segment
        seen = set()
        while cursor is not None:
            marker = id(cursor)
            if marker in seen:
                raise ValueError("The Segment Step chain contains a cycle")
            seen.add(marker)
            if not isinstance(cursor, MiniMaxH3SegmentStep):
                raise ValueError("The Segment Step chain contains an invalid result")
            chain.append(cursor)
            cursor = cursor.previous
        chain.reverse()
        if len(chain) != len(shots):
            raise ValueError(
                f"The final Segment Step contains {len(chain)} segments; expected {len(shots)}"
            )
        resolved_shots = []
        samples = []
        for expected, value in enumerate(chain, start=1):
            if int(value.index) != expected or value.plan is not context_plan:
                raise ValueError("The Segment Step chain is not a continuous Context plan")
            sample = value.sample
            shot = dict(shots[expected - 1])
            if sample.prompt is not None:
                shot["prompt"] = sample.prompt
            if sample.media is not None:
                shot["media"] = list(sample.media)
            samples.append(sample)
            resolved_shots.append(shot)
        plan = dict(context_plan)
        plan["shots"] = resolved_shots
        plan["step_stage"] = "sample"
        return (MiniMaxH3SegmentResult(plan=plan, samples=tuple(samples)),)


class MiniMaxH3EasySegmentRefine:
    """Refine a context chain one segment at a time.

    Each segment rebuilds its own prompt/reference conditioning.  The previous
    refined segment supplies continuity, while the first-pass audio stream is
    kept as the default timeline audio.
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "refine_chain"
    RETURN_TYPES = (SEGMENT_RESULT_TYPE,)
    RETURN_NAMES = ("refined_segments",)
    DESCRIPTION = (
        "Run a resolution-aware second pass per context segment. Each segment keeps its own "
        "prompt and media references, then passes its refined tail to the next segment. "
        "Use tiled_low_vram to sample a high-resolution segment in spatial tiles."
    )

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return repr(tuple(kwargs.get(key) for key in (
            "refine_mode", "seed", "refine_execution", "target_width", "target_height",
            "latent_upscale_model", "latent_upscale_scale", "latent_upscale_device",
            "latent_upscale_precision", "tile_width", "tile_height", "tile_overlap",
            "tile_fade", "segment_seeds",
        )))

    @classmethod
    def _upscale_model_choices(cls) -> list[str]:
        try:
            choices = list(scan_latent_upscaler_models())
            return choices or ["(no latent upscaler models)"]
        except Exception:
            return ["(no latent upscaler models)"]

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "refine_mode": (["pixel_resize", "latent_upscale"], {"default": "pixel_resize"}),
                "h3_context": ("MINIMAX_H3_CONTEXT",),
                "segments": (SEGMENT_RESULT_TYPE,),
                "sampler": ("SAMPLER",),
                "sigmas": ("SIGMAS",),
                "seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 4294967295,
                        "control_after_generate": True,
                    },
                ),
                "refine_execution": (list(SEGMENT_REFINE_EXECUTION_MODES), {"default": SEGMENT_REFINE_WHOLE}),
                "target_width": ("INT", {"default": 0, "min": 0, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "target_height": ("INT", {"default": 0, "min": 0, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "latent_upscale_model": (cls._upscale_model_choices(),),
                "latent_upscale_scale": ("FLOAT", {"default": 1.3, "min": 1.0, "max": 4.0, "step": 0.1}),
                "latent_upscale_device": (["cuda", "cpu"], {"default": "cuda"}),
                "latent_upscale_precision": (["fp32", "fp16", "bf16"], {"default": "fp16"}),
                "tile_width": ("INT", {"default": 512, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "tile_height": ("INT", {"default": 512, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "tile_overlap": ("INT", {"default": 128, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "tile_fade": ("INT", {"default": 32, "min": 0, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "segment_seeds": ("STRING", {"default": "default", "multiline": False}),
            },
            "optional": {"model": ("MODEL",)},
        }

    @classmethod
    def VALIDATE_INPUTS(cls, refine_mode="pixel_resize", latent_upscale_model=None):
        """Do not validate the hidden latent-model widget for pixel resize.

        ComfyUI validates combo values before execution. A workflow can retain
        an old latent-upscaler filename even after that checkpoint is removed,
        but that value is irrelevant to pixel resize and must not block the run.
        Latent-upscale mode keeps the explicit model requirement below.
        """
        mode = str(refine_mode or "pixel_resize").strip().lower()
        if mode in {"pixel_resize", "pixel resize"}:
            return True
        if mode == "latent_upscale":
            if not latent_upscale_model or str(latent_upscale_model).startswith("("):
                return "Select an H3 latent upscaler model for latent_upscale mode"
            return True
        return f"Unsupported segment refine mode: {refine_mode}"

    @staticmethod
    def _fit_time_tokens(stream: torch.Tensor, wanted: int, time_dim: int) -> torch.Tensor:
        wanted = max(1, int(wanted))
        available = int(stream.shape[time_dim])
        if available <= 0:
            raise ValueError("Segment refine received an empty latent stream")
        if available >= wanted:
            slices = [slice(None)] * stream.ndim
            slices[time_dim] = slice(0, wanted)
            return stream[tuple(slices)].contiguous()
        slices = [slice(None)] * stream.ndim
        slices[time_dim] = slice(available - 1, available)
        last = stream[tuple(slices)]
        repeats = [1] * stream.ndim
        repeats[time_dim] = wanted - available
        return torch.cat([stream, last.repeat(*repeats)], dim=time_dim).contiguous()

    @staticmethod
    def _delivered_streams(
        sample: MiniMaxH3SegmentSample,
        motion_context: bool = False,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        video = sample.video_latent
        audio = sample.audio_latent
        output_frames = int(sample.output_frames or sample.delivery_frames)
        video_prefix, video_length = _segment_stream_window(
            sample.head_frames,
            output_frames,
            1,
            motion_context=motion_context,
        )
        audio_prefix, audio_length = _segment_stream_window(
            sample.head_frames,
            output_frames,
            2,
            motion_context=motion_context,
        )
        video = video[:, :, video_prefix:video_prefix + video_length]
        audio = audio[..., audio_prefix:audio_prefix + audio_length]
        return (
            MiniMaxH3EasySegmentRefine._fit_time_tokens(video, video_length, 2),
            MiniMaxH3EasySegmentRefine._fit_time_tokens(audio, audio_length, 3),
        )

    @classmethod
    def _refine_source_video(
        cls,
        sample: MiniMaxH3SegmentSample,
        head_frames: int,
        delivery_frames: int,
        motion_context: bool = False,
    ) -> torch.Tensor:
        """Keep the hidden temporal prefix while preparing a refine source.

        Pixel/VAE and learned latent resize paths both have temporal receptive
        fields.  Feeding only the delivered body makes every later segment
        look like a new clip at that transform boundary.  Keep the exact
        prefix plus body here, then crop it again after the transform.
        """
        output_frames = int(sample.output_frames or delivery_frames)
        video_prefix, video_length = _segment_stream_window(
            head_frames,
            output_frames,
            1,
            motion_context=motion_context,
        )
        wanted = video_prefix + video_length
        return cls._fit_time_tokens(sample.video_latent, wanted, 2)

    @classmethod
    def _crop_refine_video_body(
        cls,
        video_latent: torch.Tensor,
        head_frames: int,
        delivery_frames: int,
        motion_context: bool = False,
    ) -> torch.Tensor:
        """Remove the temporary refine prefix after a temporal transform."""
        video_prefix, video_length = _segment_stream_window(
            head_frames,
            delivery_frames,
            1,
            motion_context=motion_context,
        )
        video = cls._fit_time_tokens(video_latent, video_prefix + video_length, 2)
        return video[:, :, video_prefix:video_prefix + video_length].contiguous()

    @staticmethod
    def _decode_video_body(bundle: MiniMaxH3Bundle, video_latent: torch.Tensor) -> torch.Tensor:
        decoded = nodes.VAEDecode().decode(bundle.video_vae, {"samples": video_latent})[0]
        return decoded.detach().to("cpu").contiguous()

    @classmethod
    def _prepare_video_body(
        cls,
        bundle: MiniMaxH3Bundle,
        source_video: torch.Tensor,
        plan: Mapping[str, Any],
        refine_mode: str,
        target_width: int,
        target_height: int,
        latent_upscale_model: str,
        latent_upscale_scale: float,
        latent_upscale_device: str,
        latent_upscale_precision: str,
        head_frames: int,
        delivery_frames: int,
        motion_context: bool = False,
        sampling_model=None,
    ) -> tuple[torch.Tensor, int, int]:
        base_width = int(plan["width"])
        base_height = int(plan["height"])
        if refine_mode == "pixel_resize":
            width = _align_canvas_dimension(target_width or base_width)
            height = _align_canvas_dimension(target_height or base_height)
            images = cls._decode_video_body(bundle, source_video)
            resized = h3._resize(images, width, height, "center")
            encoded = bundle.video_vae.encode(resized)
            if not isinstance(encoded, torch.Tensor) or encoded.ndim != 5:
                raise RuntimeError("Segment refine pixel resize did not produce a video latent")
            return (
                cls._crop_refine_video_body(
                    encoded,
                    head_frames,
                    delivery_frames,
                    motion_context=motion_context,
                )
                .detach()
                .to("cpu")
                .contiguous(),
                width,
                height,
            )

        if refine_mode != "latent_upscale":
            raise ValueError(f"Unsupported segment refine mode: {refine_mode}")
        if not latent_upscale_model or str(latent_upscale_model).startswith("("):
            raise ValueError("Select an H3 latent upscaler model for latent_upscale mode")
        if str(latent_upscale_device).lower() in {"cuda", "rocm"} and sampling_model is not None:
            # The H3 denoiser is not needed during learned latent upscaling.
            # Let ComfyUI reload it for sampling instead of holding both models
            # in VRAM at the same time.
            try:
                comfy.model_management.unload_model_and_clones(
                    sampling_model,
                    unload_additional_models=False,
                )
                comfy.model_management.soft_empty_cache()
            except Exception:
                pass
        # The built-in 3D node keeps the segment path independent from any
        # separately installed latent-upscaler custom node.
        try:
            result = MiniMaxH3EasyLatentUpscaler3D.execute(
                {"samples": source_video},
                str(latent_upscale_model),
                {"mode": "scale by multiplier", "scale": float(latent_upscale_scale)},
                32,
                True,
                str(latent_upscale_device),
                str(latent_upscale_precision),
            )[0]
        except Exception:
            result = None
        upscaled = result.get("samples") if isinstance(result, Mapping) else None
        if not isinstance(upscaled, torch.Tensor) or upscaled.ndim != 5:
            raise RuntimeError("H3 latent upscaler returned an invalid video latent")
        upscaled = cls._crop_refine_video_body(
            upscaled,
            head_frames,
            delivery_frames,
            motion_context=motion_context,
        )
        return upscaled.detach().to("cpu").contiguous(), int(upscaled.shape[-1]) * 16, int(upscaled.shape[-2]) * 16

    @staticmethod
    def _audio_reference_from_previous(
        video_body: torch.Tensor | None,
        audio_body: torch.Tensor | None,
        delivery_frames: int,
        context_frames: int,
    ) -> Mapping[str, Any] | None:
        if video_body is None or audio_body is None:
            return None
        try:
            return _segment_context_audio_reference(
                _segment_pack_latent(video_body, audio_body),
                int(delivery_frames),
                int(context_frames),
            )
        except Exception:
            return None

    @staticmethod
    def _build_base_latent(
        target_width: int,
        target_height: int,
        sample_length: int,
        delivery_frames: int,
        head_frames: int,
        video_body: torch.Tensor,
        audio_body: torch.Tensor,
        motion_context: bool = False,
    ) -> dict[str, Any]:
        latent, _frame_count = h3._empty_av_latent(
            target_width, target_height, sample_length,
        )
        video, audio = _segment_latent_streams(latent)
        video = video.detach().to("cpu").clone()
        audio = audio.detach().to("cpu").clone()
        video_prefix, video_length = _segment_stream_window(
            head_frames,
            delivery_frames,
            1,
            motion_context=motion_context,
        )
        audio_prefix, audio_length = _segment_stream_window(
            head_frames,
            delivery_frames,
            2,
            motion_context=motion_context,
        )
        video[:, :, video_prefix:video_prefix + video_length] = MiniMaxH3EasySegmentRefine._fit_time_tokens(
            video_body, video_length, 2,
        ).to(dtype=video.dtype)
        audio[..., audio_prefix:audio_prefix + audio_length] = MiniMaxH3EasySegmentRefine._fit_time_tokens(
            audio_body, audio_length, 3,
        ).to(dtype=audio.dtype)
        return _segment_pack_latent(video, audio)

    @staticmethod
    def _tiled_pass_count(width: int, height: int, tile_width: int, tile_height: int, tile_overlap: int) -> int:
        width_latent = max(1, int(width) // 16)
        height_latent = max(1, int(height) // 16)
        tile_width_latent = max(1, int(tile_width) // 16)
        tile_height_latent = max(1, int(tile_height) // 16)
        overlap_latent = max(0, int(tile_overlap) // 16)
        return max(
            1,
            len(_segment_tile_axis(height_latent, tile_height_latent, overlap_latent))
            * len(_segment_tile_axis(width_latent, tile_width_latent, overlap_latent)),
        )

    @classmethod
    def _planned_refine_size(
        cls,
        plan: Mapping[str, Any],
        first_pass: MiniMaxH3SegmentSample,
        refine_mode: str,
        target_width: int,
        target_height: int,
        latent_upscale_scale: float,
    ) -> tuple[int, int]:
        """Resolve the canvas size without loading a model, for progress planning."""
        base_width = int(plan["width"])
        base_height = int(plan["height"])
        if refine_mode == "pixel_resize":
            return (
                _align_canvas_dimension(target_width or base_width),
                _align_canvas_dimension(target_height or base_height),
            )
        if refine_mode != "latent_upscale":
            raise ValueError(f"Unsupported segment refine mode: {refine_mode}")
        source_video, _source_audio = cls._delivered_streams(
            first_pass,
            motion_context=str(plan.get("continuity_mode") or CONTEXT_CONTINUITY_LATENT)
            == CONTEXT_CONTINUITY_LATENT,
        )
        scale = float(latent_upscale_scale)
        grid = 32
        latent_width = max(1, int(round(round(source_video.shape[-1] * 16 * scale / grid) * grid / 16)))
        latent_height = max(1, int(round(round(source_video.shape[-2] * 16 * scale / grid) * grid / 16)))
        return latent_width * 16, latent_height * 16

    @staticmethod
    def _tiled_sample(
        model,
        conditioning,
        latent: Mapping[str, Any],
        sampler,
        sigmas,
        seed: int,
        progress,
        start_step: int,
        total_steps: int,
        tile_width: int,
        tile_height: int,
        tile_overlap: int,
        tile_fade: int,
        on_preview=None,
    ) -> dict[str, Any]:
        """Second-pass one context segment in spatial tiles without repeating noise.

        The context node already makes each user segment the temporal work unit.
        Here we only tile its spatial latent, crop full-canvas context keyframes
        with it, and use crop coordinates from one full noise field. This keeps
        segment-specific prompt/media conditioning intact while bounding VRAM.
        """
        for name, value in (
            ("tile_width", tile_width),
            ("tile_height", tile_height),
            ("tile_overlap", tile_overlap),
            ("tile_fade", tile_fade),
        ):
            if int(value) <= 0 and name != "tile_fade":
                raise ValueError(f"{name} must be positive for tiled_low_vram refinement")
            if int(value) % 32:
                raise ValueError(f"{name} must be a multiple of 32 pixels for tiled_low_vram refinement")
        if int(tile_overlap) >= int(tile_width) or int(tile_overlap) >= int(tile_height):
            raise ValueError("tile_overlap must be smaller than both tile_width and tile_height")
        if int(tile_fade) > int(tile_overlap):
            raise ValueError("tile_fade must not exceed tile_overlap")

        source_video, source_audio = _segment_latent_streams(latent)
        source_video = source_video.detach().to("cpu").contiguous()
        source_audio = source_audio.detach().to("cpu").contiguous()
        noise = comfy.sample.prepare_noise(latent["samples"], int(seed))
        noise_video, noise_audio = _segment_av_streams(
            noise,
            "Could not prepare an H3 AV noise field for tiled refinement",
        )
        noise_video = noise_video.detach().to("cpu").contiguous()
        noise_audio = noise_audio.detach().to("cpu").contiguous()

        source_video_mask, _source_audio_mask = _segment_noise_mask_streams(latent)
        if source_video_mask is None:
            source_video_mask = torch.ones(
                (source_video.shape[0], 1, source_video.shape[2], source_video.shape[3], source_video.shape[4]),
                dtype=source_video.dtype,
                device=source_video.device,
            )
        else:
            source_video_mask = source_video_mask.detach().to(
                device=source_video.device,
                dtype=source_video.dtype,
            ).contiguous()
        # Audio is a timeline asset in context refinement. It conditions video
        # sampling but is not regenerated separately for every spatial tile.
        source_audio_mask = torch.zeros(
            (source_audio.shape[0], 1, source_audio.shape[2], source_audio.shape[3]),
            dtype=source_audio.dtype,
            device=source_audio.device,
        )

        tile_width_latent = max(1, int(tile_width) // 16)
        tile_height_latent = max(1, int(tile_height) // 16)
        overlap_latent = max(0, int(tile_overlap) // 16)
        fade_latent = max(0, int(tile_fade) // 16)
        rows = _segment_tile_axis(source_video.shape[-2], tile_height_latent, overlap_latent)
        columns = _segment_tile_axis(source_video.shape[-1], tile_width_latent, overlap_latent)
        assembled = source_video.clone()
        step_count = max(1, int(sigmas.shape[-1]) - 1)
        tile_index = 0

        for top, current_height, top_overlap in rows:
            for left, current_width, left_overlap in columns:
                tile_video = source_video[
                    :, :, :, top:top + current_height, left:left + current_width
                ].clone()
                previous = assembled[
                    :, :, :, top:top + current_height, left:left + current_width
                ].clone()
                if top_overlap:
                    tile_video[:, :, :, :top_overlap, :] = previous[:, :, :, :top_overlap, :]
                if left_overlap:
                    tile_video[:, :, :, :, :left_overlap] = previous[:, :, :, :, :left_overlap]

                seam_blend = _segment_tile_blend(
                    current_height,
                    current_width,
                    top_overlap,
                    left_overlap,
                    fade_latent,
                    device=source_video.device,
                    dtype=source_video.dtype,
                )
                tile_video_mask = source_video_mask[
                    :, :, :, top:top + current_height, left:left + current_width
                ] * seam_blend
                tile_noise = _segment_pack_latent(
                    noise_video[:, :, :, top:top + current_height, left:left + current_width],
                    noise_audio,
                )["samples"]
                tile_latent = _segment_pack_av(
                    tile_video,
                    source_audio,
                    tile_video_mask,
                    source_audio_mask,
                )
                tile_conditioning = _segment_crop_keyframe_conditioning(
                    conditioning,
                    source_video.shape[-2],
                    source_video.shape[-1],
                    top,
                    left,
                    current_height,
                    current_width,
                )
                sampled = MiniMaxH3EasySegmentRender._sample_one(
                    model,
                    tile_conditioning,
                    tile_latent,
                    sampler,
                    sigmas,
                    seed,
                    progress,
                    start_step + tile_index * step_count,
                    total_steps,
                    noise=tile_noise,
                    on_preview=on_preview,
                )
                sampled_video, _sampled_audio = _segment_latent_streams(sampled)
                sampled_video = sampled_video.detach().to("cpu").contiguous()

                # Each spatial tile is sampled independently.  Match its
                # robust channel baseline to the already assembled overlap
                # (and pin the first tile to the original source).  This is
                # the low-risk part of the MMH3 Split Upscale seam strategy:
                # it removes latent DC/color drift without changing detail or
                # adding another diffusion pass.
                color_references = []
                if top_overlap:
                    color_references.append((
                        sampled_video[:, :, :, :top_overlap, :],
                        previous[:, :, :, :top_overlap, :],
                    ))
                if left_overlap:
                    color_references.append((
                        sampled_video[:, :, :, :, :left_overlap],
                        previous[:, :, :, :, :left_overlap],
                    ))
                if not color_references and not top and not left:
                    color_references.append((sampled_video, tile_video))
                sampled_video = _segment_tile_color_match(
                    sampled_video,
                    color_references,
                )
                assembled[
                    :, :, :, top:top + current_height, left:left + current_width
                ] = previous * (1.0 - seam_blend) + sampled_video * seam_blend
                tile_index += 1
                del sampled

        # Keep the completed spatial pass from accumulating a global latent
        # channel shift relative to the input segment.  The clamp is small so
        # the second pass can still change structure and texture normally.
        assembled = _segment_tile_color_match(
            assembled,
            [(assembled, source_video)],
        )

        return _segment_pack_latent(assembled, source_audio)

    @classmethod
    def refine_chain(
        cls,
        h3_context,
        segments,
        model=None,
        sampler=None,
        sigmas=None,
        seed=0,
        refine_mode="pixel_resize",
        refine_execution=None,
        target_width=0,
        target_height=0,
        latent_upscale_model=None,
        latent_upscale_scale=1.3,
        latent_upscale_device="cuda",
        latent_upscale_precision="fp16",
        tile_width=512,
        tile_height=512,
        tile_overlap=128,
        tile_fade=32,
        segment_seeds="default",
    ):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from MiniMax H3 Aicg Context Segments")
        if not isinstance(segments, MiniMaxH3SegmentResult):
            raise ValueError("Connect the first-pass output from MiniMax H3 Aicg Segment Sample")
        model = _resolve_h3_model(h3_context, model)
        plan = segments.plan
        if not isinstance(plan, Mapping) or not isinstance(plan.get("bundle"), MiniMaxH3Bundle):
            raise ValueError("The segment result has no usable MiniMax H3 bundle")
        bundle = plan["bundle"]
        shots = list(plan.get("shots") or [])
        if len(shots) != len(segments.samples):
            raise ValueError("Segment refine plan and segment result contain different segment counts")
        continuity_mode = str(plan.get("continuity_mode") or CONTEXT_CONTINUITY_LATENT)
        if continuity_mode not in CONTEXT_CONTINUITY_MODES:
            continuity_mode = CONTEXT_CONTINUITY_LATENT
        motion_context = continuity_mode == CONTEXT_CONTINUITY_LATENT
        context_length = _segment_context_frame_count_for_mode(
            plan.get("context_length", SEGMENT_DEFAULT_CONTEXT_FRAMES),
            continuity_mode,
        )
        source_audio = plan.get("source_audio")
        digital_human = str(plan.get("audio_mode") or CONTEXT_AUDIO_GENERATED) == CONTEXT_AUDIO_DIGITAL_HUMAN
        execution = str(refine_execution or SEGMENT_REFINE_WHOLE)
        if execution not in SEGMENT_REFINE_EXECUTION_MODES:
            raise ValueError(f"Unsupported segment refine execution mode: {execution}")
        steps_per_segment = max(1, int(sigmas.shape[-1]) - 1)
        segment_seed_values = parse_segment_seeds(segment_seeds, len(shots), seed)
        if plan.get("selected_video") is not None:
            _start_sigma = float(sigmas[0]) if getattr(sigmas, "numel", lambda: 0)() else 1.0
            if _start_sigma > 0.75:
                print(
                    "[AICG3D][换人] 提示：本次 denoise≈%.2f，几乎等于从头重画，人物动作会和原片不一样；"
                    "想保住原片动作，请把「步数 / 调度」里的 denoise 降到 0.4~0.6（这一段链是用原片潜变量起步的）。"
                    % _start_sigma,
                    flush=True,
                )
        planned_passes = len(shots)
        if execution == SEGMENT_REFINE_TILED:
            planned_passes = sum(
                cls._tiled_pass_count(
                    *cls._planned_refine_size(
                        plan,
                        first_pass,
                        str(refine_mode),
                        int(target_width),
                        int(target_height),
                        float(latent_upscale_scale),
                    ),
                    int(tile_width),
                    int(tile_height),
                    int(tile_overlap),
                )
                for first_pass in segments.samples
            )
        total_steps = max(1, planned_passes * steps_per_segment)
        progress = comfy.utils.ProgressBar(total_steps)
        terminal_progress = _H3TerminalProgress("Segment Refine", len(shots))
        completed_steps = 0
        refined_samples = []
        previous_video = None
        previous_full_video = None
        previous_motion_context_tail_latent = None
        previous_full_audio = None
        previous_full_head_frames = 0
        previous_full_delivery_frames = 0
        previous_tail_frames = None
        timeline_frame = 0

        # 「锁脸」在保动作这条路上同样管用：每段首帧用「原片画面 + 抠出来的参考脸」合成，
        # 再当关键帧送进采样——动作由原片潜变量锚着，身份由这张脸锚着。
        refine_face_anchor = None
        refine_face_source = None
        if _coerce_bool(plan.get("face_anchor"), True) and plan.get("selected_video") is not None:
            try:
                _raw_frames, _raw_audio, _raw_fps = _video_parts(plan.get("selected_video"))
                refine_face_source = _resample_video_frames(
                    _normalize_video_frames(_raw_frames), float(_raw_fps or h3.FPS),
                )
                for _item in (shots[0].get("media") or []):
                    if _item.media_type == "image":
                        refine_face_anchor = _face_anchor_crop(_item.value)
                        break
            except Exception as exc:
                print("[AICG3D][换人] 锁脸初始化失败，已跳过：{}".format(exc), flush=True)
            if refine_face_anchor is not None:
                print(
                    "[AICG3D][换人] 保动作模式：锁脸已就绪（{}x{}），会贴到每段首帧当关键帧。".format(
                        int(refine_face_anchor.shape[1]), int(refine_face_anchor.shape[0]),
                    ),
                    flush=True,
                )
            elif plan.get("selected_video") is not None:
                print("[AICG3D][换人] 警告：没取到参考人脸，本次换人只能靠参考图整体重绘。", flush=True)

        for position, (shot, first_pass) in enumerate(zip(shots, segments.samples)):
            terminal_progress.update(
                position,
                f"segment {position + 1} {'tiled refine' if execution == SEGMENT_REFINE_TILED else 'refine'}",
            )
            delivery_frames = max(5, int(shot.get("delivery_frames") or first_pass.delivery_frames))
            output_frames = max(
                5,
                int(shot.get("output_frames") or first_pass.output_frames or delivery_frames),
            )
            # The native Guide workflow samples the repeated guide prefix and
            # crops it from the delivered segment after sampling.
            head_frames = context_length if position else 0
            sample_length = _segment_target_length(delivery_frames, head_frames)
            _, source_audio_latent = cls._delivered_streams(
                first_pass,
                motion_context=motion_context,
            )
            source_video = cls._refine_source_video(
                first_pass,
                head_frames,
                delivery_frames,
                motion_context=motion_context,
            )
            video_body, resolved_width, resolved_height = cls._prepare_video_body(
                bundle,
                source_video,
                plan,
                str(refine_mode),
                int(target_width),
                int(target_height),
                str(latent_upscale_model),
                float(latent_upscale_scale),
                str(latent_upscale_device),
                str(latent_upscale_precision),
                head_frames,
                output_frames,
                motion_context=motion_context,
                sampling_model=model,
            )

            prompt_text = (
                str(first_pass.prompt)
                if first_pass.prompt is not None
                else str(shot.get("prompt") or "")
            )
            items = (
                list(first_pass.media)
                if first_pass.media is not None
                else list(shot.get("media") or [])
            )
            if items:
                conditioning, _unused_latent = _reference_conditioning(
                    bundle,
                    prompt_text,
                    resolved_width,
                    resolved_height,
                    sample_length,
                    plan.get("ref_image_size"),
                    items,
                    include_audio=not digital_human,
                )
            else:
                conditioning, _unused_latent, _sources = _empty_image_conditioning(
                    bundle,
                    prompt_text,
                    resolved_width,
                    resolved_height,
                    sample_length,
                )
            latent = cls._build_base_latent(
                resolved_width,
                resolved_height,
                sample_length,
                delivery_frames,
                head_frames,
                video_body,
                source_audio_latent,
                motion_context=motion_context,
            )

            source_audio_reference = _segment_source_audio_reference(
                bundle,
                source_audio,
                max(0, timeline_frame - head_frames),
                head_frames + delivery_frames,
            ) if source_audio is not None else None
            if digital_human and source_audio_reference is None:
                raise ValueError("Context Segments digital human audio does not cover this segment")
            previous_audio_reference = None
            if previous_full_video is not None and previous_full_audio is not None:
                previous_audio_reference = _segment_context_audio_reference(
                    _segment_pack_latent(previous_full_video, previous_full_audio),
                    int(previous_full_head_frames + previous_full_delivery_frames),
                    context_length,
                )
            audio_reference = None if digital_human else (source_audio_reference or previous_audio_reference)
            # Keep RGB Guide equivalent to native MiniMaxH3AddGuide: the
            # carried condition is visual-only. Driving audio remains locked
            # in the AV latent itself and generated audio is not added as a
            # second boundary guide.
            if continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                audio_reference = None

            shot_seed = segment_seed_values[position]
            guides = []
            if previous_motion_context_tail_latent is not None and continuity_mode == CONTEXT_CONTINUITY_LATENT:
                guide_latent = previous_motion_context_tail_latent
                if _segment_has_visual_reference(items):
                    guide_latent = _segment_apply_context_noise(
                        guide_latent,
                        context_length,
                        shot_seed,
                    )
                guides, _covered = _segment_context_keyframes_from_latent(
                    guide_latent, context_length,
                )
            elif previous_tail_frames is not None and continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                guides, _covered = _segment_context_keyframes(
                    bundle,
                    previous_tail_frames,
                    resolved_width,
                    resolved_height,
                    context_length,
                )
            if refine_face_anchor is not None and refine_face_source is not None:
                _face_start = int(shot.get("source_start_frame") or 0)
                if 0 <= _face_start < int(refine_face_source.shape[0]):
                    _face_composite = _face_anchor_composite(
                        refine_face_source[_face_start], refine_face_anchor, resolved_width, resolved_height,
                    )
                    if _face_composite is not None:
                        guides = list(guides) + [{
                            "resolved_frame_index": 0,
                            "latent": bundle.video_vae.encode(_face_composite[None]),
                        }]
            conditioning = _segment_add_context_conditioning(
                conditioning,
                guides,
                h3.temporal_shape(sample_length)[0],
                audio_reference,
                _segment_motion_context_audio_index(
                    audio_reference, context_length,
                ) if continuity_mode == CONTEXT_CONTINUITY_LATENT else 0,
            )
            if previous_video is not None and continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                latent = _segment_apply_guide_handoff(
                    latent,
                    previous_video,
                    audio_reference,
                    context_length,
                )
            if previous_video is not None and continuity_mode in CONTEXT_CONTINUITY_AV_MODES:
                latent = _segment_apply_av_prefix(
                    latent,
                    previous_video,
                    audio_reference,
                    context_length,
                    continuity_mode,
                )
            if digital_human:
                latent = _lock_audio_latent(latent, source_audio_reference["audio_latent"])

            if execution == SEGMENT_REFINE_TILED:
                sampled = cls._tiled_sample(
                    model,
                    conditioning,
                    latent,
                    sampler,
                    sigmas,
                    shot_seed,
                    progress,
                    completed_steps,
                    total_steps,
                    int(tile_width),
                    int(tile_height),
                    int(tile_overlap),
                    int(tile_fade),
                )
                sampling_passes = cls._tiled_pass_count(
                    resolved_width,
                    resolved_height,
                    int(tile_width),
                    int(tile_height),
                    int(tile_overlap),
                )
            else:
                sampled = MiniMaxH3EasySegmentRender._sample_one(
                    model,
                    conditioning,
                    latent,
                    sampler,
                    sigmas,
                    shot_seed,
                    progress,
                    completed_steps,
                    total_steps,
                )
                sampling_passes = 1
            completed_steps += sampling_passes * steps_per_segment
            sampled_video, _sampled_audio = _segment_latent_streams(sampled)
            video_prefix, video_length = _segment_stream_window(
                head_frames,
                output_frames,
                1,
                motion_context=motion_context,
            )
            delivered_video = sampled_video[:, :, video_prefix:video_prefix + video_length].detach().to("cpu").contiguous()
            input_video, input_audio = _segment_latent_streams(latent)
            audio_prefix, audio_length = _segment_stream_window(
                head_frames,
                output_frames,
                2,
                motion_context=motion_context,
            )
            refined_audio = input_audio.detach().to("cpu").clone()
            if isinstance(audio_reference, Mapping) and audio_prefix > 0:
                reference_audio = audio_reference.get("audio_latent")
                if isinstance(reference_audio, torch.Tensor):
                    reference_audio = cls._fit_time_tokens(reference_audio, audio_prefix, 3)
                    refined_audio[..., :audio_prefix] = reference_audio.to(dtype=refined_audio.dtype)
            if continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                decoded_full = cls._decode_video_body(bundle, sampled_video)
                delivered_tail = decoded_full[head_frames:head_frames + output_frames].contiguous()
                keep = min(context_length, int(delivered_tail.shape[0]))
                previous_tail_frames = (
                    delivered_tail[-keep:].detach().to("cpu").contiguous()
                    if position + 1 < len(shots)
                    else None
                )
                # The next segment only needs the tail. Do not retain the full decoded
                # RGB segment in every sample; Segment Decode will stream-decode it.
                del decoded_full, delivered_tail
            else:
                previous_tail_frames = None

            motion_context_tail_latent = None
            if continuity_mode == CONTEXT_CONTINUITY_LATENT and position + 1 < len(shots):
                motion_context_tail_latent = _segment_motion_context_tail_from_latent(
                    sampled_video,
                    context_length,
                )

            refined_samples.append(
                MiniMaxH3SegmentSample(
                    video_latent=sampled_video.detach().to("cpu").contiguous(),
                    audio_latent=refined_audio,
                    head_frames=head_frames,
                    delivery_frames=delivery_frames,
                    output_frames=shot.get("output_frames") or first_pass.output_frames,
                    prompt=first_pass.prompt if first_pass.prompt is not None else prompt_text,
                    media=first_pass.media if first_pass.media is not None else tuple(items),
                    motion_context_tail_latent=motion_context_tail_latent,
                )
            )
            previous_video = delivered_video
            previous_full_video = sampled_video.detach().to("cpu").contiguous()
            previous_motion_context_tail_latent = motion_context_tail_latent
            previous_full_audio = refined_audio.detach().to("cpu").contiguous()
            previous_full_head_frames = head_frames
            previous_full_delivery_frames = delivery_frames
            timeline_frame += output_frames
            terminal_progress.update(position + 1, f"segment {position + 1} completed")
            del sampled

        refined_plan = dict(plan)
        refined_plan["refine_mode"] = str(refine_mode)
        refined_plan["refine_execution"] = execution
        if execution == SEGMENT_REFINE_TILED:
            refined_plan["tile_width"] = int(tile_width)
            refined_plan["tile_height"] = int(tile_height)
            refined_plan["tile_overlap"] = int(tile_overlap)
            refined_plan["tile_fade"] = int(tile_fade)
        refined_plan["refine_width"] = int(resolved_width) if refined_samples else int(plan["width"])
        refined_plan["refine_height"] = int(resolved_height) if refined_samples else int(plan["height"])
        refined_plan["refine_stage"] = int(plan.get("refine_stage") or 0) + 1
        terminal_progress.finish()
        return (MiniMaxH3SegmentResult(plan=refined_plan, samples=tuple(refined_samples)),)


class MiniMaxH3EasySegmentDecode:
    """Decode delivered segments through a bounded-memory streaming file."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "decode_segments"
    RETURN_TYPES = ("VIDEO",)
    RETURN_NAMES = ("preview",)
    DESCRIPTION = "Decode Context Segment frames one segment at a time and return the complete VIDEO with muxed audio."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "segments": (SEGMENT_RESULT_TYPE,),
            }
        }

    @classmethod
    def _decode_streaming(cls, segments, bundle, source_audio, progress, terminal_progress, collect_seam_report=False):
        """Decode one segment at a time and feed a persistent FFmpeg encoder."""
        if not segments.samples:
            raise ValueError("The segment result contains no delivered video frames")

        temp_root = folder_paths.get_temp_directory()
        os.makedirs(temp_root, exist_ok=True)
        stream_dir = tempfile.mkdtemp(prefix="minimax_h3_segments_", dir=temp_root)
        raw_video_path = os.path.join(stream_dir, "video.mp4")
        raw_audio_path = os.path.join(stream_dir, "audio.f32le")
        final_video_path = os.path.join(stream_dir, "final.mp4")
        video_process = None
        audio_writer = None
        audio_channels = 0
        audio_sample_rate = 0
        preview_frame = None
        shots = list(segments.plan.get("shots") or []) if isinstance(segments.plan, Mapping) else []
        delivered_total = sum(
            max(5, int((shots[index].get("output_frames") if index < len(shots) else None) or sample.delivery_frames))
            for index, sample in enumerate(segments.samples)
        )
        # 显存档位：合成本来就是逐段解码，先把主干卸出显存，峰值就只剩 VAE 那一份。
        vram_profile = segments.plan.get("vram") if isinstance(segments.plan, Mapping) else None
        if isinstance(vram_profile, MiniMaxH3VramProfile) and vram_profile.unload_before_decode:
            _release_bundle_models(bundle, "最终合成解码", vram_profile)

        exposure_mode = str(
            segments.plan.get("exposure_lock") if isinstance(segments.plan, Mapping) else ""
        )
        seam_matcher = _SequenceSeamMatcher(
            exposure_mode == SEQUENCE_EXPOSURE_LOCK_ON,
            allow_motion_bridge=True,
        )

        def start_video(frame: torch.Tensor):
            height, width = int(frame.shape[0]), int(frame.shape[1])
            args = [
                _segment_ffmpeg_path(), "-y", "-loglevel", "error",
                "-f", "rawvideo", "-pix_fmt", "rgb24",
                "-s", f"{width}x{height}", "-r", str(h3.FPS), "-i", "-",
                "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                "-pix_fmt", "yuv420p", "-movflags", "+faststart", raw_video_path,
            ]
            return subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)

        try:
            for index, sample in enumerate(segments.samples, start=1):
                terminal_progress.update(index - 1, f"segment {index} decoding")
                latent = _segment_pack_latent(sample.video_latent, sample.audio_latent)
                decoded_full = None
                delivered = None
                try:
                    decoded_full = nodes.VAEDecode().decode(bundle.video_vae, latent)[0]
                    output_frames = max(
                        5,
                        int(
                            (shots[index - 1].get("output_frames") if index - 1 < len(shots) else None)
                            or sample.output_frames
                            or sample.delivery_frames
                        ),
                    )
                    delivered = decoded_full[
                        sample.head_frames:sample.head_frames + output_frames
                    ].detach().to("cpu").contiguous()
                    delivered = seam_matcher.apply(delivered, index)
                    if preview_frame is None:
                        preview_frame = delivered[:1].detach().to("cpu").contiguous()
                    if video_process is None:
                        video_process = start_video(delivered[0])
                    for frame in delivered:
                        video_process.stdin.write(_segment_rgb_frame_bytes(frame))
                finally:
                    del decoded_full
                    del delivered

                if source_audio is None:
                    audio = nodes_audio.vae_decode_audio(bundle.audio_vae, latent)
                    trimmed = _segment_trim_audio(audio, sample.head_frames, output_frames)
                    if trimmed is not None:
                        if audio_writer is None:
                            audio_writer = _H3PCMWriter(raw_audio_path)
                        audio_writer.write(trimmed)
                        audio_channels = audio_writer._channels
                        audio_sample_rate = audio_writer.sample_rate
                    del audio
                del latent
                gc.collect()
                progress.update_absolute(index, max(1, len(segments.samples)))
                terminal_progress.update(index, f"segment {index} completed")

            if video_process is None or preview_frame is None:
                raise ValueError("The segment result produced no decodable video frames")
            video_process.stdin.close()
            stderr = video_process.stderr.read()
            return_code = video_process.wait()
            if return_code != 0:
                detail = stderr.decode("utf-8", "replace").strip()
                raise RuntimeError(f"Streaming Context Segment video encode failed: {detail}")
            video_process = None

            if source_audio is not None:
                trimmed_source = _segment_trim_audio(source_audio, 0, delivered_total)
                if trimmed_source is not None:
                    audio_writer = _H3PCMWriter(raw_audio_path)
                    audio_writer.write(trimmed_source)
                    audio_channels = audio_writer._channels
                    audio_sample_rate = audio_writer.sample_rate
            if audio_writer is not None:
                audio_writer.close()
                audio_writer = None

            output_path = raw_video_path
            if os.path.isfile(raw_audio_path) and os.path.getsize(raw_audio_path) > 0:
                if not audio_channels or not audio_sample_rate:
                    raise RuntimeError("Unable to determine streamed audio format")
                mux_args = [
                    _segment_ffmpeg_path(), "-y", "-loglevel", "error",
                    "-i", raw_video_path,
                    "-f", "f32le", "-ar", str(audio_sample_rate), "-ac", str(audio_channels),
                    "-i", raw_audio_path,
                    "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy",
                    "-c:a", "aac", "-t", f"{delivered_total / float(h3.FPS):.6f}",
                    "-movflags", "+faststart", final_video_path,
                ]
                mux = subprocess.run(mux_args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                if mux.returncode != 0:
                    detail = mux.stderr.decode("utf-8", "replace").strip()
                    raise RuntimeError(f"Streaming Context Segment audio mux failed: {detail}")
                output_path = final_video_path

            handoff_mode = (
                "尾帧画面（RGB）"
                if str(segments.plan.get("continuity_mode") or "") == CONTEXT_CONTINUITY_GUIDE
                else "尾帧续写（latent）"
            )
            seam_report = seam_matcher.format_report(
                segment_count=len(segments.samples),
                total_frames=delivered_total,
                fps=h3.FPS,
                context_frames=int(segments.plan.get("context_length") or 0),
                handoff_mode=handoff_mode,
            )
            if collect_seam_report:
                print(seam_report)
            stream_video = InputImpl.VideoFromFile(output_path)
            setattr(stream_video, "_h3_stream_temp_dir", stream_dir)
            weakref.finalize(stream_video, _segment_cleanup_temp_dir, stream_dir)
            if collect_seam_report:
                return (stream_video, seam_report)
            return (stream_video,)
        except Exception:
            if video_process is not None:
                try:
                    video_process.kill()
                    video_process.wait()
                except Exception:
                    pass
            if audio_writer is not None:
                audio_writer.close()
            _segment_cleanup_temp_dir(stream_dir)
            raise

    @classmethod
    def decode_segments(cls, segments):
        if not isinstance(segments, MiniMaxH3SegmentResult):
            raise ValueError("Connect the segments output from MiniMax H3 Aicg Segment Sample")
        plan = segments.plan
        bundle = plan.get("bundle") if isinstance(plan, Mapping) else None
        if not isinstance(bundle, MiniMaxH3Bundle):
            raise ValueError("The segment result has no MiniMax H3 bundle")
        source_audio = plan.get("source_audio")
        progress = comfy.utils.ProgressBar(max(1, len(segments.samples)))
        terminal_progress = _H3TerminalProgress("Segment Decode", len(segments.samples))
        result = cls._decode_streaming(segments, bundle, source_audio, progress, terminal_progress)
        terminal_progress.finish()
        # 「已选视频上下文」上的「运行后清理」在这里落地：解码是这条链的最后一步重活，
        # 等它跑完再卸模型，才是真正的「跑完再卸」，不会拖慢中间的分段采样。
        cleanup_policy = plan.get("cleanup_after_run") if isinstance(plan, Mapping) else None
        if cleanup_policy:
            _release_render_resources(cleanup_policy)
        return result


class MiniMaxH3EasySelectedVideoRefine:
    """Upscale and refine one already-rendered, single-shot H3 video.

    This is intentionally separate from Context Segments.  The selected MP4 is
    decoded and re-encoded as the visual starting latent, while the connected
    ``MiniMax H3 Aicg`` context supplies the original prompt and any reference
    media.  The latent upscaler only changes the spatial grid; H3 performs the
    final low-noise second pass.
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "refine_video"
    RETURN_TYPES = ("VIDEO",)
    RETURN_NAMES = ("video",)
    DESCRIPTION = (
        "Take a selected single-shot H3 MP4, re-encode and latent-upscale its video, "
        "then run a low-noise H3 second pass using the connected prompt/reference context. "
        "This node is independent of Context Segments."
    )

    @classmethod
    def _upscale_model_choices(cls) -> list[str]:
        try:
            choices = list(scan_latent_upscaler_models())
            return choices or ["(no latent upscaler models)"]
        except Exception:
            return ["(no latent upscaler models)"]

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
                "sampler": ("SAMPLER",),
                "sigmas": ("SIGMAS",),
                "seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": 0,
                        "max": 4294967295,
                        "control_after_generate": True,
                    },
                ),
                "refine_execution": (list(SEGMENT_REFINE_EXECUTION_MODES), {"default": SEGMENT_REFINE_WHOLE}),
                "latent_upscale_model": (cls._upscale_model_choices(),),
                "latent_upscale_scale": ("FLOAT", {"default": 1.3, "min": 1.0, "max": 4.0, "step": 0.1}),
                "latent_upscale_device": (["cuda", "cpu"], {"default": "cuda"}),
                "latent_upscale_precision": (["fp32", "fp16", "bf16"], {"default": "fp16"}),
                "tile_width": ("INT", {"default": 512, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "tile_height": ("INT", {"default": 512, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "tile_overlap": ("INT", {"default": 128, "min": 32, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "tile_fade": ("INT", {"default": 32, "min": 0, "max": nodes.MAX_RESOLUTION, "step": 32}),
                "preserve_audio": ("BOOLEAN", {"default": True}),
            },
            "optional": {"model": ("MODEL",)},
        }

    @staticmethod
    def _normalize_frames(frames: torch.Tensor) -> torch.Tensor:
        if not isinstance(frames, torch.Tensor) or frames.ndim != 4:
            raise ValueError("Selected video must provide frames with shape [frames, height, width, channels]")
        if frames.shape[0] < 1 or frames.shape[1] < 1 or frames.shape[2] < 1 or frames.shape[-1] < 3:
            raise ValueError("Selected video contains no usable RGB frames")
        frames = frames[..., :3].detach().to(device="cpu", dtype=torch.float32).contiguous()
        # Native ComfyUI VIDEO components are normally float RGB in [0, 1].
        # Accept uint8-like tensors too, so a third-party loader can be used.
        try:
            if float(frames.max()) > 1.5:
                frames = frames / 255.0
        except Exception:
            pass
        return frames.clamp(0.0, 1.0)

    @staticmethod
    def _fit_frame_grid(frames: torch.Tensor, frame_count: int) -> torch.Tensor:
        frame_count = max(5, int(frame_count))
        current = int(frames.shape[0])
        if current >= frame_count:
            return frames[:frame_count].contiguous()
        if current <= 0:
            raise ValueError("Selected video contains no frames")
        padding = frames[-1:].repeat(frame_count - current, 1, 1, 1)
        return torch.cat((frames, padding), dim=0).contiguous()

    @classmethod
    def refine_video(
        cls,
        h3_context,
        model=None,
        sampler=None,
        sigmas=None,
        seed=0,
        refine_execution=None,
        latent_upscale_model=None,
        latent_upscale_scale=1.3,
        latent_upscale_device="cuda",
        latent_upscale_precision="fp16",
        tile_width=512,
        tile_height=512,
        tile_overlap=128,
        tile_fade=32,
        preserve_audio=True,
    ):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Aicg node")
        model = _resolve_h3_model(h3_context, model)
        selected_video = getattr(h3_context, "selected_video", None)
        if h3_context.conditioning is None:
            raise ValueError("The connected H3 Context has no conditioning")
        if getattr(h3_context, "segment_plan", None) is not None:
            raise ValueError(
                "Selected Video Refine is for one completed video; use Segment Refine for Context Segments"
            )
        if not hasattr(selected_video, "get_components"):
            raise ValueError("Connect a completed video from Load Video or another VIDEO node")
        if not latent_upscale_model or str(latent_upscale_model).startswith("("):
            raise ValueError("Select an H3 latent upscaler model for selected-video refinement")

        frames, source_audio, source_fps = _video_parts(selected_video)
        frames = cls._normalize_frames(frames)
        frames = _resample_video_frames(frames, float(source_fps or h3.FPS))
        frame_count = h3.align_frame_count(max(5, int(frames.shape[0])))
        frames = cls._fit_frame_grid(frames, frame_count)

        source_height, source_width = int(frames.shape[1]), int(frames.shape[2])
        width = _align_canvas_dimension(source_width)
        height = _align_canvas_dimension(source_height)
        if width != source_width or height != source_height:
            frames = h3._resize(frames, width, height, "disabled")

        video_latent = h3_context.video_vae.encode(frames)
        if not isinstance(video_latent, torch.Tensor) or video_latent.ndim != 5 or video_latent.shape[1] != 24:
            raise ValueError("The connected video VAE did not produce a valid 24-channel H3 video latent")
        video_latent = video_latent.detach().to(device="cpu").contiguous()
        del frames

        # The learned upscaler and H3 denoiser are normally the two largest
        # models in this path.  Release the denoiser before loading the
        # upscaler; ComfyUI will load it again for the sampling call.
        if str(latent_upscale_device).lower() in {"cuda", "rocm"}:
            try:
                comfy.model_management.unload_model_and_clones(
                    model,
                    unload_additional_models=False,
                )
                comfy.model_management.soft_empty_cache()
            except Exception:
                pass

        try:
            result = MiniMaxH3EasyLatentUpscaler3D.execute(
                {"samples": video_latent},
                str(latent_upscale_model),
                {"mode": "scale by multiplier", "scale": float(latent_upscale_scale)},
                32,
                True,
                str(latent_upscale_device),
                str(latent_upscale_precision),
            )[0]
        except Exception:
            result = None
        upscaled_video = result.get("samples") if isinstance(result, Mapping) else None
        if not isinstance(upscaled_video, torch.Tensor) or upscaled_video.ndim != 5 or upscaled_video.shape[1] != 24:
            raise RuntimeError("H3 latent upscaler returned an invalid video latent")
        if int(upscaled_video.shape[2]) != int(video_latent.shape[2]):
            raise RuntimeError("H3 latent upscaler changed the temporal latent length")
        upscaled_video = upscaled_video.detach().to(device="cpu").contiguous()
        target_width = int(upscaled_video.shape[-1]) * 16
        target_height = int(upscaled_video.shape[-2]) * 16

        empty_latent, _ = h3._empty_av_latent(target_width, target_height, frame_count)
        _empty_video, empty_audio = _segment_latent_streams(empty_latent)
        encoded_audio = None
        source_audio_payload = source_audio if isinstance(source_audio, Mapping) else None
        if source_audio_payload is not None and isinstance(source_audio_payload.get("waveform"), torch.Tensor):
            encoded_audio, _audio_steps = _encode_reference_audio(
                h3_context.audio_vae,
                source_audio_payload,
            )
            encoded_audio = _fit_audio_latent(encoded_audio, empty_audio)
        audio_latent = encoded_audio if encoded_audio is not None else empty_audio
        latent = _segment_pack_latent(upscaled_video, audio_latent)
        if bool(preserve_audio) and encoded_audio is not None:
            # Keep the soundtrack from the selected MP4 bit-for-bit in the
            # output timeline while also using its encoding as H3 guidance.
            latent = _lock_audio_latent(latent, encoded_audio)

        conditioning = MiniMaxH3EasySecondPassConditioning.rebuild(
            h3_context,
            {"samples": upscaled_video},
        )[0]
        conditioning = node_helpers.conditioning_set_values(
            conditioning,
            {"minimax_frame_count": frame_count},
        )

        execution = str(refine_execution or SEGMENT_REFINE_WHOLE)
        if execution not in SEGMENT_REFINE_EXECUTION_MODES:
            raise ValueError(f"Unsupported selected-video refine execution mode: {execution}")
        steps = max(1, int(sigmas.shape[-1]) - 1)
        seed_value = int(seed) % 4294967296
        if execution == SEGMENT_REFINE_TILED:
            passes = MiniMaxH3EasySegmentRefine._tiled_pass_count(
                target_width,
                target_height,
                int(tile_width),
                int(tile_height),
                int(tile_overlap),
            )
            total_steps = max(1, passes * steps)
            progress = comfy.utils.ProgressBar(total_steps)
            sampled = MiniMaxH3EasySegmentRefine._tiled_sample(
                model,
                conditioning,
                latent,
                sampler,
                sigmas,
                seed_value,
                progress,
                0,
                total_steps,
                int(tile_width),
                int(tile_height),
                int(tile_overlap),
                int(tile_fade),
            )
        else:
            progress = comfy.utils.ProgressBar(steps)
            sampled = MiniMaxH3EasySegmentRender._sample_one(
                model,
                conditioning,
                latent,
                sampler,
                sigmas,
                seed_value,
                progress,
                0,
                steps,
            )
        decoded = nodes.VAEDecode().decode(h3_context.video_vae, sampled)[0]
        if not isinstance(decoded, torch.Tensor) or decoded.ndim != 4 or decoded.shape[-1] < 3:
            raise RuntimeError("H3 second pass did not produce decodable RGB video frames")
        decoded = cls._fit_frame_grid(decoded[..., :3].detach().to(device="cpu").contiguous(), frame_count)

        if bool(preserve_audio) and source_audio_payload is not None:
            output_audio = _segment_trim_audio(source_audio_payload, 0, frame_count)
        else:
            output_audio = nodes_audio.vae_decode_audio(h3_context.audio_vae, sampled)
            output_audio = _segment_trim_audio(output_audio, 0, frame_count) or output_audio

        output_video = InputImpl.VideoFromComponents(
            Types.VideoComponents(
                images=decoded,
                audio=output_audio,
                frame_rate=Fraction(h3.FPS),
            )
        )
        return (output_video,)


class MiniMaxH3EasyAspectRatio:
    """Expose the Aicg node's resolved aspect ratio for downstream resolution controls."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "extract"
    RETURN_TYPES = ("*",)
    RETURN_NAMES = ("aspect_ratio",)
    DESCRIPTION = "Keep downstream resolution selectors aligned with MiniMax H3 Aicg without copying width or height."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
            },
        }

    @staticmethod
    def extract(h3_context):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Aicg node")
        try:
            return (ASPECT_SELECTOR_LABELS[h3_context.aspect_ratio],)
        except KeyError as exc:
            raise ValueError(f"Unsupported MiniMax H3 aspect ratio: {h3_context.aspect_ratio}") from exc


class MiniMaxH3EasySecondPassConditioning:
    """Rebuild resolution-bound keyframes for a second-pass video latent."""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "rebuild"
    RETURN_TYPES = ("CONDITIONING",)
    RETURN_NAMES = ("second_pass_positive",)
    DESCRIPTION = "Re-encode I2V/FL2V keyframes at the second-pass resolution while preserving text and reference-media conditioning."

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_context": ("MINIMAX_H3_CONTEXT",),
                "second_pass_video_latent": ("LATENT",),
            },
        }

    @staticmethod
    def _target_dimensions(second_pass_video_latent):
        if not isinstance(second_pass_video_latent, Mapping):
            raise ValueError("Connect the video-only LATENT produced by the second-pass VAE Encode node")
        samples = second_pass_video_latent.get("samples")
        if not isinstance(samples, torch.Tensor) or samples.ndim != 5:
            raise ValueError("Second-pass input must be a video-only LATENT tensor with shape [B, C, T, H, W]")
        if samples.shape[1] != 24:
            raise ValueError("Connect the 24-channel video LATENT before Concat AV Latent, not the combined AV latent")
        return int(samples.shape[-1]) * 16, int(samples.shape[-2]) * 16, samples.shape[-2:]

    @classmethod
    def rebuild(cls, h3_context, second_pass_video_latent):
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Aicg node")

        return cls.rebuild_from_conditioning(
            h3_context.conditioning,
            h3_context,
            second_pass_video_latent,
        )

    @classmethod
    def rebuild_from_conditioning(cls, conditioning, h3_context, second_pass_video_latent):
        """Rebuild a specific conditioning, including optional AddGuide edits."""
        if not isinstance(h3_context, MiniMaxH3Context):
            raise ValueError("Connect the H3 Context output from a MiniMax H3 Aicg node")
        conditioning = node_helpers.conditioning_set_values(conditioning, {})
        if not h3_context.keyframe_sources:
            return (conditioning,)

        target_width, target_height, target_latent_shape = cls._target_dimensions(second_pass_video_latent)
        keyframes = []
        for source in h3_context.keyframe_sources:
            if not isinstance(source.image, torch.Tensor) or source.image.ndim != 4:
                raise ValueError("The original MiniMax H3 keyframe source is unavailable; run the MiniMax H3 Aicg node again")
            resized = h3._resize(source.image[:1], target_width, target_height, "center")
            latent = h3_context.video_vae.encode(resized)
            if not isinstance(latent, torch.Tensor) or latent.ndim != 5 or latent.shape[-2:] != target_latent_shape:
                raise ValueError(
                    "The rebuilt MiniMax H3 keyframe does not match the second-pass video latent resolution"
                )
            keyframes.append({
                "resolved_frame_index": source.resolved_frame_index,
                "latent": latent,
            })

        conditioning = node_helpers.conditioning_set_values(conditioning, {"minimax_keyframes": keyframes})
        return (conditioning,)


try:
    _register_prompt_optimizer_route_when_ready()
except Exception:
    pass


# ===========================================================================
# AICG3D 无限段落顺序生成
#
#   全局设置（分辨率 / 宽高比 / 帧率 / 显存 / 衔接帧数 + 采样参数）
#       -> 视频段落（每段一个节点，用一条线往下接，可无限增减）
#       -> 最终合成视频（顺序拼成一条完整视频并保存）
#
# 段落衔接复用本插件已验证的两套上下文机制：
#   尾帧续写（latent）：把上一段尾部的 latent 当作下一段的时间上下文，无损、最快（默认）；
#   尾帧画面（RGB）  ：把上一段尾部的画面重新编码成 Guide，像素级对齐。
# 衔接帧数可填 1~56，H3 原生时间栅格使用 5 / 22 / 39 / 56 四档。
# ===========================================================================

SEQUENCE_CONFIG_TYPE = "MINIMAX_H3_SEQUENCE_CONFIG"
SEQUENCE_SEGMENT_TYPE = "MINIMAX_H3_SEQUENCE_SEGMENT"
#: 「AICG3D 分段提示词解析」的「全部分段」输出类型，与 aicg3d/prompt_split.py 保持一致。
PROMPT_SEGMENTS_TYPE = "AICG3D_PROMPT_SEGMENTS"

SEQUENCE_HANDOFF_LATENT = "尾帧续写（latent）"
SEQUENCE_HANDOFF_RGB = "尾帧画面（RGB）"
SEQUENCE_HANDOFF_CHOICES = (SEQUENCE_HANDOFF_LATENT, SEQUENCE_HANDOFF_RGB)

# 音频模式：生成音频 = 每段自己出声音；数字人（锁定音频）= 素材库里那条音频当驱动音轨，
# 按整条时间轴切片后锁进每段的 AV latent，最终成片也用这条音轨（与主节点、
# 上下文分段的「音频模式」同一套行为，只是这里按段落逐段推进）。
SEQUENCE_AUDIO_GENERATED = "生成音频"
SEQUENCE_AUDIO_DIGITAL_HUMAN = "数字人（锁定音频）"
SEQUENCE_AUDIO_CHOICES = (SEQUENCE_AUDIO_GENERATED, SEQUENCE_AUDIO_DIGITAL_HUMAN)

SEQUENCE_HANDOFF_MIN_FRAMES = 1
# Native MiniMax H3 context grid: 5 / 22 / 39 / 56 frames.
SEQUENCE_HANDOFF_MAX_FRAMES = 56
SEQUENCE_HANDOFF_DEFAULT_FRAMES = 5

SEQUENCE_EXPOSURE_LOCK_OFF = "关闭"
SEQUENCE_EXPOSURE_LOCK_ON = "跨段曝光锁定"
SEQUENCE_EXPOSURE_LOCK_CHOICES = (SEQUENCE_EXPOSURE_LOCK_OFF, SEQUENCE_EXPOSURE_LOCK_ON)
SEQUENCE_EXPOSURE_LOCK_WINDOW = 9
SEQUENCE_EXPOSURE_LOCK_GAIN_WINDOW = 3
SEQUENCE_EXPOSURE_LOCK_MIN_GAIN = 0.75
SEQUENCE_EXPOSURE_LOCK_MAX_GAIN = 1.30
SEQUENCE_EXPOSURE_BOUNDARY_FRAMES = 10
SEQUENCE_EXPOSURE_BOUNDARY_MIN_GAIN = 0.70
SEQUENCE_EXPOSURE_BOUNDARY_MAX_GAIN = 1.25

#: Director-style seam repair used by the sequence combiner.  It only touches
#: the opening frames of a newly decoded segment instead of grading the whole
#: segment, which preserves intentional in-shot lighting changes.
SEQUENCE_SEAM_GRADE_FRAMES = 12
SEQUENCE_SEAM_GRADE_WEIGHT = 0.70
SEQUENCE_SEAM_GRADE_BLUR = 64
SEQUENCE_SEAM_ADD_LUMA_FRAMES = 12
SEQUENCE_SEAM_ADD_LUMA_MAX = 0.10
SEQUENCE_SEGMENT_LUMA_MAX = 0.04
SEQUENCE_SEGMENT_LUMA_EPSILON = 0.002
SEQUENCE_SEAM_LUMA_EPSILON = 0.002
SEQUENCE_SEAM_TAIL_FRAMES = 1
SEQUENCE_SEAM_TAIL_LOOKBACK_FRAMES = 8
SEQUENCE_SEAM_TAIL_LUMA_EPSILON = 0.004
SEQUENCE_SEAM_TAIL_LUMA_MAX = 0.06

#: Only soften a one-frame seam jump when the two views are still the same
#: shot. Hard cuts are intentionally left alone, because blending across them
#: looks like a dissolve instead of a cut.
SEQUENCE_SEAM_BRIDGE_RATIO = 1.75
SEQUENCE_SEAM_BRIDGE_MIN_STEP = 0.025
SEQUENCE_SEAM_BRIDGE_MAX_STEP = 0.090
SEQUENCE_SEAM_BRIDGE_CUT_DIFF = 0.045
SEQUENCE_SEAM_BRIDGE_CUT_STRUCTURE_DIFF = 0.022
SEQUENCE_SEAM_BRIDGE_CUT_MIN_LOWFREQ = 0.012
SEQUENCE_SEAM_BRIDGE_MIN_WEIGHT = 0.10
SEQUENCE_SEAM_BRIDGE_MAX_WEIGHT = 0.45

SEQUENCE_DEFAULT_FILENAME_PREFIX = "video/MiniMax_H3_Sequence"
SEQUENCE_SEGMENT_DEFAULT_DIRECTORY = "AICG3D_H3_segments"
SEQUENCE_SEGMENT_CLEANUP_PROMPT = "合成后提示删除"
SEQUENCE_SEGMENT_CLEANUP_AUTO = "合成后自动删除"
SEQUENCE_SEGMENT_CLEANUP_KEEP = "保留分段视频"
SEQUENCE_SEGMENT_CLEANUP_CHOICES = (
    SEQUENCE_SEGMENT_CLEANUP_PROMPT,
    SEQUENCE_SEGMENT_CLEANUP_AUTO,
    SEQUENCE_SEGMENT_CLEANUP_KEEP,
)
_SEQUENCE_SEGMENT_FILE_PREFIX = "AICG3D_segment_"
_SEQUENCE_SEGMENT_FILE_SUFFIX = ".mp4"
# AICG3D_segment_0001_20261124_120401_198b91f473.mp4
_SEQUENCE_SEGMENT_FILE_RE = re.compile(
    rf"^{re.escape(_SEQUENCE_SEGMENT_FILE_PREFIX)}(\d{{4}})"
    rf"_\d{{8}}_\d{{6}}_[0-9a-f]{{10}}{re.escape(_SEQUENCE_SEGMENT_FILE_SUFFIX)}$"
)


def _sequence_segment_output_directory(raw_directory: Any = "") -> str:
    """Resolve a user path without restricting it to ComfyUI's output tree."""
    raw = str(raw_directory or "").strip()
    output_root = os.path.abspath(folder_paths.get_output_directory())
    if not raw:
        resolved = os.path.join(output_root, SEQUENCE_SEGMENT_DEFAULT_DIRECTORY)
    else:
        resolved = os.path.expandvars(os.path.expanduser(raw))
        if not os.path.isabs(resolved):
            resolved = os.path.join(output_root, resolved)
    return os.path.realpath(os.path.abspath(resolved))


def _ensure_sequence_segment_output_directory(raw_directory: Any = "") -> str:
    directory = _sequence_segment_output_directory(raw_directory)
    try:
        os.makedirs(directory, exist_ok=True)
    except OSError as exc:
        raise ValueError(f"无法创建分段视频保存目录「{directory}」：{exc}") from exc
    if not os.path.isdir(directory):
        raise ValueError(f"分段视频保存路径不是文件夹：{directory}")
    return directory


_SEQUENCE_SEGMENT_FILES_LOCK = threading.RLock()
_SEQUENCE_SEGMENT_FILES: dict[tuple[str, str], OrderedDict[int, str]] = {}
_SEQUENCE_CLEANUP_TOKENS: OrderedDict[str, list[str]] = OrderedDict()
_SEQUENCE_CLEANUP_TOKEN_LIMIT = 32


def _sequence_track_segment_file(
    scope: str,
    chain_key: str,
    index: int,
    path: str,
) -> str | None:
    """Remember this run's exact file and remove an older redraw of the same slot."""
    key = (str(scope or "workflow:unknown"), str(chain_key or "chain:unknown"))
    normalized = os.path.realpath(os.path.abspath(str(path)))
    replaced = None
    with _SEQUENCE_SEGMENT_FILES_LOCK:
        files = _SEQUENCE_SEGMENT_FILES.setdefault(key, OrderedDict())
        replaced = files.get(int(index))
        files[int(index)] = normalized
    if replaced and os.path.abspath(replaced) != os.path.abspath(normalized):
        _sequence_delete_files([replaced])
    return replaced


def _sequence_tracked_segment_files(
    scope: str,
    chain_key: str,
    limit: int = 0,
    segment_indices: list[int] | tuple[int, ...] | None = None,
) -> list[str]:
    key = (str(scope or "workflow:unknown"), str(chain_key or "chain:unknown"))
    with _SEQUENCE_SEGMENT_FILES_LOCK:
        files = list(_SEQUENCE_SEGMENT_FILES.get(key, {}).items())
    requested = {
        int(index)
        for index in (segment_indices or ())
        if str(index).strip()
    }
    return [
        path for index, path in sorted(files, key=lambda item: item[0])
        if (
            int(index) in requested
            if requested
            else int(limit or 0) <= 0 or int(index) <= int(limit)
        )
    ]


def _sequence_scan_disk_segments(
    directory: Any,
    requested_indices: list[int] | tuple[int, ...] | None = None,
) -> dict[int, str]:
    """扫描分段目录，按段落序号取最新落盘的分段 MP4（重启/崩溃后从磁盘恢复合成）。"""
    root = str(directory or "").strip()
    if not root or not os.path.isdir(root):
        return {}
    wanted = {int(index) for index in (requested_indices or ()) if int(index) > 0}
    found: dict[int, str] = {}
    newest_mtime: dict[int, float] = {}
    try:
        entries = list(os.scandir(root))
    except OSError:
        return {}
    for entry in entries:
        try:
            if not entry.is_file(follow_symlinks=False):
                continue
            match = _SEQUENCE_SEGMENT_FILE_RE.match(entry.name)
            if not match:
                continue
            index = int(match.group(1))
            if wanted and index not in wanted:
                continue
            mtime = entry.stat().st_mtime
            if index not in newest_mtime or mtime > newest_mtime[index]:
                newest_mtime[index] = mtime
                found[index] = os.path.realpath(os.path.abspath(entry.path))
        except OSError:
            continue
    return dict(sorted(found.items()))


def _sequence_delete_files(paths: list[str]) -> tuple[int, int]:
    """Delete only exact segment files previously recorded by this plugin."""
    deleted = 0
    failed = 0
    for path in paths:
        if not path:
            continue
        try:
            original = os.path.abspath(str(path))
            normalized = os.path.realpath(os.path.abspath(str(path)))
        except (OSError, ValueError):
            continue
        filename = os.path.basename(normalized)
        if (
            os.path.islink(original)
            or not filename.startswith(_SEQUENCE_SEGMENT_FILE_PREFIX)
            or not filename.lower().endswith(_SEQUENCE_SEGMENT_FILE_SUFFIX)
            or not os.path.isfile(normalized)
        ):
            continue
        try:
            os.remove(normalized)
            deleted += 1
        except OSError as exc:
            failed += 1
            print(f"[MiniMax H3 Aicg] 分段视频删除失败（{normalized}）：{exc}")
    return deleted, failed


def _sequence_register_cleanup_token(paths: list[str]) -> str:
    token = base64.urlsafe_b64encode(os.urandom(24)).decode("ascii").rstrip("=")
    normalized = []
    for path in paths:
        if not path:
            continue
        candidate = os.path.realpath(os.path.abspath(str(path)))
        filename = os.path.basename(candidate)
        if (
            filename.startswith(_SEQUENCE_SEGMENT_FILE_PREFIX)
            and filename.lower().endswith(_SEQUENCE_SEGMENT_FILE_SUFFIX)
        ):
            normalized.append(candidate)
    with _SEQUENCE_SEGMENT_FILES_LOCK:
        _SEQUENCE_CLEANUP_TOKENS[token] = normalized
        _SEQUENCE_CLEANUP_TOKENS.move_to_end(token)
        while len(_SEQUENCE_CLEANUP_TOKENS) > _SEQUENCE_CLEANUP_TOKEN_LIMIT:
            _SEQUENCE_CLEANUP_TOKENS.popitem(last=False)
    return token


def _sequence_take_cleanup_token(token: str) -> list[str] | None:
    if not token:
        return None
    with _SEQUENCE_SEGMENT_FILES_LOCK:
        return _SEQUENCE_CLEANUP_TOKENS.pop(str(token), None)


def _sequence_finalize_segment_files(
    scope: str,
    chain_key: str,
    policy: str,
    segment_count: int = 0,
    segment_indices: list[int] | tuple[int, ...] | None = None,
) -> dict[str, Any]:
    """Apply the selected cleanup policy after a successful final composition."""
    files = _sequence_tracked_segment_files(
        scope,
        chain_key,
        segment_count,
        segment_indices,
    )
    directories = sorted({os.path.dirname(path) for path in files})
    cleanup_policy = str(policy or SEQUENCE_SEGMENT_CLEANUP_PROMPT)
    if cleanup_policy == SEQUENCE_SEGMENT_CLEANUP_AUTO:
        deleted, failed = _sequence_delete_files(files)
        print(
            f"[MiniMax H3 Aicg] 分段视频自动清理：已删除 {deleted} 个"
            f"{'，失败 ' + str(failed) + ' 个' if failed else ''}。"
        )
        return {
            "policy": cleanup_policy,
            "count": len(files),
            "deleted": deleted,
            "failed": failed,
            "directories": directories,
        }
    if cleanup_policy == SEQUENCE_SEGMENT_CLEANUP_PROMPT and files:
        token = _sequence_register_cleanup_token(files)
        return {
            "policy": cleanup_policy,
            "count": len(files),
            "directories": directories,
            "token": token,
        }
    return {
        "policy": cleanup_policy,
        "count": len(files),
        "directories": directories,
    }


def _sequence_handoff_context_frames(frames: Any) -> int:
    """把「衔接帧数」吸附到 H3 原生上下文时间栅格（5 / 22 / 39 / 56 四档）。"""
    try:
        value = int(frames)
    except (TypeError, ValueError):
        value = SEQUENCE_HANDOFF_DEFAULT_FRAMES
    value = max(SEQUENCE_HANDOFF_MIN_FRAMES, min(SEQUENCE_HANDOFF_MAX_FRAMES, value))
    for grid in SEGMENT_CONTEXT_GUIDE_FRAME_GRID:
        if value <= int(grid):
            return int(grid)
    return int(SEGMENT_CONTEXT_GUIDE_FRAME_GRID[-1])


def _sequence_smooth_signal(values: list[float], window: int) -> list[float]:
    """Small, dependency-free moving average used by the exposure stabilizer."""
    if not values:
        return []
    width = max(1, int(window))
    if width % 2 == 0:
        width += 1
    if width <= 1 or len(values) == 1:
        return [float(item) for item in values]
    radius = width // 2
    result: list[float] = []
    for index in range(len(values)):
        weighted = 0.0
        for offset in range(-radius, radius + 1):
            source = min(max(index + offset, 0), len(values) - 1)
            weighted += float(values[source])
        result.append(weighted / float(width))
    return result


def _sequence_frame_luma(frame: torch.Tensor) -> float:
    coeffs = frame.new_tensor([0.299, 0.587, 0.114])
    return float((frame.float() * coeffs).sum(dim=-1).mean().item())


def _sequence_robust_luma(frames: torch.Tensor) -> float:
    """Median per-frame luma; ignores short spikes and local action."""
    if not isinstance(frames, torch.Tensor) or frames.ndim != 4 or frames.numel() == 0:
        return 0.0
    step = max(1, int(frames.shape[0]) // 24)
    sample = frames[::step].detach().float()
    coeffs = sample.new_tensor([0.299, 0.587, 0.114])
    per_frame = (sample * coeffs).sum(dim=-1).mean(dim=(1, 2))
    return float(per_frame.median().item())


def _sequence_match_segment_luma(
    frames: torch.Tensor, target_luma: float | None
) -> tuple[torch.Tensor, float]:
    """Apply a bounded additive DC offset to the whole segment."""
    if target_luma is None or not isinstance(frames, torch.Tensor) or frames.numel() == 0:
        return frames, 0.0
    current = _sequence_robust_luma(frames)
    offset = max(
        -float(SEQUENCE_SEGMENT_LUMA_MAX),
        min(float(SEQUENCE_SEGMENT_LUMA_MAX), float(target_luma) - current),
    )
    if abs(offset) < SEQUENCE_SEGMENT_LUMA_EPSILON:
        return frames, 0.0
    frames.add_(offset).clamp_(0.0, 1.0)
    return frames, float(offset)


def _sequence_fit_frame(frame: torch.Tensor, width: int, height: int) -> torch.Tensor:
    """Resize one HWC guide frame without depending on the main H3 helpers."""
    if frame.dim() == 4:
        frame = frame[0]
    if tuple(frame.shape[:2]) == (int(height), int(width)):
        return frame
    resized = torch.nn.functional.interpolate(
        frame.permute(2, 0, 1).unsqueeze(0).float(),
        size=(int(height), int(width)),
        mode="bilinear",
        align_corners=False,
    )[0]
    return resized.permute(1, 2, 0).to(dtype=frame.dtype)


def _sequence_reference_tail_frame(previous_tail: torch.Tensor) -> torch.Tensor:
    """Pick the tail frame closest to the stable tail luminance.

    H3 can leave one short exposure pulse on the final frame. Using that
    frame directly as the next segment's guide transfers the pulse to the
    join, so use the median tail level and its nearest real frame instead.
    """
    if not isinstance(previous_tail, torch.Tensor) or previous_tail.numel() == 0:
        return previous_tail
    count = min(3, int(previous_tail.shape[0]))
    if count <= 1:
        return previous_tail[-1]
    candidates = previous_tail[-count:]
    values = [_sequence_frame_luma(frame) for frame in candidates]
    ordered = sorted(values)
    reference = float(ordered[len(ordered) // 2])
    return candidates[min(range(count), key=lambda item: abs(values[item] - reference))]


def _sequence_stabilize_tail_exposure(frames: torch.Tensor) -> tuple[torch.Tensor, float]:
    """Remove an exposure pulse from a segment's final visible frame.

    This is temporal-only: it never resamples or blends adjacent images. A
    stable run before the final frame is used as the exposure reference, so
    the next segment cannot inherit an anomalous last frame.
    """
    count = int(frames.shape[0]) if isinstance(frames, torch.Tensor) else 0
    tail_count = min(int(SEQUENCE_SEAM_TAIL_FRAMES), max(0, count // 5))
    lookback = min(
        int(SEQUENCE_SEAM_TAIL_LOOKBACK_FRAMES),
        max(0, count - tail_count),
    )
    if tail_count <= 0 or lookback < 4 or frames.ndim != 4:
        return frames, 0.0
    history_start = count - tail_count - lookback
    history = [
        _sequence_frame_luma(frames[index])
        for index in range(history_start, count - tail_count)
    ]
    ordered = sorted(history)
    baseline = float(ordered[len(ordered) // 2])
    # A real fade or moving light begins in this history window. Leave it
    # alone; only abrupt pulses after an otherwise stable run are repaired.
    if max(history) - min(history) > max(0.025, SEQUENCE_SEAM_TAIL_LUMA_EPSILON * 3.0):
        return frames, 0.0
    corrected = 0.0
    for offset in range(tail_count):
        frame_index = count - tail_count + offset
        current = _sequence_frame_luma(frames[frame_index])
        delta = baseline - current
        if abs(delta) < SEQUENCE_SEAM_TAIL_LUMA_EPSILON:
            continue
        # Full correction on the final frame; a short ramp on earlier tail
        # frames prevents the repair itself becoming a new exposure pulse.
        weight = 1.0 if offset == tail_count - 1 else (offset + 1) / float(tail_count)
        delta = max(
            -float(SEQUENCE_SEAM_TAIL_LUMA_MAX),
            min(float(SEQUENCE_SEAM_TAIL_LUMA_MAX), float(delta) * float(weight)),
        )
        if abs(delta) < 1e-5:
            continue
        frames[frame_index] = (
            frames[frame_index].float() + delta
        ).clamp_(0.0, 1.0).to(dtype=frames.dtype)
        corrected = max(corrected, abs(float(delta)))
    return frames, float(corrected)


def _sequence_box_blur(frames: torch.Tensor, kernel: int) -> torch.Tensor:
    """Box blur an HWC/BHWC frame batch for the low-frequency seam grade."""
    k = int(kernel)
    if k < 3:
        return frames.detach().float()
    if k % 2 == 0:
        k += 1
    source = frames.detach().float()
    if source.dim() == 3:
        source = source.unsqueeze(0)
    padded = torch.nn.functional.pad(
        source.permute(0, 3, 1, 2),
        (k // 2, k // 2, k // 2, k // 2),
        mode="replicate",
    )
    blurred = torch.nn.functional.avg_pool2d(padded, kernel_size=k, stride=1)
    return blurred.permute(0, 2, 3, 1)


def _sequence_match_opening_grade(frames: torch.Tensor, previous_tail: torch.Tensor) -> torch.Tensor:
    """Match only the new segment opening's low-frequency lighting to prev tail.

    This mirrors the Director workflow's per-segment export grade: it moves the
    broad lighting/color cast without copying pose edges or flattening the rest
    of the segment.
    """
    if (
        not isinstance(frames, torch.Tensor)
        or not isinstance(previous_tail, torch.Tensor)
        or frames.numel() == 0
        or previous_tail.numel() == 0
    ):
        return frames
    count = min(int(SEQUENCE_SEAM_GRADE_FRAMES), int(frames.shape[0]))
    if count <= 0:
        return frames
    weights = [
        float(SEQUENCE_SEAM_GRADE_WEIGHT) * (1.0 - float(index) / float(count))
        for index in range(count)
    ]
    if not weights or weights[-1] <= 0.0:
        return frames
    guide = _sequence_fit_frame(
        _sequence_reference_tail_frame(previous_tail),
        int(frames.shape[2]),
        int(frames.shape[1]),
    )
    out = frames
    try:
        source = out[:count].float()
        source_blur = _sequence_box_blur(source, SEQUENCE_SEAM_GRADE_BLUR)
        guide_blur = _sequence_box_blur(guide.unsqueeze(0), SEQUENCE_SEAM_GRADE_BLUR)[0]
        weight = out.new_tensor(weights).view(-1, 1, 1, 1)
        corrected = (
            source
            + weight * (guide_blur.unsqueeze(0) - source_blur)
        ).clamp_(0.0, 1.0)
        out[:count] = corrected.to(dtype=out.dtype)
    except Exception as exc:
        print(f"[MiniMax H3 Aicg] 接缝低频匹配已跳过：{exc}")
    return out


def _sequence_additive_opening_luma(
    frames: torch.Tensor, previous_tail: torch.Tensor
) -> tuple[torch.Tensor, float, float]:
    """Ease a segment opening from the previous tail's luma to its own level.

    Unlike a multiplicative whole-segment gain, this adds the same RGB delta to
    each exposed frame.  Local contrast and intended in-shot lighting survive.
    """
    if (
        not isinstance(frames, torch.Tensor)
        or not isinstance(previous_tail, torch.Tensor)
        or int(frames.shape[0]) < 3
        or previous_tail.numel() == 0
    ):
        return frames, 0.0, 0.0
    count = min(int(SEQUENCE_SEAM_ADD_LUMA_FRAMES), int(frames.shape[0]) - 1)
    if count < 2:
        return frames, 0.0, 0.0
    guide = _sequence_fit_frame(
        _sequence_reference_tail_frame(previous_tail),
        int(frames.shape[2]),
        int(frames.shape[1]),
    )
    y_start = _sequence_frame_luma(guide)
    y0 = _sequence_frame_luma(frames[0])
    y1 = _sequence_frame_luma(frames[min(1, count)])
    y2 = _sequence_frame_luma(frames[min(2, count)])
    y_end = _sequence_frame_luma(frames[count])
    seam_gap = abs(y0 - y_start)
    opening_spike = abs(y1 - y0) + abs(y2 - y1)
    if (
        seam_gap < SEQUENCE_SEAM_LUMA_EPSILON
        and opening_spike < SEQUENCE_SEAM_LUMA_EPSILON
        and abs(y_end - y_start) < SEQUENCE_SEAM_LUMA_EPSILON
    ):
        return frames, seam_gap, opening_spike
    out = frames
    for index in range(count):
        t = float(index) / float(count)
        target = y_start * (1.0 - t) + y_end * t
        current = _sequence_frame_luma(out[index])
        delta = max(
            -float(SEQUENCE_SEAM_ADD_LUMA_MAX),
            min(float(SEQUENCE_SEAM_ADD_LUMA_MAX), target - current),
        )
        if abs(delta) >= 1e-5:
            out[index] = (out[index].float() + delta).clamp_(0.0, 1.0).to(dtype=out.dtype)
    return out, seam_gap, opening_spike


def _sequence_seam_snapshot(
    frames: torch.Tensor,
    previous_tail: torch.Tensor,
) -> dict[str, float]:
    """Measure one boundary before or after repair without keeping frame tensors."""
    if (
        not isinstance(frames, torch.Tensor)
        or frames.numel() == 0
        or not isinstance(previous_tail, torch.Tensor)
        or previous_tail.numel() == 0
    ):
        return {
            "seam_gap": 0.0,
            "opening_spike": 0.0,
            "lowfreq_diff": 0.0,
            "structure_diff": 0.0,
        }
    guide = _sequence_fit_frame(
        _sequence_reference_tail_frame(previous_tail),
        int(frames.shape[2]),
        int(frames.shape[1]),
    )
    body0 = frames[0]
    y_start = _sequence_frame_luma(guide)
    y0 = _sequence_frame_luma(body0)
    y1 = _sequence_frame_luma(frames[min(1, int(frames.shape[0]) - 1)])
    y2 = _sequence_frame_luma(frames[min(2, int(frames.shape[0]) - 1)])
    guide_blur = _sequence_box_blur(guide.unsqueeze(0), SEQUENCE_SEAM_GRADE_BLUR)[0]
    body_blur = _sequence_box_blur(body0.unsqueeze(0), SEQUENCE_SEAM_GRADE_BLUR)[0]
    lowfreq_diff = _sequence_frame_mae(guide_blur, body_blur)
    guide_structure = guide_blur - guide_blur.mean(dim=(0, 1), keepdim=True)
    body_structure = body_blur - body_blur.mean(dim=(0, 1), keepdim=True)
    structure_diff = _sequence_frame_mae(guide_structure, body_structure)
    return {
        "seam_gap": abs(y0 - y_start),
        "opening_spike": abs(y1 - y0) + abs(y2 - y1),
        "lowfreq_diff": lowfreq_diff,
        "structure_diff": structure_diff,
    }


def _sequence_frame_mae(left: torch.Tensor, right: torch.Tensor) -> float:
    """Mean absolute RGB error used to tell real motion from a seam jump and report it."""
    if left is None or right is None:
        return 0.0
    if left.dim() == 4:
        left = left[0]
    if right.dim() == 4:
        right = right[0]
    if tuple(left.shape) != tuple(right.shape):
        right = _sequence_fit_frame(right, int(left.shape[1]), int(left.shape[0]))
    return float((left.detach().float() - right.detach().float()).abs().mean().item())


def _sequence_motion_bridge(
    frames: torch.Tensor,
    previous_tail: torch.Tensor,
    lowfreq_diff: float | None = None,
) -> tuple[torch.Tensor, dict[str, float] | None]:
    """Soften a one-frame same-shot jump without touching hard cuts.

    H3 can resume on a slightly different pose even when the low-frequency scene
    is stable. The old sequence combiner repaired brightness only, so the first
    delivered frame could jump while every following frame moved normally.
    This bridge extrapolates the previous tail motion and blends only frame zero.
    """
    if (
        not isinstance(frames, torch.Tensor)
        or not isinstance(previous_tail, torch.Tensor)
        or int(frames.shape[0]) < 2
        or int(previous_tail.shape[0]) < 2
    ):
        return frames, None

    prev_prev = _sequence_fit_frame(previous_tail[-2], int(frames.shape[2]), int(frames.shape[1]))
    prev_last = _sequence_fit_frame(previous_tail[-1], int(frames.shape[2]), int(frames.shape[1]))
    body0 = _sequence_fit_frame(frames[0], int(frames.shape[2]), int(frames.shape[1]))
    body1 = _sequence_fit_frame(frames[1], int(frames.shape[2]), int(frames.shape[1]))

    previous_step = _sequence_frame_mae(prev_prev, prev_last)
    seam_step = _sequence_frame_mae(prev_last, body0)
    following_step = _sequence_frame_mae(body0, body1)
    regular_step = max(previous_step, following_step, 1e-6)
    jump_ratio = seam_step / regular_step
    if (
        seam_step < SEQUENCE_SEAM_BRIDGE_MIN_STEP
        or seam_step > SEQUENCE_SEAM_BRIDGE_MAX_STEP
        or jump_ratio < SEQUENCE_SEAM_BRIDGE_RATIO
    ):
        return frames, None

    # A hard cut has a large low-frequency difference. Blending across it would
    # turn the intended cut into a one-frame ghost, so leave it untouched.
    if lowfreq_diff is None:
        lowfreq_diff = _sequence_frame_mae(
            _sequence_box_blur(prev_last.unsqueeze(0), SEQUENCE_SEAM_GRADE_BLUR)[0],
            _sequence_box_blur(body0.unsqueeze(0), SEQUENCE_SEAM_GRADE_BLUR)[0],
        )
    if lowfreq_diff > SEQUENCE_SEAM_BRIDGE_CUT_DIFF:
        return frames, None

    step_severity = (
        (seam_step - SEQUENCE_SEAM_BRIDGE_MIN_STEP)
        / max(1e-6, SEQUENCE_SEAM_BRIDGE_MAX_STEP - SEQUENCE_SEAM_BRIDGE_MIN_STEP)
    )
    ratio_severity = (
        (jump_ratio - SEQUENCE_SEAM_BRIDGE_RATIO)
        / max(1e-6, 5.0 - SEQUENCE_SEAM_BRIDGE_RATIO)
    )
    severity = max(0.0, min(1.0, max(step_severity, ratio_severity)))
    weight = (
        SEQUENCE_SEAM_BRIDGE_MIN_WEIGHT
        + (SEQUENCE_SEAM_BRIDGE_MAX_WEIGHT - SEQUENCE_SEAM_BRIDGE_MIN_WEIGHT) * severity
    )

    # Linear extrapolation of the previous motion gives a pose that continues
    # the outgoing clip; mix it with the last real frame to avoid overshoot.
    predicted = (prev_last.float() * 2.0 - prev_prev.float()).clamp_(0.0, 1.0)
    bridge_frame = predicted * 0.65 + prev_last.float() * 0.35
    frames[0] = (
        body0.float() * (1.0 - weight) + bridge_frame * weight
    ).clamp_(0.0, 1.0).to(dtype=frames.dtype)
    return frames, {
        "weight": float(weight),
        "previous_step": float(previous_step),
        "seam_step": float(seam_step),
        "following_step": float(following_step),
        "jump_ratio": float(jump_ratio),
        "lowfreq_diff": float(lowfreq_diff),
    }


class _SequenceSeamMatcher:
    """Director-style seam repair and diagnostics for the sequence combiner."""

    def __init__(self, enabled: bool = True, allow_motion_bridge: bool = True):
        self.enabled = bool(enabled)
        self.allow_motion_bridge = bool(allow_motion_bridge)
        self.previous_tail: torch.Tensor | None = None
        self.previous_segment_luma: float | None = None
        self.records: list[dict[str, Any]] = []

    def apply(self, frames: torch.Tensor, index: int) -> torch.Tensor:
        if not isinstance(frames, torch.Tensor) or frames.numel() == 0:
            return frames
        repaired = frames
        repair_enabled = bool(self.enabled)
        tail_correction = 0.0
        if repair_enabled:
            repaired, tail_correction = _sequence_stabilize_tail_exposure(repaired)
            if tail_correction > 0.0:
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：尾帧曝光脉冲已平滑"
                    f"（校正 {tail_correction:.3f}）。"
                )
        before = None
        hard_cut = False
        bridge = None
        global_offset = 0.0
        if self.previous_tail is not None:
            before = _sequence_seam_snapshot(repaired, self.previous_tail)
            hard_cut = (
                before["structure_diff"] > SEQUENCE_SEAM_BRIDGE_CUT_STRUCTURE_DIFF
                and before["lowfreq_diff"] > SEQUENCE_SEAM_BRIDGE_CUT_MIN_LOWFREQ
            )
            bridge_enabled = bool(
                repair_enabled and not hard_cut and self.allow_motion_bridge
            )
            repaired, bridge = (
                _sequence_motion_bridge(
                    repaired, self.previous_tail, before["lowfreq_diff"]
                )
                if bridge_enabled else (repaired, None)
            )

            if bridge_enabled:
                repaired = _sequence_match_opening_grade(repaired, self.previous_tail)
            repaired, global_offset = _sequence_match_segment_luma(
                repaired, self.previous_segment_luma
            ) if repair_enabled else (repaired, 0.0)
            luma_result = _sequence_additive_opening_luma(
                repaired, self.previous_tail
            ) if repair_enabled else (repaired, before["seam_gap"], before["opening_spike"])
            repaired, seam_gap, opening_spike = luma_result
            after = _sequence_seam_snapshot(repaired, self.previous_tail)
            if hard_cut:
                status = "硬切保护"
            elif not self.enabled:
                status = "仅检测"
            elif after["seam_gap"] <= SEQUENCE_SEAM_LUMA_EPSILON:
                status = "平整"
            elif after["seam_gap"] <= 0.025:
                status = "已平滑"
            else:
                status = "建议检查"
            self.records.append({
                "from_segment": int(index) - 1,
                "to_segment": int(index),
                "status": status,
                "applied": bool(repair_enabled),
                "hard_cut": bool(hard_cut),
                "seam_gap_before": float(before["seam_gap"]),
                "seam_gap_after": float(after["seam_gap"]),
                "opening_spike_before": float(before["opening_spike"]),
                "opening_spike_after": float(after["opening_spike"]),
                "lowfreq_diff": float(before["lowfreq_diff"]),
                "structure_diff": float(before["structure_diff"]),
                "global_offset": float(global_offset),
                "bridge_weight": float(bridge["weight"]) if bridge is not None else 0.0,
            })
            if not repair_enabled:
                action = "exposure lock disabled"
                print(
                    f"[MiniMax H3 Aicg] Segment {index} seam: {action}; "
                    f"luma {before['seam_gap']:.3f}, opening {before['opening_spike']:.3f}, "
                    f"low-frequency diff {before['lowfreq_diff']:.3f}, "
                    f"structure diff {before['structure_diff']:.3f}."
                )
                self.previous_tail = repaired[-min(3, int(repaired.shape[0])):].detach().to("cpu").contiguous()
                self.previous_segment_luma = _sequence_robust_luma(repaired)
                return repaired
            bridge_note = ""
            if bridge is not None:
                bridge_note = (
                    f"，运动桥 {bridge['weight']:.2f}"
                    f"（步进 {bridge['previous_step']:.3f}→{bridge['seam_step']:.3f}→{bridge['following_step']:.3f}，"
                    f"跳变 {bridge['jump_ratio']:.1f}×，低频差 {bridge['lowfreq_diff']:.3f}）"
                )
            print(
                f"[MiniMax H3 Aicg] 视频段落 {index}：接缝亮度匹配已应用"
                f"（低频 {min(SEQUENCE_SEAM_GRADE_FRAMES, int(frames.shape[0]))} 帧 +"
                f" 加性亮度 {min(SEQUENCE_SEAM_ADD_LUMA_FRAMES, max(0, int(frames.shape[0]) - 1))} 帧，"
                f"整段校正 {global_offset:+.3f}，接缝差 {seam_gap:.3f}，"
                f"开头波动 {opening_spike:.3f}）。"
                f"{bridge_note}"
            )
        self.previous_tail = repaired[-min(3, int(repaired.shape[0])):].detach().to("cpu").contiguous()
        self.previous_segment_luma = _sequence_robust_luma(repaired)
        return repaired


    def format_report(
        self,
        segment_count: int,
        total_frames: int,
        fps: float,
        context_frames: int,
        handoff_mode: str,
    ) -> str:
        """Return a compact, copyable seam report for the combine node."""
        lines = [
            "AICG3D H3 接缝报告",
            f"状态：{'跨段曝光锁定开启' if self.enabled else '跨段曝光锁定关闭（仅检测）'}",
            f"段落：{int(segment_count)} 段；成片：{int(total_frames)} 帧 / {float(fps):g}fps",
            f"衔接：{int(context_frames)} 帧；方式：{handoff_mode}",
        ]
        if not self.records:
            lines.append("接缝：单段没有段落接缝。")
            return "\n".join(lines)
        hard_cuts = sum(1 for item in self.records if item["hard_cut"])
        checks = sum(1 for item in self.records if item["status"] == "建议检查")
        for item in self.records:
            lines.append(
                f"{item['from_segment']}→{item['to_segment']} {item['status']}："
                f"亮度 {item['seam_gap_before']:.3f}→{item['seam_gap_after']:.3f}；"
                f"开头波动 {item['opening_spike_before']:.3f}→{item['opening_spike_after']:.3f}；"
                f"低频差 {item['lowfreq_diff']:.3f}；结构差 {item['structure_diff']:.3f}；"
                f"整段校正 {item['global_offset']:+.3f}；"
                f"运动桥 {item['bridge_weight']:.2f}"
            )
        if checks:
            lines.append(f"结论：有 {checks} 个接缝建议人工回看；其余接缝已记录。")
        elif hard_cuts:
            lines.append(f"结论：亮度接缝检查通过；{hard_cuts} 个硬切未做跨镜头空间混合。")
        else:
            lines.append("结论：亮度接缝检查通过，未发现需要额外处理的曝光跳变。")
        return "\n".join(lines)


class _SequenceExposureLock:
    """Keep the first segment's exposure while removing slow drift in later ones.

    H3 segments are sampled independently.  Even with latent context, their
    decoded RGB baseline can drift brighter or darker across a long chain.  The
    frames receive a bounded, smoothed gain around a moving local luminance
    baseline.  This corrects both slow exposure changes inside a segment and
    the accumulated baseline drift across segment boundaries.
    The first ten frames after a boundary are additionally pinned, frame by
    frame, to the previous segment's corrected median luminance; the pin then
    ramps back to the normal per-segment curve.  This removes the two-frame
    exposure flashes H3 sometimes emits at the first visible tokens.
    """

    def __init__(self, enabled: bool = True):
        self.enabled = bool(enabled)
        self.target: float | None = None
        self.history: list[float] = []
        self.previous_output_luma: float | None = None

    def _frame_luma(self, frames: torch.Tensor) -> list[float]:
        if not isinstance(frames, torch.Tensor) or frames.ndim != 4 or frames.shape[0] < 1:
            return []
        working = frames.detach()
        if working.dtype != torch.float32:
            working = working.float()
        if int(working.shape[-1]) < 3:
            return []
        if int(working.shape[1]) > 180 or int(working.shape[2]) > 320:
            sample = torch.nn.functional.interpolate(
                working[..., :3].permute(0, 3, 1, 2),
                size=(180, 320),
                mode="area",
            )
        else:
            sample = working[..., :3].permute(0, 3, 1, 2)
        luma = (
            sample[:, 0] * 0.2126
            + sample[:, 1] * 0.7152
            + sample[:, 2] * 0.0722
        ).flatten(1).median(dim=1).values
        return [float(value) for value in luma.tolist()]

    def apply(self, frames: torch.Tensor, index: int) -> torch.Tensor:
        if not self.enabled or not isinstance(frames, torch.Tensor) or frames.numel() == 0:
            return frames
        luma = self._frame_luma(frames)
        if not luma:
            return frames
        if self.target is None:
            ordered = sorted(luma)
            self.target = float(ordered[len(ordered) // 2])
            self.history = luma[-12:]

        source = self.history + luma
        baseline = _sequence_smooth_signal(source, SEQUENCE_EXPOSURE_LOCK_WINDOW)[len(self.history):]
        gains = [
            min(
                SEQUENCE_EXPOSURE_LOCK_MAX_GAIN,
                max(SEQUENCE_EXPOSURE_LOCK_MIN_GAIN, float(self.target) / max(value, 1e-4)),
            )
            for value in baseline
        ]
        gains = _sequence_smooth_signal(gains, SEQUENCE_EXPOSURE_LOCK_GAIN_WINDOW)
        boundary_factors = []
        if self.previous_output_luma is not None:
            boundary_count = min(SEQUENCE_EXPOSURE_BOUNDARY_FRAMES, len(gains))
            for frame_index in range(boundary_count):
                projected = float(luma[frame_index]) * float(gains[frame_index])
                factor = min(
                    SEQUENCE_EXPOSURE_BOUNDARY_MAX_GAIN,
                    max(
                        SEQUENCE_EXPOSURE_BOUNDARY_MIN_GAIN,
                        float(self.previous_output_luma) / max(projected, 1e-4),
                    ),
                )
                alpha = 1.0 - frame_index / float(max(1, boundary_count))
                gains[frame_index] *= 1.0 + (factor - 1.0) * alpha
                boundary_factors.append(float(factor))
        if len(gains) != int(frames.shape[0]):
            return frames
        for frame_index, gain in enumerate(gains):
            frames[frame_index].mul_(float(gain)).clamp_(0.0, 1.0)
        self.history = (self.history + luma)[-12:]
        self.previous_output_luma = float(luma[-1]) * float(gains[-1])
        print(
            f"[MiniMax H3 Aicg] 视频段落 {index}：曝光锁定已应用"
            f"（增益 {min(gains):.3f}–{max(gains):.3f}"
            + (
                f"，边界校正 {min(boundary_factors):.3f}–{max(boundary_factors):.3f}"
                if boundary_factors else ""
            )
            + "）。"
        )
        return frames


#: 显存档位：全局设置上的一个下拉。档位不是装饰，它决定画布上限、什么时候把
#: 文本编码器 / 主干卸出显存、以及采样预览愿意花多少显存 —— 8G 的卡也能照常跑完。
VRAM_TIER_AUTO = "自动（按显卡）"
VRAM_TIER_16 = "16G"
VRAM_TIER_12 = "12G"
VRAM_TIER_8 = "8G"
VRAM_TIER_CHOICES = (VRAM_TIER_AUTO, VRAM_TIER_16, VRAM_TIER_12, VRAM_TIER_8)

#: 自动档判定门槛（GB）。显卡报出来的总量会比标称小一点，所以门槛略低。
VRAM_TIER_16_GB = 15.0
VRAM_TIER_12_GB = 11.0


@dataclass(frozen=True)
class MiniMaxH3VramProfile:
    """一个显存档位实际做的事。

    这里只放「不改画面内容、只改显存占用与时机」的开关：画布分辨率上限、
    文本编码器 / 主干什么时候卸出显存、采样预览的开销上限。
    """

    #: 面板上显示的名字（自动档会把检测结果写进来）。
    label: str
    #: 生效档位本体（自动档解析后的那一档）。
    tier: str
    #: 画布分辨率上限档（None = 不限）。超出的分辨率会自动降到这一档。
    max_resolution: Optional[str] = None
    #: 条件算完、进采样之前先卸掉文本编码器：Qwen3VL 32B 是大头，采样期间不该占着显存。
    unload_encoder_after_conditioning: bool = False
    #: 解码大张量之前（RGB 尾帧、最终合成）先卸掉主干，给 VAE 腾地方。
    unload_before_decode: bool = False
    #: 采样预览的最小间隔（1 = 不额外节流）。
    preview_interval_min: int = 1
    #: 采样预览的最长边（0 = 沿用 ComfyUI 的全局预览分辨率）。
    preview_max_side: int = 0
    #: 预览只走 latent RGB 因子（几乎不花显存），不再跑一次 VAE / TAESD 解码。
    preview_rgb_only: bool = False
    #: 允许「尾帧画面（RGB）」衔接：那一档每段都要整段解码一次，显存紧张的档位直接按 latent 跑。
    allow_rgb_handoff: bool = True

    def summary(self) -> str:
        """这个档位做了什么，构建配置时打进日志。"""
        parts = [f"画布上限 {self.max_resolution}" if self.max_resolution else "画布不限"]
        if self.unload_encoder_after_conditioning:
            parts.append("采样前卸编码器")
        if self.unload_before_decode:
            parts.append("解码前卸主干")
        if self.preview_interval_min > 1:
            parts.append(f"预览间隔 ≥{self.preview_interval_min}")
        if self.preview_rgb_only:
            parts.append("预览走 RGB 因子")
        if not self.allow_rgb_handoff:
            parts.append("衔接强制 latent")
        return "、".join(parts)


#: 各档位的实际策略。16G 档维持原来的行为（不做额外限制），12G / 8G 逐级更保守。
VRAM_PROFILES: dict[str, MiniMaxH3VramProfile] = {
    VRAM_TIER_16: MiniMaxH3VramProfile(label="16G 档", tier=VRAM_TIER_16),
    VRAM_TIER_12: MiniMaxH3VramProfile(
        label="12G 档",
        tier=VRAM_TIER_12,
        max_resolution=RESOLUTION_720,
        unload_encoder_after_conditioning=True,
        unload_before_decode=True,
        preview_interval_min=2,
        preview_max_side=384,
    ),
    VRAM_TIER_8: MiniMaxH3VramProfile(
        label="8G 档",
        tier=VRAM_TIER_8,
        max_resolution=RESOLUTION_480,
        unload_encoder_after_conditioning=True,
        unload_before_decode=True,
        preview_interval_min=4,
        preview_max_side=256,
        preview_rgb_only=True,
        allow_rgb_handoff=False,
    ),
}


def _vram_tier_from_device() -> str:
    """自动档：按显卡总显存取一档；取不到（没显卡 / CPU 跑）就按 16G 档，不做额外限制。"""
    try:
        if torch.cuda.is_available():
            total_gb = float(torch.cuda.get_device_properties(0).total_memory) / (1024 ** 3)
            if total_gb >= VRAM_TIER_16_GB:
                return VRAM_TIER_16
            if total_gb >= VRAM_TIER_12_GB:
                return VRAM_TIER_12
            return VRAM_TIER_8
    except Exception as exc:
        print(f"[MiniMax H3 Aicg] 显存档位自动判定失败（按 16G 档跑）：{exc}")
    return VRAM_TIER_16


def _resolve_vram_profile(tier: Any) -> MiniMaxH3VramProfile:
    """把面板上选的档位解析成实际策略；自动档会读一次显卡显存。"""
    requested = str(tier or VRAM_TIER_AUTO)
    if requested not in VRAM_TIER_CHOICES:
        requested = VRAM_TIER_AUTO
    resolved = _vram_tier_from_device() if requested == VRAM_TIER_AUTO else requested
    profile = VRAM_PROFILES.get(resolved, VRAM_PROFILES[VRAM_TIER_16])
    if requested == VRAM_TIER_AUTO:
        # 自动档给自己加限制时要把原因写在名字里，免得用户以为是自己的设置被吃了。
        profile = replace(profile, label=f"自动（{profile.label}）")
    return profile


def _clamp_resolution_to_profile(resolution: Any, profile: MiniMaxH3VramProfile) -> str:
    """8G / 12G 档：画布分辨率超过这一档的上限就降到上限档，并在日志里说清楚。"""
    current = str(resolution)
    cap = profile.max_resolution
    if not cap:
        return current
    megapixels = RESOLUTION_MEGAPIXELS.get(current)
    cap_megapixels = RESOLUTION_MEGAPIXELS.get(cap)
    if megapixels is None or cap_megapixels is None or megapixels <= cap_megapixels:
        return current
    allowed = [name for name, value in RESOLUTION_MEGAPIXELS.items() if value <= cap_megapixels]
    clamped = max(allowed, key=lambda name: RESOLUTION_MEGAPIXELS[name]) if allowed else cap
    print(
        f"[MiniMax H3 Aicg][警告] 显存档位「{profile.label}」把画布分辨率从 {current} 降到 {clamped}"
        f"（这一档上限 {cap}）：显存不够时先保跑得完，想跑更大就把档位调高。"
    )
    return clamped


def _sequence_vram_profile(config: Any) -> MiniMaxH3VramProfile:
    """取配置里的显存档位；老配置没有这一项时按 16G 档（不做额外限制）。"""
    profile = getattr(config, "vram", None)
    if isinstance(profile, MiniMaxH3VramProfile):
        return profile
    return VRAM_PROFILES[VRAM_TIER_16]


def _release_text_encoder(bundle: Any, profile: MiniMaxH3VramProfile) -> None:
    """把文本编码器（Qwen3VL 32B）从显存里放掉，采样期间不跟主干抢显存。"""
    patcher = getattr(getattr(bundle, "clip", None), "patcher", None)
    if patcher is None:
        return
    try:
        comfy.model_management.unload_model_and_clones(patcher)
        comfy.model_management.soft_empty_cache(force=True)
        print(f"[MiniMax H3 Aicg] 显存档位「{profile.label}」：采样前已把文本编码器放回内存，"
              f"下一段用到时再自动加载。")
    except Exception as exc:
        print(f"[MiniMax H3 Aicg] 释放文本编码器失败（已忽略）：{exc}")


def _release_bundle_models(bundle: Any, reason: str, profile: MiniMaxH3VramProfile) -> None:
    """解码 / 合成前把主干卸出显存，给 VAE 腾地方（下一段自己会重新加载）。"""
    released = False
    for attr in ("ref2va_model_obj", "fl2va_model_obj"):
        patcher = getattr(bundle, attr, None)
        if patcher is None:
            continue
        try:
            comfy.model_management.unload_model_and_clones(patcher)
            released = True
        except Exception as exc:
            print(f"[MiniMax H3 Aicg] 卸载主干模型失败（已忽略）：{exc}")
    if released:
        comfy.model_management.soft_empty_cache(force=True)
        print(f"[MiniMax H3 Aicg] 显存档位「{profile.label}」：{reason}前已把主干卸出显存。")


@dataclass(frozen=True)
class MiniMaxH3SequenceConfig:
    """无限段落顺序生成的全局设置（分辨率 / 宽高比 / 帧率 / 显存 / 衔接帧数）。"""

    bundle: MiniMaxH3Bundle
    resolution: str
    aspect_ratio: str
    width: int
    height: int
    fps: float
    handoff_frames: int
    context_frames: int
    continuity_mode: str
    ref_image_size: str
    sampler_name: str
    scheduler: str
    steps: int
    denoise: float
    cleanup: str
    sample_preview: str
    preview_interval: int
    # 音频模式（内部值仍沿用 CONTEXT_AUDIO_* 常量，和上下文分段节点保持一致）。
    audio_mode: str = CONTEXT_AUDIO_GENERATED
    #: 显存档位（见 MiniMaxH3VramProfile）：8G / 12G / 16G 各有一套显存策略。
    vram: Optional[MiniMaxH3VramProfile] = None
    #: 接缝亮度匹配：低频色光对齐 + 12 帧加性过渡 + 很有限的整段亮度对齐。
    #: 同镜头的一帧接缝跳变还会做轻微运动桥接，硬切镜头保持不动。
    exposure_lock: str = SEQUENCE_EXPOSURE_LOCK_ON
    #: 对应工作台「保完整」：RGB 引导时保留 17k+5 对齐余帧，避免句尾/接缝被裁掉。
    keep_full: bool = True
    #: 可选的外部 MODEL 补丁链；未连接时继续使用 bundle 里的权重。
    model: Any = None
    #: 可选的外部采样器 / sigma 调度；连接后优先于 sampler_name / scheduler / steps。
    sampler: Any = None
    sigmas: Any = None
    #: 每段完成后的独立 MP4 保存目录；最终拼接仍使用内存里的采样结果。
    segment_output_directory: str = ""
    segment_cleanup_policy: str = SEQUENCE_SEGMENT_CLEANUP_PROMPT
    # 共享音轨贴轨（路线 B）：开启后素材库里那条音频贯穿整条段落链，
    # 采样段不再把它当参考音频，最终合成直接用这条原曲按时间轴贴进成片。
    soundtrack_override: bool = False
    #: 负向条件 + CFG：不接 negative / cfg=1.0 时保持原来的单条件采样行为。
    negative: Any = None
    cfg: float = 1.0


@dataclass(frozen=True)
class MiniMaxH3SequenceSegment:
    """一段采样完成的视频；``previous`` 把整条段落链串起来。"""

    config: Optional[MiniMaxH3SequenceConfig]
    sample: Optional[MiniMaxH3SegmentSample]
    index: int
    previous: "MiniMaxH3SequenceSegment | None" = None
    # 这一段在整条时间轴上的起始帧（前面所有段落的交付帧数之和），
    # 数字人模式按它切片驱动音轨；非数字人模式下用不到。
    timeline_start: int = 0
    # 数字人模式下随段落链传下去的驱动音轨（原始 waveform），
    # 合成时直接用它当最终音轨，不再逐段写模型生成的音频。
    source_audio: Mapping[str, Any] | None = None
    voice_cast: MiniMaxH3CharacterVoiceCast | None = None
    #: 单段抽卡运行时使用的稳定工作流作用域和链路标识。缓存只在当前
    #: ComfyUI 进程内使用，重启后自动退回 ComfyUI 自身的节点缓存。
    cache_scope: str = ""
    chain_key: str = ""
    node_id: str = ""
    #: 磁盘恢复合成：该段来自落盘的分段 MP4，没有内存 latent / config / bundle。
    #: 非空时合成走 ffmpeg concat 兜底路径，不再走 VAE 解码与整片二采。
    disk_path: str = ""


def _sequence_normalize_int_list(value: Any, *, label: str) -> list[int]:
    """Parse a hidden frontend list while rejecting duplicate or unordered slots."""
    if value is None or value == "":
        return []
    parsed: Any = value
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return []
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            parsed = [part.strip() for part in text.split(",") if part.strip()]
    if not isinstance(parsed, (list, tuple)):
        parsed = [parsed]
    result: list[int] = []
    for item in parsed:
        if isinstance(item, bool):
            raise ValueError(f"{label} 含有无效布尔值")
        try:
            number = int(item)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError(f"{label} 含有无效数字：{item!r}") from exc
        if number <= 0:
            raise ValueError(f"{label} 只能使用大于 0 的段落序号")
        result.append(number)
    if len(set(result)) != len(result):
        raise ValueError(f"{label} 不能包含重复段落：{result}")
    if result != sorted(result):
        raise ValueError(f"{label} 必须按段落顺序排列：{result}")
    return result


def _sequence_normalize_node_ids(value: Any) -> list[str]:
    if value is None or value == "":
        return []
    parsed: Any = value
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return []
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            parsed = [part.strip() for part in text.split(",") if part.strip()]
    if not isinstance(parsed, (list, tuple)):
        parsed = [parsed]
    result: list[str] = []
    for item in parsed:
        node_id = str(item or "").strip()
        if not node_id:
            raise ValueError("抽卡缓存段落节点列表中包含空值")
        result.append(node_id)
    if len(set(result)) != len(result):
        raise ValueError(f"抽卡缓存段落节点列表不能重复：{result}")
    return result


def _sequence_validate_chain_indices(
    chain: list[MiniMaxH3SequenceSegment],
    *,
    expected_indices: list[int] | tuple[int, ...] | None = None,
    label: str = "「视频段落」链",
) -> list[int]:
    actual = [int(item.index) for item in chain]
    if any(index <= 0 for index in actual):
        raise ValueError(f"{label}包含无效段落序号：{actual}")
    if len(set(actual)) != len(actual):
        raise ValueError(f"{label}包含重复段落序号：{actual}")
    if actual != sorted(actual):
        raise ValueError(f"{label}顺序错误，应按段落序号递增：{actual}")
    expected = list(expected_indices or ())
    if expected and actual != expected:
        missing = [index for index in expected if index not in actual]
        unexpected = [index for index in actual if index not in expected]
        details = []
        if missing:
            details.append(f"缺少 {missing}")
        if unexpected:
            details.append(f"多出 {unexpected}")
        raise ValueError(
            f"{label}与当前有效段落不一致：期望 {expected}，实际 {actual}"
            f"{'；' + '，'.join(details) if details else ''}"
        )
    return actual


def _sequence_collect_chain(final_segment: Any) -> list[MiniMaxH3SequenceSegment]:
    """从最后一段往回走，得到按顺序排好的整条段落链。"""
    if not isinstance(final_segment, MiniMaxH3SequenceSegment):
        raise ValueError("请把最后一条「视频段落」的 segment 输出接到这个节点的 segment 输入")
    chain: list[MiniMaxH3SequenceSegment] = []
    seen = set()
    cursor: Any = final_segment
    while cursor is not None:
        if not isinstance(cursor, MiniMaxH3SequenceSegment):
            raise ValueError("「视频段落」链上出现了无效结果")
        marker = id(cursor)
        if marker in seen:
            raise ValueError("「视频段落」链里出现了循环连接")
        seen.add(marker)
        chain.append(cursor)
        cursor = cursor.previous
    chain.reverse()
    _sequence_validate_chain_indices(chain)
    return chain


_SEQUENCE_LIVE_CACHE_LOCK = threading.RLock()
_SEQUENCE_LIVE_CACHE_MAX_ITEMS = 512
_SEQUENCE_LIVE_CACHE: OrderedDict[tuple[str, str, int], MiniMaxH3SequenceSegment] = OrderedDict()
_SEQUENCE_LIVE_CACHE_REVISIONS: dict[tuple[str, str], int] = {}


def _sequence_workflow_fingerprint(extra_pnginfo: Any) -> str:
    """从提交提示词携带的工作流元数据里得到一个稳定的缓存作用域。"""
    workflow = extra_pnginfo.get("workflow") if isinstance(extra_pnginfo, Mapping) else None
    if not isinstance(workflow, Mapping):
        workflow = extra_pnginfo if isinstance(extra_pnginfo, Mapping) else None
    if isinstance(workflow, Mapping):
        for key in ("id", "workflow_id", "workflowId"):
            value = str(workflow.get(key) or "").strip()
            if value:
                return f"workflow:{value}"
        nodes = workflow.get("nodes")
        if isinstance(nodes, list):
            node_ids = [str(item.get("id")) for item in nodes if isinstance(item, Mapping) and item.get("id") is not None]
            if node_ids:
                digest = hashlib.sha1("|".join(node_ids).encode("utf-8")).hexdigest()
                return f"nodes:{digest[:20]}"
    return "workflow:unknown"


def _sequence_runtime_scope(extra_pnginfo: Any = None, explicit: Any = "") -> str:
    scope = str(explicit or "").strip()
    if scope:
        return scope
    return _sequence_workflow_fingerprint(extra_pnginfo)


def _sequence_cache_store(segment: MiniMaxH3SequenceSegment) -> None:
    """保存某一段最新结果；分段抽卡和最终合成通过这个缓存交接。"""
    scope = str(getattr(segment, "cache_scope", "") or "workflow:unknown")
    chain_key = str(getattr(segment, "chain_key", "") or "chain:unknown")
    index = int(getattr(segment, "index", 0) or 0)
    if index <= 0:
        return
    key = (scope, chain_key, index)
    with _SEQUENCE_LIVE_CACHE_LOCK:
        _SEQUENCE_LIVE_CACHE[key] = segment
        _SEQUENCE_LIVE_CACHE.move_to_end(key)
        revision_key = (scope, chain_key)
        _SEQUENCE_LIVE_CACHE_REVISIONS[revision_key] = (
            int(_SEQUENCE_LIVE_CACHE_REVISIONS.get(revision_key, 0)) + 1
        )
        while len(_SEQUENCE_LIVE_CACHE) > _SEQUENCE_LIVE_CACHE_MAX_ITEMS:
            _SEQUENCE_LIVE_CACHE.popitem(last=False)


def _sequence_cache_read(scope: str, chain_key: str, index: int) -> MiniMaxH3SequenceSegment | None:
    with _SEQUENCE_LIVE_CACHE_LOCK:
        return _SEQUENCE_LIVE_CACHE.get((str(scope), str(chain_key), int(index)))


def _sequence_cache_read_by_node(
    scope: str,
    chain_key: str,
    node_id: str,
) -> MiniMaxH3SequenceSegment | None:
    requested = str(node_id or "").strip()
    if not requested:
        return None
    with _SEQUENCE_LIVE_CACHE_LOCK:
        matches = [
            value
            for key, value in _SEQUENCE_LIVE_CACHE.items()
            if key[0] == str(scope)
            and key[1] == str(chain_key)
            and str(getattr(value, "node_id", "") or "").strip() == requested
        ]
    return matches[-1] if matches else None


def _sequence_cache_read_chain(
    scope: str,
    chain_key: str,
    expected_count: int = 0,
    segment_indices: Any = None,
    segment_node_ids: Any = None,
    *,
    allow_partial: bool = False,
) -> tuple[list[MiniMaxH3SequenceSegment], list[str]]:
    """读取当前有效段落；节点 ID 优先于序号，兼容绕过中间段后的缓存。

    ``allow_partial=True``（抽卡确认合成）时，缺失的段落不再报错，
    而是从结果里跳过并在返回的 ``missing`` 标签列表里列出，
    支持“只生成了前几段 / 只抽了 1、3、5、7 段”的任意片段合成。
    """
    requested_indices = _sequence_normalize_int_list(
        segment_indices,
        label="抽卡缓存段落序号",
    )
    requested_nodes = _sequence_normalize_node_ids(segment_node_ids)
    with _SEQUENCE_LIVE_CACHE_LOCK:
        scoped = [
            (key[2], value)
            for key, value in _SEQUENCE_LIVE_CACHE.items()
            if key[0] == str(scope) and key[1] == str(chain_key)
        ]
    missing: list[str] = []
    if requested_nodes:
        by_node: dict[str, MiniMaxH3SequenceSegment] = {}
        for _index, value in scoped:
            node_id = str(getattr(value, "node_id", "") or "").strip()
            if node_id:
                by_node[node_id] = value
        missing_nodes = [node_id for node_id in requested_nodes if node_id not in by_node]
        if missing_nodes and not allow_partial:
            raise ValueError(
                "抽卡缓存缺少这些有效段落节点："
                f"{'、'.join(missing_nodes)}。请先完整运行一次当前有效段落链。"
            )
        missing.extend(f"节点 {node_id}" for node_id in missing_nodes)
        chain = [by_node[node_id] for node_id in requested_nodes if node_id in by_node]
    elif requested_indices:
        by_index = {int(index): value for index, value in scoped}
        missing_indices = [
            index for index in requested_indices if index not in by_index
        ]
        if missing_indices and not allow_partial:
            raise ValueError(
                "抽卡缓存缺少这些段落："
                f"{'、'.join(str(index) for index in missing_indices)}。"
                "请先完整运行一次当前有效段落链。"
            )
        missing.extend(f"第 {index} 段" for index in missing_indices)
        chain = [by_index[index] for index in requested_indices if index in by_index]
    else:
        entries = sorted(
            (
                (index, value)
                for index, value in scoped
                if int(expected_count or 0) <= 0 or index <= int(expected_count)
            ),
            key=lambda item: item[0],
        )
        chain = [value for _index, value in entries]
    if not chain:
        raise ValueError("没有找到这条段落链的抽卡缓存，请先完整运行一次，或直接连接最后一段的 segment")
    if allow_partial:
        # 部分 / 稀疏合成：只校验序号为正、不重复、按序递增，不要求覆盖整条链。
        actual = [int(item.index) for item in chain]
        if any(index <= 0 for index in actual):
            raise ValueError("「视频段落」链包含无效段落序号")
        if len(set(actual)) != len(actual):
            raise ValueError("「视频段落」链包含重复段落序号")
        if actual != sorted(actual):
            raise ValueError("「视频段落」链顺序错误，应按段落序号递增")
    elif requested_nodes:
        # Bypassing a leading paragraph renumbers the effective runtime chain
        # (for example UI slots 2,3,4 execute as runtime slots 1,2,3). Node IDs
        # are the stable identity; UI slot numbers are only a legacy fallback.
        _sequence_validate_chain_indices(chain, label="抽卡缓存段落链")
    elif requested_indices:
        _sequence_validate_chain_indices(
            chain,
            expected_indices=requested_indices,
            label="抽卡缓存段落链",
        )
    else:
        expected = list(range(1, len(chain) + 1))
        _sequence_validate_chain_indices(
            chain,
            expected_indices=expected,
            label="抽卡缓存段落链",
        )
    if int(expected_count or 0) > 0 and len(chain) != int(expected_count) and not allow_partial:
        raise ValueError(
            f"抽卡缓存只找到 {len(chain)} 段，当前工作流需要 {int(expected_count)} 段完整结果"
        )
    return chain, missing


def _sequence_cache_revision(scope: str, chain_key: str) -> int:
    with _SEQUENCE_LIVE_CACHE_LOCK:
        return int(_SEQUENCE_LIVE_CACHE_REVISIONS.get((str(scope), str(chain_key)), 0))


def _sequence_resolve_partial_chain(
    scope: str,
    chain_key: str,
    expected_count: int,
    segment_indices: Any,
    segment_node_ids: Any,
    directory: Any,
) -> tuple[list[MiniMaxH3SequenceSegment], list[str], bool]:
    """解析当前可合成的段落：内存缓存优先，缺失段按序号从磁盘分段 MP4 兜底。

    返回 ``(chain, missing_labels, disk_recovery)``。
    ``disk_recovery=True`` 表示内存缓存已空（重启 / 蓝屏崩溃后），整链都来自
    落盘的分段 MP4，合成走 ffmpeg concat 兜底，不再走 VAE 解码与整片二采。
    """
    requested_indices = _sequence_normalize_int_list(
        segment_indices, label="抽卡缓存段落序号"
    )
    memory_chain: list[MiniMaxH3SequenceSegment] = []
    memory_missing: list[str] = []
    try:
        memory_chain, memory_missing = _sequence_cache_read_chain(
            scope,
            chain_key,
            expected_count,
            segment_indices,
            segment_node_ids,
            allow_partial=True,
        )
    except ValueError as exc:
        message = str(exc)
        if "抽卡缓存" not in message and "没有找到这条段落链" not in message:
            raise
        memory_chain = []

    memory_by_index = {int(item.index): item for item in memory_chain}
    if not requested_indices:
        if memory_chain:
            requested_indices = [int(item.index) for item in memory_chain]
        elif int(expected_count or 0) > 0:
            requested_indices = list(range(1, int(expected_count) + 1))

    resolved_directory = _sequence_segment_output_directory(directory)
    disk_map = _sequence_scan_disk_segments(resolved_directory, requested_indices or None)

    chain: list[MiniMaxH3SequenceSegment] = []
    still_missing: list[str] = []
    for index in requested_indices:
        hit = memory_by_index.get(index)
        if hit is not None:
            chain.append(hit)
            continue
        disk_path = disk_map.get(index)
        if disk_path:
            chain.append(
                MiniMaxH3SequenceSegment(
                    config=None,
                    sample=None,
                    index=index,
                    disk_path=disk_path,
                    cache_scope=str(scope),
                    chain_key=str(chain_key),
                )
            )
            continue
        still_missing.append(f"第 {index} 段")

    if not requested_indices:
        for item in memory_chain:
            if int(item.index) not in {int(seg.index) for seg in chain}:
                chain.append(item)
    chain.sort(key=lambda item: int(item.index))

    missing_labels: list[str] = []
    # 序号缺失标签若已被磁盘兜底段补上就不再列出；节点标签无法映射序号，保留。
    memory_node_missing = [label for label in memory_missing if not label.startswith("第 ")]
    for label in [*memory_node_missing, *still_missing]:
        if label not in missing_labels:
            missing_labels.append(label)

    if not chain:
        raise ValueError(
            "抽卡缓存和分段目录里都没有可合成的段落"
            f"（缺失：{'、'.join(missing_labels) if missing_labels else '未知'}）。"
            "请先生成需要的段落，或确认全局节点的「分段视频保存路径」下保留了分段 MP4。"
        )

    disk_recovery = (
        not memory_chain
        and bool(chain)
        and all(getattr(seg, "disk_path", "") for seg in chain)
    )
    return chain, missing_labels, disk_recovery


def _sequence_concat_disk_segments(paths: list[str]) -> Any:
    """把落盘的分段 MP4 按顺序直接拼成成片（重启 / 崩溃恢复兜底，不走 VAE 解码）。"""
    if not paths:
        raise ValueError("磁盘恢复合成没有可用的分段视频")
    temp_root = folder_paths.get_temp_directory()
    os.makedirs(temp_root, exist_ok=True)
    temp_dir = tempfile.mkdtemp(prefix="minimax_h3_disk_recover_", dir=temp_root)
    list_path = os.path.join(temp_dir, "concat.txt")
    output_path = os.path.join(temp_dir, "recovered.mp4")
    with open(list_path, "w", encoding="utf-8") as handle:
        for path in paths:
            escaped = os.path.abspath(path).replace("'", "'\\''")
            handle.write(f"file '{escaped}'\n")
    args = [
        _segment_ffmpeg_path(), "-y", "-hide_banner", "-loglevel", "error",
        "-fflags", "+genpts", "-f", "concat", "-safe", "0", "-i", list_path,
        "-map", "0:v:0?", "-map", "0:a:0?",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
        "-pix_fmt", "yuv420p", "-c:a", "aac",
        "-movflags", "+faststart", output_path,
    ]
    process = subprocess.run(
        args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )
    if process.returncode != 0:
        detail = (process.stderr or process.stdout or "").strip()
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise RuntimeError(f"FFmpeg 磁盘恢复拼接失败：{detail[-2000:]}")
    video = InputImpl.VideoFromFile(output_path)
    setattr(video, "_h3_stream_temp_dir", temp_dir)
    weakref.finalize(video, _segment_cleanup_temp_dir, temp_dir)
    return video


def _sequence_same_audio(left: Any, right: Any) -> bool:
    """两条驱动音轨是不是同一条（数字人模式下整条链必须共用一条）。"""
    a = left.get("waveform") if isinstance(left, Mapping) else None
    b = right.get("waveform") if isinstance(right, Mapping) else None
    if not isinstance(a, torch.Tensor) or not isinstance(b, torch.Tensor):
        return False
    if tuple(a.shape) != tuple(b.shape) or _audio_sample_rate(left) != _audio_sample_rate(right):
        return False
    return bool(torch.equal(a, b))


class MiniMaxH3EasySequenceGlobal:
    """AICG3D H3 智能短剧台

    一条线喂给所有「视频段落」：分辨率、宽高比、帧率、显存收尾策略、采样参数，
    以及段落之间的衔接帧数。段落可以只用一个，也可以无限往下接。
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "build_config"
    RETURN_TYPES = (SEQUENCE_CONFIG_TYPE,)
    RETURN_NAMES = ("sequence_config",)
    DESCRIPTION = (
        "智能短剧台：统一管理镜头时间轴、分辨率、帧率、显存收尾、采样参数和 5 / 22 / 39 / 56 帧跨段衔接。"
        "输出 sequence_config，自动驱动整条视频段落链；最终合成同时给出接缝检测报告。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "h3_bundle": ("MINIMAX_H3_BUNDLE",),
                "resolution": (
                    list(RESOLUTION_MEGAPIXELS),
                    {
                        "default": RESOLUTION_480,
                        "tooltip": (
                            "所有段落共用的画布分辨率（没有自定义档）：宽高由分辨率 + 宽高比自动算出，"
                            "节点上只读显示，不用手填。"
                        ),
                    },
                ),
                "aspect_ratio": (
                    list(ASPECT_RATIOS),
                    {
                        "default": ASPECT_WIDESCREEN,
                        "tooltip": "所有段落共用的宽高比，算出来的画布尺寸显示在这两行下面。",
                    },
                ),
                "fps": (
                    "FLOAT",
                    {
                        "default": 24.0,
                        "min": 24.0,
                        "max": 24.0,
                        "step": 1.0,
                        "tooltip": "MiniMax H3 原生 24fps，锁定不可改（所有段落共用）。",
                    },
                ),
                "handoff_frames": (
                    "INT",
                    {
                        "default": SEQUENCE_HANDOFF_DEFAULT_FRAMES,
                        "min": SEQUENCE_HANDOFF_MIN_FRAMES,
                        "max": SEQUENCE_HANDOFF_MAX_FRAMES,
                        "step": 1,
                        "tooltip": (
                            "每段开头要接住上一段结尾多少帧画面："
                            "H3 使用固定时间栅格，当前面板开放 5 / 22 / 39 / 56 四档："
                            "填 1~5 用 5 帧，6~22 用 22 帧，23~39 用 39 帧，40~56 用 56 帧（越长越稳、越慢）。"
                        ),
                    },
                ),
                "handoff_mode": (
                    list(SEQUENCE_HANDOFF_CHOICES),
                    {
                        "default": SEQUENCE_HANDOFF_LATENT,
                        "tooltip": (
                            "衔接方式：尾帧续写（latent）= 直接把上一段尾部的 latent 当上下文，"
                            "无损、最快，Motion Context 同款；"
                            "尾帧画面（RGB）= 把上一段尾部画面重新编码成 Guide，画面更贴但多一次解码。"
                        ),
                    },
                ),
                "ref_image_size": (
                    [REF_IMAGE_MATCH, REF_IMAGE_1K, REF_IMAGE_15K, REF_IMAGE_2K, REF_IMAGE_ORIGINAL],
                    {"default": REF_IMAGE_1K},
                ),
                "sampler_name": (comfy.samplers.SAMPLER_NAMES, {"default": "euler"}),
                "scheduler": (comfy.samplers.SCHEDULER_NAMES, {"default": "normal"}),
                "steps": ("INT", {"default": 20, "min": 1, "max": 10000}),
                "denoise": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
                "vram_policy": (
                    list(RENDER_CLEANUP_CHOICES),
                    {
                        "default": RENDER_CLEANUP_CACHE,
                        "tooltip": (
                            "每个段落跑完的显存收尾："
                            "释放缓存（推荐）= 把 PyTorch 缓存的显存还给驱动并回收内存，模型留在显存里，下一段接着跑最快；"
                            "卸载模型 = 占用最低，但每段都要重新加载权重，长片会很慢；"
                            "不处理 = 保持 ComfyUI 默认行为。"
                        ),
                    },
                ),
                "sample_preview": (
                    list(RENDER_PREVIEW_CHOICES),
                    {
                        "default": RENDER_PREVIEW_OFF,
                        "tooltip": (
                            "开：采样时每一步都把中间结果走 ComfyUI 原生预览通道推给前端，"
                            "正在采样的那一段节点上能实时看到画面；关：只留底部进度条。"
                        ),
                    },
                ),
                "preview_interval": (
                    "INT",
                    {
                        "default": RENDER_PREVIEW_INTERVAL,
                        "min": 1,
                        "max": 1000,
                        "step": 1,
                        "tooltip": "每隔多少步推一张采样预览（1 = 每步都推）。调大能省预览解码开销。",
                    },
                ),
                # 只在前端用的入口：点一行就把「提示词优化设置」面板打开（优化方式 / API 地址 /
                # API Key / 模型名 / 本地模型都在里面）。段落提示词框里的 ✦ 用的就是这份设置，
                # 放在这里是因为这套工作流里没有主节点，别处找不到模型配置。
                "prompt_optimizer_settings": (
                    "BOOLEAN",
                    {
                        "default": False,
                        "tooltip": (
                            "点这一行打开「提示词优化设置」：优化方式（API / 本地模型）、API 地址、"
                            "API Key、模型名、本地模型都在这里配。"
                        ),
                    },
                ),
                # 放在最后一位：老工作流里全局设置是按位置存值的，插在中间会把
                # 后面每个控件都读错一行。音频模式只影响音频，放末尾最安全。
                "audio_mode": (
                    list(SEQUENCE_AUDIO_CHOICES),
                    {
                        "default": SEQUENCE_AUDIO_GENERATED,
                        "tooltip": (
                            "生成音频 = 每段自己出声音（默认）；"
                            "数字人（锁定音频）= 素材库里那一条音频当驱动音轨，"
                            "按整条时间轴切片后锁进每一段（音频不参与去噪、生成的画面跟着音频走），"
                            "最终成片也用这条音轨。素材库里没有音频时自动按「生成音频」跑。"
                        ),
                    },
                ),
                # 放在最后一位：老工作流里全局设置是按位置存值的，插在中间会把后面每个控件读错一行。
                "vram_tier": (
                    list(VRAM_TIER_CHOICES),
                    {
                        "default": VRAM_TIER_AUTO,
                        "tooltip": (
                            "显存档位：按显卡显存选一档，档位会自己把画布上限、显存释放时机、"
                            "采样预览开销调到这一档跑得完的程度。"
                            "自动（按显卡）= 读一次显卡总显存自己选；"
                            "16G = 不做额外限制（原来的行为）；"
                            "12G = 画布上限 720P、采样前卸编码器、解码前卸主干、预览间隔 ≥2；"
                            "8G = 画布上限 480P，另外预览走轻量 RGB 因子、衔接强制按 latent 跑。"
                            "想跑更大分辨率就把档位往上调。"
                        ),
                    },
                ),
                # 放在最后一位，旧工作流的位置参数不会被新控件顶错行。
                "exposure_lock": (
                    list(SEQUENCE_EXPOSURE_LOCK_CHOICES),
                    {
                        "default": SEQUENCE_EXPOSURE_LOCK_ON,
                        "tooltip": (
                            "接缝亮度匹配：开头 12 帧匹配上一段尾帧的低频色光，12 帧加性亮度平滑过渡，"
                            "整段校正限制在 ±0.04；同镜头的一帧接缝跳变会做轻微运动桥接。"
                            "硬切用低频差与画面结构差双判定保护，避免把镜头切换误平滑。"
                            "关闭则完全不改画面，但最终合成仍会输出检测报告。"
                        ),
                    },
                ),
                "keep_full": (
                    "BOOLEAN",
                    {
                        "default": True,
                        "tooltip": (
                            "对应工作台「保完整」。尾帧画面（RGB）引导时，每段会保留对齐网格多出的约 12 帧，"
                            "成片会略长于界面秒数，但句尾和接缝更稳；关闭则严格裁齐界面时长。"
                        ),
                    },
                ),
                "segment_output_directory": (
                    "STRING",
                    {
                        "default": "",
                        "multiline": False,
                        "tooltip": (
                            "每一段完成后，把可查看的独立 MP4 保存到这里。留空 = "
                            "ComfyUI/output/AICG3D_H3_segments；可填绝对路径，例如 "
                            "D:\\AICG3D\\分段缓存。最终合成仍使用内存中的高质量段落，不会拿这些预览文件重拼。"
                        ),
                    },
                ),
                "segment_cleanup_policy": (
                    list(SEQUENCE_SEGMENT_CLEANUP_CHOICES),
                    {
                        "default": SEQUENCE_SEGMENT_CLEANUP_PROMPT,
                        "tooltip": (
                            "最终视频成功合成后如何处理本次生成的分段 MP4："
                            "提示删除 = 弹窗询问；自动删除 = 成功合成后直接删；"
                            "保留分段视频 = 不删除。只会删除插件记录的本条段落链文件，不会清空整个目录。"
                        ),
                    },
                ),
                # 放在最后一位：老工作流里全局设置按位置存值，新控件追加在末尾不会顶错行。
                "soundtrack_override": (
                    "BOOLEAN",
                    {
                        "default": False,
                        "tooltip": (
                            "共享音轨贴轨：开启后，素材库里那条音频贯穿整条段落链——"
                            "每段采样不再把它当参考音频（省掉音频参考编码和每步注意力），"
                            "最终合成直接按整条时间轴把这条原曲贴进成片；各段模型生成的对白/音效不再进成片。"
                            "关闭（默认）= 维持原来的生成音频流程。需要画面跟声音对口型的对白场景请保持关闭。"
                        ),
                    },
                ),
                # 放在最后一位：老工作流里全局设置按位置存值，新控件追加在末尾不会顶错行。
                "cfg": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.0,
                        "max": 30.0,
                        "step": 0.1,
                        "tooltip": (
                            "正/负提示词引导强度，所有段落共用。1.0 = 只跑正向条件（旧版行为，最快）；"
                            "大于 1 且接了「negative」才启用真 CFG，每步多跑一遍模型，速度约减半。"
                        ),
                    },
                ),
            },
            "optional": {
                "model": ("MODEL",),
                "negative": (
                    "CONDITIONING",
                    {
                        "tooltip": (
                            "可选。负向条件（要排除的内容），所有段落共用；"
                            "配上 cfg > 1 才真正生效。不接就按单条件跑。"
                        ),
                    },
                ),
                "sampler": (
                    "SAMPLER",
                    {
                        "tooltip": (
                            "可选的外部采样器，例如 DMAD Sampler（re-noise）。连接后覆盖下面的采样器名称。"
                        ),
                    },
                ),
                "sigmas": (
                    "SIGMAS",
                    {
                        "tooltip": (
                            "可选的外部 Sigma 调度，例如 DMAD Sigmas。连接后覆盖调度器名称、步数与 denoise 截断。"
                        ),
                    },
                ),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        keys = (
            "resolution", "aspect_ratio", "fps",
            "handoff_frames", "handoff_mode", "ref_image_size",
            "sampler_name", "scheduler", "steps", "denoise",
            "vram_policy", "sample_preview", "preview_interval",
            "audio_mode", "vram_tier",
            "exposure_lock",
            "keep_full",
            "segment_output_directory",
            "segment_cleanup_policy",
            "soundtrack_override",
            "cfg",
            "sampler", "sigmas",
        )
        return "|".join(str(kwargs.get(key, "")) for key in keys)

    @classmethod
    def build_config(
        cls,
        h3_bundle,
        resolution,
        aspect_ratio,
        fps,
        handoff_frames,
        handoff_mode,
        ref_image_size,
        sampler_name,
        scheduler,
        steps,
        denoise,
        vram_policy,
        sample_preview,
        preview_interval,
        prompt_optimizer_settings=False,
        audio_mode=SEQUENCE_AUDIO_GENERATED,
        vram_tier=VRAM_TIER_AUTO,
        exposure_lock=SEQUENCE_EXPOSURE_LOCK_ON,
        keep_full=True,
        segment_output_directory="",
        segment_cleanup_policy=SEQUENCE_SEGMENT_CLEANUP_PROMPT,
        soundtrack_override=False,
        cfg=1.0,
        model=None,
        negative=None,
        sampler=None,
        sigmas=None,
    ):
        if not isinstance(h3_bundle, MiniMaxH3Bundle):
            raise ValueError("请把 MiniMax H3 Aicg 加载器的「模型组合」接到 h3_bundle")
        # 显存档位先解析：画布分辨率要按档位上限收一下，后面每一项策略都跟着它走。
        vram_profile = _resolve_vram_profile(vram_tier)
        resolution = _clamp_resolution_to_profile(resolution, vram_profile)
        # 宽高由分辨率 + 宽高比算出（跟主节点预设画布同一套算法），前端只读显示同一个结果。
        width, height = _canvas_dimensions(resolution, aspect_ratio, 0, 0)
        mode = str(handoff_mode or SEQUENCE_HANDOFF_LATENT)
        continuity_mode = (
            CONTEXT_CONTINUITY_GUIDE if mode == SEQUENCE_HANDOFF_RGB else CONTEXT_CONTINUITY_LATENT
        )
        # 面板上是中文标签，内部统一收敛成 CONTEXT_AUDIO_* 常量。
        resolved_audio_mode = (
            CONTEXT_AUDIO_DIGITAL_HUMAN
            if str(audio_mode or SEQUENCE_AUDIO_GENERATED) == SEQUENCE_AUDIO_DIGITAL_HUMAN
            else CONTEXT_AUDIO_GENERATED
        )
        resolved_handoff = max(
            SEQUENCE_HANDOFF_MIN_FRAMES,
            min(SEQUENCE_HANDOFF_MAX_FRAMES, int(handoff_frames or SEQUENCE_HANDOFF_DEFAULT_FRAMES)),
        )
        resolved_segment_directory = _ensure_sequence_segment_output_directory(
            segment_output_directory
        )
        resolved_cleanup_policy = (
            str(segment_cleanup_policy or SEQUENCE_SEGMENT_CLEANUP_PROMPT)
            if str(segment_cleanup_policy or "").strip() in SEQUENCE_SEGMENT_CLEANUP_CHOICES
            else SEQUENCE_SEGMENT_CLEANUP_PROMPT
        )
        config = MiniMaxH3SequenceConfig(
            bundle=h3_bundle,
            resolution=str(resolution),
            aspect_ratio=str(aspect_ratio),
            width=int(width),
            height=int(height),
            fps=float(fps or h3.FPS),
            handoff_frames=resolved_handoff,
            context_frames=_sequence_handoff_context_frames(resolved_handoff),
            continuity_mode=continuity_mode,
            ref_image_size=str(ref_image_size or REF_IMAGE_1K),
            sampler_name=str(sampler_name or "euler"),
            scheduler=str(scheduler or "normal"),
            steps=max(1, int(steps or 1)),
            denoise=min(1.0, max(0.0, float(denoise))),
            cleanup=str(vram_policy or RENDER_CLEANUP_CACHE),
            sample_preview=str(sample_preview or RENDER_PREVIEW_OFF),
            preview_interval=max(1, int(preview_interval or RENDER_PREVIEW_INTERVAL)),
            audio_mode=resolved_audio_mode,
            vram=vram_profile,
            exposure_lock=(
                SEQUENCE_EXPOSURE_LOCK_OFF
                if str(exposure_lock or SEQUENCE_EXPOSURE_LOCK_ON) == SEQUENCE_EXPOSURE_LOCK_OFF
                else SEQUENCE_EXPOSURE_LOCK_ON
            ),
            keep_full=bool(keep_full),
            model=model,
            sampler=sampler,
            sigmas=sigmas,
            segment_output_directory=resolved_segment_directory,
            segment_cleanup_policy=resolved_cleanup_policy,
            soundtrack_override=bool(soundtrack_override),
            negative=negative,
            cfg=min(30.0, max(0.0, float(cfg if cfg is not None else 1.0))),
        )
        print(
            f"[MiniMax H3 Aicg] 顺序生成全局设置：{config.width}x{config.height}"
            f" @{config.fps:g}fps，衔接 {config.handoff_frames} 帧"
            f"（原生栅格 {config.context_frames} 帧 / {mode}），每段收尾「{config.cleanup}」，"
            f"音频「{SEQUENCE_AUDIO_DIGITAL_HUMAN if resolved_audio_mode == CONTEXT_AUDIO_DIGITAL_HUMAN else SEQUENCE_AUDIO_GENERATED}」，"
            f"显存档位「{vram_profile.label}」（{vram_profile.summary()}）。"
            f"接缝处理「{config.exposure_lock}」；"
            f"保完整「{'开' if config.keep_full else '关'}」；"
            f"分段保存「{config.segment_output_directory}」；"
            f"分段清理「{config.segment_cleanup_policy}」；"
            f"外部采样器「{'已连接' if config.sampler is not None else '未连接'}」；"
            f"外部 Sigmas「{'已连接' if config.sigmas is not None else '未连接'}」；"
            f"共享音轨贴轨「{'开' if config.soundtrack_override else '关'}」。"
        )
        # 非 16G 档会主动降级（压画布 / 卸编码器 / 强制 latent 衔接），
        # 明确打成警告，不让用户以为这些限制是自己的设置丢了。
        if vram_profile.tier != VRAM_TIER_16:
            degraded = []
            if vram_profile.max_resolution:
                degraded.append(f"画布上限压到 {vram_profile.max_resolution}")
            if not vram_profile.allow_rgb_handoff:
                degraded.append("衔接只能用「尾帧续写（latent）」，选 RGB 会被改掉")
            if vram_profile.unload_encoder_after_conditioning:
                degraded.append("采样前把文本编码器放回内存")
            if vram_profile.unload_before_decode:
                degraded.append("解码前把主干请出显存")
            if vram_profile.preview_interval_min > 1:
                degraded.append(f"采样预览间隔至少 {vram_profile.preview_interval_min} 步")
            print(
                f"[MiniMax H3 Aicg][警告] 显存档位「{vram_profile.label}」会主动降级："
                f"{'；'.join(degraded)}。这不是报错，是这一档的省显存策略；"
                "想要全功能就把「显存档位」调到 16G。",
                flush=True,
            )
        return (config,)




def _normalize_sequence_guide_frame(value: Any, inline_state: Any) -> tuple[int, Any]:
    """Repair older workflows that shifted the inline media JSON into frame_idx."""
    candidate = value
    if isinstance(candidate, str) and candidate.strip().startswith("{"):
        try:
            candidate = json.loads(candidate)
        except (TypeError, ValueError):
            candidate = value
    if isinstance(candidate, Mapping) and any(
        isinstance(candidate.get(key), list) for key in ("images", "audios", "videos")
    ):
        recovered_state = inline_state if str(inline_state or "").strip() else value
        return 0, recovered_state
    try:
        frame_idx = int(float(value or 0))
    except (TypeError, ValueError, OverflowError):
        frame_idx = 0
    return frame_idx, inline_state


class MiniMaxH3EasySequenceSegment:
    """AICG3D 视频段落（可无限增减）

    每一段一个节点：填提示词、秒数、种子，需要参考图/参考视频就从资源库接 ``media``。
    把上一段的 ``segment`` 接到本节点的 ``previous_segment``，就自动接住它的结尾帧继续往下拍。
    采样完这一段就把显存收尾一次，再交给下一段；只接一段也算完整流程。
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "sample_segment"
    RETURN_TYPES = (SEQUENCE_SEGMENT_TYPE,)
    RETURN_NAMES = ("segment",)
    # 允许“抽卡时段”把这一个段落作为本次执行的目标；普通完整运行时它仍会
    # 作为最终合成节点的依赖被正常调度。
    OUTPUT_NODE = True
    DESCRIPTION = (
        "顺序生成的一段视频。接上一条「视频段落」的 segment 即可无限往下接；"
        "第一段不接 previous_segment。段落之间自动衔接上一段的结尾帧（帧数在全局设置里调）。"
        "全局设置顺着 previous_segment 继承；每段可以用节点内嵌资源库选择独立素材，"
        "没有独立素材时沿用上一段，也可以继续外接资源库 Bundle。"
        "需要固定本段画面或声音时，可连接 guide_image / guide_audio 并设置 guide_frame_idx。"
        "本段采样与解码完成后会直接在节点内显示视频预览，不提供独立视频输出口。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        optional = {
            # 全局设置只在第 1 段接一次，后面的段落顺着 previous_segment 继承同一份配置：
            # 画布上就只剩「段落 → 段落」一条线，段数再多也不会织成蜘蛛网。
            "sequence_config": (SEQUENCE_CONFIG_TYPE,),
            "previous_segment": (SEQUENCE_SEGMENT_TYPE,),
            "voice_cast": (
                CHARACTER_VOICE_CAST_TYPE,
                {"tooltip": "可选。连接「MiniMax H3 Aicg 角色音色库」；后续段落会自动继承。"},
            ),
            "media": ("*",),
            "inline_media_state": ("STRING", {"default": "", "multiline": False}),
            "guide_image": (
                "IMAGE",
                {
                    "tooltip": (
                        "可选。把图片或视频帧批次作为原生 MiniMax H3 引导，"
                        "锚定到本段 guide_frame_idx 指定的位置。"
                    ),
                },
            ),
            "guide_audio": (
                "AUDIO",
                {
                    "tooltip": (
                        "可选。把音频作为原生 H3 引导，与 guide_image 共用同一个起始帧；"
                        "数字人锁音模式不能同时使用。"
                    ),
                },
            ),
        }
        for index in range(1, SEGMENT_MAX_MEDIA + 1):
            optional[f"media_{index}"] = ("*", {"hidden": True})
            optional[f"media_type_{index}"] = ("STRING", {"default": "", "hidden": True})
        # 由前端注入，用来隔离不同工作流/不同副本的单段抽卡缓存；不可见。
        optional["sequence_scope"] = ("STRING", {"default": "", "hidden": True})
        optional["draw_previous_from_cache"] = ("BOOLEAN", {"default": False, "hidden": True})
        optional["draw_previous_scope"] = ("STRING", {"default": "", "hidden": True})
        optional["draw_previous_chain_key"] = ("STRING", {"default": "", "hidden": True})
        optional["draw_previous_node_id"] = ("STRING", {"default": "", "hidden": True})
        optional["draw_previous_index"] = (
            "INT",
            {"default": 0, "min": 0, "max": 100000, "hidden": True},
        )
        # 放在所有控件最后：旧工作流存的是前 12 个值，第 13 个走默认值，不会错位。
        optional["inherit_previous_media"] = (
            "BOOLEAN",
            {
                "default": True,
                "tooltip": (
                    "本段没填素材时，是否沿用上一段用过的素材。默认开启（与旧版行为一致）。"
                    "关掉后，本段没填素材就按纯文字出片，不会再悄悄借用上一段的参考图/视频/音频。"
                ),
            },
        )
        # 同样放在最后一位：接上「分段提示词解析」的「全部分段」，本段按序号自动取自己那一段。
        optional["prompt_segments"] = (
            PROMPT_SEGMENTS_TYPE,
            {
                "tooltip": (
                    "可选。接「AICG3D 分段提示词解析」的「全部分段」输出：第 1 段取第 1 条、"
                    "第 2 段取第 2 条……提示词会自动覆盖节点里的手写内容，秒数按解析节点的「秒数模式」给。"
                    "分段不够长时，本段退回用手写提示词并打日志。"
                ),
            },
        )
        return {
            "required": {
                "prompt": ("STRING", {"multiline": True, "dynamicPrompts": True, "default": ""}),
                "seconds": (
                    "FLOAT",
                    {"default": 5.0, "min": MIN_SECONDS, "max": MAX_SECONDS, "step": 0.1},
                ),
                "seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": -1,
                        "max": 4294967295,
                        "control_after_generate": True,
                        "tooltip": (
                            "这一段自己的噪声种子；0 或 -1 = 每次随机。"
                            "本次实际用到的种子会打在采样日志「seed=…」里，复制回来即可复现同一段。"
                        ),
                    },
                ),
                "guide_frame_idx": (
                    "INT",
                    {
                        "default": 0,
                        "min": -9999,
                        "max": 9999,
                        "tooltip": (
                            "引导锚定位置：0 = 本段正片第一帧，正数排在本段正片之后，"
                            "-1 = 本段最后一帧。只有连接引导图片或音频时生效。"
                        ),
                    },
                ),
            },
            "optional": optional,
            "hidden": {
                "extra_pnginfo": "EXTRA_PNGINFO",
                "unique_id": "UNIQUE_ID",
            },
        }

    @classmethod
    def _previous_state(cls, config: MiniMaxH3SequenceConfig, previous: Any, index: int):
        """取出上一段需要的东西：Motion Context 尾帧 latent / RGB 尾帧；两者都是 CPU 张量。"""
        state = {
            "motion_tail_latent": None,
            "tail_frames": None,
            "audio_reference": None,
        }
        if previous is None:
            return state
        sample = previous.sample
        state["motion_tail_latent"] = sample.motion_context_tail_latent
        full_latent = _segment_pack_latent(sample.video_latent, sample.audio_latent)
        try:
            full_video, _full_audio = _segment_latent_streams(full_latent)
            if config.continuity_mode == CONTEXT_CONTINUITY_GUIDE:
                profile = _sequence_vram_profile(config)
                if profile.unload_before_decode:
                    # 整段解码是显存峰值之一：先把主干放回去，解完下一段再自动加载。
                    _release_bundle_models(config.bundle, "RGB 尾帧解码", profile)
                images = nodes.VAEDecode().decode(config.bundle.video_vae, full_latent)[0]
                output_frames = max(5, int(sample.output_frames or sample.delivery_frames))
                delivered = images[
                    int(sample.head_frames):int(sample.head_frames) + output_frames
                ].detach().to("cpu").contiguous()
                keep = min(int(config.context_frames), int(delivered.shape[0]))
                state["tail_frames"] = delivered[-keep:].contiguous()
                del images, delivered
            elif state["motion_tail_latent"] is None:
                state["motion_tail_latent"] = _segment_motion_context_tail_from_latent(
                    full_video, config.context_frames
                )
            state["audio_reference"] = _segment_context_audio_reference(
                full_latent,
                int(sample.head_frames + sample.delivery_frames),
                config.context_frames,
            )
        finally:
            del full_latent
        print(
            f"[MiniMax H3 Aicg] 视频段落 {index}：已接住第 {previous.index} 段的结尾"
            f"（{config.context_frames} 帧 / {config.continuity_mode}）"
        )
        return state

    @staticmethod
    def _temporary_video_preview_from_file(source: str, prefix: str, width: int, height: int) -> dict[str, Any]:
        folder, name, counter, subfolder, _ = folder_paths.get_save_image_path(
            str(prefix or "AICG3D_video_preview"),
            folder_paths.get_temp_directory(),
            int(width),
            int(height),
        )
        os.makedirs(folder, exist_ok=True)
        filename = f"{name}_{counter:05}_.mp4"
        target = os.path.join(folder, filename)
        shutil.copyfile(source, target)
        return {"filename": filename, "subfolder": subfolder, "type": "temp"}

    @classmethod
    def _save_segment_video(
        cls,
        video: Any,
        config: MiniMaxH3SequenceConfig,
        index: int,
        cache_scope: str,
        chain_key: str,
    ) -> tuple[dict[str, Any], str]:
        """Encode once into the selected folder, then copy a lightweight /view preview."""
        width, height = video.get_dimensions()
        directory = _ensure_sequence_segment_output_directory(
            getattr(config, "segment_output_directory", "")
        )
        digest = hashlib.sha1(
            f"{cache_scope}|{chain_key}|{index}|{time.time_ns()}".encode("utf-8")
        ).hexdigest()[:10]
        stamp = time.strftime("%Y%m%d_%H%M%S", time.localtime())
        filename = (
            f"{_SEQUENCE_SEGMENT_FILE_PREFIX}{int(index):04d}_{stamp}_{digest}"
            f"{_SEQUENCE_SEGMENT_FILE_SUFFIX}"
        )
        persistent_path = os.path.join(directory, filename)
        try:
            video.save_to(
                persistent_path,
                format=Types.VideoContainer.MP4,
                codec="auto",
                preset="ultrafast",
            )
            _sequence_track_segment_file(cache_scope, chain_key, index, persistent_path)
            preview = cls._temporary_video_preview_from_file(
                persistent_path,
                f"AICG3D_segment_{index:03d}_final",
                int(width),
                int(height),
            )
        except Exception:
            try:
                if os.path.isfile(persistent_path):
                    os.remove(persistent_path)
            except OSError:
                pass
            raise
        preview["persistent_path"] = persistent_path
        preview["segment_directory"] = directory
        return preview, persistent_path

    @classmethod
    def _deliver_sample_video(
        cls,
        config: MiniMaxH3SequenceConfig,
        sample: MiniMaxH3SegmentSample,
        index: int,
        timeline_start: int,
        source_audio: Mapping[str, Any] | None,
        reason: str,
    ):
        """Decode one stored segment sample into an optional standalone VIDEO."""
        if not isinstance(sample, MiniMaxH3SegmentSample):
            raise RuntimeError(f"视频段落 {index} 没有可解码的采样数据")
        profile = _sequence_vram_profile(config)
        if profile.unload_before_decode:
            _release_bundle_models(config.bundle, reason, profile)
        latent = _segment_pack_latent(sample.video_latent, sample.audio_latent)
        try:
            decoded = nodes.VAEDecode().decode(config.bundle.video_vae, latent)[0]
            if not isinstance(decoded, torch.Tensor) or decoded.ndim != 4 or decoded.shape[0] == 0:
                raise RuntimeError(f"视频段落 {index} 没有解码出可用画面")
            output_frames = max(5, int(sample.output_frames or sample.delivery_frames))
            start = max(0, int(sample.head_frames))
            end = min(int(decoded.shape[0]), start + output_frames)
            frames = decoded[start:end, ..., :3].detach().to(device="cpu", dtype=torch.float32).contiguous()
            if frames.shape[0] <= 0:
                raise RuntimeError(f"视频段落 {index} 的交付帧范围为空")
            if source_audio is not None:
                audio = _segment_trim_audio(source_audio, int(timeline_start), int(frames.shape[0]))
            else:
                decoded_audio = nodes_audio.vae_decode_audio(config.bundle.audio_vae, latent)
                audio = _segment_trim_audio(decoded_audio, start, int(frames.shape[0]))
            return InputImpl.VideoFromComponents(
                Types.VideoComponents(
                    images=frames,
                    audio=audio,
                    frame_rate=Fraction(str(float(config.fps or h3.FPS))),
                )
            )
        finally:
            del latent

    @classmethod
    def _deliver_video(cls, config: MiniMaxH3SequenceConfig, result: "MiniMaxH3SequenceSegment"):
        return cls._deliver_sample_video(
            config,
            result.sample,
            int(result.index),
            int(result.timeline_start),
            result.source_audio,
            "本段视频输出解码",
        )

    @classmethod
    def sample_segment(
        cls,
        sequence_config=None,
        prompt="",
        seconds=5.0,
        seed=0,
        guide_frame_idx=0,
        previous_segment=None,
        voice_cast=None,
        guide_image=None,
        guide_audio=None,
        sequence_scope="",
        draw_previous_from_cache=False,
        draw_previous_scope="",
        draw_previous_chain_key="",
        draw_previous_node_id="",
        draw_previous_index=0,
        inherit_previous_media=True,
        prompt_segments=None,
        extra_pnginfo=None,
        unique_id=None,
        **kwargs,
    ):
        inline_state_value = kwargs.pop("inline_media_state", "")
        cache_scope = _sequence_runtime_scope(extra_pnginfo, sequence_scope)
        node_id = str(unique_id or "")
        guide_frame_idx, inline_state_value = _normalize_sequence_guide_frame(
            guide_frame_idx, inline_state_value
        )
        use_cached_previous = draw_previous_from_cache is True or str(draw_previous_from_cache).strip().lower() in {"1", "true", "yes", "on"}
        if use_cached_previous and previous_segment is not None:
            if previous_segment != "__aicg3d_cached_previous__":
                raise ValueError("单段抽卡的上一段缓存标记不正确，请重新点击当前段落的“抽卡时段”")
            previous_index = int(draw_previous_index or 0)
            previous_chain_key = str(draw_previous_chain_key or "").strip()
            previous_node_id = str(draw_previous_node_id or "").strip()
            if (previous_index <= 0 and not previous_node_id) or not previous_chain_key:
                raise ValueError("单段抽卡缺少上一段缓存索引，请重新点击当前段落的“抽卡时段”")
            previous_scope = _sequence_runtime_scope(
                extra_pnginfo, draw_previous_scope or sequence_scope
            )
            previous_segment = (
                _sequence_cache_read_by_node(
                    previous_scope,
                    previous_chain_key,
                    previous_node_id,
                )
                if previous_node_id
                else _sequence_cache_read(
                    previous_scope,
                    previous_chain_key,
                    previous_index,
                )
            )
            if previous_segment is None:
                raise ValueError(
                    f"找不到上一有效段落（节点 {previous_node_id or previous_index}）的可用缓存。"
                    "请先完整运行一次整条段落链，"
                    "再进行单段抽卡；重启 ComfyUI 后也需要重新完整运行一次。"
                )
        if previous_segment is not None and not isinstance(previous_segment, MiniMaxH3SequenceSegment):
            raise ValueError("previous_segment 只能接本插件「视频段落」节点的 segment 输出")
        # 全局设置只在第 1 段接：后面的段落顺着 previous_segment 用同一份配置。
        config = sequence_config
        if config is None and previous_segment is not None:
            config = previous_segment.config
        if not isinstance(config, MiniMaxH3SequenceConfig):
            raise ValueError(
                "请把「无限段落顺序生成（全局设置）」的 sequence_config 接到第 1 段的这个节点"
            )

        bundle = config.bundle
        if not isinstance(bundle, MiniMaxH3Bundle):
            raise ValueError("全局设置里没有可用的 MiniMax H3 模型组合")
        index = 1 if previous_segment is None else int(previous_segment.index) + 1
        chain_key = (
            str(getattr(previous_segment, "chain_key", "") or getattr(previous_segment, "node_id", ""))
            if previous_segment is not None
            else node_id
        )
        chain_key = chain_key or f"segment:{index}"
        position = index - 1
        # 「AICG3D 分段提示词解析」的「全部分段」可以直接接进来：
        # 本段按自己的序号取对应那一段，秒数按解析节点的「秒数模式」给。
        if prompt_segments is not None:
            from aicg3d.prompt_split import AICG3DPromptSegments

            if not isinstance(prompt_segments, AICG3DPromptSegments):
                raise ValueError(
                    "prompt_segments 只能接「AICG3D 分段提示词解析」的「全部分段」输出"
                )
            picked_text = prompt_segments.text_for(index)
            if picked_text is None:
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：分段结果只有 {len(prompt_segments)} 段，"
                    f"没有第 {index} 段，本段改用手写提示词。",
                    flush=True,
                )
            else:
                prompt = picked_text
                picked_seconds = prompt_segments.seconds_for(index)
                if picked_seconds is not None:
                    seconds = float(min(max(float(picked_seconds), MIN_SECONDS), MAX_SECONDS))
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：提示词取自分段解析第 "
                    f"{index}/{len(prompt_segments)} 段"
                    + (
                        f"，秒数 {float(seconds):.1f}s。"
                        if picked_seconds is not None
                        else "，秒数保持节点设置。"
                    ),
                    flush=True,
                )
        # 这一段在整条时间轴上的起点：前面每一段交付的帧数之和。
        timeline_start = 0 if previous_segment is None else (
            int(previous_segment.timeline_start) + int(previous_segment.sample.delivery_frames)
        )
        digital_human = str(config.audio_mode or CONTEXT_AUDIO_GENERATED) == CONTEXT_AUDIO_DIGITAL_HUMAN
        width = int(config.width)
        height = int(config.height)
        fps = float(config.fps or h3.FPS)
        continuity_mode = str(config.continuity_mode or CONTEXT_CONTINUITY_LATENT)
        vram = _sequence_vram_profile(config)
        if not vram.allow_rgb_handoff and continuity_mode == CONTEXT_CONTINUITY_GUIDE:
            # 显存紧张的档位不跑 RGB 尾帧：那一档每段都要先整段解码一次，按 latent 续写更稳。
            continuity_mode = CONTEXT_CONTINUITY_LATENT
            print(
                f"[MiniMax H3 Aicg][警告] 视频段落 {index}：显存档位「{vram.label}」把衔接方式从"
                "「尾帧画面（RGB）」降成「尾帧续写（latent）」；想用 RGB 就把档位调高。"
            )
        context_length = _segment_context_frame_count_for_mode(config.context_frames, continuity_mode)

        # 第一段从时间轴原点开始，用原生 17k+5 长度；后续段用 17k，加上衔接头正好又是一条原生长度。
        # Director Motion Context layout: every visible body starts on the 17k+5 grid.
        delivery_frames = _frame_length(seconds, fps)
        delivery_frames = max(5, int(delivery_frames))
        head_frames = context_length if position else 0
        sample_length = _segment_target_length(delivery_frames, head_frames)
        requested_frames = max(5, int(delivery_frames))
        # 工作台「保完整」：guide / latent 的 sample_length 会保留 17k+5 对齐余帧。
        # Head is still trimmed; the remainder is exported so the next pin sees a complete tail.
        if (
            bool(getattr(config, "keep_full", False))
            and head_frames > 0
            and continuity_mode in (CONTEXT_CONTINUITY_GUIDE, CONTEXT_CONTINUITY_LATENT)
        ):
            delivery_frames = max(requested_frames, int(sample_length) - int(head_frames))
        else:
            delivery_frames = requested_frames

        connected_items = MiniMaxH3Easy._collect_media(kwargs, SEGMENT_MAX_MEDIA)
        inline_state = str(inline_state_value or "").strip()
        inline_items: list[_MediaInput] = []
        if inline_state:
            try:
                inline_bundle = MiniMaxH3EasyMediaLoader().load(inline_state)[0]
            except ValueError as exc:
                raise ValueError(f"视频段落 {index} 的内嵌素材缺失或无法读取：{exc}") from exc
            if not isinstance(inline_bundle, MiniMaxH3MediaBundle):
                raise ValueError("视频段落的内嵌资源库状态无法解析")
            inline_items = list(inline_bundle.items)
        # 本段素材来源按顺序三选一，**每一级都会打日志**，不再静默回落：
        #   ① 本段内嵌资源库（inline_media_state）
        #   ② 外接资源库 Bundle（media）
        #   ③ 上一段用过的素材（受 inherit_previous_media 开关控制）
        inherit_flag = inherit_previous_media
        if isinstance(inherit_flag, str):
            inherit_flag = inherit_flag.strip().lower() not in {"0", "false", "no", "off", ""}
        else:
            inherit_flag = bool(inherit_flag)
        if inline_items:
            items = list(inline_items)
            media_source = "本段内嵌资源库"
            if connected_items:
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：本段有内嵌素材 {len(inline_items)} 个，"
                    f"外接资源库的 {len(connected_items)} 个本次不用（内嵌优先）。",
                    flush=True,
                )
        elif connected_items:
            items = list(connected_items)
            media_source = "外接资源库"
        elif previous_segment is not None and inherit_flag:
            previous_sample = previous_segment.sample
            items = list(previous_sample.source_media or previous_sample.media or ())
            media_source = "沿用上一段素材"
            print(
                f"[MiniMax H3 Aicg] 视频段落 {index}：本段没填素材，按「沿用上一段素材」"
                f"暂用上一段的 {len(items)} 个素材；想断开请在本节点关掉该开关。",
                flush=True,
            )
        else:
            items = []
            media_source = "纯文字（无参考素材）"
            if previous_segment is not None:
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：本段没填素材，"
                    "且「沿用上一段素材」已关闭，本段按纯文字出片。",
                    flush=True,
                )
        # 往下传的是「本段可用的全部素材」，本段真正用的那几个是提示词标签裁剪之后的结果。
        available_items = list(items)
        prompt_text = str(prompt or "")

        # 数字人（锁定音频）：素材库里那一条音频不当参考，改当「驱动音轨」——
        # 它按整条时间轴切片后锁进每一段的 AV latent（音频那一半不参与去噪），
        # 所以素材库里只有音频也能跑：没有画面参考就退回纯文字出片。
        source_audio = None
        if digital_human:
            if any(item.media_type == "audio" for item in items):
                _visual_items, source_audio = _extract_digital_human_audio(items, f"视频段落 {index}")
                items = list(_visual_items)
                # 驱动音频不进参考条件，提示词里的 <Audio N> 也要一起去掉，
                # 否则模型会收到一条没有对应参考的音频标签。
                prompt_text = re.sub(r"<Audio\s+\d+>", "", prompt_text, flags=re.IGNORECASE)
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：数字人（锁定音频）模式，"
                    f"驱动音轨 {float(source_audio['waveform'].shape[-1]) / float(source_audio['sample_rate']):.2f}s。"
                )
            else:
                # 没接音频就没有可锁的音轨，直接按普通流程跑，不报错。
                digital_human = False

        # 共享音轨贴轨（路线 B）：素材库里那条音频不当参考，改当整条链的成片音轨——
        # 采样段不带音频参考（省掉音频 VAE 编码和每步音频参考注意力），合成时按时间轴贴原曲。
        soundtrack_override = bool(getattr(config, "soundtrack_override", False)) and not digital_human
        if soundtrack_override:
            shared_audio = next((item for item in items if item.media_type == "audio"), None)
            if shared_audio is not None:
                source_audio = _normalize_audio_payload(shared_audio.value, f"视频段落 {index}")
                items = [item for item in items if item.media_type != "audio"]
                # 贴轨音轨不进参考条件，提示词里的 <Audio N> 标签一起去掉，
                # 否则模型会收到一条没有对应参考的音频标签。
                prompt_text = re.sub(r"<Audio\s+\d+>", "", prompt_text, flags=re.IGNORECASE)
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：共享音轨贴轨，"
                    f"成片音轨 {float(source_audio['waveform'].shape[-1]) / float(source_audio['sample_rate']):.2f}s，"
                    "本段采样不带音频参考。"
                )
            else:
                soundtrack_override = False

        active_voice_cast, active_voice_ids = _resolve_sequence_voice_cast(
            prompt_text, voice_cast, previous_segment
        )
        items, prompt_text = _apply_character_voice_cast(
            prompt_text,
            list(items),
            active_voice_cast,
            forced_role_ids=active_voice_ids,
        )
        if items:
            items, prompt_text = bind_reference_media(
                prompt_text, items, f"视频段落 {index}"
            )
            media_used = {
                kind: sum(1 for item in items if item.media_type == kind)
                for kind in ("image", "video", "audio")
            }
            print(
                f"[MiniMax H3 Aicg] 视频段落 {index}：素材来源「{media_source}」"
                f"（本段可用 {len(available_items)} 个），提示词实际引用 "
                f"{media_used['image']} 图 / {media_used['video']} 视频 / {media_used['audio']} 音频。",
                flush=True,
            )
        if items:
            _sync_reference_video_cache_scope(items)
            _validate_reference_media(items, f"视频段落 {index}")
            model = config.model if config.model is not None else bundle.model_for("ref2va")
            conditioning, latent = _reference_conditioning(
                bundle, prompt_text, width, height, sample_length, config.ref_image_size, items,
                include_audio=not digital_human,
            )
        else:
            model = config.model if config.model is not None else bundle.model_for("fl2va")
            conditioning, latent, _sources = _empty_image_conditioning(
                bundle, prompt_text, width, height, sample_length,
            )

        state = cls._previous_state(config, previous_segment, index)
        motion_tail_latent = state["motion_tail_latent"]
        tail_frames = state["tail_frames"]
        # 数字人模式的音频由驱动音轨整段锁定，不再叠加「上一段尾音」的上下文条件。
        audio_context_reference = None if digital_human else state["audio_reference"]
        # RGB Guide carries the visual tail; keep the matching audio tail too.
        # Otherwise speech restarts at every segment boundary even though the picture is continuous.

        guides: list[dict[str, Any]] = []
        if motion_tail_latent is not None and continuity_mode == CONTEXT_CONTINUITY_LATENT:
            guide_latent = _segment_prepare_motion_context_guide(
                motion_tail_latent,
                context_length,
                int(seed),
                items,
            )
            guides, _covered = _segment_context_keyframes_from_latent(guide_latent, context_length)
        elif tail_frames is not None and continuity_mode == CONTEXT_CONTINUITY_GUIDE:
            guides, _covered = _segment_context_keyframes(
                bundle, tail_frames, width, height, context_length,
            )
        conditioning = _segment_add_context_conditioning(
            conditioning,
            guides,
            h3.temporal_shape(sample_length)[0],
            audio_context_reference,
            _segment_motion_context_audio_index(audio_context_reference, context_length),
        )

        # 锁定音轨（数字人 / 共享音轨贴轨）：把这一段对应的音轨切片锁进 AV latent
        # （音频流 noise_mask=0，采样不会去噪它），画面跟着这条音轨走，合成时也用这条原曲。
        if source_audio is not None:
            source_audio_reference = _segment_source_audio_reference(
                bundle,
                source_audio,
                max(0, timeline_start - head_frames),
                head_frames + delivery_frames,
            )
            if source_audio_reference is None:
                raise ValueError(f"视频段落 {index} 的驱动音频无法编码（素材库里那条音频无效）")
            latent = _lock_audio_latent(latent, source_audio_reference["audio_latent"])

        if digital_human and guide_audio is not None:
            raise ValueError(
                f"视频段落 {index}：数字人锁音模式不能同时连接 guide_audio；"
                "请把锁音素材或引导音频只保留一种。"
            )
        if guide_image is not None or guide_audio is not None:
            # 正帧号按「本段正片」定位，自动跳过上一段重复进来的衔接头；
            # 负帧号仍从整条采样 latent 的末尾倒数，即本段最后一帧。
            native_guide_frame = int(guide_frame_idx or 0)
            if native_guide_frame >= 0:
                native_guide_frame += int(head_frames)
            conditioning = _apply_native_minimax_h3_guide_values(
                conditioning,
                latent,
                video_vae=bundle.video_vae,
                audio_vae=bundle.audio_vae,
                image=guide_image,
                audio=guide_audio,
                frame_idx=native_guide_frame,
            )
            kinds = "、".join(
                kind for kind, value in (("图片", guide_image), ("音频", guide_audio)) if value is not None
            )
            print(
                f"[MiniMax H3 Aicg] 视频段落 {index}：原生 AddGuide 已锚定{kinds}，"
                f"正片帧位置 {int(guide_frame_idx or 0)}（采样帧 {native_guide_frame}）。"
            )
        # 显存档位：条件已经算完，进采样之前把文本编码器放回内存，采样期间显存只剩主干。
        if vram.unload_encoder_after_conditioning:
            _release_text_encoder(bundle, vram)

        from aicg3d_h3easy.aicg3d_sampler import AICG3DSamplerAdvanced
        from aicg3d_h3easy.render_progress import (
            SAMPLE_PREVIEW_ENABLED,
            STAGE_SAMPLE,
            RenderPreviewEncoder,
            RenderProgressReporter,
        )

        reporter = RenderProgressReporter()
        want_preview = SAMPLE_PREVIEW_ENABLED or str(config.sample_preview or "").strip() == RENDER_PREVIEW_ON
        # 显存档位控制预览开销：小档位压低预览分辨率 / 改用 RGB 因子，别让预览把显存吃回去。
        preview = (
            RenderPreviewEncoder(
                model,
                max_side=vram.preview_max_side or None,
                prefer_rgb=vram.preview_rgb_only,
            )
            if want_preview else None
        )
        on_preview = None
        if preview is not None:
            should_push = _preview_step_filter(
                max(int(config.preview_interval or 1), int(vram.preview_interval_min))
            )

            # 段落 2 起画布前面那截是"衔接头"（上一段尾帧钉进来的），采样中几乎
            # 不变；预览只在"正片"区间内推进，否则前几步又落在钉住区看着不动。
            head_ratio = 0.0
            try:
                canvas_frames = int(head_frames) + int(delivery_frames)
                if canvas_frames > 0 and int(head_frames) > 0:
                    head_ratio = min(0.9, max(0.0, float(head_frames) / float(canvas_frames)))
            except Exception:
                head_ratio = 0.0

            def preview_callback(x0, step=None, total=None, *_info):
                if not should_push(step, total):
                    return None
                # 按采样步推进预览在视频时间轴上的位置：第 1 步落在正片开头附近，
                # 最后一步落在尾帧。这样「本段视频」卡片上的图每步都换，而不是
                # 反复解第 0 个 latent 时刻（段落 2 起那一帧是接续锚点，几乎不变）。
                progress = 0.0
                try:
                    total_steps = int(total or 0)
                    if total_steps > 0:
                        ratio = max(0.0, min(1.0, int(step or 0) / float(total_steps)))
                        progress = head_ratio + (1.0 - head_ratio) * ratio
                except Exception:
                    progress = head_ratio
                image = preview.decode(x0, position=progress)
                if image is None:
                    # 该时刻解不出来就退回原生行为（第 0 帧），别让卡片空着。
                    image = preview.decode(x0)
                reporter.sequence_sampling_preview(image, step, total)
                return None
            on_preview = preview_callback

        want_segment_video = True
        done = False
        try:
            sampling_steps = max(1, int(config.steps))
            if config.sigmas is not None and hasattr(config.sigmas, "shape") and len(config.sigmas.shape):
                sampling_steps = max(1, int(config.sigmas.shape[-1]) - 1)
            if config.sampler is not None or config.sigmas is not None:
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：使用外部采样器"
                    f"「{'已连接' if config.sampler is not None else '未连接'}」和外部 Sigma"
                    f"「{'已连接' if config.sigmas is not None else '未连接'}」，实际 {sampling_steps} 步。"
                )
            reporter.begin_stage(STAGE_SAMPLE, 0.0, PASS1_SAMPLE_END, sampling_steps)
            (sampled,) = AICG3DSamplerAdvanced().sample(
                model,
                conditioning,
                latent,
                int(seed) & 0xFFFFFFFFFFFFFFFF,
                config.sampler_name,
                config.scheduler,
                config.steps,
                config.denoise,
                sampler=config.sampler,
                sigmas=config.sigmas,
                on_step=lambda done, _total: reporter.update_stage(
                    min(int(done or 0), sampling_steps), sampling_steps
                ),
                on_preview=on_preview,
                cfg=getattr(config, "cfg", 1.0),
                negative=getattr(config, "negative", None),
            )
            video_stream, audio_stream = _segment_latent_streams(sampled)
            continuity_video_stream = video_stream
            motion_context_tail_latent = None
            if continuity_mode == CONTEXT_CONTINUITY_LATENT:
                # 下一段要用的尾帧 latent 先切好（CPU，几 MB），段落之间就不用再来回搬运画面。
                motion_context_tail_latent = _segment_motion_context_tail_from_latent(
                    continuity_video_stream, context_length,
                )
            sample = MiniMaxH3SegmentSample(
                video_latent=video_stream.detach().to("cpu").contiguous(),
                audio_latent=audio_stream.detach().to("cpu").contiguous(),
                head_frames=head_frames,
                delivery_frames=delivery_frames,
                output_frames=delivery_frames,
                prompt=prompt_text,
                media=tuple(items),
                source_media=tuple(available_items),
                active_voice_ids=active_voice_ids,
                motion_context_tail_latent=motion_context_tail_latent,
                seconds=float(seconds),
            )
            del sampled, video_stream, audio_stream
            print(
                f"[MiniMax H3 Aicg] 视频段落 {index} 完成：{float(seconds):g}s -> {delivery_frames} 帧"
                f"（衔接头 {head_frames} 帧，共采样 {sample_length} 帧）。"
            )
            if delivery_frames != requested_frames:
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：已启用保完整，保留对齐尾帧 "
                    f"{delivery_frames - requested_frames} 帧（{requested_frames} → {delivery_frames}）。"
                )
            result = MiniMaxH3SequenceSegment(
                config=config,
                sample=sample,
                index=index,
                previous=previous_segment,
                timeline_start=timeline_start,
                source_audio=source_audio,
                voice_cast=active_voice_cast,
                cache_scope=cache_scope,
                chain_key=chain_key,
                node_id=node_id,
            )
            video = None
            if want_segment_video:
                reporter.begin_decode()
                video = cls._deliver_video(config, result)
                preview, persistent_path = cls._save_segment_video(
                    video,
                    config,
                    int(index),
                    cache_scope,
                    chain_key,
                )
                reporter.sequence_video_ready("final", preview)
                preview_path = os.path.join(
                    folder_paths.get_temp_directory(),
                    str(preview.get("subfolder") or ""),
                    str(preview.get("filename") or ""),
                )
                video = InputImpl.VideoFromFile(preview_path)
                print(
                    f"[MiniMax H3 Aicg] 视频段落 {index}：已输出本段视频，"
                    f"分段文件保存在 {persistent_path}"
                )
            _sequence_cache_store(result)
            done = True
            return (result,)
        finally:
            reporter.finish(done)
            # 每段跑完清理一次显存：下一段接着跑，缓存不会越堆越高。
            _release_render_resources(config.cleanup)


class MiniMaxH3EasySequenceCombine:
    """AICG3D 最终合成视频

    只接最后一段的 ``segment``，它自己会顺着链找回前面每一段，按顺序把画面与音频拼成
    一条完整视频，并保存到 ``output`` 目录（节点上也直接给预览）。
    """

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "combine"
    OUTPUT_NODE = True
    RETURN_TYPES = ("VIDEO", "STRING", "STRING")
    RETURN_NAMES = ("video", "saved_file", "seam_report")
    DESCRIPTION = (
        "把整条「视频段落」链按顺序拼成一条完整视频：逐段解码、逐段写进同一个编码器，"
        "音画一起拼，内存只跟单段有关。保存到 output 目录，同时输出 VIDEO 和可核验的接缝报告。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "final_segment": (
                    "*",
                    {"tooltip": "接最后一段的 segment；抽卡缓存合成模式由前端注入缓存标记。"},
                ),
                "filename_prefix": (
                    "STRING",
                    {
                        "default": SEQUENCE_DEFAULT_FILENAME_PREFIX,
                        "tooltip": "保存到 output 目录的前缀，例如 video/我的长片。",
                    },
                ),
            },
            "optional": {
                "cache_only": ("BOOLEAN", {"default": False, "hidden": True}),
                "cache_scope": ("STRING", {"default": "", "hidden": True}),
                "cache_segment_count": ("INT", {"default": 0, "min": 0, "max": 100000, "hidden": True}),
                "cache_segment_indices": ("STRING", {"default": "", "hidden": True}),
                "cache_segment_nodes": ("STRING", {"default": "", "hidden": True}),
                "cache_chain_key": ("STRING", {"default": "", "hidden": True}),
                "cache_segment_directory": ("STRING", {"default": "", "hidden": True}),
            },
            "hidden": {
                "extra_pnginfo": "EXTRA_PNGINFO",
            },
        }

    @classmethod
    def IS_CHANGED(
        cls,
        final_segment=None,
        filename_prefix=SEQUENCE_DEFAULT_FILENAME_PREFIX,
        cache_only=False,
        cache_scope="",
        cache_chain_key="",
        cache_segment_count=0,
        cache_segment_indices="",
        cache_segment_nodes="",
        cache_segment_directory="",
        extra_pnginfo=None,
        **kwargs,
    ):
        """抽卡缓存变化时强制最终合成重跑，不受 ComfyUI 节点缓存影响。"""
        use_cache_only = cache_only is True or str(cache_only).strip().lower() in {"1", "true", "yes", "on"}
        scope = _sequence_runtime_scope(
            extra_pnginfo,
            cache_scope or (getattr(final_segment, "cache_scope", "") if final_segment is not None else ""),
        )
        chain_key = str(
            cache_chain_key
            or (getattr(final_segment, "chain_key", "") if final_segment is not None else "")
            or ""
        ).strip()
        if not chain_key:
            return f"{scope}:no-chain:{1 if use_cache_only else 0}"
        revision = _sequence_cache_revision(scope, chain_key)
        return (
            f"{scope}:{chain_key}:{revision}:{1 if use_cache_only else 0}:"
            f"{int(cache_segment_count or 0)}:{cache_segment_indices}:{cache_segment_nodes}"
        )

    @classmethod
    def _save_video(cls, video: Any, filename_prefix: str) -> tuple[str, str]:
        """把拼好的视频原样复制到 output 目录（同一条 mp4，不再重编码）。"""
        source = None
        try:
            source = video.get_stream_source()
        except Exception:
            source = None
        if not isinstance(source, str) or not os.path.isfile(source):
            raise RuntimeError("合成结果没有可用的视频文件")
        width, height = video.get_dimensions()
        full_output_folder, name, counter, subfolder, _prefix = folder_paths.get_save_image_path(
            str(filename_prefix or SEQUENCE_DEFAULT_FILENAME_PREFIX),
            folder_paths.get_output_directory(),
            width,
            height,
        )
        os.makedirs(full_output_folder, exist_ok=True)
        file = f"{name}_{counter:05}_.mp4"
        target = os.path.join(full_output_folder, file)
        if os.path.abspath(target) != os.path.abspath(source):
            shutil.copyfile(source, target)
        return file, subfolder

    @classmethod
    def combine(
        cls,
        final_segment=None,
        filename_prefix=SEQUENCE_DEFAULT_FILENAME_PREFIX,
        cache_only=False,
        cache_scope="",
        cache_chain_key="",
        cache_segment_count=0,
        cache_segment_indices="",
        cache_segment_nodes="",
        cache_segment_directory="",
        extra_pnginfo=None,
        _defer_segment_cleanup=False,
        **kwargs,
    ):
        use_cache_only = cache_only is True or str(cache_only).strip().lower() in {"1", "true", "yes", "on"}
        recovery_mode = False
        if use_cache_only:
            scope = _sequence_runtime_scope(extra_pnginfo, cache_scope)
            chain_key = str(cache_chain_key or "").strip()
            if not chain_key:
                raise ValueError("抽卡缓存合成缺少段落链标识，请从连接好的最终合成节点重新运行")
            expected_count = int(cache_segment_count or 0)
            chain, missing, recovery_mode = _sequence_resolve_partial_chain(
                scope,
                chain_key,
                expected_count,
                cache_segment_indices,
                cache_segment_nodes,
                cache_segment_directory,
            )
            # 混合链（内存段 + 磁盘段）v1 不做跨路径拼接：保留内存段，磁盘兜底段跳过。
            memory_items = [item for item in chain if not getattr(item, "disk_path", "")]
            disk_items = [item for item in chain if getattr(item, "disk_path", "")]
            if disk_items and memory_items:
                skipped = [f"第 {item.index} 段" for item in disk_items]
                print(f"[MiniMax H3 Aicg] 内存段与磁盘段混合，本次仅合成内存段，跳过：{'、'.join(skipped)}")
                chain = memory_items
                missing = [*missing, *skipped]
                recovery_mode = False
            if not chain:
                raise ValueError(
                    "抽卡缓存和分段目录里都没有可合成的段落"
                    f"（缺失：{'、'.join(missing) if missing else '未知'}）。"
                    "请先生成需要的段落，或确认全局节点的「分段视频保存路径」下保留了分段 MP4。"
                )
            if missing:
                print(
                    f"[MiniMax H3 Aicg] 部分段落未生成，已跳过：{'、'.join(missing)}；"
                    f"本次合成 {len(chain)} 段。"
                )
        else:
            if final_segment is None:
                raise ValueError("最终合成需要连接最后一段的 segment，或使用抽卡缓存合成模式")
            chain = _sequence_collect_chain(final_segment)
            scope = _sequence_runtime_scope(
                extra_pnginfo,
                cache_scope or getattr(final_segment, "cache_scope", "") or getattr(chain[0], "cache_scope", ""),
            )
            chain_key = str(
                cache_chain_key
                or getattr(final_segment, "chain_key", "")
                or getattr(chain[0], "chain_key", "")
                or getattr(chain[0], "node_id", "")
                or ""
            ).strip()

        # 磁盘恢复分支：内存缓存已空（重启 / 蓝屏崩溃后），整链来自落盘分段 MP4，
        # 直接 ffmpeg 拼接，不走 VAE 解码、跨段曝光锁定与整片二采。
        if recovery_mode:
            disk_paths = [getattr(item, "disk_path", "") for item in chain]
            stream_video = _sequence_concat_disk_segments(disk_paths)
            seam_report = (
                f"磁盘恢复合成：从落盘分段 MP4 直接拼接 {len(chain)} 段"
                f"（序号 {', '.join(str(item.index) for item in chain)}）；"
                "未做跨段曝光锁定与整片二采，需要高清成片请完整重跑一次段落链。"
            )
            saved_file = ""
            saved_subfolder = ""
            video = stream_video
            try:
                saved_file, saved_subfolder = cls._save_video(stream_video, filename_prefix)
                video = InputImpl.VideoFromFile(
                    os.path.join(folder_paths.get_output_directory(), saved_subfolder, saved_file)
                )
                print(
                    f"[MiniMax H3 Aicg] 磁盘恢复合成完成：{len(chain)} 段 -> "
                    f"output/{saved_subfolder + '/' if saved_subfolder else ''}{saved_file}"
                )
            except Exception as exc:
                print(f"[MiniMax H3 Aicg] 磁盘恢复结果保存失败（已忽略，视频仍在本条线上）：{exc}")
            ui = {}
            if saved_file:
                ui = {
                    "images": [{
                        "filename": saved_file,
                        "subfolder": saved_subfolder,
                        "type": "output",
                    }],
                    "animated": (True,),
                }
            return {
                "ui": ui,
                "result": (
                    video,
                    os.path.join(saved_subfolder, saved_file) if saved_file else "",
                    seam_report,
                ),
            }

        config = chain[0].config
        bundle = config.bundle
        if not isinstance(bundle, MiniMaxH3Bundle):
            raise ValueError("「视频段落」链里没有可用的 MiniMax H3 模型组合")

        shots = []
        samples = []
        for item in chain:
            sample = item.sample
            shots.append({
                "prompt": str(sample.prompt or ""),
                "delivery_frames": int(sample.delivery_frames),
                "output_frames": int(sample.output_frames or sample.delivery_frames),
                "media": list(sample.media or ()),
            })
            samples.append(sample)

        # 整链长度核对：名义秒数（各段界面设置之和）vs 实际交付帧数。
        # 「保完整」会把每段对齐到 17k+5 网格，成片比界面秒数长一点，这里一次讲清。
        fps_value = float(config.fps or h3.FPS) or float(h3.FPS)
        nominal_seconds = sum(float(getattr(item, "seconds", 0.0) or 0.0) for item in samples)
        delivered_frames_total = sum(
            int(item.output_frames or item.delivery_frames) for item in samples
        )
        delivered_seconds = delivered_frames_total / fps_value if fps_value else 0.0
        if nominal_seconds > 0:
            delta_seconds = delivered_seconds - nominal_seconds
            print(
                f"[MiniMax H3 Aicg] 成片总长：名义 {nominal_seconds:.1f}s -> 交付 "
                f"{delivered_seconds:.1f}s（{'+' if delta_seconds >= 0 else ''}{delta_seconds:.1f}s，"
                f"{len(samples)} 段，共 {delivered_frames_total} 帧 @{fps_value:g}fps）。"
                + (
                    "多出的部分是「保完整」保留的对齐尾帧；想严格等于界面秒数就关掉它。"
                    if delta_seconds > 0.05
                    else ""
                ),
                flush=True,
            )

        # 锁定音轨（数字人）或共享音轨贴轨：整条链共用素材库里那一条音频，
        # 成片直接用它，逐段解码时就不写各段生成的音频。
        source_audio = None
        use_shared_track = (
            str(config.audio_mode or CONTEXT_AUDIO_GENERATED) == CONTEXT_AUDIO_DIGITAL_HUMAN
            or bool(getattr(config, "soundtrack_override", False))
        )
        if use_shared_track:
            for item in chain:
                candidate = item.source_audio
                if not (isinstance(candidate, Mapping) and isinstance(candidate.get("waveform"), torch.Tensor)):
                    continue
                if source_audio is None:
                    source_audio = candidate
                    continue
                # 每段的画面都是按自己那一条音轨切片采样的，整条链混用两条音频
                # 会让后半段的画面和最终音轨对不上，这里直接拦住。
                if not _sequence_same_audio(source_audio, candidate):
                    raise ValueError(
                        "锁定音轨 / 共享音轨贴轨模式下整条段落链必须共用同一条音频，"
                        "现在链上出现了两条不同的音频。请把这些段落接到同一个素材库，"
                        "或关闭共享音轨贴轨、把音频模式切回「生成音频」。"
                    )
            if source_audio is None:
                print("[MiniMax H3 Aicg] 没有找到可用音轨，拼接时沿用各段生成的音频。")

        plan = {
            "bundle": bundle,
            "width": int(config.width),
            "height": int(config.height),
            "fps": float(config.fps or h3.FPS),
            "context_length": int(config.context_frames),
            "continuity_mode": str(config.continuity_mode),
            "audio_mode": str(config.audio_mode or CONTEXT_AUDIO_GENERATED),
            "exposure_lock": str(config.exposure_lock or SEQUENCE_EXPOSURE_LOCK_ON),
            "source_audio": source_audio,
            "shots": shots,
            # 显存档位跟着计划传进解码器：合成前要不要先卸主干由它决定。
            "vram": _sequence_vram_profile(config),
        }
        segments = MiniMaxH3SegmentResult(plan=plan, samples=tuple(samples))

        progress = comfy.utils.ProgressBar(max(1, len(samples)))
        terminal_progress = _H3TerminalProgress("Sequence Combine", len(samples))
        try:
            stream_video, seam_report = MiniMaxH3EasySegmentDecode._decode_streaming(
                segments,
                bundle,
                source_audio,
                progress,
                terminal_progress,
                collect_seam_report=True,
            )
        finally:
            terminal_progress.finish()

        saved_file = ""
        saved_subfolder = ""
        video = stream_video
        try:
            saved_file, saved_subfolder = cls._save_video(stream_video, filename_prefix)
            video = InputImpl.VideoFromFile(
                os.path.join(folder_paths.get_output_directory(), saved_subfolder, saved_file)
            )
            print(
                f"[MiniMax H3 Aicg] 顺序合成完成：{len(samples)} 段 -> "
                f"output/{saved_subfolder + '/' if saved_subfolder else ''}{saved_file}"
            )
        except Exception as exc:
            print(f"[MiniMax H3 Aicg] 顺序合成结果保存失败（已忽略，视频仍在本条线上）：{exc}")

        cleanup = {}
        if saved_file and not _defer_segment_cleanup:
            cleanup = _sequence_finalize_segment_files(
                scope,
                chain_key,
                str(
                    getattr(config, "segment_cleanup_policy", "")
                    or SEQUENCE_SEGMENT_CLEANUP_PROMPT
                ),
                len(samples),
                [int(item.index) for item in chain],
            )
            if cleanup.get("token"):
                from aicg3d_h3easy.render_progress import RenderProgressReporter

                RenderProgressReporter().sequence_cleanup_prompt(cleanup)

        ui = {}
        if saved_file:
            ui = {
                "images": [{
                    "filename": saved_file,
                    "subfolder": saved_subfolder,
                    "type": "output",
                }],
                "animated": (True,),
            }
        return {
            "ui": ui,
            "result": (
                video,
                os.path.join(saved_subfolder, saved_file) if saved_file else "",
                seam_report,
            ),
        }


NODE_CLASS_MAPPINGS = {
    "MiniMaxH3EasyLoader": MiniMaxH3EasyLoader,
    "MiniMaxH3EasyAccel": accel_lib.MiniMaxH3EasyAccel,
    "MiniMaxH3EasyModelAdapter": MiniMaxH3EasyModelAdapter,
    "MiniMaxH3EasyMediaLoader": MiniMaxH3EasyMediaLoader,
    "MiniMaxH3EasyCharacterVoiceLibrary": MiniMaxH3EasyCharacterVoiceLibrary,
    "MiniMaxH3EasyMediaBridge": MiniMaxH3EasyMediaBridge,
    "MiniMaxH3EasyMediaSplitter": MiniMaxH3EasyMediaSplitter,
    "MiniMaxH3Easy": MiniMaxH3Easy,
    "MiniMaxH3EasyContextSegments": MiniMaxH3EasyContextSegments,
    "MiniMaxH3EasyOutput": MiniMaxH3EasyOutput,
    "MiniMaxH3EasySampler": MiniMaxH3EasySampler,
    "MiniMaxH3EasySelfLiftStrategy": MiniMaxH3EasySelfLiftStrategy,
    "MiniMaxH3EasySegmentRender": MiniMaxH3EasySegmentRender,
    "MiniMaxH3EasySegmentSampleSetup": MiniMaxH3EasySegmentSampleSetup,
    "MiniMaxH3EasySegmentStep": MiniMaxH3EasySegmentStep,
    "MiniMaxH3EasySegmentCollect": MiniMaxH3EasySegmentCollect,
    "MiniMaxH3EasySegmentRefine": MiniMaxH3EasySegmentRefine,
    "MiniMaxH3EasySegmentDecode": MiniMaxH3EasySegmentDecode,
    "MiniMaxH3EasySelectedVideoContext": MiniMaxH3EasySelectedVideoContext,
    "MiniMaxH3EasySegmentCuts": MiniMaxH3EasySegmentCuts,
    "MiniMaxH3EasyAspectRatio": MiniMaxH3EasyAspectRatio,
    "MiniMaxH3EasySecondPassConditioning": MiniMaxH3EasySecondPassConditioning,
    "MiniMaxH3EasyRenderAdvanced": MiniMaxH3EasyRenderAdvanced,
    "MiniMaxH3EasyRenderAdvancedWithModel": MiniMaxH3EasyRenderAdvancedWithModel,
    "MiniMaxH3EasyRenderPass1": MiniMaxH3EasyRenderPass1,
    "MiniMaxH3EasyRenderPass2": MiniMaxH3EasyRenderPass2,
    "MiniMaxH3EasySequenceGlobal": MiniMaxH3EasySequenceGlobal,
    "MiniMaxH3EasySequenceSegment": MiniMaxH3EasySequenceSegment,
    "MiniMaxH3EasySequenceCombine": MiniMaxH3EasySequenceCombine,
}

if MiniMaxH3EasyLatentUpscaler3D is not None:
    NODE_CLASS_MAPPINGS["MiniMaxH3EasyLatentUpscaler3D"] = MiniMaxH3EasyLatentUpscaler3D

NODE_DISPLAY_NAME_MAPPINGS = {
    "MiniMaxH3EasyLoader": "MiniMax H3 Aicg Loader",
    "MiniMaxH3EasyAccel": "MiniMax H3 Aicg 加速设置",
    "MiniMaxH3EasyModelAdapter": "MiniMax H3 Aicg 模型中转",
    "MiniMaxH3EasyMediaLoader": "MiniMax H3 Aicg资源库",
    "MiniMaxH3EasyCharacterVoiceLibrary": "MiniMax H3 Aicg 角色音色库",
    "MiniMaxH3EasyMediaBridge": "MiniMax H3 Aicg 媒体中转",
    "MiniMaxH3EasyMediaSplitter": "MiniMax H3 Aicg 媒体拆分",
    "MiniMaxH3Easy": "MiniMax H3 Aicg",
    "MiniMaxH3EasyContextSegments": "MiniMax H3 Aicg 上下文分段",
    "MiniMaxH3EasyOutput": "MiniMax H3 Aicg 输出",
    "MiniMaxH3EasySampler": "MiniMax H3 Aicg 采样",
    "MiniMaxH3EasySegmentRender": "MiniMax H3 Aicg 分段采样",
    "MiniMaxH3EasySelfLiftStrategy": "MiniMax H3 Aicg SelfLift 策略",
    "MiniMaxH3EasySegmentSampleSetup": "MiniMax H3 Aicg 采样设置",
    "MiniMaxH3EasySegmentStep": "MiniMax H3 Aicg 分段步骤",
    "MiniMaxH3EasySegmentCollect": "MiniMax H3 Aicg 分段汇总",
    "MiniMaxH3EasySegmentRefine": "MiniMax H3 Aicg 分段二采",
    "MiniMaxH3EasySegmentDecode": "MiniMax H3 Aicg 分段解码",
    "MiniMaxH3EasySelectedVideoContext": "MiniMax H3 Aicg 已选视频上下文",
    "MiniMaxH3EasySegmentCuts": "MiniMax H3 Aicg 自动分段切点",
    "MiniMaxH3EasyAspectRatio": "MiniMax H3 Aicg 宽高比",
    "MiniMaxH3EasySecondPassConditioning": "MiniMax H3 Aicg 二采条件",
    "MiniMaxH3EasyRenderAdvanced": "AICG-渲染器（高级）",
    "MiniMaxH3EasyRenderAdvancedWithModel": "AICG-渲染器（高级·加速）",
    "MiniMaxH3EasyRenderPass1": "AICG-渲染器（一采）",
    "MiniMaxH3EasyRenderPass2": "AICG-渲染器（二采放大）",
    "MiniMaxH3EasySequenceGlobal": "AICG3D H3 智能短剧台",
    "MiniMaxH3EasySequenceSegment": "MiniMax H3 Aicg 视频段落",
    "MiniMaxH3EasySequenceCombine": "MiniMax H3 Aicg 最终合成视频",
}

if MiniMaxH3EasyLatentUpscaler3D is not None:
    NODE_DISPLAY_NAME_MAPPINGS["MiniMaxH3EasyLatentUpscaler3D"] = "MiniMax H3 Aicg 3D Latent 放大"



# ---------------------------------------------------------------- 人物锁脸
# H3 的「参考生视频」只会照抄最丰富的参考（整段原片），单靠 <Picture 1> 参考块
# 换不掉人。这里改为把参考图里的脸用本地人脸检测抠出来、贴到每段原片首帧的
# 人脸位置，再作为该段的首帧关键帧送进采样——身份是像素级锚死的，动作仍由原片
# 参考提供。检测模型缺失时自动退回旧行为（只打日志，不报错）。
FACE_ANCHOR_MODEL_HINTS = (
    ("ultralytics", "bbox", "face_yolov8m.pt"),
    ("ultralytics", "face_yolov8m.pt"),
    ("ultralytics", "bbox", "face_yolov8n.pt"),
)


@lru_cache(maxsize=1)
def _face_anchor_detector():
    try:
        from ultralytics import YOLO
    except Exception as exc:
        print("[AICG3D][换人] 未安装 ultralytics，跳过锁脸：{}".format(exc), flush=True)
        return None
    try:
        import folder_paths
        root = folder_paths.models_dir
    except Exception:
        return None
    for parts in FACE_ANCHOR_MODEL_HINTS:
        path = os.path.join(root, *parts)
        if os.path.isfile(path):
            try:
                model = YOLO(path)
                print("[AICG3D][换人] 人脸检测已启用：{}".format(path), flush=True)
                return model
            except Exception as exc:
                print("[AICG3D][换人] 人脸检测加载失败：{}".format(exc), flush=True)
                return None
    print("[AICG3D][换人] 没找到 face_yolov8m.pt（放到 models/ultralytics/bbox/ 即可启用锁脸）", flush=True)
    return None


def _face_anchor_boxes(image_hwc) -> list:
    """按面积从大到小返回人脸框；任何异常都当成没人脸。"""
    model = _face_anchor_detector()
    if model is None or not isinstance(image_hwc, torch.Tensor):
        return []
    frames = image_hwc[0] if image_hwc.ndim == 4 else image_hwc
    try:
        arr = (frames.detach().to("cpu").float().clamp(0.0, 1.0).numpy() * 255.0).astype("uint8")
        results = model(arr, verbose=False)
    except Exception:
        return []
    boxes = []
    for res in results or []:
        raw = getattr(res, "boxes", None)
        if raw is None:
            continue
        for box in raw:
            try:
                x1, y1, x2, y2 = [float(v) for v in box.xyxy[0].tolist()]
                conf = float(box.conf[0]) if box.conf is not None else 1.0
            except Exception:
                continue
            if conf < 0.35 or x2 - x1 < 8 or y2 - y1 < 8:
                continue
            boxes.append((x1, y1, x2, y2))
    boxes.sort(key=lambda bb: (bb[2] - bb[0]) * (bb[3] - bb[1]), reverse=True)
    return boxes


def _face_anchor_crop(image_hwc):
    """从参考图（哪怕是拼图设定图）里取出最大的那张脸，脸部框偏紧所以往外扩一圈。"""
    boxes = _face_anchor_boxes(image_hwc)
    if not boxes:
        return None
    frames = image_hwc[0] if image_hwc.ndim == 4 else image_hwc
    h, w = int(frames.shape[0]), int(frames.shape[1])
    x1, y1, x2, y2 = boxes[0]
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    half = max(x2 - x1, y2 - y1) * 0.75
    left = int(max(0, cx - half))
    right = int(min(w, cx + half))
    top = int(max(0, cy - half * 1.15))
    bottom = int(min(h, cy + half * 1.05))
    if right - left < 16 or bottom - top < 16:
        return None
    return frames[top:bottom, left:right, :].detach().to("cpu").float().clamp(0.0, 1.0).contiguous()


def _face_anchor_composite(source_hwc, anchor_hwc, out_w: int, out_h: int):
    """把参考人脸贴到原片首帧的人脸位置，羽化边缘后返回画布尺寸的首帧。"""
    boxes = _face_anchor_boxes(source_hwc)
    if not boxes:
        return None
    h, w = int(source_hwc.shape[0]), int(source_hwc.shape[1])
    x1, y1, x2, y2 = boxes[0]
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    half = max(x2 - x1, y2 - y1) * 0.75
    left = int(max(0, cx - half))
    right = int(min(w, cx + half))
    top = int(max(0, cy - half * 1.15))
    bottom = int(min(h, cy + half * 1.05))
    if right - left < 16 or bottom - top < 16:
        return None
    frame = source_hwc.detach().to("cpu").float().clamp(0.0, 1.0).clone()
    patch = anchor_hwc.detach().to("cpu").float().clamp(0.0, 1.0)
    patch = torch.nn.functional.interpolate(
        patch.permute(2, 0, 1).unsqueeze(0),
        size=(bottom - top, right - left),
        mode="bilinear",
        align_corners=False,
    )[0].permute(1, 2, 0)
    ys = torch.linspace(-1.0, 1.0, bottom - top)
    xs = torch.linspace(-1.0, 1.0, right - left)
    mask = (1.0 - torch.sqrt(ys[:, None] ** 2 + xs[None, :] ** 2)).clamp(0.0, 1.0)
    mask = (mask / 0.45).clamp(0.0, 1.0).unsqueeze(-1)
    region = frame[top:bottom, left:right, :]
    frame[top:bottom, left:right, :] = region * (1.0 - mask) + patch * mask
    return h3._resize(frame[None], out_w, out_h, "center")[0]
