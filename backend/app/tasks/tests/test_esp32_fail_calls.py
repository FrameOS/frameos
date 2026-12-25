"""A failure in the firmware's Nim is one call (docs/esp32-image-size.md, "A failure is one call")."""

import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(REPO / "embedded" / "esp32" / "tools"))
from firmware_modules import modules  # noqa: E402

# The kinds that have a call, and the three procs that are those calls.
RAISE = re.compile(r"raise newException\(\s*(PixieError|ValueError|IOError|JSException)\s*,\s*")
THE_CALLS = {"failing.nim", "common.nim", "burrito.nim"}


def arguments(text: str, at: int) -> str:
    """What follows the kind, up to the bracket that closes the call."""
    depth, quoted, end = 1, False, at
    while depth and end < len(text):
        char = text[end]
        if quoted:
            end += char == "\\"
            quoted = char != '"'
        elif char == '"':
            quoted = True
        elif char in "([{":
            depth += 1
        elif char in ")]}":
            depth -= 1
        end += 1
    return " ".join(text[at : end - 1].split())


def written_out(path: Path) -> list[str]:
    text, found = path.read_text(), []
    for match in RAISE.finditer(text):
        message = arguments(text, match.end())
        if message == "msg" and path.name in THE_CALLS:
            continue
        # A raise that names the error it came from keeps both.
        if re.search(r",\s*(e|error|getCurrentException\(\))$", message):
            continue
        found.append(f"{path.relative_to(REPO)}: raise newException({match.group(1)}, {message[:60]})")
    return found


def test_no_firmware_module_writes_a_raise_out():
    found = []
    for path in modules(REPO / "frameos"):
        if str(path).startswith(str(REPO)):
            found += written_out(path)
    assert not found, "write failPixie / failValue / failIo / failJs instead:\n" + "\n".join(found)


def test_what_counts(tmp_path: Path):
    sample = tmp_path / "sample.nim"
    sample.write_text(
        'proc a() =\n  raise newException(ValueError, "bad " & $1)\n'
        "proc b() =\n  raise newException(\n    PixieError, \"long\"\n  )\n"
        "proc c() =\n  try: discard\n  except IOError as e:\n    raise newException(PixieError, e.msg, e)\n"
        'proc d() =\n  raise newException(KeyError, "other kinds are left")\n'
    )
    global REPO
    kept, REPO = REPO, tmp_path
    try:
        assert len(written_out(sample)) == 2
    finally:
        REPO = kept
