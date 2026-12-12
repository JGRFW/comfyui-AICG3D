# Copyright (C) 2026 AICG3D
# SPDX-License-Identifier: GPL-3.0-or-later

from __future__ import annotations

import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


PLUGIN_ROOT = Path(__file__).resolve().parents[2]
COMFY_ROOT = PLUGIN_ROOT.parents[1]
for path in (str(COMFY_ROOT), str(PLUGIN_ROOT)):
    if path not in sys.path:
        sys.path.insert(0, path)

from aicg3d_h3easy import nodes as h3_nodes  # noqa: E402
from aicg3d_h3easy import final_sequence_packed as packed  # noqa: E402


SCOPE = "test:partial-recover"
CHAIN = "root:partial"


def _seed_memory(entries: dict[int, str]) -> None:
    """entries: index -> node_id；写入进程内段落缓存。"""
    with h3_nodes._SEQUENCE_LIVE_CACHE_LOCK:
        for index, node_id in entries.items():
            h3_nodes._SEQUENCE_LIVE_CACHE[(SCOPE, CHAIN, index)] = SimpleNamespace(
                index=index, node_id=node_id, disk_path="",
            )


def _clear_memory(indices: list[int]) -> None:
    with h3_nodes._SEQUENCE_LIVE_CACHE_LOCK:
        for index in indices:
            h3_nodes._SEQUENCE_LIVE_CACHE.pop((SCOPE, CHAIN, index), None)


def _write_segment(directory: Path, index: int, stamp: str, digest: str) -> Path:
    path = directory / f"AICG3D_segment_{index:04d}_{stamp}_{digest}.mp4"
    path.write_bytes(b"fake-mp4")
    return path


def test_partial_chain_skips_missing_indices_without_error() -> None:
    _seed_memory({1: "node-1", 3: "node-3", 5: "node-5"})
    try:
        chain, missing, recovery = h3_nodes._sequence_resolve_partial_chain(
            SCOPE, CHAIN, 5, [1, 2, 3, 4, 5], [], ""
        )
        assert [item.index for item in chain] == [1, 3, 5]
        assert missing == ["第 2 段", "第 4 段"]
        assert recovery is False
    finally:
        _clear_memory([1, 3, 5])


def test_partial_chain_node_id_mode_skips_missing_nodes() -> None:
    _seed_memory({1: "node-1", 3: "node-3"})
    try:
        chain, missing, recovery = h3_nodes._sequence_resolve_partial_chain(
            SCOPE, CHAIN, 3, [], ["node-1", "node-2", "node-3"], ""
        )
        assert [item.index for item in chain] == [1, 3]
        assert missing == ["节点 node-2"]
        assert recovery is False
    finally:
        _clear_memory([1, 3])


def test_disk_scan_picks_newest_file_per_index() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        old = _write_segment(directory, 1, "20261124_110000", "aaaaaaaaaa")
        time.sleep(0.02)
        new = _write_segment(directory, 1, "20261124_120000", "bbbbbbbbbb")
        _write_segment(directory, 2, "20261124_120100", "cccccccccc")
        # 非插件命名的文件不应被识别。
        (directory / "user-clip.mp4").write_bytes(b"x")

        scan = h3_nodes._sequence_scan_disk_segments(str(directory))
        assert list(scan) == [1, 2]
        assert scan[1] == str(new.resolve())
        assert old.exists()

        filtered = h3_nodes._sequence_scan_disk_segments(str(directory), [2])
        assert list(filtered) == [2]


def test_resolver_fills_missing_segments_from_disk() -> None:
    _seed_memory({1: "node-1", 3: "node-3"})
    try:
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            _write_segment(directory, 2, "20261124_120000", "dddddddddd")
            _write_segment(directory, 4, "20261124_120100", "eeeeeeeeee")
            chain, missing, recovery = h3_nodes._sequence_resolve_partial_chain(
                SCOPE, CHAIN, 4, [1, 2, 3, 4], [], str(directory)
            )
        assert [item.index for item in chain] == [1, 2, 3, 4]
        assert missing == []
        assert recovery is False
        # 磁盘兜底段携带 disk_path，内存段不带。
        assert chain[0].disk_path == ""
        assert chain[1].disk_path.endswith("0002") or "0002" in chain[1].disk_path
        assert chain[1].config is None
        assert chain[1].sample is None
    finally:
        _clear_memory([1, 3])


def test_resolver_marks_disk_only_chain_as_recovery() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        for index in (1, 2, 3):
            _write_segment(directory, index, "20261124_120000", f"ff{index:08d}")
        chain, missing, recovery = h3_nodes._sequence_resolve_partial_chain(
            SCOPE, CHAIN, 3, [1, 2, 3], [], str(directory)
        )
    assert [item.index for item in chain] == [1, 2, 3]
    assert missing == []
    assert recovery is True
    assert all(item.disk_path for item in chain)
    assert all(item.config is None and item.sample is None for item in chain)


def test_resolver_raises_when_neither_memory_nor_disk_has_segments() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        try:
            h3_nodes._sequence_resolve_partial_chain(
                SCOPE, CHAIN, 3, [1, 2, 3], [], str(tmp)
            )
        except ValueError as exc:
            assert "可合成的段落" in str(exc)
        else:
            raise AssertionError("缺少段落时应当报错")


class _FakeVideo:
    def get_components(self):
        return None


def test_upscale_node_skips_hd_when_bundle_is_missing() -> None:
    node = packed.MiniMaxH3EasyFinalSequenceUpscale()
    sequence = packed.MiniMaxH3FinalSequence(
        video=_FakeVideo(),
        h3_bundle=None,
        saved_file="video/recovered.mp4",
        seam_report="磁盘恢复拼接报告",
    )
    combined = {
        "ui": {"images": [{"filename": "recovered.mp4"}]},
        "result": (sequence.video, sequence.saved_file, sequence.seam_report, sequence),
    }
    with patch.object(node, "combine", return_value=combined), patch.object(
        packed.MiniMaxH3EasyFinalHighResUpscalePacked,
        "upscale_final_video",
    ) as upscale:
        result = node.final_sequence_upscale(
            final_segment=object(),
            second_pass=True,
            repair_engine=h3_nodes.PASS2_REPAIR_OFF,
            relay_vsr_enabled=True,
        )

    assert upscale.call_count == 0
    assert result["result"][:3] == (
        sequence.video,
        "video/recovered.mp4",
        "磁盘恢复拼接报告",
    )
    assert "跳过整片二采" in result["result"][3]


def main() -> None:
    tests = (
        test_partial_chain_skips_missing_indices_without_error,
        test_partial_chain_node_id_mode_skips_missing_nodes,
        test_disk_scan_picks_newest_file_per_index,
        test_resolver_fills_missing_segments_from_disk,
        test_resolver_marks_disk_only_chain_as_recovery,
        test_resolver_raises_when_neither_memory_nor_disk_has_segments,
        test_upscale_node_skips_hd_when_bundle_is_missing,
    )
    for test in tests:
        test()
        print(f"PASS {test.__name__}")
    print(f"PASS {len(tests)} partial-recovery checks")


if __name__ == "__main__":
    main()
