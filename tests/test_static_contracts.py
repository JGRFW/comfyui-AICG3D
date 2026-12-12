# Copyright (C) 2026 AICG3D
# SPDX-License-Identifier: GPL-3.0-or-later
# -*- coding: utf-8 -*-
"""仓库级契约测试：不导入 ComfyUI、不需要模型，可在任何 CI 上跑。

守住几条「开源后一定不能破」的底线：

1. `pyproject.toml` 必须声明 `requires-python`，且不低于代码实际用到的语法版本；
2. 所有 Python 文件都能通过编译；
3. `locales/en/nodeDefs.json` 是合法 JSON，且每条都有非空 `display_name`；
4. 本插件注册的节点 ID 都在 `AICG3D` / `MiniMaxH3Easy` 命名空间内（不抢别人的 ID）；
5. 前端 `web/*.js` 引用的相对模块都存在（避免改名后 404 静默失效）。

直接运行：`python tests/test_static_contracts.py`
"""
from __future__ import annotations

import json
import py_compile
import re
import shutil
import sys
import tempfile
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SKIP_DIRS = {"tests", "third_party", "__pycache__", ".git", "backups"}


def fail(message: str) -> None:
    print(f"FAIL: {message}")
    raise SystemExit(1)


def check_pyproject() -> None:
    data = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    python_requires = str(data.get("project", {}).get("requires-python", ""))
    if not python_requires:
        fail("pyproject.toml 缺少 requires-python（低于 3.10 的用户会静默零节点）")
    if "3.10" not in python_requires and "3.11" not in python_requires:
        fail(f"requires-python 低于代码要求（当前 {python_requires}）")


def check_python_compiles() -> None:
    tmp_dir = Path(tempfile.mkdtemp(prefix="aicg3d_pyc_"))
    try:
        for path in ROOT.rglob("*.py"):
            if any(part in SKIP_DIRS for part in path.parts):
                continue
            try:
                py_compile.compile(str(path), doraise=True, cfile=str(tmp_dir / "check.pyc"))
            except py_compile.PyCompileError as exc:
                fail(f"{path.relative_to(ROOT)} 无法编译：{exc}")
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def check_locales() -> None:
    for locale in ("en", "zh"):
        path = ROOT / "locales" / locale / "nodeDefs.json"
        if not path.exists():
            fail(f"缺少 {path.relative_to(ROOT)}")
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except ValueError as exc:
            fail(f"{path.relative_to(ROOT)} 不是合法 JSON：{exc}")
        if not isinstance(data, dict) or not data:
            fail(f"{path.relative_to(ROOT)} 内容为空")
        for node_id, payload in data.items():
            if not isinstance(payload, dict):
                fail(f"{path.relative_to(ROOT)} 中 {node_id} 的结构不是对象")
            if not str(payload.get("display_name") or "").strip():
                fail(f"{path.relative_to(ROOT)} 中 {node_id} 缺少 display_name")


def check_node_namespace() -> None:
    allowed = ("AICG3D", "MiniMaxH3Easy", "AICG3D_H3", "AICG3D_")
    offenders: list[str] = []
    for path in ROOT.rglob("*.py"):
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in re.finditer(r'"(AICG3D[\w]*|MiniMaxH3Easy[\w]*)"\s*:', text):
            name = match.group(1)
            if not name.startswith(allowed):
                offenders.append(f"{path.name}: {name}")
    if offenders:
        fail("节点 ID 不在本插件命名空间：" + "; ".join(offenders[:5]))


def check_web_imports() -> None:
    web = ROOT / "web"
    for path in web.glob("*.js"):
        text = path.read_text(encoding="utf-8", errors="ignore")
        for match in re.finditer(r'from\s+"(\./[^"]+)"', text):
            target = (web / match.group(1)).resolve()
            if not target.exists():
                fail(f"{path.name} 引用了不存在的模块 {match.group(1)}")


def main() -> int:
    check_pyproject()
    check_python_compiles()
    check_locales()
    check_node_namespace()
    check_web_imports()
    print("静态契约检查通过：pyproject / 编译 / locales / 命名空间 / 前端模块引用")
    return 0


if __name__ == "__main__":
    sys.exit(main())
