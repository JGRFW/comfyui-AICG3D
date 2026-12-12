# Copyright (C) 2026 AICG3D
# SPDX-License-Identifier: GPL-3.0-or-later

"""Regression checks for the H3 per-call reference budget (9 pictures / 3 video / 3 audio).

A Media Loader is an unrestricted library.  A prompt that writes no
``<Picture N>`` tag falls back to "send the whole library", which used to hand
ten pictures to ``_validate_reference_media`` and abort the whole segment.
The fallback must now be clamped to the model budget while an explicit tag
selection keeps honouring the references the prompt actually named.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parents[2]
if str(PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(PLUGIN_ROOT))

from aicg3d_h3easy.nodes import (  # noqa: E402
    MAX_IMAGES,
    MAX_VIDEOS,
    _MediaInput,
    _validate_reference_media,
    bind_reference_media,
)


def _library(images: int = 0, videos: int = 0, audios: int = 0) -> list[_MediaInput]:
    items: list[_MediaInput] = []
    index = 1
    for _ in range(images):
        items.append(_MediaInput(index, "image", None))
        index += 1
    for _ in range(videos):
        items.append(_MediaInput(index, "video", None))
        index += 1
    for _ in range(audios):
        items.append(_MediaInput(index, "audio", None))
        index += 1
    return items


def test_untagged_library_is_clamped_to_the_image_budget() -> None:
    items = _library(images=10)
    kept, prompt = bind_reference_media("一段没有任何引用标签的提示词。", items, "测试段落 1")
    assert len(kept) == MAX_IMAGES, len(kept)
    assert [item.input_index for item in kept] == list(range(1, MAX_IMAGES + 1))
    assert prompt == "一段没有任何引用标签的提示词。"
    _validate_reference_media(kept, "测试段落 1")


def test_untagged_library_clamps_each_media_type_separately() -> None:
    items = _library(images=12, videos=5, audios=4)
    kept, _prompt = bind_reference_media("纯文字提示词", items, "测试段落 2")
    counts = {"image": 0, "video": 0, "audio": 0}
    for item in kept:
        counts[item.media_type] += 1
    # Untagged prompts still drop audio: it must stay an explicit reference.
    assert counts == {"image": MAX_IMAGES, "video": MAX_VIDEOS, "audio": 0}, counts
    _validate_reference_media(kept, "测试段落 2")


def test_explicit_tags_keep_the_selected_subset() -> None:
    items = _library(images=10, videos=2, audios=2)
    kept, prompt = bind_reference_media(
        "人物 <Picture 4> 与道具 <Picture 10>，动作参考 <Video 2>，声音 <Audio 1>。",
        items,
        "测试段落 3",
    )
    assert [item.input_index for item in kept] == [4, 10, 12, 13], [item.input_index for item in kept]
    assert "<Picture 1>" in prompt and "<Picture 2>" in prompt
    assert "<Video 1>" in prompt and "<Audio 1>" in prompt
    assert "<Picture 4>" not in prompt and "<Picture 10>" not in prompt
    _validate_reference_media(kept, "测试段落 3")


def test_tags_that_miss_the_library_fall_back_to_a_clamped_library() -> None:
    items = _library(images=10)
    kept, _prompt = bind_reference_media("只有无效标签 <Picture 99>", items, "测试段落 4")
    assert len(kept) == MAX_IMAGES
    _validate_reference_media(kept, "测试段落 4")


def test_explicit_selection_past_the_budget_is_downgraded_not_fatal() -> None:
    items = _library(images=10)
    tags = " ".join(f"<Picture {index}>" for index in range(1, 11))
    kept, prompt = bind_reference_media(tags, items, "测试段落 5")
    assert len(kept) == MAX_IMAGES, len(kept)
    assert [item.input_index for item in kept] == list(range(1, MAX_IMAGES + 1))
    # The tenth reference has no H3 slot, so it becomes plain prose instead of
    # aborting the shot, and every surviving tag keeps a matching reference.
    assert "<Picture 10>" not in prompt, prompt
    assert "图像 10" in prompt, prompt
    _validate_reference_media(kept, "测试段落 5")


def test_workflow_sized_prompt_with_ten_named_pictures_still_runs() -> None:
    # Mirrors the reported workflow: 21 pictures in the loader, ten distinct
    # tags in one shot prompt, one picture named twice.
    items = _library(images=21)
    prompt = (
        "S1 长相 <Picture 1>，服装 <Picture 4>；S2 <Picture 2> / <Picture 5>；"
        "S3 <Picture 3> / <Picture 6>；环境 <Picture 7>；夜景 <Picture 10>；"
        "不得把 <Picture 8>、<Picture 9> 或 <Picture 10> 当作身份图；"
        "首帧 <Picture 8>。<Picture 1> 复用一次。"
    )
    kept, rewritten = bind_reference_media(prompt, items, "视频段落 1")
    assert len(kept) == MAX_IMAGES, len(kept)
    _validate_reference_media(kept, "视频段落 1")
    referenced = sorted({item.input_index for item in kept})
    assert referenced == [1, 2, 3, 4, 5, 6, 7, 8, 10], referenced
    # The tenth distinct picture (global #9 here) lost its slot: it turns into
    # plain prose, while every surviving tag maps onto a real reference.
    assert rewritten.count("图像 9") == 1, rewritten
    numbers = sorted(int(n) for n in re.findall(r"<Picture (\d+)>", rewritten))
    assert set(numbers) == set(range(1, MAX_IMAGES + 1)), numbers
    repeats = re.findall(r"<Picture (\d+)> 复用一次", rewritten)
    assert repeats, rewritten


def test_unbounded_binding_keeps_every_reference() -> None:
    items = _library(images=10)
    tags = " ".join(f"<Picture {index}>" for index in range(1, 11))
    from aicg3d_h3easy.nodes import bind_segment_media  # noqa: PLC0415

    chosen, rewritten = bind_segment_media(tags, items)
    assert len(chosen) == 10, len(chosen)
    assert "<Picture 10>" in rewritten, rewritten


def test_audio_only_mention_falls_back_to_library_visuals() -> None:
    # Reported workflow: the prompt references only <Audio 1> while the
    # character pictures sit untagged in the library. Ref2VA still needs a
    # visual, so the untagged pictures ride along as fallback reference
    # instead of aborting the shot with "needs an image or video".
    items = _library(images=4, audios=1)
    kept, _prompt = bind_reference_media("配乐采用 <Audio 1>，人物用默认参考素材。", items, "测试段落 6")
    counts = {"image": 0, "video": 0, "audio": 0}
    for item in kept:
        counts[item.media_type] += 1
    assert counts == {"image": 4, "video": 0, "audio": 1}, counts
    _validate_reference_media(kept, "测试段落 6")


def test_audio_only_mention_clamps_fallback_visuals_to_budget() -> None:
    items = _library(images=12, audios=1)
    kept, _prompt = bind_reference_media("声音 <Audio 1>，其余画面用库内素材。", items, "测试段落 7")
    counts = {"image": 0, "video": 0, "audio": 0}
    for item in kept:
        counts[item.media_type] += 1
    assert counts == {"image": MAX_IMAGES, "video": 0, "audio": 1}, counts
    _validate_reference_media(kept, "测试段落 7")


def test_audio_only_without_any_visual_still_rejects() -> None:
    # A library that really has no picture/video cannot satisfy Ref2VA; the
    # hard validation must still fire instead of silently sending audio only.
    items = _library(audios=1)
    kept, _prompt = bind_reference_media("声音 <Audio 1>", items, "测试段落 8")
    try:
        _validate_reference_media(kept, "测试段落 8")
    except ValueError:
        return
    raise AssertionError("audio-only reference without any visual must still be rejected")


def main() -> None:
    tests = (
        test_untagged_library_is_clamped_to_the_image_budget,
        test_untagged_library_clamps_each_media_type_separately,
        test_explicit_tags_keep_the_selected_subset,
        test_tags_that_miss_the_library_fall_back_to_a_clamped_library,
        test_explicit_selection_past_the_budget_is_downgraded_not_fatal,
        test_workflow_sized_prompt_with_ten_named_pictures_still_runs,
        test_unbounded_binding_keeps_every_reference,
        test_audio_only_mention_falls_back_to_library_visuals,
        test_audio_only_mention_clamps_fallback_visuals_to_budget,
        test_audio_only_without_any_visual_still_rejects,
    )
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
    print(f"PASS {len(tests)} reference budget checks")


if __name__ == "__main__":
    main()
