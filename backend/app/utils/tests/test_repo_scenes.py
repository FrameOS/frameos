"""The repo's scenes with their apps' files as files (repo/README.md): the
tool that moves them both ways (frameos/tools/repo_scenes.py) and the backend
reading what it makes."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path

import pytest

from app.api import repositories
from app.utils.app_config import bad_app_configs_message
from app.utils.repo_scenes import load_scenes, packed_scenes_text

TOOL = Path(__file__).resolve().parents[4] / "frameos" / "tools" / "repo_scenes.py"
_spec = importlib.util.spec_from_file_location("repo_scenes_tool", TOOL)
assert _spec and _spec.loader
tool = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tool)

CONFIG = '{\n  "name": "OS/2 Warp"\n}\n'
# Written by hand, as some of the samples are: an indent of one, objects on a line.
SCENES = """[
 {
  "id": "one", "name": "One",
  "nodes": [ { "id": "n", "type": "app", "data": { "keyword": "warp" } } ],
  "fields": [{ "name": "folder", "value": "./photos" }],
  "apps": {
   "warp": { "name": "OS/2 Warp", "sources": { "config.json": %s, "lib/app.ts": %s } },
   "other": { "name": "OS/2 Warp", "sources": { "app.ts": %s } }
  }
 },
 { "id": "two", "apps": { "same": { "name": "OS/2 Warp", "sources": { "config.json": %s, "lib/app.ts": %s } } } }
]
"""
CODE = 'export const get = () => "– ünïcode \\" \\\\ {sources}"  \n// "sources": {"a": "./b"}\r\n\n'
NO_NEWLINE = "export const x = 1"


def quoted(text: str) -> str:
    return json.dumps(text, ensure_ascii=False)


@pytest.fixture
def template(tmp_path: Path) -> Path:
    folder = tmp_path / "samples" / "Warp"
    folder.mkdir(parents=True)
    text = SCENES % tuple(quoted(part) for part in (CONFIG, CODE, NO_NEWLINE, CONFIG, CODE))
    (folder / "scenes.json").write_bytes(text.encode("utf-8"))
    (folder / "template.json").write_text('{"name": "Warp", "scenes": "./scenes.json"}')
    return folder


def test_every_template_in_the_repo_is_kept_as_files():
    assert [problem for root in tool.TEMPLATE_ROOTS for problem in tool.problems(root)] == []


def test_every_packed_scene_holds_text_and_no_path():
    apps = 0
    for root in tool.TEMPLATE_ROOTS:
        for path in root.rglob("scenes.json"):
            for scene in load_scenes(path):
                for key, app in (scene.get("apps") or {}).items():
                    apps += 1
                    assert json.loads(app["sources"]["config.json"])["name"], (path, key)
                    assert not any(tool.is_file_reference(text) for text in app["sources"].values()), (path, key)
    assert apps > 150


def test_unpacked_and_packed_again_is_the_same_bytes(template: Path, tmp_path: Path):
    scenes_path = template / "scenes.json"
    before = scenes_path.read_bytes()
    assert tool.problems(template)
    tool.unpack_scenes(scenes_path)
    assert tool.problems(template) == []

    # An app's name without what a file system refuses; the same app of another
    # scene shares the folder, another app of that name gets its own.
    sources = [app["sources"] for scene in json.loads(scenes_path.read_text()) for app in scene["apps"].values()]
    assert sources == [
        {"config.json": "./OS2 Warp/config.json", "lib/app.ts": "./OS2 Warp/lib/app.ts"},
        {"app.ts": "./OS2 Warp 2/app.ts"},
        {"config.json": "./OS2 Warp/config.json", "lib/app.ts": "./OS2 Warp/lib/app.ts"},
    ]
    assert (template / "OS2 Warp" / "lib" / "app.ts").read_bytes() == CODE.encode("utf-8")
    assert (template / "OS2 Warp 2" / "app.ts").read_bytes() == NO_NEWLINE.encode("utf-8")
    assert packed_scenes_text(scenes_path).encode("utf-8") == before

    # A folder packed is a template to zip: its scenes whole, the files in them gone.
    out = tmp_path / "packed"
    tool.pack_tree(template.parent, out)
    assert sorted(path.relative_to(out).as_posix() for path in out.rglob("*") if path.is_file()) == [
        "Warp/scenes.json",
        "Warp/template.json",
    ]
    assert (out / "Warp" / "scenes.json").read_bytes() == before
    # Once more changes nothing.
    assert tool.unpack_scenes(scenes_path) == []


def test_check_names_a_missing_file_and_one_nobody_names(template: Path):
    tool.unpack_scenes(template / "scenes.json")
    (template / "OS2 Warp 2" / "app.ts").rename(template / "OS2 Warp 2" / "new.ts")
    missing, extra = tool.problems(template)
    assert "there is no ./OS2 Warp 2/app.ts" in missing
    assert "name ./OS2 Warp 2/new.ts" in extra


def test_check_wants_the_runtime_a_one_app_scene_needs(template: Path):
    corpus = json.loads((TOOL.parents[2] / "docs" / "scene-app-fixtures.json").read_text())
    assert tool.ONE_APP_RUNTIME == corpus["firstRuntime"]
    tool.unpack_scenes(template / "scenes.json")
    listing = template / "template.json"
    # A diagram says what it likes.
    assert tool.problems(template) == []
    scenes = (template / "scenes.json").read_text()
    (template / "scenes.json").write_text(scenes.replace('"id": "two",', '"id": "two", "app": "same",'))
    for says, fine in [(None, False), ("2026.11.14", False), ("2026.9.30", False), ("2026.12.3", True), ("2027.1.0", True)]:
        listing.write_text(json.dumps({"name": "Warp", **({"frameosVersion": says} if says else {})}))
        found = tool.problems(template)
        assert (found == []) is fine, (says, found)
        assert fine or ("2026.12.3" in found[0] and "template.json" in found[0])


def test_pruning_removes_the_files_of_an_app_that_is_gone(template: Path, monkeypatch: pytest.MonkeyPatch):
    scenes_path = template / "scenes.json"
    tool.unpack_scenes(scenes_path)
    # A scene saved again somewhere else, without its second app and with a new one.
    scenes = json.loads(packed_scenes_text(scenes_path))
    del scenes[0]["apps"]["other"]
    scenes[0]["apps"]["new"] = {"name": "New", "sources": {"app.ts": "export const y = 1"}}
    scenes_path.write_text(json.dumps(scenes, indent=2))
    monkeypatch.setattr("sys.argv", ["repo_scenes.py", "unpack", str(template)])
    assert tool.main() == 1
    monkeypatch.setattr("sys.argv", ["repo_scenes.py", "unpack", "--prune", str(template)])
    assert tool.main() == 0
    assert sorted(path.name for path in template.iterdir()) == ["New", "OS2 Warp", "scenes.json", "template.json"]


def test_a_path_out_of_the_template_is_refused(template: Path):
    (template / "scenes.json").write_text('[{"id": "x", "apps": {"a": {"sources": {"app.ts": "./../../secret"}}}}]')
    with pytest.raises(ValueError, match="outside the template"):
        packed_scenes_text(template / "scenes.json")


def test_a_scene_not_packed_is_refused_by_every_door(template: Path):
    """A sample's folder zipped as it lies in the repo: its config.json is a
    path, so it is no config, and a save, an import or a publish refuses it
    (the cloud by the same rule, docs/app-config-fixtures.json)."""
    tool.unpack_scenes(template / "scenes.json")
    assert "config.json is not valid JSON" in (
        bad_app_configs_message(json.loads((template / "scenes.json").read_text())) or ""
    )
    assert bad_app_configs_message(load_scenes(template / "scenes.json")) is None


def test_a_template_s_version_is_its_packed_scenes(template: Path, monkeypatch: pytest.MonkeyPatch):
    """The version of an installed scene says whether there is an update: how
    the repo keeps the files is none, a change to one of them is."""
    monkeypatch.setattr(repositories, "SYSTEM_REPOSITORIES_PATH", template.parent.parent)

    def version() -> str:
        definition = repositories._load_template_definition("samples", template)
        assert definition is not None
        return definition["version"]

    inline = version()
    tool.unpack_scenes(template / "scenes.json")
    assert version() == inline

    app = template / "OS2 Warp 2" / "app.ts"
    app.write_text("export const x = 2")  # the same size: only its time tells
    os.utime(app, ns=(1, 1))
    assert version() != inline
    scenes = repositories._load_template_scenes("samples", "Warp")
    assert scenes[0]["apps"]["other"]["sources"]["app.ts"] == "export const x = 2"
