# Copyright (c) 2026 nkxx188
# Licensed under the MIT License
#
# 本模块改编自 ComfyUI-MiniMaxH3-Easy (MIT License)
# 原始来源: https://github.com/nkxx188/ComfyUI-MiniMaxH3-Easy

# -*- coding: utf-8 -*-
"""AICG-采样器（高级）

把原生链路里散开的五个采样节点合并成一个节点，只留一个 LATENT 输出：

    RandomNoise          -> noise_seed
    BasicScheduler       -> sampler / scheduler / steps / denoise
    KSamplerSelect       -> sampler_name
    BasicGuider          -> model + conditioning
    SamplerCustomAdvanced -> 采样，输出 LATENT

合并后画布上的采样链路从 5 个节点收敛成 1 个，参数集中在一个面板里，
输出可以直接接到解码节点（例如 MiniMaxH3AVDecodeT8 的 av_latent）。
执行逻辑与原生 SamplerCustomAdvanced 完全一致，保证接上前端解码器
能拿到同样的 latent 结构。
"""
from __future__ import annotations

import random
import time

import torch

import comfy.model_management
import comfy.sample
import comfy.samplers
import comfy.utils
from comfy_extras import nodes_custom_sampler


def _roll_inference_seed() -> int:
    """取一个 64 位随机种子（和 ComfyUI 自带 RandomNoise 的范围一致）。

    ComfyUI 0.35 的 comfy.model_management 里没有 roll_inference_rng，
    直接调用会抛 AttributeError。这里做兼容：有该接口就用它，没有就退回
    Python 随机数，保证节点在任何版本上都能跑。
    """
    roll = getattr(comfy.model_management, "roll_inference_rng", None)
    if callable(roll):
        try:
            return int(roll()) & 0xFFFFFFFFFFFFFFFF
        except Exception:
            pass
    return random.randint(0, 0xFFFFFFFFFFFFFFFF)


class AICG3DSamplerAdvanced:
    """一站式采样：噪声 / 调度器 / 采样器 / 引导器四合一。"""

    CATEGORY = "AICG3D/H3 工作流"
    FUNCTION = "sample"
    RETURN_TYPES = ("LATENT",)
    RETURN_NAMES = ("latent",)
    DESCRIPTION = (
        "把 RandomNoise / BasicScheduler / KSamplerSelect / BasicGuider / "
        "SamplerCustomAdvanced 合并为一个节点，直接输出 LATENT。"
        "支持可选 negative + cfg：不接 negative 或 cfg=1.0 时保持原单条件行为。"
    )

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "model": ("MODEL",),
                "conditioning": ("CONDITIONING",),
                "noise_seed": (
                    "INT",
                    {
                        "default": 0,
                        "min": -1,
                        "max": 0xFFFFFFFFFFFFFFFF,
                        "tooltip": "0 或 -1 = 每次随机；其它值固定。本次实际用的种子会打在采样日志里，可复制回填复现。",
                    },
                ),
                "sampler_name": (comfy.samplers.SAMPLER_NAMES, {"default": "euler"}),
                "scheduler": (comfy.samplers.SCHEDULER_NAMES, {"default": "normal"}),
                "steps": ("INT", {"default": 20, "min": 1, "max": 10000}),
                "denoise": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01}),
                # 放在最后一位：旧工作流存的前 6 个值不会错位。
                "cfg": (
                    "FLOAT",
                    {
                        "default": 1.0,
                        "min": 0.0,
                        "max": 30.0,
                        "step": 0.1,
                        "tooltip": (
                            "正/负提示词引导强度。1.0 = 只跑正向条件（和旧版完全一致，速度最快）；"
                            "大于 1 且接了「negative」才启用真正 CFG，每步会多跑一遍模型，速度约减半。"
                        ),
                    },
                ),
            },
            "optional": {
                "latent": ("LATENT",),
                "negative": (
                    "CONDITIONING",
                    {
                        "tooltip": (
                            "可选。负向条件（想排除的内容）。不接就按 1.0 单条件跑，"
                            "负向词只能写进正向提示词里。"
                        ),
                    },
                ),
            },
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        keys = ("noise_seed", "sampler_name", "scheduler", "steps", "denoise", "cfg")
        return "|".join(str(kwargs.get(key, "")) for key in keys)

    @classmethod
    def calculate_sigmas(cls, model, scheduler, steps, denoise):
        """按 denoise 截断 sigma 调度表（和 ComfyUI 自带 BasicScheduler 一致）。

        denoise < 1 时先把整条调度表按 ``int(steps / denoise)`` 铺满，再取末尾
        ``steps + 1`` 个 sigma 当作本次要走的区间：起点落在调度表中段，实际步数仍
        是 steps。以前这里没有截断，denoise 控件等于摆设（永远按 1.0 跑）。
        """
        steps = max(1, int(steps))
        denoise = min(1.0, max(0.0, float(denoise)))
        model_sampling = model.get_model_object("model_sampling")
        if denoise >= 1.0:
            return comfy.samplers.calculate_sigmas(model_sampling, scheduler, steps)
        if denoise <= 0.0:
            # 空 sigma：guider.sample 会原样返回输入 latent，等于不采样。
            return torch.FloatTensor([])
        total_steps = max(steps, int(steps / denoise))
        sigmas = comfy.samplers.calculate_sigmas(model_sampling, scheduler, total_steps)
        return sigmas[-(steps + 1):]

    def sample(
        self,
        model,
        conditioning,
        latent,
        noise_seed,
        sampler_name,
        scheduler,
        steps,
        denoise,
        sampler=None,
        sigmas=None,
        on_step=None,
        on_preview=None,
        cfg=1.0,
        negative=None,
    ):
        """一次完整采样：等价于 RandomNoise + BasicScheduler + KSamplerSelect + BasicGuider + SamplerCustomAdvanced。"""
        # 外部 SAMPLER / SIGMAS（例如 DMAD Sampler + DMAD Sigmas）优先。
        # 未连接时完全保持原来的 sampler_name / scheduler / steps / denoise 行为。
        if sigmas is None:
            sigmas = self.calculate_sigmas(model, scheduler, steps, denoise)
        else:
            if not torch.is_tensor(sigmas):
                sigmas = torch.as_tensor(sigmas, dtype=torch.float32)
            sigmas = sigmas.detach().to(device="cpu", dtype=torch.float32).flatten().contiguous()
            if sigmas.numel() < 2:
                raise ValueError("外部 SIGMAS 至少需要包含两个 sigma 值")
            if float(denoise) < 1.0:
                print("[MiniMax H3 Aicg] 已连接外部 SIGMAS，denoise 控件不再截断这条外部调度。")
        # 上一个节点（渲染器）的 seed 是 64 位控件，可能大于 32 位；这里统一落到
        # 64 位无符号区间。0 和负数（-1）都表示随机，避免把 -1 当成一个固定巨种子。
        raw_seed = int(noise_seed if noise_seed is not None else 0)
        seed_rolled = raw_seed <= 0
        if seed_rolled:
            noise_seed = _roll_inference_seed()
        else:
            noise_seed = raw_seed & 0xFFFFFFFFFFFFFFFF
            if noise_seed == 0:
                noise_seed = _roll_inference_seed()
                seed_rolled = True

        noise = comfy.sample.prepare_noise(latent["samples"], noise_seed)
        sampler = sampler if sampler is not None else comfy.samplers.sampler_object(sampler_name)
        # 引导器：默认仍是单条件的 Guider_Basic（和旧版结果完全一致）。
        # 只有「接了 negative 且 cfg > 1」时才换成底层 comfy.samplers.CFGGuider 走真 CFG。
        # 注意不能用 comfy_extras.nodes_custom_sampler.CFGGuider：那是 V3 的 io.ComfyNode 壳类，
        # 直接 CFGGuider(model) 会抛 “__init__() takes 1 positional argument but 2 were given”。
        try:
            cfg_value = float(cfg if cfg is not None else 1.0)
        except (TypeError, ValueError):
            cfg_value = 1.0
        cfg_value = min(max(cfg_value, 0.0), 30.0)
        use_cfg = cfg_value > 1.0001 and negative is not None
        if negative is not None and cfg_value <= 1.0001:
            print(
                "[MiniMax H3 Aicg] 已接 negative，但 cfg 不大于 1：按单条件跑（不会多算一遍模型）。"
                "想要真 CFG 请把 cfg 调到 1.1 以上。"
            )
        elif negative is None and cfg_value > 1.0001:
            print(
                f"[MiniMax H3 Aicg] cfg={cfg_value:.1f} 但没接 negative：按单条件跑，实际 cfg 视为 1.0。"
                "要启用负向引导请把负向条件接到 negative 输入。"
            )
        if use_cfg:
            guider = comfy.samplers.CFGGuider(model)
            guider.set_conds(conditioning, negative)
            guider.set_cfg(cfg_value)
        else:
            # 新版 ComfyUI 把 BasicGuider 迁成了 V3 节点（io.ComfyNode），直接 new 会抛
            # “__init__() takes 1 positional argument but 2 were given”，这里改用底层 Guider_Basic。
            guider = nodes_custom_sampler.Guider_Basic(model)
            guider.set_conds(conditioning)
        latent = latent.copy()
        # Preserve packed AV masks. A zero audio mask means second-pass video
        # refinement must keep the source audio rows unchanged.

        # 进度条按「实际采样步数」算：父节点（渲染器）会把每步回调转成前端进度条，
        # 这里的 pbar 继续走 ComfyUI 原生进度，两边互不影响。
        total_steps = max(1, len(sigmas) - 1)
        pbar = comfy.utils.ProgressBar(total_steps)
        completed_steps = 0
        sampling_started_at = time.perf_counter()
        print(
            f"[MiniMax H3 Aicg] 采样开始：{sampler_name} / {scheduler}，"
            f"共 {total_steps} 步，denoise={float(denoise):.2f}，"
            f"cfg={cfg_value if use_cfg else 1.0:.2f}（{'正负双条件' if use_cfg else '单条件'}），"
            f"seed={noise_seed}{'（由 0 随机得到）' if seed_rolled else ''}"
        )

        def _progress_callback(*args):
            nonlocal completed_steps
            completed_steps += 1
            if on_step is not None:
                try:
                    on_step(completed_steps, total_steps)
                except Exception:
                    pass
            elapsed = time.perf_counter() - sampling_started_at
            print(
                f"[MiniMax H3 Aicg] 采样进度 {completed_steps}/{total_steps}，"
                f"已用 {elapsed:.1f}s"
            )
            preview = None
            if on_preview is not None:
                # 采样器回调签名是 (step, x0, x, total_steps)，这里只取第 2 个参数，
                # 兼容个别采样器额外塞参数的情况。父节点（渲染器）会把这一步的预览图
                # 解出来，并按 ComfyUI 原生格式返回，好让 Nodes 2.0（Vue 节点）的节点
                # 预览图也能显示，所以这里要接住它的返回值。
                x0 = args[1] if len(args) > 1 else None
                try:
                    preview = on_preview(x0, completed_steps, total_steps)
                except Exception:
                    preview = None
            # preview 是 (格式, PIL 图, 最大边) 或 None：带预览时 ComfyUI 原生的进度
            # hook 会把图作为二进制预览消息发给前端，Vue 节点模式就画在节点上。
            pbar.update_absolute(completed_steps, total_steps, preview)

        samples = guider.sample(
            noise,
            latent["samples"],
            sampler,
            sigmas,
            denoise_mask=latent.get("noise_mask"),
            callback=_progress_callback,
            disable_pbar=False,
            seed=noise_seed,
        )
        samples = samples.to(comfy.model_management.intermediate_device())

        out = latent.copy()
        out.pop("downscale_ratio_spacial", None)
        out.pop("downscale_ratio_temporal", None)
        out["samples"] = samples
        return (out,)


NODE_CLASS_MAPPINGS = {"MiniMaxH3EasySamplerAdvanced": AICG3DSamplerAdvanced}

NODE_DISPLAY_NAME_MAPPINGS = {
    "MiniMaxH3EasySamplerAdvanced": "AICG-采样器（高级）"
}
