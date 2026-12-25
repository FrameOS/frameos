"""The Nim modules the firmware may import, for the checks that read them."""

from __future__ import annotations

import re
from pathlib import Path

ENTRY = "src/embedded/embedded_main.nim"
IMPORT = re.compile(r"^\s*(?:from\s+(\S+)\s+import\b|(?:import|include)\s+(.+))", re.M)


def without_text(source: str) -> str:
    """The source with comments and strings blanked, every offset kept."""
    pattern = re.compile(r'#\[.*?\]#|"""(?:.|\n)*?"""(?!")|\br"[^"\n]*"|"(?:\\.|[^"\\\n])*"|#[^\n]*|\'(?:\\.[^\']*|[^\'\\])\'', re.S)
    return pattern.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), source)


def imported(source: str) -> list[str]:
    names: list[str] = []
    for match in IMPORT.finditer(source):
        text = match.group(1) or match.group(2)
        if match.group(2) and text.rstrip().endswith((",", "[")):
            text += source[match.end():].split("\n\n", 1)[0].replace("\n", " ")
        text = re.sub(r"\s+(?:except|as)\s+.*", "", text)
        for group in re.finditer(r"([\w./]+)/\[([^\]]*)\]|([\w./]+)", text):
            if group.group(3):
                names.append(group.group(3))
            else:
                names += [f"{group.group(1)}/{part.strip()}" for part in group.group(2).split(",")]
    return names


def modules(frameos: Path) -> list[Path]:
    """What the entry imports, through every `when`: more than is linked."""
    roots = [frameos / "src", frameos / "pixie" / "src"]
    seen: dict[Path, None] = {}
    queue = [(frameos / ENTRY).resolve()]
    while queue:
        path = queue.pop()
        if path in seen:
            continue
        seen[path] = None
        for name in imported(without_text(path.read_text())):
            for base in (path.parent, *roots):
                found = (base / f"{name}.nim").resolve()
                if found.is_file() and "tests" not in found.parts:
                    queue.append(found)
                    break
    return sorted(seen)
