"""`POST /api/mcp`: the JSON-RPC surface, the tool catalogue's confirm
gate, and a few tools end to end against the real routes (in-process)."""
import base64
import io
import json

import httpx
import pytest
from PIL import Image
from sqlalchemy.orm import Session

from app.mcp.protocol import match_uri_template
from app.mcp.registry import SchemaError, validate_value
from app.mcp.tools import photos as photo_tools
from app.mcp.tools.frames import duplicate_scenes
from app.models import new_frame
from app.models.frame import Frame
from app.models.settings import Settings
from app.utils import photos as photos_utils

# Every tool that changes what a physical frame does, shows or stores, or
# removes something, takes `confirm`. Adding one means adding it here too.
GATED_TOOLS = {
    "api_token_revoke",
    "frame_asset_delete",
    "frame_asset_mkdir",
    "frame_asset_rename",
    "frame_asset_upload",
    "frame_assets_sync_fonts",
    "frame_delete",
    "frame_deploy",
    "frame_event",
    "frame_firmware_update",
    "frame_reboot",
    "frame_render",
    "frame_restart",
    "frame_scene_activate",
    "frame_scene_install",
    "frame_scene_remove",
    "frame_scene_state_set",
    "frame_scene_update",
    "frame_stop",
    "frame_update",
    "photo_album_install",
    "photo_colors_set",
    "photo_folder_create",
    "photo_rename",
    "photo_share_create",
    "photo_share_delete",
    "photo_upload",
    "photos_delete",
    "photos_move",
    "scene_delete",
}


def frame_row(db: Session, frame_id: int) -> Frame:
    db.expire_all()
    frame = db.get(Frame, frame_id)
    assert frame is not None
    return frame


async def rpc(client, method, params=None, request_id=1, headers=None):
    body = {"jsonrpc": "2.0", "id": request_id, "method": method}
    if params is not None:
        body["params"] = params
    return await client.post("/api/mcp", json=body, headers=headers or {})


async def call(client, name, arguments=None, headers=None):
    response = await rpc(client, "tools/call", {"name": name, "arguments": arguments or {}}, headers=headers)
    assert response.status_code == 200, response.text
    payload = response.json()
    assert "error" not in payload, payload
    return payload["result"]


def result_text(result) -> str:
    return "\n".join(item["text"] for item in result["content"] if item["type"] == "text")


def result_json(result):
    return json.loads(result_text(result))


async def mint_token(client, access="full"):
    response = await client.post(
        "/api/user/api_tokens", json={"name": "agent", "access": access, "current_password": "testpassword"}
    )
    assert response.status_code == 201, response.text
    return {"Authorization": f"Bearer {response.json()['token']}"}


SCENE = {
    "id": "scene-a",
    "name": "Hello",
    "nodes": [
        {"id": "n1", "type": "app", "data": {"keyword": "render/text", "config": {"text": "hi"}}, "position": {"x": 0, "y": 0}},
    ],
    "edges": [],
    "fields": [{"name": "greeting", "type": "string", "value": "hi"}],
    "settings": {"refreshInterval": 60},
}


@pytest.mark.asyncio
async def test_initialize_and_the_catalogue(async_client):
    response = await rpc(async_client, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}})
    assert response.status_code == 200
    result = response.json()["result"]
    assert result["protocolVersion"] == "2025-06-18"
    assert result["serverInfo"]["name"] == "frameos-backend"
    assert "confirm=true" in result["instructions"]
    assert set(result["capabilities"]) == {"tools", "resources", "prompts"}

    # An unknown version gets the newest one we speak.
    older = await rpc(async_client, "initialize", {"protocolVersion": "1999-01-01"})
    assert older.json()["result"]["protocolVersion"] == "2025-06-18"

    notified = await async_client.post("/api/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert notified.status_code == 202
    assert notified.content == b""

    assert (await rpc(async_client, "ping")).json()["result"] == {}

    tools = (await rpc(async_client, "tools/list")).json()["result"]["tools"]
    by_name = {tool["name"]: tool for tool in tools}
    assert {"frames_list", "frame_get", "frame_scene_install", "scenes_list", "store_browse", "ai_scene_generate", "account_info"} <= set(by_name)

    gated = {
        name
        for name, tool in by_name.items()
        if tool["inputSchema"]["properties"].get("confirm", {}).get("const") is True
    }
    assert gated == GATED_TOOLS
    for name in gated:
        tool = by_name[name]
        assert "confirm" in tool["inputSchema"]["required"], name
        assert "confirm" in tool["description"].lower() or "confirm" in tool["inputSchema"]["properties"]["confirm"]["description"], name
    for name, tool in by_name.items():
        if tool.get("annotations", {}).get("destructiveHint"):
            assert name in gated, f"{name} is destructive but not gated"
        if tool.get("annotations", {}).get("readOnlyHint"):
            assert name not in gated, f"{name} is read-only and gated"
        assert tool["description"], name
    # Project-scoped tools take project_id; account-level ones do not.
    assert "project_id" in by_name["frames_list"]["inputSchema"]["properties"]
    assert "project_id" not in by_name["account_info"]["inputSchema"]["properties"]


@pytest.mark.asyncio
async def test_protocol_errors(async_client, no_auth_client):
    unknown = (await rpc(async_client, "nope/what")).json()
    assert unknown["error"]["code"] == -32601

    missing_tool = (await rpc(async_client, "tools/call", {"name": "frame_teleport", "arguments": {}})).json()
    assert missing_tool["error"]["code"] == -32602

    no_confirm = (await rpc(async_client, "tools/call", {"name": "frame_scene_install", "arguments": {"frame_id": 1}})).json()
    assert no_confirm["error"]["code"] == -32602
    assert "confirm" in no_confirm["error"]["message"]

    false_confirm = (await rpc(async_client, "tools/call", {"name": "frame_delete", "arguments": {"frame_id": 1, "confirm": False}})).json()
    assert false_confirm["error"]["code"] == -32602

    extra_arg = (await rpc(async_client, "tools/call", {"name": "frames_list", "arguments": {"colour": "red"}})).json()
    assert extra_arg["error"]["code"] == -32602

    bad_json = await async_client.post("/api/mcp", content=b"{not json", headers={"content-type": "application/json"})
    assert bad_json.status_code == 400
    assert bad_json.json()["error"]["code"] == -32700

    not_rpc = await async_client.post("/api/mcp", json={"hello": "world"})
    assert not_rpc.json()["error"]["code"] == -32600

    batch = await async_client.post("/api/mcp", json=[
        {"jsonrpc": "2.0", "id": "a", "method": "ping"},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
    ])
    assert batch.json() == [{"jsonrpc": "2.0", "id": "a", "result": {}}]

    assert (await async_client.get("/api/mcp")).status_code == 405
    assert (await async_client.delete("/api/mcp")).status_code == 405
    assert (await no_auth_client.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"})).status_code == 401


@pytest.mark.asyncio
async def test_frames_tools_against_the_real_routes(async_client, db: Session, redis):
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    frame.scenes = [SCENE]
    db.commit()

    listed = result_json(await call(async_client, "frames_list"))
    assert [row["name"] for row in listed["frames"]] == ["Kitchen"]
    assert listed["frames"][0]["scene_count"] == 1

    detail = result_json(await call(async_client, "frame_get", {"frame_id": frame.id}))
    assert detail["frame"]["name"] == "Kitchen"
    assert "ssh_pass" not in detail["frame"]
    assert detail["frame"]["scenes"] == [{"id": "scene-a", "name": "Hello", "default": False}]

    scenes = result_json(await call(async_client, "frame_scenes_list", {"frame_id": frame.id}))
    assert scenes["scenes"][0]["apps"] == ["render/text"]
    assert scenes["scenes"][0]["fields"] == [{"name": "greeting", "type": "string", "value": "hi"}]

    one = result_json(await call(async_client, "frame_scene_get", {"frame_id": frame.id, "scene_id": "scene-a"}))
    assert one["nodes"][0]["data"]["keyword"] == "render/text"

    # Installing the same scene JSON again gets a fresh id; saved on the
    # backend only (deploy=none) so no worker job is needed.
    installed = result_json(await call(async_client, "frame_scene_install", {
        "confirm": True, "frame_id": frame.id, "scenes": SCENE, "name": "Hello again", "deploy": "none",
    }))
    assert installed["deploy"] == "none"
    new_id = installed["installed"][0]["id"]
    assert new_id != "scene-a"
    db.expire_all()
    assert [scene["name"] for scene in frame_row(db, frame.id).scenes] == ["Hello", "Hello again"]
    assert frame_row(db, frame.id).scenes[1]["settings"]["execution"] == "interpreted"

    # Stringified scenes.json works too, and ids already present are
    # skipped when preserved.
    skipped = await call(async_client, "frame_scene_install", {
        "confirm": True, "frame_id": frame.id, "scenes": json.dumps([SCENE]), "preserve_ids": True, "deploy": "none",
    })
    assert skipped.get("isError") is True
    assert "already on the frame" in result_text(skipped)

    # The installed copy's button map (docs/events.md "Event map") is beside
    # the scene, so replacing the scene keeps it, and the summary shows it.
    event_map = [{"event": "button", "match": {"label": "REFRESH"}, "as": {"label": "A"}}]
    layout = {"sceneId": "chrome", "state": {"height": 40}}
    frame_row(db, frame.id).scenes = [{**SCENE, "eventMap": event_map, "layout": layout}, frame_row(db, frame.id).scenes[1]]
    db.commit()
    replaced = result_json(await call(async_client, "frame_scene_update", {
        "confirm": True, "frame_id": frame.id, "scene": {**SCENE, "name": "Hello v2"}, "deploy": "none",
    }))
    assert replaced["updated"]["name"] == "Hello v2"
    db.expire_all()
    assert frame_row(db, frame.id).scenes[0]["eventMap"] == event_map
    assert frame_row(db, frame.id).scenes[0]["layout"] == layout
    scenes = result_json(await call(async_client, "frame_scenes_list", {"frame_id": frame.id}))
    assert scenes["scenes"][0]["eventMap"] == event_map
    assert scenes["scenes"][0]["layout"] == layout
    assert "eventMap" not in scenes["scenes"][1]

    removed = result_json(await call(async_client, "frame_scene_remove", {
        "confirm": True, "frame_id": frame.id, "scene_id": new_id, "deploy": "none",
    }))
    assert removed["remaining"] == 1

    renamed = result_json(await call(async_client, "frame_rename", {"frame_id": frame.id, "name": "Hall"}))
    assert renamed["message"]
    db.expire_all()
    assert frame_row(db, frame.id).name == "Hall"

    updated = result_json(await call(async_client, "frame_update", {
        "confirm": True, "frame_id": frame.id, "settings": {"metrics_interval": 120, "rotate": 90},
    }))
    assert updated["frame"]["id"] == frame.id
    db.expire_all()
    assert frame_row(db, frame.id).metrics_interval == 120
    # A frame has no refresh interval of its own to set: its scenes do.
    no_interval = await call(async_client, "frame_update", {"confirm": True, "frame_id": frame.id, "settings": {"interval": 60}})
    assert no_interval.get("isError") is True
    not_settable = await call(async_client, "frame_update", {"confirm": True, "frame_id": frame.id, "settings": {"ssh_pass": "x"}})
    assert not_settable.get("isError") is True
    assert "ssh_pass" in result_text(not_settable)

    missing = await call(async_client, "frame_get", {"frame_id": 999})
    assert missing.get("isError") is True
    assert "404" in result_text(missing)

    logs = result_json(await call(async_client, "frame_logs", {"frame_id": frame.id, "limit": 5}))
    assert logs["frame_id"] == frame.id

    preview = await call(async_client, "frame_scene_preview", {"frame_id": frame.id, "scene_id": "scene-a"})
    image = next(item for item in preview["content"] if item["type"] == "image")
    assert image["mimeType"].startswith("image/")
    assert base64.b64decode(image["data"])[:4] == b"\x89PNG"


@pytest.mark.asyncio
async def test_installing_a_store_scene_grants_what_it_declares(async_client, db: Session, redis):
    """`settings_groups` on frame_scene_install grants a store scene the
    service keys it declares among them (the cloud tool's argument, and the
    SPA's "installing is consent"); without it a store scene gets none."""
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    store_scene = {
        "id": "store-a",
        "name": "Photos",
        "origin": {"storeSceneId": "0b3f7c1e-1111-4222-8333-944455556666", "version": "3"},
        "nodes": [{
            "id": "n1", "type": "app", "position": {"x": 0, "y": 0},
            "data": {"keyword": "photos", "sources": {"config.json": json.dumps({"name": "Photos", "settings": ["unsplash"]})}},
        }],
        "edges": [],
    }
    plain = result_json(await call(async_client, "frame_scene_install", {
        "confirm": True, "frame_id": frame.id, "scenes": store_scene, "deploy": "none",
    }))
    assert plain["declared_settings_groups"] == ["unsplash"]
    assert plain["granted_settings_groups"] == []
    db.expire_all()
    assert not frame_row(db, frame.id).service_setting_groups

    granted = result_json(await call(async_client, "frame_scene_install", {
        "confirm": True, "frame_id": frame.id, "scenes": store_scene, "deploy": "none",
        "settings_groups": ["unsplash", "openAI"],
    }))
    assert granted["declared_settings_groups"] == ["unsplash"]
    assert granted["granted_settings_groups"] == ["unsplash"]
    db.expire_all()
    # The grant is that install's (docs/service-keys.md), never the frame's:
    # the first store scene still gets nothing.
    row = frame_row(db, frame.id)
    assert not row.service_setting_groups
    assert [scene.get("keys") for scene in row.scenes] == [None, {"unsplash": "default"}]

    # The owner's own scene declares too, but it needs no grant.
    own = result_json(await call(async_client, "frame_scene_install", {
        "confirm": True, "frame_id": frame.id, "scenes": {**store_scene, "origin": None}, "deploy": "none",
        "settings_groups": ["openAI"],
    }))
    assert own["declared_settings_groups"] == []
    db.expire_all()
    assert not frame_row(db, frame.id).service_setting_groups


@pytest.mark.asyncio
async def test_installing_with_keys_binds_them_and_an_update_keeps_them(async_client, db: Session, redis):
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    db.add(Settings(project_id=frame.project_id, key="serviceCredentials", value={
        "k_work00000001": {"service": "openAI", "name": "Work", "values": {"apiKey": "sk-work"}},
    }))
    db.commit()
    scene = {
        "id": "art",
        "name": "Art",
        "origin": {"storeSceneId": "0b3f7c1e-1111-4222-8333-944455556666", "version": "3"},
        "nodes": [{
            "id": "n1", "type": "app", "position": {"x": 0, "y": 0},
            "data": {"keyword": "art", "sources": {"config.json": json.dumps({"name": "Art", "settings": ["openAI"]})}},
        }],
        "edges": [],
    }
    missing = await call(async_client, "frame_scene_install", {
        "confirm": True, "frame_id": frame.id, "scenes": scene, "deploy": "none",
        "keys": {"openAI": "k_gone00000001"},
    })
    assert "No such key" in json.dumps(missing)

    installed = result_json(await call(async_client, "frame_scene_install", {
        "confirm": True, "frame_id": frame.id, "scenes": scene, "deploy": "none", "preserve_ids": True,
        "keys": {"openAI": "k_work00000001", "unsplash": "default"},
    }))
    assert installed["granted_settings_groups"] == ["openAI"]
    db.expire_all()
    assert frame_row(db, frame.id).scenes[0]["keys"] == {"openAI": "k_work00000001"}
    from app.models.frame import get_frame_json
    data = get_frame_json(db, frame_row(db, frame.id))
    assert data["serviceKeys"]["scenes"] == {"art": {"openAI": "k_work00000001"}}

    # A new version of the scene keeps the key its install uses.
    result_json(await call(async_client, "frame_scene_update", {
        "confirm": True, "frame_id": frame.id, "deploy": "none", "scene": {**scene, "name": "Art 2"},
    }))
    db.expire_all()
    assert frame_row(db, frame.id).scenes[0]["keys"] == {"openAI": "k_work00000001"}


@pytest.mark.asyncio
async def test_saved_scenes_catalog_and_settings(async_client, db: Session, redis):
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    frame.scenes = [SCENE]
    db.commit()

    saved = result_json(await call(async_client, "scene_create", {"name": "Keeper", "from_frame_id": frame.id}))
    assert saved["name"] == "Keeper"
    assert saved["scene_count"] == 1
    listed = result_json(await call(async_client, "scenes_list"))
    assert [row["name"] for row in listed["scenes"]] == ["Keeper"]
    full = result_json(await call(async_client, "scene_get", {"template_id": saved["id"], "full": True}))
    assert full["scenes"][0]["id"] == "scene-a"

    installed = result_json(await call(async_client, "frame_scene_install", {
        "confirm": True, "frame_id": frame.id, "template_id": saved["id"], "deploy": "none",
    }))
    assert installed["source"] == "template"
    db.expire_all()
    assert len(frame_row(db, frame.id).scenes) == 2

    renamed = result_json(await call(async_client, "scene_update", {"template_id": saved["id"], "name": "Keeper 2"}))
    assert renamed["name"] == "Keeper 2"
    deleted = result_json(await call(async_client, "scene_delete", {"confirm": True, "template_id": saved["id"]}))
    assert deleted["message"]

    catalog = result_json(await call(async_client, "store_browse"))
    assert catalog["count"] >= 1
    bundled = next(row for row in catalog["templates"] if row["repository_slug"])
    scenes = result_json(await call(async_client, "store_scene_get", bundled["install"]))
    assert scenes["scenes"]

    updated = result_json(await call(async_client, "settings_update", {"group": "openAI", "values": {"apiKey": "sk-1234567890abcdef"}}))
    assert updated["openAI"]["apiKey"].endswith("cdef")
    assert "sk-1234567890abcdef" not in json.dumps(updated)
    got = result_json(await call(async_client, "settings_get", {"group": "openAI"}))
    assert got["openAI"]["apiKey"] == updated["openAI"]["apiKey"]

    apps = result_json(await call(async_client, "apps_list", {"search": "text"}))
    assert any(app["keyword"] == "render/text" for app in apps["apps"])
    photos = result_json(await call(async_client, "apps_list", {"search": "google photos"}))
    assert any(app["keyword"] == "repo/apps/image/googlePhotos" for app in photos["apps"])
    # On its way out (`deprecated`): not offered, still there to read for a scene that has it.
    gone = result_json(await call(async_client, "apps_list", {"search": "chromium"}))
    assert gone["apps"] == []
    old = result_json(await call(async_client, "app_source_get", {"keyword": "data/chromiumScreenshot"}))
    assert "config.json" in old
    sources = result_json(await call(async_client, "app_source_get", {"keyword": "repo/apps/image/googlePhotos"}))
    assert "app.ts" in sources

    guide = result_text(await call(async_client, "scene_guide"))
    assert "# Writing FrameOS scenes" in guide and "apps_list" in guide
    assert "frameos.remember" in guide
    section = result_text(await call(async_client, "scene_guide", {"section": "code-nodes"}))
    assert section.splitlines()[2] == "## Code nodes"
    assert "## JS apps" not in section

    info = result_json(await call(async_client, "account_info"))
    assert info["user"]["email"] == "test@example.com"
    assert info["auth"]["kind"] == "session"
    assert len(info["projects"]) == 1


@pytest.mark.asyncio
async def test_resources_and_prompts(async_client, db: Session, redis):
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    frame.scenes = [SCENE]
    db.commit()

    listed = (await rpc(async_client, "resources/list")).json()["result"]["resources"]
    uris = {resource["uri"] for resource in listed}
    assert {"frameos://frames", "frameos://scenes", f"frameos://frames/{frame.id}", f"frameos://frames/{frame.id}/scenes/scene-a"} <= uris

    templates = (await rpc(async_client, "resources/templates/list")).json()["result"]["resourceTemplates"]
    assert {template["uriTemplate"] for template in templates} == {"frameos://frames/{frame_id}", "frameos://frames/{frame_id}/scenes/{scene_id}"}

    read = (await rpc(async_client, "resources/read", {"uri": f"frameos://frames/{frame.id}"})).json()["result"]
    assert json.loads(read["contents"][0]["text"])["frame"]["name"] == "Kitchen"
    scene = (await rpc(async_client, "resources/read", {"uri": f"frameos://frames/{frame.id}/scenes/scene-a"})).json()["result"]
    assert json.loads(scene["contents"][0]["text"])["name"] == "Hello"
    unknown = (await rpc(async_client, "resources/read", {"uri": "frameos://nothing"})).json()
    assert unknown["error"]["code"] == -32602

    prompts = (await rpc(async_client, "prompts/list")).json()["result"]["prompts"]
    assert {prompt["name"] for prompt in prompts} == {"diagnose_frame", "build_scene"}
    got = (await rpc(async_client, "prompts/get", {"name": "diagnose_frame", "arguments": {"frame_id": str(frame.id)}})).json()["result"]
    assert f"Diagnose frame {frame.id}" in got["messages"][0]["content"]["text"]
    needs_arg = (await rpc(async_client, "prompts/get", {"name": "diagnose_frame"})).json()
    assert needs_arg["error"]["code"] == -32602


@pytest.mark.asyncio
async def test_api_tokens_drive_the_mcp(async_client, db: Session, redis):
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    full = await mint_token(async_client)
    read_only = await mint_token(async_client, access="read_only")

    info = result_json(await call(async_client, "account_info", headers=full))
    assert info["auth"] == {"kind": "api_token", "token_name": "agent", "token_access": "full"}

    renamed = result_json(await call(async_client, "frame_rename", {"frame_id": frame.id, "name": "Hall"}, headers=full))
    assert renamed["message"]

    # A read-only token reaches the endpoint (the POST is the transport)
    # but its mutations are refused by the routes themselves.
    listed = result_json(await call(async_client, "frames_list", headers=read_only))
    assert listed["frames"][0]["name"] == "Hall"
    refused = await call(async_client, "frame_rename", {"frame_id": frame.id, "name": "Nope"}, headers=read_only)
    assert refused.get("isError") is True
    assert "read_only_token" in result_text(refused)
    assert "read-only" in result_text(refused)
    db.expire_all()
    assert frame_row(db, frame.id).name == "Hall"

    tokens = result_json(await call(async_client, "api_tokens_list", headers=read_only))
    assert tokens["can_create"] is False
    assert len(tokens["api_tokens"]) == 2


def jpeg(width: int = 64, height: int = 48) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), (30, 120, 200)).save(buffer, format="JPEG")
    return buffer.getvalue()


@pytest.fixture
def photo_library(tmp_path, monkeypatch):
    monkeypatch.setenv("FRAMEOS_PHOTOS_DIR", str(tmp_path / "photos"))
    monkeypatch.delenv("FRAMEOS_PHOTOS_ALLOW_EPHEMERAL", raising=False)
    monkeypatch.delenv("HASSIO_TOKEN", raising=False)
    monkeypatch.setattr(photos_utils, "_running_in_docker", lambda: False)


@pytest.mark.asyncio
async def test_photos_tools_against_the_real_routes(async_client, db: Session, redis, photo_library, monkeypatch):
    # Small chunks, so one photo takes several upload requests.
    monkeypatch.setattr(photo_tools, "CHUNK_BYTES", 200)
    photo = jpeg()
    assert len(photo) > 400

    assert result_json(await call(async_client, "photos_status"))["ready"] is True

    no_confirm = (await rpc(async_client, "tools/call", {"name": "photo_upload", "arguments": {"filename": "a.jpg", "content_base64": ""}})).json()
    assert no_confirm["error"]["code"] == -32602

    folder = result_json(await call(async_client, "photo_folder_create", {"confirm": True, "path": "Summer 2026"}))
    assert folder["entry"]["kind"] == "folder"

    uploaded = result_json(await call(async_client, "photo_upload", {
        "confirm": True, "folder": "Summer 2026", "filename": "beach.jpg", "content_base64": base64.b64encode(photo).decode(),
    }))
    assert uploaded["entry"]["path"] == "Summer 2026/beach.jpg"
    assert (uploaded["entry"]["width"], uploaded["entry"]["height"], uploaded["entry"]["size"]) == (64, 48, len(photo))

    both = await call(async_client, "photo_upload", {"confirm": True, "filename": "x.jpg", "content_base64": "", "url": "https://example.com/x.jpg"})
    assert both.get("isError") is True

    listed = result_json(await call(async_client, "photos_list", {"path": "Summer 2026"}))
    assert [entry["name"] for entry in listed["entries"]] == ["beach.jpg"]
    root = result_json(await call(async_client, "photos_list"))
    assert root["entries"][0]["items"] == 1

    thumb = await call(async_client, "photo_get", {"path": "Summer 2026/beach.jpg"})
    assert [item["type"] for item in thumb["content"]] == ["text", "image"]
    assert "thumbnail" in thumb["content"][0]["text"]
    original = await call(async_client, "photo_get", {"path": "Summer 2026/beach.jpg", "original": True})
    assert base64.b64decode(original["content"][1]["data"]) == photo

    colored = result_json(await call(async_client, "photo_colors_set", {
        "confirm": True, "path": "Summer 2026/beach.jpg", "colors": {"exposure": 0.3, "saturation": 20},
    }))
    assert colored["entry"]["colors"] == {"exposure": 0.3, "saturation": 20}

    renamed = result_json(await call(async_client, "photo_rename", {"confirm": True, "path": "Summer 2026/beach.jpg", "name": "sea.jpg"}))
    assert renamed["entry"]["colors"] == {"exposure": 0.3, "saturation": 20}

    shared = result_json(await call(async_client, "photo_share_create", {"confirm": True, "path": "Summer 2026"}))
    token = shared["share"]["token"]
    assert shared["share"]["frame_id"] is None
    assert result_json(await call(async_client, "photo_shares_list"))["shares"][0]["token"] == token

    frame = await new_frame(db, redis, "Kitchen", "localhost", "10.0.0.5")
    # The frame gets a link of its own, the same one the install uses.
    for_frame = result_json(await call(async_client, "photo_share_create", {
        "confirm": True, "path": "Summer 2026", "frame_id": frame.id,
    }))["share"]
    assert for_frame["frame_id"] == frame.id and for_frame["token"] != token
    installed = result_json(await call(async_client, "photo_album_install", {
        "confirm": True, "frame_id": frame.id, "path": "Summer 2026", "seconds": 600, "order": "newest", "deploy": "none",
    }))
    assert installed["share"]["token"] == for_frame["token"]
    token = for_frame["token"]
    assert installed["deploy"] == "none"
    scenes = frame_row(db, frame.id).scenes
    assert [scene["name"] for scene in scenes] == ["Summer 2026"]
    assert installed["installed"] == [{"id": scenes[0]["id"], "name": "Summer 2026"}]
    album = next(node for node in scenes[0]["nodes"] if node["data"]["keyword"] == "photoAlbum")
    assert album["data"]["config"]["album"] == f"http://10.0.0.5:{frame.server_port}/api/photos/shared/{token}"
    assert set(scenes[0]["apps"]["photoAlbum"]["sources"]) == {"app.test.ts", "app.ts", "config.json"}

    missing_frame = await call(async_client, "photo_album_install", {"confirm": True, "frame_id": frame.id + 100, "path": "Summer 2026"})
    assert missing_frame.get("isError") is True
    assert "404" in result_text(missing_frame)

    moved = result_json(await call(async_client, "photos_move", {"confirm": True, "paths": ["Summer 2026/sea.jpg"], "to": ""}))
    assert moved["moved"] == [{"from": "Summer 2026/sea.jpg", "to": "sea.jpg"}]

    # The token is a URL path segment: anything else must never reach another
    # route (httpx folds "..", so this would be DELETE /frames/<id>).
    for bad in (f"../../frames/{frame.id}", "pk_x?y=1", "frames", ""):
        refused = (await rpc(async_client, "tools/call", {
            "name": "photo_share_delete", "arguments": {"confirm": True, "token": bad},
        })).json()
        assert refused["error"]["code"] == -32602, bad
        assert "pk_" in refused["error"]["message"]
    assert frame_row(db, frame.id) is not None
    assert result_json(await call(async_client, "photo_share_delete", {"confirm": True, "token": token})) == {"deleted": True}
    assert result_json(await call(async_client, "photos_delete", {"confirm": True, "paths": ["sea.jpg", "Summer 2026"]})) == {"deleted": 2}
    assert result_json(await call(async_client, "photos_list"))["entries"] == []


@pytest.mark.asyncio
async def test_photo_upload_from_a_url(async_client, photo_library, monkeypatch):
    photo = jpeg()
    hits: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        hits.append(str(request.url))
        if request.url.path == "/old/sunset glow.jpg":
            return httpx.Response(302, headers={"location": "/new/sunset%20glow.jpg"})
        if request.url.path == "/new/sunset glow.jpg":
            return httpx.Response(200, content=photo, headers={"content-type": "image/jpeg"})
        if request.url.path == "/to-metadata":
            return httpx.Response(302, headers={"location": "http://169.254.169.254/latest"})
        if request.url.path == "/huge.jpg":
            return httpx.Response(200, content=b"x" * 2000)
        return httpx.Response(404)

    monkeypatch.setattr(photo_tools, "_outbound_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)))

    uploaded = result_json(await call(async_client, "photo_upload", {
        "confirm": True, "folder": "Web", "url": "http://127.0.0.1/old/sunset%20glow.jpg",
    }))
    assert uploaded["entry"]["path"] == "Web/sunset glow.jpg"
    assert uploaded["entry"]["size"] == len(photo)
    assert hits == ["http://127.0.0.1/old/sunset%20glow.jpg", "http://127.0.0.1/new/sunset%20glow.jpg"]

    # Every hop passes the backend's outbound check, redirects included.
    blocked = await call(async_client, "photo_upload", {"confirm": True, "url": "http://127.0.0.1/to-metadata", "filename": "a.jpg"})
    assert blocked.get("isError") is True
    assert "link-local" in result_text(blocked)
    assert not any("169.254" in hit for hit in hits)

    monkeypatch.setattr(photo_tools, "MAX_UPLOAD_BYTES", 1000)
    too_big = await call(async_client, "photo_upload", {"confirm": True, "url": "http://127.0.0.1/huge.jpg"})
    assert too_big.get("isError") is True
    assert "over" in result_text(too_big)
    gone = await call(async_client, "photo_upload", {"confirm": True, "url": "http://127.0.0.1/nope.jpg"})
    assert "404" in result_text(gone)

    # A read-only token is refused before the backend fetches anything.
    hits.clear()
    read_only = await mint_token(async_client, access="read_only")
    refused = await call(async_client, "photo_upload", {
        "confirm": True, "folder": "Web", "url": "http://127.0.0.1/new/sunset%20glow.jpg",
    }, headers=read_only)
    assert refused.get("isError") is True and "read-only" in result_text(refused)
    assert hits == []


def test_duplicate_scenes_rewrites_references():
    scenes = [
        {"id": "a", "name": "A", "nodes": [{"id": "n", "type": "scene", "data": {"keyword": "b"}}], "edges": [], "default": True},
        {"id": "b", "name": "B", "nodes": [], "edges": []},
    ]
    copied = duplicate_scenes(scenes)
    assert copied[0]["id"] != "a" and copied[1]["id"] != "b"
    assert copied[0]["nodes"][0]["data"]["keyword"] == copied[1]["id"]
    assert "default" not in copied[0]
    # The input is untouched.
    assert scenes[0]["id"] == "a"


def test_duplicate_scenes_keeps_an_app_named_like_its_scene():
    # The store's Form showcase: the scene, its code app and the app node's
    # keyword are all `formShowcase`. Rewriting every equal string sent the
    # frame a node keyword no app has ("Unknown app keyword", 2026-11-10).
    origin = {"storeSceneId": "d847804f-3e73-4dc2-827d-9d2f0f64c474", "version": "5", "sceneId": "formShowcase"}
    scenes = [
        {
            "id": "formShowcase",
            "name": "Form showcase",
            "apps": {"formShowcase": {"name": "Form showcase", "sources": {"app.tsx": "export function get() {}"}}},
            "nodes": [
                {"id": "render", "type": "event", "data": {"keyword": "render"}},
                {"id": "ui", "type": "app", "data": {"keyword": "formShowcase", "config": {}}},
                {"id": "go", "type": "dispatch", "data": {"keyword": "setCurrentScene", "config": {"sceneId": "formShowcase"}}},
                {"id": "panel", "type": "scene", "data": {"keyword": "formShowcase"}},
            ],
            "edges": [{"id": "e", "source": "ui", "target": "render"}],
            "fields": [
                {"name": "formShowcase", "type": "string", "value": "formShowcase"},
                {"name": "next", "type": "scene", "value": "formShowcase"},
            ],
            "origin": origin,
        }
    ]
    [copied] = duplicate_scenes(scenes)
    new_id = copied["id"]
    assert new_id != "formShowcase"
    nodes = {node["id"]: node["data"] for node in copied["nodes"]}
    assert nodes["ui"]["keyword"] == "formShowcase"
    assert set(copied["apps"]) == {"formShowcase"}
    assert nodes["go"]["config"]["sceneId"] == new_id
    assert nodes["panel"]["keyword"] == new_id
    assert copied["fields"][0] == {"name": "formShowcase", "type": "string", "value": "formShowcase"}
    assert copied["fields"][1]["value"] == new_id
    assert copied["origin"] == origin


@pytest.mark.asyncio
async def test_frame_asset_tools_pass_the_storage(async_client, db: Session, redis):
    from unittest.mock import patch

    created = await async_client.post("/api/frames/new", json={
        "name": "Sticky", "frame_host": "", "server_host": "localhost", "mode": "embedded", "platform": "esp32-s3",
    })
    assert created.status_code == 200, created.text
    frame_id = created.json()["frame"]["id"]
    storages = [{"id": "assets", "name": "TF card"}, {"id": "internal", "name": "Internal storage"}]
    calls: list[str] = []

    async def device(frame, redis, *, path, method="GET", body=None, headers=None, timeout=None):
        calls.append(path)
        if path.startswith(f"/api/frames/{frame_id}/assets?"):
            payload = {"assets": [{"path": "a.txt", "size": 1, "mtime": 1, "is_dir": False}],
                       "storages": storages, "storage": "internal"}
        else:
            payload = {"ok": True}
        return 200, json.dumps(payload).encode(), {"content-type": "application/json"}

    with patch("app.utils.embedded_assets._fetch_frame_http_bytes", new=device):
        listed = result_json(await call(async_client, "frame_assets_list", {"frame_id": frame_id, "storage": "internal"}))
        await call(async_client, "frame_asset_mkdir", {"confirm": True, "frame_id": frame_id, "path": "notes", "storage": "internal"})
        unknown = (await rpc(async_client, "tools/call", {
            "name": "frame_assets_list", "arguments": {"frame_id": frame_id, "storage": "sd"},
        })).json()

    assert listed["storage"] == "internal"
    assert listed["storages"] == storages
    assert calls == [f"/api/frames/{frame_id}/assets?storage=internal", f"/api/frames/{frame_id}/assets/mkdir?storage=internal"]
    assert "error" in unknown or unknown["result"].get("isError") is True


@pytest.mark.asyncio
async def test_frame_firmware_info_names_the_next_step(async_client, db: Session, redis):
    """docs/upgrade-stops.md: the version the frame last reported (an ESP32's
    bootup line, not the unwritten `version` column) and what
    frame_firmware_update installs now: a required stop before the latest."""
    from unittest.mock import AsyncMock, patch

    from app.api import firmware_release

    created = await async_client.post("/api/frames/new", json={
        "name": "Sticky", "frame_host": "", "server_host": "localhost", "mode": "embedded", "platform": "esp32-s3",
    })
    assert created.status_code == 200, created.text
    frame_id = created.json()["frame"]["id"]
    frame = frame_row(db, frame_id)
    frame.embedded = {**(frame.embedded or {}), "lastBoot": {"frameosVersion": "2026.9.3"}}
    db.commit()

    firmware_release.clear_release_cache()
    release = {"tag_name": "v2027.2.1", "assets": [{
        "name": "upgrade-stops.json", "size": 200,
        "browser_download_url": "https://github.com/FrameOS/frameos/releases/download/v2027.2.1/upgrade-stops.json",
    }]}
    stops = {"stops": [{"version": "2026.12.1", "components": ["esp32"], "reason": "Moves the state partition."}]}
    with patch("app.api.firmware_release._fetch_latest_release", new_callable=AsyncMock, return_value=release), \
            patch("app.api.firmware_release._fetch_upgrade_stops_asset", new_callable=AsyncMock, return_value=stops):
        info = result_json(await call(async_client, "frame_firmware_info", {"frame_id": frame_id}))
        frame = frame_row(db, frame_id)
        frame.embedded = {**frame.embedded, "lastBoot": {"frameosVersion": "2026.12.1"}}
        db.commit()
        on_stop = result_json(await call(async_client, "frame_firmware_info", {"frame_id": frame_id}))
    firmware_release.clear_release_cache()

    assert info["frameos_version"] == "2026.9.3"
    assert info["next_version"] == "2026.12.1"
    assert info["upgrade_stops"] == [{"version": "2026.12.1", "reason": "Moves the state partition."}]
    assert on_stop["next_version"] == "2027.2.1"
    assert on_stop["upgrade_stops"] == []


def test_schema_validation_subset():
    schema = {
        "type": "object",
        "properties": {
            "n": {"type": "integer", "minimum": 1},
            "s": {"type": ["string", "null"], "enum": ["a", "b", None]},
            "items": {"type": "array", "items": {"type": "string"}, "maxItems": 2},
            "confirm": {"type": "boolean", "const": True},
        },
        "required": ["n"],
        "additionalProperties": False,
    }
    validate_value(schema, {"n": 1, "s": "a", "items": ["x"], "confirm": True}, "")
    for bad in ({}, {"n": 0}, {"n": True}, {"n": 1, "s": "c"}, {"n": 1, "items": ["a", "b", "c"]}, {"n": 1, "confirm": False}, {"n": 1, "x": 1}):
        with pytest.raises(SchemaError):
            validate_value(schema, bad, "")


def test_uri_templates():
    assert match_uri_template("frameos://frames/{frame_id}", "frameos://frames/3") == {"frame_id": "3"}
    assert match_uri_template("frameos://frames/{frame_id}/scenes/{scene_id}", "frameos://frames/3/scenes/x-y") == {"frame_id": "3", "scene_id": "x-y"}
    assert match_uri_template("frameos://frames/{frame_id}", "frameos://frames/3/scenes/x") is None


# -- arguments that land in a route path ------------------------------------

@pytest.mark.asyncio
async def test_a_tool_argument_never_names_another_route(async_client, db: Session, redis):
    """A tool's string argument is the model's, and the model reads untrusted
    text. Pasted into a route path as it came, "../../frames/7" is another
    route once httpx folds it (a DELETE of the frame, with no confirm), and
    "x?reveal=1" is a query. Each of these must end at the schema or at the
    client's own refusal, and the frame and its settings must be untouched."""
    frame = await new_frame(db, redis, "Kitchen", "localhost", "localhost")
    template = (await async_client.post("/api/templates", json={"name": "Kept", "scenes": [SCENE]})).json()
    up = f"../../../frames/{frame.id}"
    attempts = [
        ("frame_command_cancel", {"frame_id": frame.id, "command_id": up}),
        ("frame_command_cancel", {"frame_id": frame.id, "command_id": ".."}),
        ("frame_event", {"confirm": True, "frame_id": frame.id, "event": "../../../templates", "payload": {"name": "x"}}),
        ("frame_event", {"confirm": True, "frame_id": frame.id, "event": "render?x=1"}),
        ("frame_event", {"confirm": True, "frame_id": frame.id, "event": ".."}),
        ("frame_scene_preview", {"frame_id": frame.id, "scene_id": "../../../../settings"}),
        ("frame_scene_preview", {"frame_id": frame.id, "scene_id": "a/../../b"}),
        ("scene_get", {"template_id": "../settings"}),
        ("scene_get", {"template_id": f"{template['id']}/export"}),
        ("scene_delete", {"confirm": True, "template_id": f"../frames/{frame.id}"}),
        ("scene_update", {"template_id": "../settings", "name": "x"}),
        ("store_scene_get", {"repository": "..", "template": "x"}),
        ("store_scene_get", {"repository": "samples", "template": "../../../frames"}),
        ("frame_scene_install", {"confirm": True, "frame_id": frame.id, "template_id": "../settings", "deploy": "none"}),
        ("frame_scene_install", {"confirm": True, "frame_id": frame.id, "repository": "..", "template": "..", "deploy": "none"}),
        ("ai_chat_get", {"chat_id": "../../settings?reveal=1"}),
        ("ai_chat_get", {"chat_id": ".."}),
        ("api_token_revoke", {"confirm": True, "token_id": "../../projects"}),
    ]
    for name, arguments in attempts:
        payload = (await rpc(async_client, "tools/call", {"name": name, "arguments": arguments})).json()
        refused = "error" in payload and payload["error"]["code"] == -32602
        failed = "result" in payload and payload["result"].get("isError") is True
        assert refused or failed, (name, arguments, payload)
        if failed:
            # Refused by the client or answered 404 by the route it named,
            # never the answer of some other route.
            assert "settings" not in result_text(payload["result"]).lower() or "404" in result_text(payload["result"]), (name, payload)
    assert frame_row(db, frame.id) is not None
    assert (await async_client.get(f"/api/templates/{template['id']}")).status_code == 200

    # What a real id does is unchanged, and an id with a slash in it (the
    # status screen's "system/index") still reaches the one route that takes it.
    assert result_json(await call(async_client, "scene_get", {"template_id": template["id"]}))["name"] == "Kept"
    preview = await call(async_client, "frame_scene_preview", {"frame_id": frame.id, "scene_id": "system/index"})
    assert preview.get("isError") is not True
    assert any(item["type"] == "image" for item in preview["content"])


def test_route_paths_are_built_from_quoted_segments():
    from app.mcp.client import assert_route_path, segment, segments
    from app.mcp.result import McpInputError

    assert segment("9f1c-ab") == "9f1c-ab"
    assert segment("a/b?c#d") == "a%2Fb%3Fc%23d"
    assert segment("Scene store") == "Scene%20store"
    assert segments("system/index") == "system/index"
    for bad in ("", ".", ".."):
        with pytest.raises(McpInputError):
            segment(bad)
    for bad in ("a/../b", "../x", "a/./b"):
        with pytest.raises(McpInputError):
            segments(bad)

    assert_route_path("/api/frames/7/commands/9f1c")
    assert_route_path("/api/repositories/system/samples/templates/Scene%20store/scenes.json")
    for bad in (
        "/api/frames/7/commands/../../../frames/8",
        "/api/frames/7/commands/..",
        "/api/frames/7/commands/%2e%2e/x",
        "/api/frames/7/commands/x%2f..%2f..",
        "/api/ai/chats/x?reveal=1",
        "/api/ai/chats/x#y",
        "/api/ai/chats/x\\y",
        "http://elsewhere/api/x",
        "//elsewhere/api/x",
    ):
        with pytest.raises(McpInputError):
            assert_route_path(bad)


def test_no_tool_pastes_an_argument_into_a_route_path():
    """Every `/api/...` f-string in the MCP package may interpolate a value
    only through `segment()` / `segments()` (client.py) or `int()`, or by a
    name every tool declares an integer. A new tool that writes
    f"/api/things/{thing_id}" fails here: quote it, and give the argument a
    pattern (ID_PATTERN / SEGMENT_PATTERN) so the caller is told why."""
    import ast
    from pathlib import Path

    import app.mcp as mcp_package
    from app.mcp.server import build_server

    integer_names = {"frame_id", "from_frame_id", "pid", "project_id"}
    server, api = build_server(app=None, headers={}, client_ip="127.0.0.1", public_origin="http://x", auth={})
    for tool in server.tools.values():
        for name, schema in tool.input_schema()["properties"].items():
            if name in integer_names:
                assert schema.get("type") == "integer", (tool.name, name)

    bare: list[str] = []
    for source in sorted(Path(mcp_package.__file__).parent.rglob("*.py")):
        if source.name == "client.py":
            # Its one f-string puts the project in front of a path that
            # `assert_route_path` has already taken.
            continue
        for node in ast.walk(ast.parse(source.read_text())):
            if not isinstance(node, ast.JoinedStr) or not node.values:
                continue
            first = node.values[0]
            if not (isinstance(first, ast.Constant) and isinstance(first.value, str) and first.value.startswith("/api/")):
                continue
            for value in node.values:
                if not isinstance(value, ast.FormattedValue):
                    continue
                inner = value.value
                quoted = (
                    isinstance(inner, ast.Call)
                    and isinstance(inner.func, ast.Name)
                    and inner.func.id in {"segment", "segments", "int"}
                )
                integer = isinstance(inner, ast.Name) and inner.id in integer_names
                if not (quoted or integer):
                    bare.append(f"{source.name}:{node.lineno}: {ast.unparse(inner)}")
    assert bare == []
