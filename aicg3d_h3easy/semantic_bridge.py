"""语义桥（Semantic Bridge）适配器支持。

语义桥不是 LoRA：它是一组 ``5120 -> hidden -> hidden -> 5120`` 的 MLP 权重，
在文本编码器产出 CONDITIONING 之后、进入采样器之前，对条件张量
``[B, T, 5120]`` 做一次可控的残差改写：

    H  = H3 原生条件
    S  = MLP(RMSNorm(H))
    S' = 幅度对齐(S, H)
    C  = H + alpha * (S' - H)

适配器文件放在 ``ComfyUI/models/semantic_bridge/``（也可以是其它插件注册的
同目录）。本项目不附带权重，只提供加载与接线能力。

已知边界（来自适配器作者说明）：
- 只在 FL2VA / 文本条件路径上蒸馏；Ref2VA / 参考音频用于唱歌、口型时会退化，
  因此默认不介入参考条件，需要用户显式选择「含参考生视频（实验）」。
- 同一个条件上重复应用会叠加两次残差，结果偏掉，所以这里用 metadata 打标
  防止重复应用（别把桥接节点串两遍）。
- 适配器只是让 H3 更听提示词里的动作与空间关系，不保证每条提示都变好。
"""

from __future__ import annotations

import os
import threading
from dataclasses import dataclass
from typing import Any, Mapping

BRIDGE_OFF = "不使用"
WIDGET_ADAPTER = "语义桥适配器"
WIDGET_ALPHA = "语义桥强度"
WIDGET_MAGNITUDE = "语义桥幅度"
WIDGET_SCOPE = "语义桥范围"

BRIDGE_WIDGET_NAMES: tuple[str, ...] = (
    WIDGET_ADAPTER,
    WIDGET_ALPHA,
    WIDGET_MAGNITUDE,
    WIDGET_SCOPE,
)

MAGNITUDE_PER_TOKEN = "逐 token（推荐）"
MAGNITUDE_GLOBAL = "整体幅度"
MAGNITUDE_NONE = "不匹配"
MAGNITUDE_CHOICES: tuple[str, ...] = (
    MAGNITUDE_PER_TOKEN,
    MAGNITUDE_GLOBAL,
    MAGNITUDE_NONE,
)
_MAGNITUDE_MODES = {
    MAGNITUDE_PER_TOKEN: "per_token",
    MAGNITUDE_GLOBAL: "global",
    MAGNITUDE_NONE: "none",
}

SCOPE_TEXT = "首尾帧 · 纯文本（推荐）"
SCOPE_REFERENCE = "含参考生视频（实验）"
SCOPE_CHOICES: tuple[str, ...] = (SCOPE_TEXT, SCOPE_REFERENCE)

DEFAULT_ALPHA = 0.10
MAX_ALPHA = 1.0
INPUT_DIM = 5120
CHUNK_TOKENS = 512
RMS_EPS = 1e-6
MAGNITUDE_EPS = 1e-8
META_KEY = "aicg3d_semantic_bridge"

_ADAPTER_CACHE: dict[tuple[str, float, str], dict[str, Any]] = {}
_CACHE_LOCK = threading.Lock()
_WARNED: set[str] = set()
_LOGGED: set[str] = set()


def _warn_once(key: str, message: str) -> None:
    if key in _WARNED:
        return
    _WARNED.add(key)
    print(f"[MiniMax H3 Aicg] {message}")


def _log_once(key: str, message: str) -> None:
    """同一条提示只打一次，避免长视频多段编码时刷屏。"""
    if key in _LOGGED:
        return
    _LOGGED.add(key)
    print(f"[MiniMax H3 Aicg] {message}")


def _models_root() -> str:
    try:
        import folder_paths  # type: ignore

        return str(folder_paths.models_dir)
    except Exception:
        return ""


def adapter_dirs() -> list[str]:
    """列出所有可能存放语义桥权重的目录（按优先级，去重）。"""
    dirs: list[str] = []
    root = _models_root()
    if root:
        dirs.append(os.path.join(root, "semantic_bridge"))
    here = os.path.dirname(os.path.abspath(__file__))
    dirs.append(os.path.join(os.path.dirname(here), "models", "semantic_bridge"))
    try:
        import folder_paths  # type: ignore

        for path in folder_paths.folder_names_and_paths.get("semantic_bridge", ([], []))[0]:
            dirs.append(str(path))
    except Exception:
        pass
    unique: list[str] = []
    seen: set[str] = set()
    for path in dirs:
        key = os.path.normcase(os.path.abspath(path))
        if key in seen:
            continue
        seen.add(key)
        unique.append(path)
    return unique


def register_model_folder() -> None:
    """把 ``models/semantic_bridge`` 注册进 ComfyUI，别的插件没注册时也能刷到。"""
    root = _models_root()
    if not root:
        return
    target = os.path.join(root, "semantic_bridge")
    try:
        import folder_paths  # type: ignore

        existing = folder_paths.folder_names_and_paths.get("semantic_bridge", ([], []))[0]
        known = {os.path.normcase(os.path.abspath(str(item))) for item in existing}
        if os.path.normcase(os.path.abspath(target)) not in known:
            folder_paths.add_model_folder_path("semantic_bridge", target)
    except Exception:
        pass


def _walk(root: str) -> list[str]:
    found: list[str] = []
    if not os.path.isdir(root):
        return found
    for base, _dirs, files in os.walk(root):
        for name in files:
            if name.lower().endswith(".safetensors"):
                rel = os.path.relpath(os.path.join(base, name), root).replace(os.sep, "/")
                found.append(rel)
    return found


def list_adapters() -> list[str]:
    """返回可选的适配器文件名（相对 semantic_bridge 目录，用 / 分隔）。"""
    names: list[str] = []
    seen: set[str] = set()
    for root in adapter_dirs():
        for name in _walk(root):
            key = name.lower()
            if key in seen:
                continue
            seen.add(key)
            names.append(name)
    if not names:
        try:
            import folder_paths  # type: ignore

            for name in folder_paths.get_filename_list("semantic_bridge"):
                if not name.lower().endswith(".safetensors"):
                    continue
                key = name.replace("\\", "/").lower()
                if key in seen:
                    continue
                seen.add(key)
                names.append(key)
        except Exception:
            pass
    return sorted(names, key=lambda item: item.lower())


def resolve_adapter_path(name: str) -> str | None:
    clean = str(name or "").replace("\\", "/").strip()
    if not clean:
        return None
    for root in adapter_dirs():
        root_abs = os.path.abspath(root)
        candidate = os.path.abspath(os.path.join(root_abs, clean.replace("/", os.sep)))
        # 防止 ../ 越出 semantic_bridge 目录；不同盘符时 normcase 前缀判断同样安全。
        if not os.path.normcase(candidate).startswith(os.path.normcase(root_abs + os.sep)):
            continue
        if os.path.isfile(candidate):
            return candidate
    try:
        import folder_paths  # type: ignore

        found = folder_paths.get_full_path("semantic_bridge", clean)
        if found and os.path.isfile(found):
            return found
    except Exception:
        pass
    return None


def adapter_choices() -> list[str]:
    return [BRIDGE_OFF, *list_adapters()]


@dataclass(frozen=True)
class BridgeConfig:
    """一次运行的语义桥设置。"""

    adapter: str
    alpha: float
    magnitude: str
    scope: str

    @property
    def magnitude_mode(self) -> str:
        return _MAGNITUDE_MODES.get(self.magnitude, "per_token")

    @property
    def applies_to_reference(self) -> bool:
        return self.scope == SCOPE_REFERENCE

    def describe(self) -> str:
        return f"{self.adapter} · alpha={self.alpha:.2f} · {self.magnitude}"


def _coerce_alpha(value: Any) -> float:
    try:
        alpha = float(value)
    except (TypeError, ValueError):
        return DEFAULT_ALPHA
    if alpha != alpha:  # NaN
        return DEFAULT_ALPHA
    return max(0.0, min(MAX_ALPHA, alpha))


def parse_config(values: Mapping[str, Any]) -> BridgeConfig | None:
    """从节点 kwargs 里取出语义桥配置；未启用时返回 None。"""
    get = values.get
    adapter = str(get(WIDGET_ADAPTER) or BRIDGE_OFF).strip()
    if not adapter or adapter == BRIDGE_OFF:
        return None
    magnitude = str(get(WIDGET_MAGNITUDE) or MAGNITUDE_PER_TOKEN)
    if magnitude not in _MAGNITUDE_MODES:
        magnitude = MAGNITUDE_PER_TOKEN
    scope = str(get(WIDGET_SCOPE) or SCOPE_TEXT)
    if scope not in SCOPE_CHOICES:
        scope = SCOPE_TEXT
    return BridgeConfig(
        adapter=adapter,
        alpha=_coerce_alpha(get(WIDGET_ALPHA)),
        magnitude=magnitude,
        scope=scope,
    )


def widget_input_types() -> dict[str, tuple]:
    """合并进加载器 ``INPUT_TYPES["required"]`` 的语义桥控件。"""
    register_model_folder()
    return {
        WIDGET_ADAPTER: (
            adapter_choices(),
            {
                "default": BRIDGE_OFF,
                "tooltip": (
                    "语义桥适配器（不是 LoRA）：改写 H3 文本条件，强化动作归属、"
                    "状态继承、空间关系与长因果链。权重放 models/semantic_bridge/。"
                ),
            },
        ),
        WIDGET_ALPHA: (
            "FLOAT",
            {
                "default": DEFAULT_ALPHA,
                "min": 0.0,
                "max": MAX_ALPHA,
                "step": 0.01,
                "tooltip": "语义桥强度。作者推荐 0.10 起步，A/B 对比常用 0.15；越高不等于越好。",
            },
        ),
        WIDGET_MAGNITUDE: (
            list(MAGNITUDE_CHOICES),
            {
                "default": MAGNITUDE_PER_TOKEN,
                "tooltip": (
                    "幅度对齐方式：逐 token = 每个 token 按原生条件的能量缩放（作者推荐）；"
                    "整体幅度 = 全序列统一缩放；不匹配 = 保留 MLP 原始输出幅度。"
                ),
            },
        ),
        WIDGET_SCOPE: (
            list(SCOPE_CHOICES),
            {
                "default": SCOPE_TEXT,
                "tooltip": (
                    "作用范围。默认只改首尾帧 / 纯文本路径；"
                    "参考生视频（Ref2VA）未在适配器训练分布内，参考音频唱歌口型可能变差。"
                ),
            },
        ),
    }


def _compute_device() -> Any:
    import torch

    try:
        import comfy.model_management as model_management  # type: ignore

        device = model_management.get_torch_device()
        if isinstance(device, torch.device) and device.type != "meta":
            return device
    except Exception:
        pass
    if torch.cuda.is_available():
        return torch.device("cuda:0")
    return torch.device("cpu")


def _load_weights(path: str) -> dict[str, Any]:
    import torch  # noqa: F401
    from safetensors.torch import load_file

    weights = load_file(path, device="cpu")
    required = ("fc1.weight", "fc1.bias", "fc2.weight", "fc2.bias", "fc3.weight", "fc3.bias")
    missing = [key for key in required if key not in weights]
    if missing:
        raise ValueError(f"语义桥适配器缺少张量 {missing}：{os.path.basename(path)}")
    fc1, fc2, fc3 = weights["fc1.weight"], weights["fc2.weight"], weights["fc3.weight"]
    if fc1.ndim != 2 or fc2.ndim != 2 or fc3.ndim != 2:
        raise ValueError(f"语义桥适配器结构不对（不是 3 层 Linear）：{os.path.basename(path)}")
    hidden, input_dim = int(fc1.shape[0]), int(fc1.shape[1])
    if input_dim != INPUT_DIM or int(fc3.shape[0]) != INPUT_DIM:
        raise ValueError(
            "语义桥适配器维度不匹配：期望 5120->hidden->hidden->5120，"
            f"实际 {tuple(fc1.shape)} / {tuple(fc3.shape)}。"
        )
    if int(fc2.shape[0]) != hidden or int(fc2.shape[1]) != hidden or int(fc3.shape[1]) != hidden:
        raise ValueError(f"语义桥适配器隐藏层维度不一致：{os.path.basename(path)}")
    return weights


def load_adapter(path: str) -> dict[str, Any]:
    """按 (路径, mtime, 设备) 缓存适配器，权重常驻 FP32。"""
    import torch
    import torch.nn as nn

    device = _compute_device()
    mtime = float(os.path.getmtime(path))
    key = (os.path.abspath(path), mtime, str(device))
    with _CACHE_LOCK:
        cached = _ADAPTER_CACHE.get(key)
        if cached is not None:
            return cached
        weights = _load_weights(path)
        hidden = int(weights["fc1.weight"].shape[0])

        class _BridgeMLP(nn.Module):
            def __init__(self) -> None:
                super().__init__()
                self.fc1 = nn.Linear(INPUT_DIM, hidden)
                self.fc2 = nn.Linear(hidden, hidden)
                self.fc3 = nn.Linear(hidden, INPUT_DIM)
                self.act = nn.SiLU()

            def forward(self, x: Any) -> Any:
                x = self.act(self.fc1(x))
                x = self.act(self.fc2(x))
                return self.fc3(x)

        model = _BridgeMLP()
        with torch.no_grad():
            for name in ("fc1", "fc2", "fc3"):
                getattr(model, name).weight.copy_(weights[f"{name}.weight"].float())
                getattr(model, name).bias.copy_(weights[f"{name}.bias"].float())
        model = model.to(device=device, dtype=torch.float32).eval()
        model.requires_grad_(False)
        payload = {
            "model": model,
            "device": device,
            "hidden": hidden,
            "path": os.path.abspath(path),
            "name": os.path.basename(path),
        }
        stale = [item for item in _ADAPTER_CACHE if item[0] == key[0] and item != key]
        for item in stale:
            _ADAPTER_CACHE.pop(item, None)
        _ADAPTER_CACHE[key] = payload
    print(
        f"[MiniMax H3 Aicg] 语义桥已加载：{os.path.basename(path)} · "
        f"hidden={payload['hidden']} · 计算设备={device}（FP32）"
    )
    return payload


def _rms_normalize(x: Any) -> Any:
    import torch

    return x / torch.sqrt(x.pow(2).mean(dim=-1, keepdim=True) + RMS_EPS)


def _match_magnitude(source: Any, target: Any, mode: str) -> Any:
    import torch

    if mode == "none":
        return source
    if mode == "global":
        src = torch.sqrt(source.pow(2).mean() + MAGNITUDE_EPS)
        dst = torch.sqrt(target.pow(2).mean() + MAGNITUDE_EPS)
        return source * (dst / src)
    src = torch.sqrt(source.pow(2).mean(dim=-1, keepdim=True) + MAGNITUDE_EPS)
    dst = torch.sqrt(target.pow(2).mean(dim=-1, keepdim=True) + MAGNITUDE_EPS)
    return source * (dst / src)


def _rewrite_tensor(tensor: Any, adapter: dict[str, Any], alpha: float, magnitude: str) -> Any:
    import torch

    device = adapter["device"]
    model = adapter["model"]
    out_chunks = []
    with torch.inference_mode():
        for chunk in tensor.split(CHUNK_TOKENS, dim=1):
            native = chunk.to(device=device, dtype=torch.float32, non_blocking=True)
            projected = model(_rms_normalize(native))
            projected = _match_magnitude(projected, native, magnitude)
            blended = native + float(alpha) * (projected - native)
            out_chunks.append(blended.to(device=chunk.device, dtype=chunk.dtype, non_blocking=True))
    return torch.cat(out_chunks, dim=1) if len(out_chunks) > 1 else out_chunks[0]


def apply_bridge(
    conditioning: Any,
    config: BridgeConfig | None,
    *,
    reference_path: bool = False,
    label: str = "",
) -> Any:
    """对 CONDITIONING 应用语义桥；不满足条件时原样返回。"""
    if config is None or config.alpha <= 0.0:
        return conditioning
    if reference_path and not config.applies_to_reference:
        _warn_once(
            "scope",
            f"语义桥已跳过参考条件（{label or 'Ref2VA'}）：适配器未在参考条件上蒸馏。"
            "确需实验请在加载器把「语义桥范围」改成「含参考生视频（实验）」。",
        )
        return conditioning
    path = resolve_adapter_path(config.adapter)
    if path is None:
        raise ValueError(
            f"找不到语义桥适配器「{config.adapter}」。"
            "请把 *.safetensors 放到 ComfyUI/models/semantic_bridge/，再刷新节点。"
        )
    adapter = load_adapter(path)
    result = []
    applied = 0
    for item in conditioning or []:
        if not isinstance(item, (list, tuple)) or len(item) < 2:
            result.append(item)
            continue
        tensor, metadata = item[0], item[1]
        meta = dict(metadata) if isinstance(metadata, Mapping) else {}
        if META_KEY in meta:
            result.append([tensor, meta])
            _warn_once("double", "同一条条件上已应用过语义桥，第二次已自动跳过（避免残差叠加）。")
            continue
        if not hasattr(tensor, "ndim") or getattr(tensor, "ndim", 0) != 3 or int(tensor.shape[-1]) != INPUT_DIM:
            result.append([tensor, meta])
            _warn_once(
                "shape",
                "语义桥跳过了一条条件：维度不是 [B,T,5120]，通常是该条件不是 MiniMax H3 文本条件。",
            )
            continue
        rewritten = _rewrite_tensor(tensor, adapter, config.alpha, config.magnitude_mode)
        meta[META_KEY] = {
            "adapter": config.adapter,
            "alpha": float(config.alpha),
            "magnitude": config.magnitude_mode,
            "scope": config.scope,
            "reference_path": bool(reference_path),
            "label": label,
        }
        result.append([rewritten, meta])
        applied += 1
    if applied:
        _log_once(
            f"apply|{config.adapter}|{config.alpha}|{label}",
            f"语义桥：{config.describe()} · {label or '文本条件'} · 改写 {applied} 条条件",
        )
    return result


def validate(config: BridgeConfig | None) -> BridgeConfig | None:
    """加载阶段先校验一次，坏文件在开跑前就报错，不要等到编码到一半。"""
    if config is None:
        return None
    path = resolve_adapter_path(config.adapter)
    if path is None:
        raise ValueError(
            f"找不到语义桥适配器「{config.adapter}」。"
            "请把 *.safetensors 放到 ComfyUI/models/semantic_bridge/，再刷新节点。"
        )
    load_adapter(path)
    return config
