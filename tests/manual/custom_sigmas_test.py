# Copyright (C) 2026 AICG3D
# SPDX-License-Identifier: GPL-3.0-or-later

"""Checks for the renderer's built-in custom sigmas (formerly an external node).

The renderer used to need a KJNodes ``Custom Sigmas`` node wired into its
``sigmas`` input.  The same schedule now lives inside the node, folded behind
``custom_sigmas_enabled``, while the external socket keeps priority.
"""

from __future__ import annotations

import sys
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parents[2]
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

import torch  # noqa: E402

from aicg3d_h3easy.nodes import (  # noqa: E402
    MiniMaxH3EasyRenderAdvancedWithModel,
    _custom_sigmas_tensor,
    _external_sampling_steps,
    _loglinear_interp_sigmas,
    _parse_custom_sigmas,
    _resolve_custom_sigmas,
)

WORKFLOW_STRING = "1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0"


def test_parse_accepts_commas_newlines_and_chinese_commas() -> None:
    assert _parse_custom_sigmas("1.0, 0.5, 0.0") == [1.0, 0.5, 0.0]
    assert _parse_custom_sigmas("1.0\n0.5\n0") == [1.0, 0.5, 0.0]
    assert _parse_custom_sigmas("1.0，0.5，0") == [1.0, 0.5, 0.0]
    assert _parse_custom_sigmas("  ,  ") is None
    assert _parse_custom_sigmas("") is None


def test_parse_reports_the_offending_token() -> None:
    try:
        _parse_custom_sigmas("1.0, abc, 0")
    except ValueError as exc:
        assert "abc" in str(exc), str(exc)
    else:
        raise AssertionError("a malformed sigma list must be reported, not silently dropped")


def test_loglinear_interp_matches_kjnodes_behaviour() -> None:
    # KJNodes interpolates log(sigmas reversed) and then exponentiates back, so
    # the endpoints stay put and the middle is log-linear.
    values = [1.0, 0.5, 0.25]
    interped = _loglinear_interp_sigmas(values, 5)
    assert len(interped) == 5
    assert abs(interped[0] - 1.0) < 1e-6
    assert abs(interped[-1] - 0.25) < 1e-6
    # log-linear between 1.0 and 0.25 means the geometric midpoints.
    assert abs(interped[2] - 0.5) < 1e-5, interped


def test_workflow_string_becomes_eleven_sigmas_ending_at_zero() -> None:
    tensor = _custom_sigmas_tensor(WORKFLOW_STRING, 10, "测试")
    assert isinstance(tensor, torch.Tensor)
    assert tensor.numel() == 11, tensor.numel()
    assert float(tensor[-1]) == 0.0
    assert float(tensor[0]) > 0.9, float(tensor[0])
    assert _external_sampling_steps(tensor, 6) == 10


def test_tensor_is_strictly_decreasing_for_a_sane_schedule() -> None:
    tensor = _custom_sigmas_tensor("1.0, 0.8, 0.6, 0.4, 0.2, 0.0", 5, "测试")
    assert tensor.numel() == 6
    assert bool((tensor[:-1] >= tensor[1:]).all()), tensor


def test_negative_values_are_rejected() -> None:
    try:
        _custom_sigmas_tensor("1.0, -0.5, 0", 2, "测试")
    except ValueError as exc:
        assert "负" in str(exc), str(exc)
    else:
        raise AssertionError("negative sigmas must be rejected")


def test_single_value_is_rejected() -> None:
    try:
        _custom_sigmas_tensor("1.0", 2, "测试")
    except ValueError as exc:
        assert "两个" in str(exc), str(exc)
    else:
        raise AssertionError("a single sigma cannot form a schedule")


def test_resolution_prefers_external_sigmas() -> None:
    external = torch.tensor([1.0, 0.5, 0.0], dtype=torch.float32)
    resolved = _resolve_custom_sigmas(external, True, WORKFLOW_STRING, 10, "测试")
    assert resolved is external


def test_resolution_uses_the_builtin_values_when_enabled() -> None:
    resolved = _resolve_custom_sigmas(None, True, WORKFLOW_STRING, 10, "测试")
    assert isinstance(resolved, torch.Tensor)
    assert resolved.numel() == 11


def test_resolution_ignores_the_builtin_values_when_switched_off() -> None:
    assert _resolve_custom_sigmas(None, False, WORKFLOW_STRING, 10, "测试") is None


def test_empty_text_falls_back_to_the_scheduler() -> None:
    assert _resolve_custom_sigmas(None, True, "   ", 10, "测试") is None


def test_render_accel_exposes_the_folded_widgets_last() -> None:
    required = MiniMaxH3EasyRenderAdvancedWithModel.INPUT_TYPES()["required"]
    names = list(required.keys())
    for name in ("custom_sigmas_enabled", "custom_sigmas_string", "custom_sigmas_steps"):
        assert name in names, name
    # Appended after every legacy widget so old positional workflow values hold.
    assert names[-3:] == [
        "custom_sigmas_enabled",
        "custom_sigmas_string",
        "custom_sigmas_steps",
    ], names[-3:]
    assert names[0] == "model", names[0]
    assert required["custom_sigmas_steps"][1]["default"] == 10


def test_signature_accepts_the_new_kwargs() -> None:
    import inspect  # noqa: PLC0415

    params = inspect.signature(MiniMaxH3EasyRenderAdvancedWithModel.render).parameters
    for name in ("custom_sigmas_enabled", "custom_sigmas_string", "custom_sigmas_steps"):
        assert name in params, name


def main() -> None:
    tests = (
        test_parse_accepts_commas_newlines_and_chinese_commas,
        test_parse_reports_the_offending_token,
        test_loglinear_interp_matches_kjnodes_behaviour,
        test_workflow_string_becomes_eleven_sigmas_ending_at_zero,
        test_tensor_is_strictly_decreasing_for_a_sane_schedule,
        test_negative_values_are_rejected,
        test_single_value_is_rejected,
        test_resolution_prefers_external_sigmas,
        test_resolution_uses_the_builtin_values_when_enabled,
        test_resolution_ignores_the_builtin_values_when_switched_off,
        test_empty_text_falls_back_to_the_scheduler,
        test_render_accel_exposes_the_folded_widgets_last,
        test_signature_accepts_the_new_kwargs,
    )
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
    print(f"PASS {len(tests)} custom sigmas checks")


if __name__ == "__main__":
    main()
