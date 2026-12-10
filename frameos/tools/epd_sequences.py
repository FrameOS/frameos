#!/usr/bin/env python3
"""Write a Waveshare driver's runs of constant sends as sequence tables.

Most of a vendor driver's Init, and much of its refresh and sleep, is one
statement after another, each a call of its SendCommand or SendData with a
constant, a DEV_Delay_ms of a constant or its busy wait: every call five or
six bytes of the ESP32 image, the byte it sends one. This rewrites a run of
SEQUENCE_MIN or more such statements in the driver's own source as a table
read by DEV_Sequence (DEV_Sequence.c, compiled on every target), which makes
the same calls in the same order with the driver's own functions:

    static const UBYTE init[] = {
        SEQ_BUSY,
        SEQ_COMMAND(0x12),                   //SWRESET
        SEQ_BUSY,
        SEQ_COMMAND(0x01, 0xf9, 0x00, 0x00), //Driver output control
        SEQ_END
    };
    DEV_Sequence(init, &EPD_2in13_V3_Ops);

The driver's functions are named once, in an ops table placed before the
first function that reads a sequence. Comments stay beside the bytes they
were written beside. A run is a statement boundary to statement boundary
with nothing but white space and comments between its statements: never the
body of an `if`, `for` or `else`, never across a preprocessor line.

Run it on a driver copied fresh from upstream (frameos/src/drivers/waveshare/
README.md), after the busy timeout is put back:

    python3 frameos/tools/epd_sequences.py frameos/src/drivers/waveshare/ePaper/EPD_2in13_V3.c

backend/app/tasks/tests/test_esp32_fold_panel_helpers.py holds every driver
the firmware links to the bus trace it had before (`epd-bus-traces.json`).
"""

from __future__ import annotations

import argparse
import importlib.util
import re
import sys
from pathlib import Path

FOLD = Path(__file__).resolve().parents[2] / "embedded" / "esp32" / "components" / "frameos_display" / "fold_panel_helpers.py"
_spec = importlib.util.spec_from_file_location("fold_panel_helpers", FOLD)
fold = importlib.util.module_from_spec(_spec)
assert _spec.loader is not None
_spec.loader.exec_module(fold)

# A call of DEV_Sequence and its ops costs about what four statements do
# (2026-12-02, #1209: runs of four were 48 bytes more, three 1 KB more).
SEQUENCE_MIN = 5
COMMAND_DATA_MAX = 0x7F  # data bytes after one command in one entry
DATA_MAX = 0x40  # data bytes in one SEQ_DATA

SEND_HELPER = re.compile(r"^(?:static\s+)?(?:inline\s+)?void\s+(\w+_Send(Command|Data))\s*\(\s*UBYTE\s+\w+\s*\)\s*\{", re.M)
BUSY_HELPER = re.compile(r"^(?:static\s+)?(?:inline\s+)?void\s+(\w*(?:[Bb]usy|[Ii]dle)\w*)\s*\(\s*(?:void)?\s*\)\s*\{", re.M)
CONSTANT = r"(0[xX][0-9A-Fa-f]+|\d+)[uU]?"


def c_int(literal: str) -> int:
    """A C integer constant's value (a leading 0 is octal)."""
    if re.fullmatch(r"0\d+", literal):
        return int(literal, 8)
    return int(literal, 0)


class Statement:
    def __init__(self, start: int, end: int, kind: str, value: int, literal: str, function: str) -> None:
        self.start, self.end = start, end
        self.kind = kind  # "Command", "Data", "Delay" or "Busy"
        self.value = value
        self.literal = literal
        self.function = function


def helpers(code: str) -> tuple[dict[str, tuple[str, int]], dict[str, int]]:
    """{SendCommand/SendData name: (kind, where its definition starts)},
    {busy wait name: where its definition starts}."""
    sends = {m.group(1): (m.group(2), m.start()) for m in SEND_HELPER.finditer(code)}
    busies = {m.group(1): m.start() for m in BUSY_HELPER.finditer(code)}
    return sends, busies


def statements(code: str, redefined: set[str]) -> list[Statement]:
    sends, busies = helpers(code)
    alternatives = []
    if sends:
        alternatives.append(r"(?P<send>" + "|".join(map(re.escape, sends)) + r")\s*\(\s*(?P<value>" + CONSTANT + r")\s*\)\s*;")
    if "DEV_Delay_ms" not in redefined:
        alternatives.append(r"DEV_Delay_ms\s*\(\s*(?P<ms>\d+)[uUlL]*\s*\)\s*;")
    if busies:
        alternatives.append(r"(?P<busy>" + "|".join(map(re.escape, busies)) + r")\s*\(\s*\)\s*;")
    if not alternatives:
        return []
    found = []
    for match in re.finditer(r"\b(?:" + "|".join(alternatives) + r")", code):
        if sends and match.group("send"):
            kind = sends[match.group("send")][0]
            literal = re.sub(r"[uU]$", "", match.group("value"))
            value = c_int(literal)
            if value > 0xFF:
                continue
            found.append(Statement(match.start(), match.end(), kind, value, literal, match.group("send")))
        elif busies and match.group("busy"):
            found.append(Statement(match.start(), match.end(), "Busy", 0, "", match.group("busy")))
        elif match.group("ms") is not None:
            value = c_int(match.group("ms"))
            if value > 0xFFFF:
                continue
            found.append(Statement(match.start(), match.end(), "Delay", value, match.group("ms"), "DEV_Delay_ms"))
    return found


def runs(code: str, found: list[Statement]) -> list[list[Statement]]:
    """Runs of statements with nothing but white space and comments (spaces
    in the masked code) between them, each starting where a statement may
    start (after `;`, `{` or `}`), none across a preprocessor line, each
    with one SendCommand, one SendData and one busy wait at most."""
    grouped: list[list[Statement]] = []
    current: list[Statement] = []
    for statement in found:
        if current and code[current[-1].end : statement.start].strip() == "":
            current.append(statement)
            continue
        grouped.append(current)
        before = code[: statement.start].rstrip()
        current = [statement] if before and before[-1] in ";{}" else []
    grouped.append(current)
    kept = []
    for run in grouped:
        line_start = code.rfind("\n", 0, run[0].start) + 1 if run else 0
        if not run or any(line.lstrip().startswith("#") for line in code[line_start : run[-1].end].split("\n")):
            continue
        # One function of each kind per run: the ops table names one.
        while run:
            cut = len(run)
            for kind in ("Command", "Data", "Busy"):
                first = next((s.function for s in run if s.kind == kind), None)
                cut = min(cut, next((i for i, s in enumerate(run) if s.kind == kind and s.function != first), cut))
            if cut >= SEQUENCE_MIN:
                kept.append(run[:cut])
            run = run[cut:] if cut < len(run) else []
            if len(run) < SEQUENCE_MIN:
                break
    return [run for run in kept if len(run) >= SEQUENCE_MIN]


def entries(run: list[Statement]) -> list[tuple[str, list[Statement]]]:
    """The table's entries in order, each with the statements it stands for."""
    out: list[tuple[str, list[Statement]]] = []
    at = 0
    while at < len(run):
        statement = run[at]
        if statement.kind in ("Command", "Data"):
            limit = COMMAND_DATA_MAX if statement.kind == "Command" else DATA_MAX
            group = [statement]
            at += 1
            while at < len(run) and run[at].kind == "Data" and len(group) - (statement.kind == "Command") < limit:
                group.append(run[at])
                at += 1
            values = [s.literal for s in group]
            if statement.kind == "Command":
                out.append((f"SEQ_COMMAND({', '.join(values)})", group))
            else:
                out.append((f"SEQ_DATA({', '.join(values)})", group))
        elif statement.kind == "Delay":
            out.append((f"SEQ_DELAY({statement.literal})", [statement]))
            at += 1
        else:
            out.append(("SEQ_BUSY", [statement]))
            at += 1
    return out


def comments_in(text: str, start: int, end: int) -> list[tuple[int, str]]:
    """Every comment that begins between start and end, with where it begins."""
    out = []
    at = start
    while at < end:
        if text.startswith("//", at):
            close = text.find("\n", at)
            close = len(text) if close < 0 else close
            out.append((at, text[at:close].rstrip()))
            at = close
        elif text.startswith("/*", at):
            close = text.find("*/", at + 2) + 2
            out.append((at, text[at:close]))
            at = close
        elif text[at] in "\"'":
            close = at + 1
            while close < len(text) and text[close] != text[at]:
                close += 2 if text[close] == "\\" else 1
            at = close + 1
        else:
            at += 1
    return out


def line_of(text: str, at: int) -> int:
    return text.count("\n", 0, at)


def table_text(text: str, run: list[Statement], indent: str, name: str) -> str:
    """The table for one run. A comment on the line of an entry's statements
    stays beside the last entry on that line; a comment on a line of its own
    stays on a line of its own; one blank line between entries stays."""
    all_lines = text.split("\n")
    line_end = text.find("\n", run[-1].end)
    line_end = len(text) if line_end < 0 else line_end
    comments = [(line_of(text, at), comment) for at, comment in comments_in(text, run[0].start, line_end)]
    groups = entries(run)
    spans = [(line_of(text, g[0].start), line_of(text, g[-1].start)) for _, g in groups]
    owner: dict[int, int] = {}  # a line with statements: the last entry on it
    for index, (first, last) in enumerate(spans):
        for line in range(first, last + 1):
            owner[line] = index
    rows: list[tuple[str, str]] = []  # (entry, comment); ("", "") a blank line
    previous = spans[0][0] - 1
    for index, (entry, _) in enumerate(groups):
        first, last = spans[index]
        for line in range(previous + 1, first):
            if line in owner:
                continue
            own = [comment for at_line, comment in comments if at_line == line]
            if own:
                rows.extend(("", comment) for comment in own)
            elif all_lines[line].strip() == "" and rows and rows[-1] != ("", ""):
                rows.append(("", ""))
        group = groups[index][1]
        lines_of_group = sorted({line_of(text, s.start) for s in group})
        commented = [line for line in lines_of_group if any(at_line == line for at_line, _ in comments)]
        if len(commented) > 1 and group[0].kind in ("Command", "Data"):
            # Comments on the bytes of one entry stay beside their bytes:
            # one line of the entry for each line it was written on.
            head = entry[: entry.index("(") + 1]
            for position, line in enumerate(lines_of_group):
                values = ", ".join(s.literal for s in group if line_of(text, s.start) == line)
                last_line_of_entry = position == len(lines_of_group) - 1
                piece = (head if position == 0 else "    ") + values + ("), " if last_line_of_entry else ",")
                beside = [comment for at_line, comment in comments if at_line == line and owner.get(at_line) == index]
                rows.append((piece.rstrip(), " ".join(beside)))
        else:
            beside = [comment for at_line, comment in comments if owner.get(at_line) == index]
            rows.append((entry + ",", " ".join(beside)))
        previous = max(previous, last)
    rows.append(("SEQ_END", ""))
    # Comments line up, past the entries short enough to line up with.
    width = max((len(entry) for entry, comment in rows if entry and comment and len(entry) <= 40), default=0)
    lines = [f"{indent}static const UBYTE {name}[] = {{"]
    for entry, comment in rows:
        if not entry and not comment:
            lines.append("")
        elif not entry:
            lines.append(f"{indent}    {comment}")
        elif comment:
            lines.append(f"{indent}    {entry.ljust(width)} {comment}")
        else:
            lines.append(f"{indent}    {entry}")
    lines.append(f"{indent}}};")
    return "\n".join(lines)


def top_level_start(code: str, at: int) -> int:
    """Where the top-level declaration holding `at` begins (after the `;`,
    `}` or preprocessor line at file scope before it)."""
    depth = 0
    last = 0
    index = 0
    while index < at:
        c = code[index]
        if c in "\"'":
            end = index + 1
            while end < len(code) and code[end] != c:
                end += 2 if code[end] == "\\" else 1
            index = end + 1
            continue
        if c == "#" and code[code.rfind("\n", 0, index) + 1 : index].strip() == "":
            index = code.find("\n", index)
            index = len(code) if index < 0 else index
            if depth == 0:
                last = index + 1
            continue
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                last = index + 1
        elif c == ";" and depth == 0:
            last = index + 1
        index += 1
    return last


def prefix_of(name: str) -> str:
    return re.sub(r"_Send(Command|Data)$", "", name)


def convert(text: str, redefined: set[str]) -> tuple[str, int]:
    code = fold.mask_comments(text)
    found = statements(code, redefined)
    planned = runs(code, found)
    if not planned:
        return text, 0
    sends, busies = helpers(code)
    commands = sorted(n for n, (kind, _) in sends.items() if kind == "Command")
    datas = sorted(n for n, (kind, _) in sends.items() if kind == "Data")
    # One ops table per (SendCommand, SendData, busy wait); a run without a
    # busy wait reads the driver's first table that has its two senders.
    choices = []
    for run in planned:
        command = next((s.function for s in run if s.kind == "Command"), None)
        data = next((s.function for s in run if s.kind == "Data"), None)
        busy = next((s.function for s in run if s.kind == "Busy"), None)
        choices.append([command, data, busy])
    for choice in choices:
        if choice[0] is None:
            choice[0] = next((c[0] for c in choices if c[0] and (choice[1] is None or c[1] == choice[1])), commands[0] if commands else None)
        if choice[1] is None:
            choice[1] = next((c[1] for c in choices if c[1] and c[0] == choice[0]), datas[0] if datas else None)
    for choice in choices:
        if choice[2] is None:
            choice[2] = next((c[2] for c in choices if c[2] and c[0] == choice[0] and c[1] == choice[1]), None)
    keyed = []
    for run, (command, data, busy) in zip(planned, choices):
        if command is None or data is None:
            continue
        keyed.append((run, (command, data, busy)))
    ops_names: dict[tuple, str] = {}
    first_use: dict[tuple, int] = {}
    for run, functions in keyed:
        if functions not in ops_names:
            prefix = prefix_of(functions[0])
            name = f"{prefix}_Ops" if not ops_names else f"{prefix}_Ops{len(ops_names) + 1}"
            ops_names[functions] = name
            first_use[functions] = top_level_start(code, run[0].start)
    # Every function an ops table names must be defined before the table.
    for functions, at in list(first_use.items()):
        defined = [sends[f][1] if f in sends else busies[f] for f in functions if f]
        if any(d > at for d in defined):
            keyed = [(run, f) for run, f in keyed if f != functions]
            del ops_names[functions]
            del first_use[functions]
    if not keyed:
        return text, 0
    edits: list[tuple[int, int, str]] = []
    counters: dict[int, int] = {}
    for run, functions in keyed:
        function_at = top_level_start(code, run[0].start)
        counters[function_at] = counters.get(function_at, 0) + 1
        line_start = text.rfind("\n", 0, run[0].start) + 1
        indent = re.match(r"[ \t]*", text[line_start:]).group(0)
        name = "seq" if counters[function_at] == 1 else f"seq{counters[function_at]}"
        line_end = text.find("\n", run[-1].end)
        line_end = len(text) if line_end < 0 else line_end
        replacement = table_text(text, run, indent, name) + f"\n{indent}DEV_Sequence({name}, &{ops_names[functions]});"
        start, end = line_start, line_end
        if code[line_start : run[0].start].strip():
            # Code before the run on its line stays there, alone.
            start = len(text[: run[0].start].rstrip(" \t"))
            replacement = "\n" + replacement
        if code[run[-1].end : line_end].strip():
            # And so does code after it, on a line of its own.
            end = run[-1].end + len(text[run[-1].end : line_end]) - len(text[run[-1].end : line_end].lstrip(" \t"))
            replacement = replacement + "\n" + indent
        edits.append((start, end, replacement))
    # Two runs in one function each get a name of their own, in order.
    for functions, at in first_use.items():
        command, data, busy = functions
        block = (
            f"static const DEV_SequenceOps {ops_names[functions]} = "
            f"{{ {command}, {data}, {busy or 'NULL'} }};\n\n"
        )
        first = at + len(text[at:]) - len(text[at:].lstrip())
        at = text.rfind("\n", 0, first) + 1
        edits.append((at, at, block))
    for start, end, replacement in sorted(edits, key=lambda e: (-e[0], e[0] == e[1])):
        text = text[:start] + replacement + text[end:]
    return text, len(keyed)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("sources", type=Path, nargs="+")
    parser.add_argument("--check", action="store_true", help="say which files would change, change none")
    args = parser.parse_args(argv)
    changed = 0
    for path in args.sources:
        source = fold.Source(path)
        text, count = convert(source.text, source.redefined)
        if text == source.text:
            continue
        changed += 1
        print(f"{path.name}: {count} sequences")
        if not args.check:
            path.write_text(text, errors="surrogateescape")
    return 1 if args.check and changed else 0


if __name__ == "__main__":
    sys.exit(main())
