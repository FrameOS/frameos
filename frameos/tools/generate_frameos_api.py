#!/usr/bin/env python3
"""Generate the JS app API's declarations from docs/frameos-api.json.

docs/frameos-api.json describes the JavaScript API a JS app sees once: the
`frameos` object, `app` and `app.frame`, and the globals beside them, each
call's arguments and result by kind and by TypeScript type, the permission it
needs and the runtimes where it does its work (docs/greenfield.md step 2.6).
This script writes

  frontend/src/utils/frameosApi.gen.ts   the declarations of `app`, `frameos` and the
                                         globals, which appTypeDeclarations.ts puts
                                         together with the types they name (the
                                         editor's type check, and through
                                         generate_scene_guide.py the scene guide)

and refuses when frontend/src/utils/sceneAccess.ts would not detect a
permission the table lists for a call (the `assets`, `assets-write`, `frame`,
`code`, `store` and `shell` tags are found by those calls' names; `shell` is the
`linux` namespace's, docs/linux-door.md). The runtime's own
objects are held to the table by
frameos/src/frameos/js_runtime/tests/test_frameos_api_table.nim.

  python3 frameos/tools/generate_frameos_api.py           write
  python3 frameos/tools/generate_frameos_api.py --check   exit 1 when anything is stale
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[2]
TABLE = REPO / "docs" / "frameos-api.json"
TS_OUT = REPO / "frontend" / "src" / "utils" / "frameosApi.gen.ts"
SCENE_ACCESS = REPO / "frontend" / "src" / "utils" / "sceneAccess.ts"

HOSTS = ("linux", "esp32", "wasm")
KINDS = {
    "string", "number", "boolean", "json", "object", "array", "image", "canvas", "video", "stream",
    "typedArray", "element", "promise", "void", "unknown", "any", "function", "class",
}
PERMISSIONS = {"assets", "assets-write", "frame", "code", "store", "shell", "settings"}

Member = dict[str, Any]


def fail(message: str) -> None:
    print(f"generate_frameos_api: {message}", file=sys.stderr)
    sys.exit(1)


def load() -> dict[str, Any]:
    return json.loads(TABLE.read_text())


# --- validation -------------------------------------------------------------


def check_kind(where: str, kind: Any) -> None:
    if kind not in KINDS:
        fail(f"{where}: kind {kind!r} is not one of {sorted(KINDS)}")


def check_typed(where: str, entry: Member) -> None:
    check_kind(where, entry.get("kind"))
    if ("ts" in entry) == ("fields" in entry):
        fail(f"{where}: give ts or fields, not both or neither")
    for field in entry.get("fields", []):
        check_typed(f"{where}.{field.get('name')}", field)


def check_member(where: str, member: Member) -> None:
    name = member.get("name")
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_$][\w$]*", name):
        fail(f"{where}: bad name {name!r}")
    where = f"{where}.{name}"
    for host in member.get("hosts", []):
        if host not in HOSTS:
            fail(f"{where}: host {host!r} is not one of {HOSTS}")
    if "permission" in member and member["permission"] not in PERMISSIONS:
        fail(f"{where}: permission {member['permission']!r} is not one of {sorted(PERMISSIONS)}")
    if "members" in member:
        for sub in member["members"]:
            check_member(where, sub)
    elif "signatures" in member:
        if not member["signatures"]:
            fail(f"{where}: no signatures")
        for signature in member["signatures"]:
            for arg in signature.get("args", []):
                check_typed(f"{where}({arg.get('name')})", arg)
            check_typed(f"{where} returns", signature.get("returns", {}))
    elif "keys" in member:
        check_kind(where, member.get("kind"))
    elif "declaration" in member or "declaredWith" in member or member.get("published") is False:
        check_kind(where, member.get("kind"))
    else:
        check_typed(where, member)


def validate(table: dict[str, Any]) -> None:
    for section in ("app", "frame", "frameos", "globals"):
        names = [member.get("name") for member in table[section]]
        if len(names) != len(set(names)):
            fail(f"{section}: a name is listed twice")
        for member in table[section]:
            check_member(section, member)


# --- rendering --------------------------------------------------------------


def doc_lines(entry: Member, indent: int) -> list[str]:
    pad = " " * indent
    if "comment" in entry:
        return [f"{pad}// {line}" for line in entry["comment"]]
    doc = entry.get("doc")
    if not doc:
        return []
    if entry.get("docStyle") == "block":
        return [f"{pad}/**", *(f"{pad} * {line}".rstrip() for line in doc), f"{pad} */"]
    if len(doc) == 1:
        return [f"{pad}/** {doc[0]} */"]
    return [f"{pad}/** {doc[0]}", *(f"{pad} * {line}" for line in doc[1:-1]), f"{pad} * {doc[-1]} */"]


def type_text(entry: Member, indent: int) -> str:
    if "ts" in entry:
        return entry["ts"]
    lines = ["{"]
    for field in entry["fields"]:
        lines += doc_lines(field, indent + 2)
        lines.append(" " * (indent + 2) + f"{field['name']}{'?' if field.get('optional') else ''}: {type_text(field, indent + 2)};")
    lines.append(" " * indent + "}")
    return "\n".join(lines)


def arg_text(arg: Member, indent: int) -> str:
    rest = "..." if arg.get("rest") else ""
    return f"{rest}{arg['name']}{'?' if arg.get('optional') else ''}: {type_text(arg, indent)}"


def signature_lines(name: str, signature: Member, indent: int) -> list[str]:
    pad = " " * indent
    lines = doc_lines(signature, indent)
    returns = type_text(signature["returns"], indent)
    args = signature.get("args", [])
    if signature.get("wrap"):
        lines.append(f"{pad}{name}(")
        lines.append(",\n".join(" " * (indent + 2) + arg_text(arg, indent + 2) for arg in args))
        lines.append(f"{pad}): {returns};")
    else:
        lines.append(f"{pad}{name}({', '.join(arg_text(arg, indent) for arg in args)}): {returns};")
    return lines


def member_lines(member: Member, indent: int, table: dict[str, Any]) -> list[str]:
    pad = " " * indent
    if member.get("published") is False:
        return []
    if "members" in member:
        optional = "?" if member.get("optional") else ""
        lines = doc_lines(member, indent) + [f"{pad}{member['name']}{optional}: {{"]
        for sub in member["members"]:
            lines += member_lines(sub, indent + 2, table)
        return lines + [f"{pad}}};"]
    if "signatures" in member:
        return [line for signature in member["signatures"] for line in signature_lines(member["name"], signature, indent)]
    if "keys" in member:
        lines = doc_lines(member, indent) + [f"{pad}{member['name']}: {{"]
        for sub in table[member["keys"]]:
            lines += member_lines(sub, indent + 2, table)
        return lines + [f"{pad}}};"]
    optional = "?" if member.get("optional") else ""
    return doc_lines(member, indent) + [f"{pad}{member['name']}{optional}: {type_text(member, indent)};"]


def app_declaration(table: dict[str, Any]) -> str:
    lines = ["interface FrameOSApp {"]
    for member in table["app"]:
        lines += member_lines(member, 2, table)
    lines += ["  [key: string]: any;", "}"]
    return "\n".join(lines)


def frameos_declaration(table: dict[str, Any]) -> str:
    lines = ["declare const frameos: {"]
    for member in table["frameos"]:
        lines += member_lines(member, 2, table)
    lines.append("};")
    return "\n".join(lines)


def global_declarations(table: dict[str, Any]) -> str:
    lines: list[str] = []
    for member in table["globals"]:
        if member.get("published") is False or "declaration" not in member:
            continue
        lines += member["declaration"]
    return "\n".join(lines)


def template(text: str) -> str:
    return "`" + text.replace("\\", "\\\\").replace("`", "\\`").replace("${", "\\${") + "`"


def ts_module(table: dict[str, Any]) -> str:
    return (
        "// Generated by frameos/tools/generate_frameos_api.py from docs/frameos-api.json — do not edit.\n"
        "//\n"
        "// The declarations of what a JS app is handed and may call; appTypeDeclarations.ts puts them\n"
        "// together with the types they name.\n\n"
        f"export const FRAMEOS_API_VERSION = {table['version']}\n\n"
        "/** interface FrameOSApp: what get(), run(), init() and onEvent() are handed as `app`. */\n"
        f"export const appInterfaceDeclarations = {template(app_declaration(table))}\n\n"
        "/** declare const frameos: the calls a JS app makes. */\n"
        f"export const frameosDeclarations = {template(frameos_declaration(table))}\n\n"
        "/** The globals beside frameos (btoa, TextEncoder, console, ...). */\n"
        f"export const globalDeclarations = {template(global_declarations(table))}\n"
    )


# --- checks against the SPA -------------------------------------------------


def calls(table: dict[str, Any]) -> list[Member]:
    out: list[Member] = []
    for member in table["frameos"]:
        out += member.get("members", [member])
    return out


def check_permissions(table: dict[str, Any]) -> None:
    """sceneAccess.ts finds a JS app's permissions by the calls it makes: the
    calls the table says need one must be those it looks for."""
    source = SCENE_ACCESS.read_text()

    def names(pattern: str) -> set[str]:
        match = re.search(rf"const {pattern} = /(.*)/", source)
        if not match:
            fail(f"sceneAccess.ts has no {pattern}")
        # The names in the pattern, its escapes (\b, \s) left out.
        return set(re.findall(r"\w+", re.sub(r"\\[a-zA-Z]", " ", match.group(1)))) - {"frameos"}

    by_permission: dict[str, set[str]] = {}
    for call in calls(table):
        if "permission" in call:
            by_permission.setdefault(call["permission"], set()).add(call["name"])
    # A namespace that needs a permission as a whole (frameos.linux): any use
    # of it is the call sceneAccess.ts looks for.
    for member in table["frameos"]:
        if "members" in member and "permission" in member:
            by_permission.setdefault(member["permission"], set()).add(member["name"])
    detected = {
        "assets": names("assetReadCallPattern") | names("assetStreamPattern"),
        # openAssetStream is assets-write when it opens to write (assetStreamWrites).
        "assets-write": names("assetWriteCallPattern"),
        "frame": names("frameCallPattern"),
        "code": names("codeCallPattern"),
        "store": names("storeCallPattern"),
        "shell": names("linuxCallPattern"),
    }
    for permission, found in detected.items():
        listed = by_permission.get(permission, set())
        if listed != found:
            fail(
                f"the table's {permission!r} calls and sceneAccess.ts disagree: "
                f"only in the table {sorted(listed - found)}, only detected {sorted(found - listed)}"
            )


def main() -> None:
    check = "--check" in sys.argv[1:]
    table = load()
    validate(table)
    check_permissions(table)
    content = ts_module(table)
    stale = not TS_OUT.exists() or TS_OUT.read_text() != content
    if check:
        if stale:
            fail(f"stale: {TS_OUT.relative_to(REPO)} (run frameos/tools/generate_frameos_api.py)")
        return
    if stale:
        TS_OUT.write_text(content)
        print(f"wrote {TS_OUT.relative_to(REPO)}")


if __name__ == "__main__":
    main()
