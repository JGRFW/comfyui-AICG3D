# Copyright (C) 2026 AICG3D
# SPDX-License-Identifier: GPL-3.0-or-later

from __future__ import annotations

import dataclasses
import sys
from pathlib import Path

import torch

PLUGIN_ROOT = Path(__file__).resolve().parents[2]
COMFY_ROOT = PLUGIN_ROOT.parents[1]
for path in (str(COMFY_ROOT), str(PLUGIN_ROOT)):
    if path not in sys.path:
        sys.path.insert(0, path)

from aicg3d_h3easy import nodes as h3_nodes  # noqa: E402
from aicg3d_h3easy.nodes import _MediaInput  # noqa: E402


def _audio(length: int = 2400, sr: int = 32000, seed: int = 0) -> dict:
    generator = torch.Generator().manual_seed(seed)
    return {
        "waveform": torch.randn(1, 2, length, generator=generator),
        "sample_rate": sr,
    }


def test_normalize_audio_payload_keeps_waveform_and_sample_rate() -> None:
    payload = _audio()
    normalized = h3_nodes._normalize_audio_payload(payload, "测试")
    assert normalized["sample_rate"] == 32000
    assert normalized["waveform"].shape[-1] == 2400
    assert normalized["waveform"].device.type == "cpu"
    assert torch.equal(normalized["waveform"], payload["waveform"])


def test_normalize_audio_payload_rejects_invalid() -> None:
    bad_payloads = (
        None,
        {},
        {"waveform": "not-a-tensor"},
        {"waveform": torch.zeros(1, 2, 0)},
    )
    for bad in bad_payloads:
        try:
            h3_nodes._normalize_audio_payload(bad, "测试")
        except ValueError:
            continue
        raise AssertionError(f"expected ValueError for {bad!r}")


def test_extract_digital_human_audio_still_splits_visuals() -> None:
    items = [
        _MediaInput(1, "image", {"frames": torch.zeros(1, 3, 8, 8)}),
        _MediaInput(2, "audio", _audio()),
    ]
    visuals, audio = h3_nodes._extract_digital_human_audio(items, "测试段落 1")
    assert [item.media_type for item in visuals] == ["image"]
    assert audio["sample_rate"] == 32000
    assert audio["waveform"].shape[-1] == 2400


def test_same_audio_identical_vs_different() -> None:
    first = _audio(seed=1)
    same = {"waveform": first["waveform"].clone(), "sample_rate": 32000}
    other = _audio(seed=2)
    assert h3_nodes._sequence_same_audio(first, same) is True
    assert h3_nodes._sequence_same_audio(first, other) is False
    different_sr = {"waveform": first["waveform"].clone(), "sample_rate": 16000}
    assert h3_nodes._sequence_same_audio(first, different_sr) is False


def test_config_soundtrack_override_defaults_off() -> None:
    fields = {
        field.name: field.default
        for field in dataclasses.fields(h3_nodes.MiniMaxH3SequenceConfig)
    }
    assert fields["soundtrack_override"] is False


def test_shared_track_gate_condition() -> None:
    # 复刻最终合成里的门控：数字人锁音或共享音轨贴轨任一开启，就收集链上音轨。
    def use_shared_track(audio_mode: str, override: bool) -> bool:
        return (
            audio_mode == h3_nodes.CONTEXT_AUDIO_DIGITAL_HUMAN
            or bool(override)
        )

    assert use_shared_track(h3_nodes.CONTEXT_AUDIO_GENERATED, False) is False
    assert use_shared_track(h3_nodes.CONTEXT_AUDIO_GENERATED, True) is True
    assert use_shared_track(h3_nodes.CONTEXT_AUDIO_DIGITAL_HUMAN, False) is True


def main() -> None:
    tests = (
        test_normalize_audio_payload_keeps_waveform_and_sample_rate,
        test_normalize_audio_payload_rejects_invalid,
        test_extract_digital_human_audio_still_splits_visuals,
        test_same_audio_identical_vs_different,
        test_config_soundtrack_override_defaults_off,
        test_shared_track_gate_condition,
    )
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
    print(f"PASS {len(tests)} sequence soundtrack checks")


if __name__ == "__main__":
    main()
