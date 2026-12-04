#!/usr/bin/env python3
"""Steps 1.2 and 1.3 of docs/greenfield.md over scenes.json files.

1.2, fields declared once (docs/scene-apps.md "Fields declared once"): a state
node that only forwards a scene field into the app field of the same name is
what the runtime does by itself since 2026.12.1, so it goes, with its edges,
and the field's value in the app node's config (which the edge overrode).
Only when the app is one of the scene's own JavaScript apps, its config.json
declares the field, and the scene declares it.

1.3, typed values: a boolean, integer or float written as a string ("true",
"7", "0.5") in a scene field's `value` or an app node's config becomes a JSON
boolean or number, by the type the field declares. Every runtime reads both
forms (values.valueFromJsonByType, app_config.nim, the program apps' `AP`).

Usage: convert_scene_fields.py [--check] [--no-fields] [--no-types] FILE...
With no FILE, every repo/scenes/**/scenes.json. --check changes nothing and
exits 1 when something would change.
"""
import argparse
import glob
import json
import math
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
BUILTIN_APPS = os.path.join(ROOT, "frameos", "src", "apps")
INTEGER = re.compile(r"^-?\d+$")
FORWARDING_HANDLES = ("fieldOutput", "stateOutput")


def app_fields(scene, keyword, cache={}):
    """{name: type} of an app's config.json: the scene's own, else a built-in's."""
    app = (scene.get("apps") or {}).get(keyword)
    text = None
    if isinstance(app, dict) and isinstance(app.get("sources"), dict):
        text = app["sources"].get("config.json")
    elif keyword not in cache:
        path = os.path.join(BUILTIN_APPS, keyword, "config.json")
        cache[keyword] = open(path).read() if os.path.exists(path) else None
        text = cache[keyword]
    else:
        text = cache[keyword]
    try:
        config = json.loads(text) if isinstance(text, str) else {}
    except ValueError:
        return {}
    fields = {}
    for field in config.get("fields") or []:
        if isinstance(field, dict) and isinstance(field.get("name"), str) and field["name"] not in fields:
            fields[field["name"]] = field.get("type") or ""
    return fields


def is_scene_js_app(scene, keyword):
    app = (scene.get("apps") or {}).get(keyword)
    return isinstance(app, dict) and isinstance(app.get("sources"), dict)


def drop_forwarding_state_nodes(scene):
    nodes, edges = scene.get("nodes"), scene.get("edges")
    if not isinstance(nodes, list) or not isinstance(edges, list):
        return 0
    declared = {f.get("name") for f in scene.get("fields") or [] if isinstance(f, dict)}
    by_id = {n.get("id"): n for n in nodes if isinstance(n, dict)}
    dropped = set()
    for node in nodes:
        if not isinstance(node, dict) or node.get("type") != "state":
            continue
        name = (node.get("data") or {}).get("keyword")
        if not name or name not in declared:
            continue
        outgoing = [e for e in edges if e.get("source") == node["id"]]
        incoming = [e for e in edges if e.get("target") == node["id"]]
        if not outgoing or incoming:
            continue
        forwards = True
        for edge in outgoing:
            target = by_id.get(edge.get("target"))
            keyword = ((target or {}).get("data") or {}).get("keyword")
            if (edge.get("sourceHandle") not in FORWARDING_HANDLES
                    or edge.get("targetHandle") != "fieldInput/" + name
                    or not target or target.get("type") != "app"
                    or not is_scene_js_app(scene, keyword)
                    or name not in app_fields(scene, keyword)):
                forwards = False
                break
        if not forwards:
            continue
        for edge in outgoing:
            config = by_id[edge["target"]].setdefault("data", {}).get("config")
            if isinstance(config, dict):
                config.pop(name, None)
        dropped.add(node["id"])
    if dropped:
        scene["nodes"] = [n for n in nodes if n.get("id") not in dropped]
        scene["edges"] = [e for e in edges if e.get("source") not in dropped and e.get("target") not in dropped]
    return len(dropped)


def typed(value, field_type):
    if not isinstance(value, str):
        return value
    if field_type == "boolean" and value.strip().lower() in ("true", "false"):
        return value.strip().lower() == "true"
    if field_type == "integer" and INTEGER.match(value.strip()):
        return int(value.strip())
    if field_type == "float":
        try:
            number = float(value)
        except ValueError:
            return value
        if math.isfinite(number) and value.strip() == value and value:
            return int(number) if INTEGER.match(value) else number
    return value


def type_values(scene):
    changed = 0
    for field in scene.get("fields") or []:
        if isinstance(field, dict) and "value" in field:
            new = typed(field["value"], field.get("type") or "")
            if type(new) is not type(field["value"]):
                field["value"] = new
                changed += 1
    for node in scene.get("nodes") or []:
        if not isinstance(node, dict) or node.get("type") != "app":
            continue
        data = node.get("data") or {}
        config = data.get("config")
        if not isinstance(config, dict):
            continue
        fields = app_fields(scene, data.get("keyword") or "")
        for key, value in list(config.items()):
            new = typed(value, fields.get(key, ""))
            if type(new) is not type(value):
                config[key] = new
                changed += 1
    return changed


def convert(path, fields, types):
    with open(path) as f:
        text = f.read()
    scenes = json.loads(text)
    counts = [0, 0]
    for scene in scenes if isinstance(scenes, list) else []:
        if fields:
            counts[0] += drop_forwarding_state_nodes(scene)
        if types:
            counts[1] += type_values(scene)
    out = json.dumps(scenes, indent=2, ensure_ascii=False) + "\n"
    return out, counts, out != text


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="*")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--no-fields", action="store_true")
    ap.add_argument("--no-types", action="store_true")
    a = ap.parse_args()
    files = a.files or sorted(glob.glob(os.path.join(ROOT, "repo", "scenes", "**", "scenes.json"), recursive=True))
    pending = 0
    totals = [0, 0]
    for path in files:
        out, counts, changed = convert(path, not a.no_fields, not a.no_types)
        if not any(counts):
            continue
        totals[0] += counts[0]
        totals[1] += counts[1]
        pending += 1
        if not a.check:
            with open(path, "w") as f:
                f.write(out)
        print(f"{os.path.relpath(path, ROOT)}: {counts[0]} state nodes dropped, {counts[1]} values typed")
    print(f"{pending} files, {totals[0]} state nodes, {totals[1]} values" + (" (check)" if a.check else ""))
    if a.check and pending:
        sys.exit(1)


main()
