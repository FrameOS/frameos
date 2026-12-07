#!/usr/bin/env python3
"""Generate the scene guide's copies from docs/scene-guide.md.

docs/scene-guide.md is what everything that writes a scene reads: people, the
scene AI and the app AI on both control planes, and both MCP servers'
`scene_guide` tool. This script writes:

  docs/scene-guide.md                                its generated regions, in place
  backend/app/utils/scene_guide_gen.py               the backend's AI prompts and /api/scene_guide
  cloud/apps/auth-web/src/lib/ai/scene-guide.gen.ts  the cloud's AI prompts and /api/scenes/guide

The regions are
  events  what a scene may listen for or send, from docs/events-contract.json
  js-api  the declarations the editor type-checks JS apps against, from
          frontend/src/utils/appTypeDeclarations.ts, frameosApi.gen.ts and
          eventsContract.gen.ts, and where the calls that are not on every
          frame work, from docs/frameos-api.json

The API itself is described once, in docs/frameos-api.json:
frameos/tools/generate_frameos_api.py writes frameosApi.gen.ts from it, and
frameos/src/frameos/js_runtime/tests/test_frameos_api_table.nim holds the
runtime's `frameos` object, `app`, `app.frame` and context to it.

  python3 frameos/tools/generate_scene_guide.py           write
  python3 frameos/tools/generate_scene_guide.py --check   exit 1 when anything is stale
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
GUIDE = REPO / "docs" / "scene-guide.md"
CONTRACT = REPO / "docs" / "events-contract.json"
DECLARATIONS = REPO / "frontend" / "src" / "utils" / "appTypeDeclarations.ts"
EVENTS_GEN = REPO / "frontend" / "src" / "utils" / "eventsContract.gen.ts"
API_TABLE = REPO / "docs" / "frameos-api.json"
API_GEN = REPO / "frontend" / "src" / "utils" / "frameosApi.gen.ts"
PY_OUT = REPO / "backend" / "app" / "utils" / "scene_guide_gen.py"
TS_OUT = REPO / "cloud" / "apps" / "auth-web" / "src" / "lib" / "ai" / "scene-guide.gen.ts"

HOST_NAMES = {"linux": "Pi", "esp32": "ESP32", "wasm": "preview"}


def fail(message: str) -> None:
    print(f"generate_scene_guide: {message}", file=sys.stderr)
    sys.exit(1)


def template_literal(source: str, start: str) -> str:
    """The text of the template literal that opens right after `start`."""
    at = source.find(start)
    if at < 0:
        fail(f"cannot find {start!r}")
    i = at + len(start)
    out = []
    while i < len(source):
        char = source[i]
        if char == "\\":
            out.append(source[i + 1])
            i += 2
            continue
        if char == "`":
            return "".join(out)
        out.append(char)
        i += 1
    fail(f"unterminated template literal after {start!r}")
    return ""


def js_api() -> str:
    declarations = template_literal(DECLARATIONS.read_text(), "return `")
    events_gen = EVENTS_GEN.read_text()
    api_gen = API_GEN.read_text()
    declarations = declarations.replace("${configFields}", "  [key: string]: any;")
    declarations = declarations.replace("${eventTypeDeclarations}", template_literal(events_gen, "export const eventTypeDeclarations = `"))
    declarations = declarations.replace("${appContextMembers}", template_literal(events_gen, "export const appContextMembers = `"))
    for name in ("appInterfaceDeclarations", "frameosDeclarations", "globalDeclarations"):
        declarations = declarations.replace("${" + name + "}", template_literal(api_gen, f"export const {name} = `"))
    if "${" in declarations:
        fail("appTypeDeclarations.ts interpolates something this script does not know: " + declarations[declarations.index("${"):][:40])
    return "```ts\n" + declarations.strip() + "\n```"


def where_table() -> str:
    """The calls and app.frame keys that are not on every frame, or that need a
    permission, from docs/frameos-api.json."""
    table = json.loads(API_TABLE.read_text())
    rows = []

    def where(member: dict) -> str:
        hosts = member.get("hosts")
        return "all" if not hosts else ", ".join(HOST_NAMES[host] for host in hosts)

    for member in table["frameos"]:
        if member.get("published") is False:
            continue
        for call in member.get("members", [member]):
            if call.get("hosts") or call.get("permission"):
                name = f"frameos.{call['name']}()" if member is call else f"frameos.{member['name']}.{call['name']}()"
                needs = f"`{call['permission']}`" if call.get("permission") else ""
                rows.append(f"| `{name}` | {where(call)} | {needs} |")
    for key in table["frame"]:
        if key.get("hosts"):
            rows.append(f"| `app.frame.{key['name']}` | {where(key)} |  |")
    return "\n".join(
        [
            "Where a call or key works when that is not every frame (elsewhere it answers as its comment above says), and",
            "the permission it takes in config.json's `permissions` (saving the scene fills that list from the code: see",
            "\"Assets and permissions\"); `settings` is the namespace in its `settings` list.",
            "",
            "| call or key | works on | permission |",
            "|---|---|---|",
            *rows,
        ]
    )


def first_sentence(text: str) -> str:
    text = " ".join(text.replace(" (not logged)", "").split())
    match = re.match(r"(.+?[.!?])(\s|$)", text)
    return (match.group(1) if match else text).replace("|", "\\|")


def events_table() -> str:
    contract = json.loads(CONTRACT.read_text())
    rows = [
        "| event | an `event` node hears it | a `dispatch` node sends it | `context.payload` | where | what |",
        "|---|---|---|---|---|---|",
    ]
    for event in contract["events"]:
        if not event.get("listen") and not event.get("dispatch"):
            continue
        payload = ", ".join(
            f"`{item['name']}`" + ("" if item.get("required") else "?") + f" {item['type']}" for item in event.get("payload", [])
        )
        hosts = [HOST_NAMES[name] for name, on in event.get("hosts", {}).items() if on and name in HOST_NAMES]
        where = "all" if len(hosts) == len(HOST_NAMES) else ", ".join(hosts)
        rows.append(
            f"| `{event['name']}` | {'yes' if event.get('listen') else ''} | {'yes' if event.get('dispatch') else ''} "
            f"| {payload} | {where} | {first_sentence(event.get('description', ''))} |"
        )
    return "\n".join(rows)


def fill(guide: str, name: str, content: str) -> str:
    begin = f"<!-- BEGIN GENERATED: {name} -->"
    end = f"<!-- END GENERATED: {name} -->"
    pattern = re.compile(re.escape(begin) + r".*?" + re.escape(end), re.S)
    if not pattern.search(guide):
        fail(f"docs/scene-guide.md has no {name} region")
    return pattern.sub(lambda _: f"{begin}\n{content}\n{end}", guide)


def slug(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")


def served(guide: str) -> tuple[str, list[dict[str, str]]]:
    """The guide as readers get it: the part before the first `## ` heading,
    and each section. The whole guide is the two joined with blank lines."""
    text = re.sub(r"<!--.*?-->\n?", "", guide, flags=re.S).strip()
    parts = re.split(r"(?m)^(?=## )", text)
    intro, sections = parts[0].strip(), []
    for part in parts[1:]:
        title = part.splitlines()[0][3:].strip()
        sections.append({"id": slug(title), "title": title, "text": part.strip()})
    return intro, sections


def python_module(intro: str, sections: list[dict[str, str]]) -> str:
    return (
        "# Generated by frameos/tools/generate_scene_guide.py from docs/scene-guide.md — do not edit.\n"
        "# How to write a scene, for the scene and app AIs and the MCP scene_guide tool.\n\n"
        f"SCENE_GUIDE_INTRO: str = {json.dumps(intro, ensure_ascii=False)}\n\n"
        "# Each `## ` section of the guide: its id (the heading as a slug), its title and its text.\n"
        "SCENE_GUIDE_SECTIONS: tuple[dict[str, str], ...] = (\n"
        + "".join(f"    {json.dumps(section, ensure_ascii=False)},\n" for section in sections)
        + ")\n\n"
        "# The whole guide, as markdown.\n"
        'SCENE_GUIDE: str = "\\n\\n".join([SCENE_GUIDE_INTRO, *(section["text"] for section in SCENE_GUIDE_SECTIONS)]) + "\\n"\n'
    )


def ts_module(intro: str, sections: list[dict[str, str]]) -> str:
    return (
        "// Generated by frameos/tools/generate_scene_guide.py from docs/scene-guide.md — do not edit.\n"
        "// How to write a scene, for the scene and app AIs and the MCP scene_guide tool.\n\n"
        f"export const SCENE_GUIDE_INTRO = {json.dumps(intro, ensure_ascii=False)};\n\n"
        "export type SceneGuideSection = { id: string; title: string; text: string };\n\n"
        "/** Each `## ` section of the guide: its id (the heading as a slug), its title and its text. */\n"
        "export const SCENE_GUIDE_SECTIONS: readonly SceneGuideSection[] = [\n"
        + "".join(f"  {json.dumps(section, ensure_ascii=False)},\n" for section in sections)
        + "];\n\n"
        "/** The whole guide, as markdown. */\n"
        'export const SCENE_GUIDE = [SCENE_GUIDE_INTRO, ...SCENE_GUIDE_SECTIONS.map((section) => section.text)].join("\\n\\n") + "\\n";\n'
    )


def main() -> None:
    check = "--check" in sys.argv[1:]
    guide = fill(GUIDE.read_text(), "events", events_table())
    guide = fill(guide, "js-api", js_api() + "\n\n" + where_table())
    intro, sections = served(guide)
    outputs = {GUIDE: guide, PY_OUT: python_module(intro, sections), TS_OUT: ts_module(intro, sections)}
    stale = [path for path, content in outputs.items() if not path.exists() or path.read_text() != content]
    if check:
        if stale:
            fail("stale: " + ", ".join(str(path.relative_to(REPO)) for path in stale) + " (run frameos/tools/generate_scene_guide.py)")
        return
    for path in stale:
        path.write_text(outputs[path])
        print(f"wrote {path.relative_to(REPO)}")


if __name__ == "__main__":
    main()
