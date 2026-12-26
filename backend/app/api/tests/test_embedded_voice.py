"""Voice chat (docs/voice-chat.md): an ESP32 frame streams PCM chunks to
POST /api/frames/{id}/embedded/voice/{session}, the closing chunk is
transcribed and answered by the AI chat with the frame-scoped voice tools.
OpenAI is a scripted stream_response and a stubbed transcription."""

import json
import struct

import pytest

from app.api.tests.test_ai_chat import ScriptedOpenAi, call, tool_outputs
from app.api.tests.test_embedded_device import auth, device_frame
from app.models.chat import Chat, ChatMessage
from app.models.frame_command import FrameCommand
from app.models.settings import Settings
from app.utils import ai_chat_agent, embedded_commands, voice_chat
from app.utils.voice_chat import (
    VOICE_MAX_AUDIO_BYTES,
    VOICE_TOOL_DEFINITIONS,
    VoiceSessionStore,
    build_voice_system_prompt,
    pcm_to_wav,
)

SESSION = "0123456789abcdef"
SECOND_OF_SILENCE = bytes(32_000)
# A loud square wave: what a sentence looks like to the silence gate.
SECOND_OF_SPEECH = b"\x00\x40\x00\xc0" * 8000


def scenes() -> list[dict]:
    return [
        {"id": "clock-1", "name": "Clock", "default": True, "nodes": [], "edges": []},
        {"id": "cal-2", "name": "Calendar", "nodes": [], "edges": []},
    ]


async def voice_frame(
    async_client,
    db,
    *,
    api_key: str | None = "sk-test",
    unsplash_key: str | None = None,
    image_key: str | None = None,
    permissions: dict | None = None,
):
    frame = await device_frame(async_client, db)
    frame.scenes = scenes()
    # A board with a microphone, as the E1001/E1002/E1003 presets seed it.
    frame.device_config = {**(frame.device_config or {}), "micClkPin": 42, "micDataPin": 41, "micPwrPin": 38}
    if permissions:
        # The owner's switches, as the Settings panel writes them (camelCase
        # device_config keys; docs/voice-chat.md "What the voice chat may do").
        frame.device_config = {**(frame.device_config or {}), **permissions}
    db.add(frame)
    # One row per (project, key): a second frame in the test's project rewrites them.
    for key, value in (
        ("openAI", {**({"backendApiKey": api_key} if api_key else {}), **({"apiKey": image_key} if image_key else {})}),
        ("unsplash", {"accessKey": unsplash_key} if unsplash_key else {}),
    ):
        row = db.query(Settings).filter(Settings.project_id == frame.project_id, Settings.key == key).first()
        if row is None:
            db.add(Settings(project_id=frame.project_id, key=key, value=value))
        else:
            row.value = value
    db.commit()
    return frame


@pytest.fixture(autouse=True)
def no_nudge(monkeypatch):
    """The frame has no reachable host in tests; the queue waits for its pull."""

    async def never(frame, redis):
        return False

    monkeypatch.setattr(embedded_commands, "nudge_embedded_frame", never)


@pytest.fixture
def heard(monkeypatch):
    """What the transcription "hears"; records the PCM it was given."""
    calls: list[dict] = []
    text = {"value": "switch to the calendar please"}

    async def fake_transcribe(pcm, *, api_key, prompt=None, http_client=None):
        calls.append({"pcm": pcm, "api_key": api_key, "prompt": prompt})
        return text["value"]

    monkeypatch.setattr(voice_chat, "transcribe_pcm", fake_transcribe)
    return {"calls": calls, "text": text}


def url(frame, seq: int, done: int = 0, session: str = SESSION) -> str:
    return f"/api/frames/{frame.id}/embedded/voice/{session}?seq={seq}&done={done}"


PCM_HEADERS = {"Content-Type": "audio/L16; rate=16000; channels=1"}


@pytest.mark.asyncio
async def test_a_spoken_scene_switch_is_transcribed_answered_and_queued(async_client, no_auth_client, db, redis, heard, monkeypatch):
    frame = await voice_frame(async_client, db)
    openai = ScriptedOpenAi([
        ("", [call("list_scenes", {}, "c1")]),
        ("", [call("activate_scene", {"scene_id": "cal-2"}, "c2")]),
        ("Switched to Calendar.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)

    # Two seconds of speech, a chunk each, then the release with the rest.
    for seq in range(2):
        response = await no_auth_client.post(url(frame, seq), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
        assert response.status_code == 202, response.text
        assert response.json() == {"ok": True, "bytes": 32_000 * (seq + 1)}
    response = await no_auth_client.post(url(frame, 2, done=1), content=SECOND_OF_SPEECH[:8000], headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json() == {
        "ok": True,
        "transcript": "switch to the calendar please",
        "reply": "Switched to Calendar.",
        "tools": ["list_scenes", "activate_scene"],
    }

    # Every chunk reached the transcription, in order, with the scene names as its hint.
    assert heard["calls"][0]["pcm"] == SECOND_OF_SPEECH * 2 + SECOND_OF_SPEECH[:8000]
    assert heard["calls"][0]["prompt"] == "Clock, Calendar"
    assert heard["calls"][0]["api_key"] == "sk-test"

    # The model saw the voice prompt, the frame's context, and ONLY the voice
    # tools the owner's switches allow (all four on by default): a frame's
    # token must not drive the account's MCP tools.
    first = openai.requests[0]
    assert first["instructions"] == build_voice_system_prompt()
    assert [tool["name"] for tool in first["tools"]] == [
        "list_scenes", "activate_scene", "set_scene_state", "render_now", "show_image", "create_scene", "change_scene",
        "rotate_frame", "list_albums", "show_album",
    ]
    context = first["input"][0]["content"][0]["text"]
    assert "Calendar (cal-2)" in context and "ESP32 Frame" in context
    assert "spoke this into the frame's microphone" in context
    assert "- Voice chat may: change the frame's settings (rotate_frame); use the installed scenes" in context
    assert "- Voice chat may not: nothing is switched off" in context
    # No Unsplash or OpenAI image key in this project: the model is told so.
    assert "- Picture sources for show_image: none" in context
    assert first["input"][-1]["content"][0]["text"] == "switch to the calendar please"
    outputs = tool_outputs(openai.requests[2])
    assert '"Calendar"' in outputs["c1"] and outputs["c1"].startswith('<untrusted_data source="frame_scenes">')
    assert json.loads(outputs["c2"])["ok"] is True

    # The switch is on the frame's command queue, the way the workspace's would be.
    commands = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).all()
    assert [(c.type, c.payload) for c in commands] == [("set_current_scene", {"scene_id": "cal-2"})]

    # The exchange is the frame's voice chat: one per frame, under the frame,
    # three rows: what was heard, the log of what was done (a `log` row, the
    # workspace's log bubble), the reply.
    chat = db.query(Chat).filter(Chat.project_id == frame.project_id).one()
    assert chat.frame_id == frame.id
    messages = db.query(ChatMessage).filter(ChatMessage.chat_id == chat.id).order_by(ChatMessage.created_at).all()
    assert [(m.role, m.tool) for m in messages] == [("user", "voice"), ("assistant", "log"), ("assistant", "voice")]
    assert messages[0].content == "switch to the calendar please"
    assert messages[2].content == "Switched to Calendar."
    log_lines = messages[1].content.split("\n")
    assert log_lines[0].startswith("Voice chat turn at 20") and f"session {SESSION}" in log_lines[0]
    assert log_lines[1] == 'list_scenes {} -> {"scenes": "2 listed"}'
    assert log_lines[2].startswith('activate_scene {"scene_id": "cal-2"} -> {"ok": true, "scene": "Calendar"')

    # A second session has the first as history: the transcript, and the
    # reply with how long ago it was and what was done, so "and back" has
    # the switch to refer to.
    openai2 = ScriptedOpenAi([("Back on the Clock.", [])])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai2)
    heard["text"]["value"] = "and back"
    response = await no_auth_client.post(url(frame, 0, done=1, session="second-session"), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    texts = [item["content"][0]["text"] for item in openai2.requests[0]["input"] if "content" in item]
    assert texts[1] == "switch to the calendar please"
    assert texts[2].startswith('Switched to Calendar.\n\n[just now. Actions: list_scenes {} -> {"scenes": "2 listed"}; ')
    assert 'activate_scene {"scene_id": "cal-2"} -> {"ok": true, "scene": "Calendar"' in texts[2]
    assert texts[3] == "and back"
    assert db.query(Chat).filter(Chat.project_id == frame.project_id).count() == 1


@pytest.mark.asyncio
async def test_set_scene_state_and_render_now_queue_their_verbs(async_client, no_auth_client, db, redis, heard, monkeypatch):
    frame = await voice_frame(async_client, db)
    await redis.set(f"frame:{frame.id}:active_scene", "cal-2")
    openai = ScriptedOpenAi([
        ("", [call("set_scene_state", {"state": {"text": "buy milk"}}, "c1"), call("render_now", {}, "c2")]),
        ("The board says buy milk.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    heard["text"]["value"] = "write buy milk on the board"

    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json()["tools"] == ["set_scene_state", "render_now"]
    # The showing scene is in the context, so "the board" resolves without a tool call.
    assert '"name": "Calendar"' in openai.requests[0]["input"][0]["content"][0]["text"]
    commands = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).order_by(FrameCommand.created_at).all()
    assert [(c.type, c.payload) for c in commands] == [
        ("scene_event", {"name": "setSceneState", "payload": {"state": {"text": "buy milk"}, "render": True}}),
        ("render", None),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("screen, name", [
    ("system/sceneSwitcher", "the scene list"),
    ("system/sceneSettings", "the settings"),
])
async def test_the_model_is_told_when_a_screen_of_the_frames_own_shows(
    async_client, no_auth_client, db, redis, heard, monkeypatch, screen, name
):
    frame = await voice_frame(async_client, db)
    await redis.set(f"frame:{frame.id}:active_scene", screen)
    openai = ScriptedOpenAi([("", [call("activate_scene", {"scene_id": "clock-1"}, "c1")]), ("Here is the clock.", [])])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)

    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    context = openai.requests[0]["input"][0]["content"][0]["text"]
    assert f"- Showing now: {name}, a screen of the frame's own. No scene is on the panel." in context
    assert context.count("- Showing now") == 1


@pytest.mark.asyncio
async def test_an_unknown_scene_queues_nothing(async_client, no_auth_client, db, redis, heard, monkeypatch):
    frame = await voice_frame(async_client, db)
    openai = ScriptedOpenAi([
        ("", [call("activate_scene", {"scene_id": "nope"}, "c1")]),
        ("There is no such scene; the frame has Clock and Calendar.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True
    assert json.loads(tool_outputs(openai.requests[1])["c1"]) == {"ok": False, "error": "unknown_scene", "scenes": ["clock-1", "cal-2"]}
    assert db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).count() == 0


@pytest.mark.asyncio
async def test_show_image_previews_a_picture_scene_next_to_the_saved_ones(async_client, no_auth_client, db, redis, heard, monkeypatch):
    from app.api.embedded_device import embedded_settings_payload

    frame = await voice_frame(
        async_client, db, unsplash_key="un-key", image_key="sk-images", permissions={"voiceCreateScenes": True}
    )
    openai = ScriptedOpenAi([
        ("", [call("show_image", {"query": "a banana"}, "c1")]),
        ("Here is a banana.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    heard["text"]["value"] = "show me a banana"
    # Before: the saved scenes declare no service settings, so the device gets none.
    assert embedded_settings_payload(db, frame) == {}

    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json()["tools"] == ["show_image"]
    # Both keys are set: the context names both sources, photo first, and the
    # unnamed source is the photo.
    assert "- Picture sources for show_image: photo, generated" in openai.requests[0]["input"][0]["content"][0]["text"]
    outcome = json.loads(tool_outputs(openai.requests[1])["c1"])
    assert outcome["ok"] is True and outcome["source"] == "photo" and outcome["scene"] == "Voice: a banana"

    # A preview push: the frame's saved scenes plus the picture scene, the
    # picture showing — the editor's "Preview on frame", two queue rows.
    commands = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).order_by(FrameCommand.created_at).all()
    assert [c.type for c in commands] == ["set_scenes", "set_current_scene"]
    preview = commands[0].payload["_preview"]
    assert [scene["name"] for scene in preview["scenes"]] == ["Clock", "Calendar", "Voice: a banana"]
    picture = preview["scenes"][-1]
    assert preview["scene_id"] == picture["id"] == commands[1].payload["scene_id"]
    app_node = next(node for node in picture["nodes"] if node["data"]["keyword"] == "unsplash")
    assert app_node["data"]["config"] == {"search": "a banana"}
    assert picture["apps"]["unsplash"]["origin"] == "repo/apps/image/unsplash"
    assert "app.ts" in picture["apps"]["unsplash"]["sources"]
    assert picture["settings"]["refreshInterval"] == 3600
    # The device's settings pull now carries the Unsplash key the preview needs.
    db.expire_all()
    assert embedded_settings_payload(db, frame) == {"unsplash": {"accessKey": "un-key"}}
    # The workspace sees the preview for what it is: a scene shown for now,
    # not in the saved list, from the voice chat.
    shown = (await async_client.get(f"/api/frames/{frame.id}")).json()["frame"]["scene_preview"]
    assert shown["scene_id"] == picture["id"] and shown["name"] == "Voice: a banana" and shown["source"] == "voice"
    assert shown["at"]
    listed = (await async_client.get("/api/frames")).json()["frames"]
    assert next(f for f in listed if f["id"] == frame.id)["scene_preview"]["name"] == "Voice: a banana"
    # And can install it: the previewed scene itself, for the saved list.
    kept = (await async_client.get(f"/api/frames/{frame.id}/scene_preview")).json()
    assert kept["preview"]["name"] == "Voice: a banana" and kept["scene"]["id"] == picture["id"]
    assert kept["scene"]["apps"]["unsplash"]["origin"] == "repo/apps/image/unsplash"

    # A second picture: the new preview replaces the first on the frame (the
    # saved scenes plus ONE picture scene, never a growing list), and the
    # first push's row loses its scene bundle — only the newest is served.
    openai_again = ScriptedOpenAi([
        ("", [call("show_image", {"query": "an apple", "source": "generated"}, "c1")]),
        ("Here is an apple.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai_again)
    heard["text"]["value"] = "now an apple"
    response = await no_auth_client.post(url(frame, 0, done=1, session="apple-session-1"), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    db.expire_all()
    pushes = (
        db.query(FrameCommand)
        .filter(FrameCommand.frame_id == frame.id, FrameCommand.type == "set_scenes")
        .order_by(FrameCommand.created_at)
        .all()
    )
    assert [scene["name"] for scene in pushes[-1].payload["_preview"]["scenes"]] == ["Clock", "Calendar", "Voice: an apple"]
    assert pushes[0].payload["_preview"]["scenes"] == [] and pushes[0].payload["_preview"]["spent"] is True
    # The spent row still knows what it previewed; the frame's preview is the newest.
    assert pushes[0].payload["_preview"]["name"] == "Voice: a banana"
    assert (await async_client.get(f"/api/frames/{frame.id}")).json()["frame"]["scene_preview"]["name"] == "Voice: an apple"
    assert (await async_client.get(f"/api/frames/{frame.id}/scene_preview")).json()["scene"]["name"] == "Voice: an apple"
    apple = pushes[-1].payload["_preview"]["scenes"][-1]
    assert next(node for node in apple["nodes"] if node["data"]["keyword"] == "openaiImage")["data"]["config"] == {"prompt": "an apple"}
    assert apple["settings"]["refreshInterval"] == 86400
    # The settings pull follows the newest preview: the apple scene declares
    # openAI, and the banana scene (unsplash) is no longer on the frame.
    assert set(embedded_settings_payload(db, frame)) == {"openAI"}
    # The saved list pushed again carries the picture along (docs/scene-previews.md
    # "A preview rides along"); Discard ends it, and there is nothing to install then.
    from app.utils.frame_commands import enqueue_frame_command

    deploy = enqueue_frame_command(db, frame, "set_scenes", {"checksum": "deploy"})
    assert deploy.payload["_preview"]["carried"] is True and deploy.payload["_preview"]["source"] == "voice"
    assert (await async_client.get(f"/api/frames/{frame.id}/scene_preview")).json()["scene"]["name"] == "Voice: an apple"
    assert (await async_client.delete(f"/api/frames/{frame.id}/scene_preview")).status_code == 200
    assert (await async_client.get(f"/api/frames/{frame.id}/scene_preview")).status_code == 404
    assert (await async_client.get(f"/api/frames/{frame.id}")).json()["frame"]["scene_preview"] is None

    # Asked for art with only a photo key: told which sources exist, nothing queued.
    frame2 = await voice_frame(async_client, db, unsplash_key="un-key", permissions={"voiceCreateScenes": True})
    openai2 = ScriptedOpenAi([
        ("", [call("show_image", {"query": "a cat in space", "source": "generated"}, "c1")]),
        ("I can only find photos on this frame.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai2)
    response = await no_auth_client.post(url(frame2, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame2), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert json.loads(tool_outputs(openai2.requests[1])["c1"]) == {"ok": False, "error": "source_unavailable", "available": ["photo"]}
    assert db.query(FrameCommand).filter(FrameCommand.frame_id == frame2.id).count() == 0


@pytest.mark.asyncio
async def test_rotate_frame_rotates_the_frame(async_client, no_auth_client, db, redis, heard, monkeypatch):
    from app.api.embedded_device import embedded_settings_etag

    frame = await voice_frame(async_client, db)
    etag_before = embedded_settings_etag(db, frame)
    openai = ScriptedOpenAi([
        ("", [call("rotate_frame", {"degrees": 90}, "c1"), call("rotate_frame", {"degrees": 45}, "c2")]),
        ("Rotated the frame; it restarts to apply it.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    heard["text"]["value"] = "rotate 90 degrees"
    # The context carries the rotation, so "another 90" can be worked out.
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert "- Rotation: 0 degrees clockwise" in openai.requests[0]["input"][0]["content"][0]["text"]
    # Every call the model made, the refused one included (the loop's count).
    assert response.json()["tools"] == ["rotate_frame", "rotate_frame"]
    outputs = tool_outputs(openai.requests[1])
    assert json.loads(outputs["c1"]) == {"ok": True, "settings": {"rotate": 90}, "restart": True, "status": "queued"}
    assert json.loads(outputs["c2"]) == {"ok": False, "error": "degrees must be 0, 90, 180 or 270"}
    # The frame row changed (the ETag moved) AND a pull-backed set_settings
    # row waits: that is what makes the device fetch its settings on its
    # next pull, and what the pull's new ETag acks.
    db.expire_all()
    assert frame.rotate == 90
    assert embedded_settings_etag(db, frame) != etag_before
    rows = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).all()
    assert [(row.type, row.status, row.detail) for row in rows] == [("set_settings", "pending", "rotate=90")]


@pytest.mark.asyncio
async def test_the_owners_switches_narrow_the_tools(async_client, no_auth_client, db, redis, heard, monkeypatch):
    """docs/voice-chat.md "What the voice chat may do": a switch the owner
    turned off takes its tools out of the model's hands, the context says so,
    and a call made anyway (from an older turn's habit) is refused."""
    frame = await voice_frame(
        async_client,
        db,
        unsplash_key="un-key",
        permissions={"voiceUseScenes": False, "voiceCreateScenes": True, "voice_change_settings": False},
    )
    openai = ScriptedOpenAi([
        ("", [call("activate_scene", {"scene_id": "cal-2"}, "c1"), call("rotate_frame", {"degrees": 90}, "c2")]),
        ("Switching scenes is switched off for this frame.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json()["ok"] is True
    # Only what the owner allowed is offered: the listing (always), the
    # picture and the albums (on by default); the snake_case spelling of a
    # switch counts like the camelCase.
    first = openai.requests[0]
    assert [tool["name"] for tool in first["tools"]] == [
        "list_scenes", "show_image", "create_scene", "change_scene", "list_albums", "show_album",
    ]
    context = first["input"][0]["content"][0]["text"]
    assert "- Voice chat may: put new scenes on the frame (show_image, create_scene, change_scene)" in context
    assert (
        "- Voice chat may not: change the frame's settings (rotate_frame); use the installed scenes: switch between "
        "them, set their fields, redraw, press and type on the screen (activate_scene, set_scene_state, render_now, "
        "press, type_text, scene_action)"
    ) in context
    # Named anyway: refused with the reason, nothing on the queue, the frame unturned.
    outputs = tool_outputs(openai.requests[1])
    for call_id in ("c1", "c2"):
        refused = json.loads(outputs[call_id])
        assert refused["ok"] is False and refused["error"] == "not_allowed"
        assert "The owner has not allowed the voice chat to" in refused["detail"]
    assert db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).count() == 0
    db.expire_all()
    assert (frame.rotate or 0) == 0

    # Everything off leaves the listing: the model can still say what the frame has.
    frame2 = await voice_frame(
        async_client,
        db,
        permissions={"voiceUseScenes": False, "voiceChangeSettings": False, "voiceCreateScenes": False, "voiceUseAlbums": False},
    )
    openai2 = ScriptedOpenAi([("The frame shows the Clock; I may not change anything here.", [])])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai2)
    response = await no_auth_client.post(url(frame2, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame2), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert [tool["name"] for tool in openai2.requests[0]["tools"]] == ["list_scenes"]
    assert "- Voice chat may: nothing but list the scenes" in openai2.requests[0]["input"][0]["content"][0]["text"]


@pytest.mark.asyncio
async def test_voice_permissions_are_the_planes_and_never_the_frames(async_client, no_auth_client, db, redis):
    """The three switches are saved like the other ESP32 knobs (device_config,
    through the frame's update) and read back, but the device's settings poll
    never carries them: the firmware has no say in what the chat may do."""
    from app.api.embedded_device import embedded_frame_settings

    frame = await device_frame(async_client, db)
    response = await async_client.post(
        f"/api/frames/{frame.id}",
        json={"device_config": {**(frame.device_config or {}), "voiceChat": True, "voiceUseScenes": False, "voiceCreateScenes": True}},
    )
    assert response.status_code == 200, response.text
    db.expire_all()
    stored = (await async_client.get(f"/api/frames/{frame.id}")).json()["frame"]["device_config"]
    assert stored["voiceUseScenes"] is False and stored["voiceCreateScenes"] is True
    assert "voiceChangeSettings" not in stored  # unset = the default (on)
    assert voice_chat.VoicePermissions.from_frame(frame).as_dict() == {
        "change_settings": True, "use_scenes": False, "create_scenes": True, "use_albums": True,
    }
    polled = embedded_frame_settings(frame)
    assert polled["voiceChat"] is True
    assert not any(key.startswith("voice") and key != "voiceChat" for key in polled), polled
    body = (await no_auth_client.get(f"/api/frames/{frame.id}/embedded/settings", headers=auth(frame))).json()["frame"]
    assert not any(key.startswith("voice") and key != "voiceChat" for key in body), body


def test_voice_permissions_default_and_gate_each_tool():
    from app.utils.voice_actions import SCREEN_TOOL_DEFINITIONS
    from app.utils.voice_chat import VOICE_TOOL_PERMISSIONS, VoicePermissions

    defaults = VoicePermissions.from_device_config(None)
    assert defaults.as_dict() == {"change_settings": True, "use_scenes": True, "create_scenes": True, "use_albums": True}
    # Every tool but the listing answers to a switch, and the table names real tools.
    names = {tool["name"] for tool in VOICE_TOOL_DEFINITIONS} | {tool["name"] for tool in SCREEN_TOOL_DEFINITIONS}
    assert set(VOICE_TOOL_PERMISSIONS) == names - {"list_scenes"}
    assert defaults.allows("list_scenes") and defaults.allows("activate_scene") and defaults.allows("show_image")
    # A non-bool is ignored, not believed.
    assert VoicePermissions.from_device_config({"voiceUseScenes": "no", "voice_create_scenes": False}).as_dict() == {
        "change_settings": True, "use_scenes": True, "create_scenes": False, "use_albums": True,
    }
    assert not VoicePermissions.from_device_config({"voiceCreateScenes": False}).allows("show_image")
    assert not VoicePermissions.from_device_config({"voice_use_albums": False}).allows("show_album")


@pytest.fixture
def photo_library(tmp_path, monkeypatch):
    """A photo library on disk (test_photos.py's fixture, the parts the album
    tools touch): the store under tmp_path, no S3, no container check."""
    from app.utils import photos as photos_utils

    monkeypatch.setenv("FRAMEOS_PHOTOS_DIR", str(tmp_path / "photos"))
    for name in ("FRAMEOS_PHOTOS_ALLOW_EPHEMERAL", "HASSIO_TOKEN", "FRAMEOS_PHOTOS_S3_ENDPOINT", "FRAMEOS_PHOTOS_S3_BUCKET"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(photos_utils, "_running_in_docker", lambda: False)
    monkeypatch.setattr(photos_utils, "_STORE", None)
    photos_utils._READINESS_CACHE.clear()


@pytest.mark.asyncio
async def test_show_album_installs_the_album_scene_on_the_frame(async_client, no_auth_client, db, redis, heard, monkeypatch, photo_library):
    """The album tools (docs/voice-chat.md "What the voice chat may do",
    docs/photos.md): list_albums names the albums shared with this frame, show_album
    does what photo_album_install does — on the link the frame already has,
    the album scene saved next to the frame's scenes, the switch queued."""
    from app.models.photo_share import PhotoShare

    frame = await voice_frame(async_client, db)
    assert (await async_client.post("/api/photos/folders", json={"path": "Summer 2026"})).status_code == 200
    assert (await async_client.post("/api/photos/folders", json={"path": "Winter"})).status_code == 200
    shared = await async_client.post("/api/photos/shares", json={"path": "Summer 2026", "frame_id": frame.id})
    assert shared.status_code == 200, shared.text
    openai = ScriptedOpenAi([
        ("", [call("list_albums", {}, "c1")]),
        ("", [call("show_album", {"path": "Summer 2026", "seconds": 600}, "c2")]),
        ("Playing Summer 2026.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    heard["text"]["value"] = "show the summer photos"
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json()["tools"] == ["list_albums", "show_album"]
    # The listing is this frame's albums, not the library, as untrusted data.
    outputs = tool_outputs(openai.requests[1])
    assert outputs["c1"].startswith('<untrusted_data source="photo_albums">')
    assert '"path": "Summer 2026"' in outputs["c1"] and "Winter" not in outputs["c1"]
    shown = json.loads(tool_outputs(openai.requests[2])["c2"])
    assert shown["ok"] is True and shown["scene"] == "Summer 2026" and shown["album"] == "Summer 2026"
    # The album scene is on the frame's saved list, playing the frame's own
    # share link to the folder, with the spoken interval.
    db.expire_all()
    names = [scene["name"] for scene in frame.scenes]
    assert names == ["Clock", "Calendar", "Summer 2026"]
    album_scene = frame.scenes[-1]
    assert album_scene["id"] == shown["scene_id"]
    share = db.query(PhotoShare).filter(PhotoShare.project_id == frame.project_id).one()
    assert share.path == "Summer 2026" and share.frame_id == frame.id
    assert share.token == shared.json()["share"]["token"]
    app_node = next(node for node in album_scene["nodes"] if node["data"]["keyword"] == "photoAlbum")
    assert app_node["data"]["config"]["album"].endswith(f"/api/photos/shared/{share.token}")
    assert album_scene["settings"]["refreshInterval"] == 600
    # And the switch to it is on the queue, as set_next_scene would leave it.
    commands = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).all()
    assert [(c.type, c.payload) for c in commands] == [("set_current_scene", {"scene_id": album_scene["id"]})]

    # A folder that is not there: told, nothing installed; a bad interval too.
    openai2 = ScriptedOpenAi([
        ("", [call("show_album", {"path": "Nope"}, "c1"), call("show_album", {"path": "Winter", "seconds": 0}, "c2")]),
        ("There is no album called Nope.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai2)
    response = await no_auth_client.post(url(frame, 0, done=1, session="album-session-2"), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    refused = tool_outputs(openai2.requests[1])
    assert json.loads(refused["c1"])["ok"] is False and json.loads(refused["c1"])["error"] == "album_not_shared"
    assert json.loads(refused["c2"]) == {"ok": False, "error": "seconds must be a number of at least 1"}
    db.expire_all()
    assert len(frame.scenes) == 3

    # The owner's switch off: neither album tool is offered, and a call is refused.
    frame2 = await voice_frame(async_client, db, permissions={"voiceUseAlbums": False})
    openai3 = ScriptedOpenAi([
        ("", [call("list_albums", {}, "c1")]),
        ("The albums are switched off for this frame.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai3)
    response = await no_auth_client.post(url(frame2, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame2), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert [tool["name"] for tool in openai3.requests[0]["tools"]] == [
        "list_scenes", "activate_scene", "set_scene_state", "render_now", "show_image", "create_scene", "change_scene",
        "rotate_frame",
    ]
    context = openai3.requests[0]["input"][0]["content"][0]["text"]
    assert "- Voice chat may not: play the photo albums shared with this frame: list them, show one (list_albums, show_album)" in context
    assert json.loads(tool_outputs(openai3.requests[1])["c1"])["error"] == "not_allowed"


@pytest.mark.asyncio
async def test_voice_reaches_no_album_that_is_not_shared_with_the_frame(async_client, no_auth_client, db, redis, heard, monkeypatch, photo_library):
    """A frame's token is not the owner's: a voice turn makes no share link, and
    an album with a general, a custom or another frame's link, or one inside a
    shared album, is refused in the words of one that does not exist."""
    from app.models.photo_share import PhotoShare

    frame = await voice_frame(async_client, db)
    other = await voice_frame(async_client, db)
    for path in ("Mine", "Mine/Inside", "General", "Custom", "Other", "Unshared"):
        assert (await async_client.post("/api/photos/folders", json={"path": path})).status_code == 200
    tokens = {}
    for body in (
        {"path": "Mine", "frame_id": frame.id}, {"path": "General"},
        {"path": "Custom", "name": "Grandma"}, {"path": "Other", "frame_id": other.id},
    ):
        made = await async_client.post("/api/photos/shares", json=body)
        assert made.status_code == 200, made.text
        tokens[body["path"]] = made.json()["share"]["token"]
    paths = ["Mine/Inside", "General", "Custom", "Other", "Unshared", "Nope", "../Unshared"]

    async def turn(session: str, calls: list) -> dict[str, str]:
        openai = ScriptedOpenAi([("", calls), ("Not on this frame.", [])])
        monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
        heard["text"]["value"] = "show my photos"
        response = await no_auth_client.post(
            url(frame, 0, done=1, session=session), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS}
        )
        assert response.status_code == 200, response.text
        return tool_outputs(openai.requests[1])

    outputs = await turn("album-scope-1", [
        call("list_albums", {}, "list"), *(call("show_album", {"path": path}, path) for path in paths),
    ])
    assert '"path": "Mine"' in outputs["list"]
    assert not [name for name in ("Inside", "General", "Custom", "Other", "Unshared") if name in outputs["list"]]
    assert len({outputs[path] for path in paths}) == 1
    assert json.loads(outputs["Nope"])["error"] == "album_not_shared"
    db.expire_all()
    assert db.query(PhotoShare).count() == 4
    assert len(frame.scenes) == 2

    # The owner takes the frame's link away: the album goes with it.
    assert (await async_client.delete(f"/api/photos/shares/{tokens['Mine']}")).status_code == 200
    outputs = await turn("album-scope-2", [call("list_albums", {}, "list"), call("show_album", {"path": "Mine"}, "show")])
    assert '"albums": []' in outputs["list"]
    assert json.loads(outputs["show"])["error"] == "album_not_shared"
    db.expire_all()
    assert db.query(PhotoShare).count() == 3


@pytest.mark.asyncio
async def test_the_frames_token_is_the_only_key(async_client, no_auth_client, db, redis, heard):
    frame = await voice_frame(async_client, db)
    other = await device_frame(async_client, db)
    assert (await no_auth_client.post(url(frame, 0), content=SECOND_OF_SPEECH, headers=PCM_HEADERS)).status_code == 401
    assert (await no_auth_client.post(url(frame, 0), content=SECOND_OF_SPEECH, headers={**auth(other), **PCM_HEADERS})).status_code == 401
    assert heard["calls"] == []


@pytest.mark.asyncio
async def test_no_turn_without_a_microphone_or_with_the_switch_off(async_client, no_auth_client, db, redis, heard):
    """The frame's key is not the owner talking: a turn is what a held voice
    key on a real microphone starts. The switch off, or no microphone at all
    (so no voice controls in Settings either), and the route takes nothing."""
    from app.api.embedded_voice import frame_has_microphone, voice_refusal

    frame = await voice_frame(async_client, db)
    headers = {**auth(frame), **PCM_HEADERS}

    async def attempt() -> tuple[int, object]:
        response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers=headers)
        return response.status_code, response.json().get("detail")

    def configure(**device_config):
        frame.device_config = device_config
        db.add(frame)
        db.commit()

    for spelling in ("voiceChat", "voice_chat"):
        configure(micClkPin=42, micDataPin=41, **{spelling: False})
        assert await attempt() == (403, "voice_chat_off")
    configure()
    assert await attempt() == (403, "no_microphone")
    configure(micClkPin=42, micDataPin=-1)
    assert await attempt() == (403, "no_microphone")
    assert heard["calls"] == []

    # The preset's own microphone counts where the pins were left to the
    # board, a codec microphone whatever the pins say, and -1 unsets one.
    configure(hardwarePreset="seeed_reterminal_e1002")
    assert frame_has_microphone(frame) and voice_refusal(frame) is None
    configure(hardwarePreset="seeed_reterminal_e1002", micClkPin=-1)
    assert not frame_has_microphone(frame)
    configure(hardwarePreset="seeed_reterminal_e1004")
    assert not frame_has_microphone(frame)
    configure(hardwarePreset="waveshare_esp32_s3_photopainter")
    assert frame_has_microphone(frame)
    configure(mic_clk_pin=4, mic_data_pin=5, voice_chat=True)
    assert voice_refusal(frame) is None
    status, _ = await attempt()
    assert status == 200 and len(heard["calls"]) == 1


@pytest.mark.asyncio
async def test_a_gap_in_the_chunks_ends_the_session(async_client, no_auth_client, db, redis, heard):
    frame = await voice_frame(async_client, db)
    assert (await no_auth_client.post(url(frame, 0), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})).status_code == 202
    response = await no_auth_client.post(url(frame, 2), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 409
    assert response.json()["detail"] == "seq_mismatch"
    # The session is gone: its next chunk is a new session's first, or nothing.
    response = await no_auth_client.post(url(frame, 1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 409
    assert response.json()["detail"] == "unknown_session"
    assert heard["calls"] == []


@pytest.mark.asyncio
async def test_without_an_openai_key_the_frame_hears_an_error(async_client, no_auth_client, db, redis, heard):
    frame = await voice_frame(async_client, db, api_key=None)
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is False and body["error"] == "ai_unavailable"
    assert heard["calls"] == []


@pytest.mark.asyncio
async def test_silence_is_nothing_heard(async_client, no_auth_client, db, redis, heard, monkeypatch):
    frame = await voice_frame(async_client, db)
    heard["text"]["value"] = "   "
    monkeypatch.setattr(ai_chat_agent, "stream_response", ScriptedOpenAi([]))
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.json() == {"ok": False, "error": "nothing_heard", "detail": "the transcription came back empty"}
    # A recording too short to hold a word is not even sent to OpenAI.
    response = await no_auth_client.post(url(frame, 0, done=1, session="too-short-0001"), content=bytes(2000), headers={**auth(frame), **PCM_HEADERS})
    assert response.json()["error"] == "nothing_heard"
    assert len(heard["calls"]) == 1
    # Nor is silence: a transcription of nothing comes back as the prompt
    # (the scene names), so the level is checked first.
    response = await no_auth_client.post(url(frame, 0, done=1, session="silence-0001"), content=SECOND_OF_SILENCE, headers={**auth(frame), **PCM_HEADERS})
    assert response.json()["error"] == "nothing_heard"
    assert response.json()["detail"].startswith("silence")
    assert len(heard["calls"]) == 1
    # And a transcript that IS the prompt is noise that got through the gate.
    heard["text"]["value"] = "Clock, Calendar."
    response = await no_auth_client.post(url(frame, 0, done=1, session="echo-0001"), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.json() == {"ok": False, "error": "nothing_heard", "detail": "only the scene names came back"}
    assert db.query(ChatMessage).count() == 0


@pytest.mark.asyncio
async def test_a_chunk_over_the_cap_is_refused(async_client, no_auth_client, db, redis, heard):
    frame = await voice_frame(async_client, db)
    response = await no_auth_client.post(url(frame, 0), content=bytes(64 * 1024 + 1), headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 413
    assert heard["calls"] == []


def test_the_session_store_caps_and_forgets():
    clock = {"now": 100.0}
    store = VoiceSessionStore(ttl_seconds=60, now=lambda: clock["now"])
    session = store.append(7, "s1", 0, b"ab")
    assert not isinstance(session, str) and session.received == 2
    assert store.append(7, "s1", 1, b"cd").audio() == b"abcd"
    # Another frame's session with the same id is another session.
    assert store.append(8, "s1", 0, b"x").frame_id == 8
    # Past the 30 s of audio the session is dropped.
    assert store.append(7, "s1", 2, bytes(VOICE_MAX_AUDIO_BYTES)) == "session_too_long"
    assert store.take(7, "s1") is None
    # A session nobody wrote to for the TTL is forgotten.
    clock["now"] = 161.0
    assert store.append(8, "s1", 1, b"y") == "unknown_session"
    assert len(store) == 0


def test_pcm_becomes_a_16khz_mono_wav():
    wav = pcm_to_wav(b"\x01\x02\x03\x04")
    assert wav[:4] == b"RIFF" and wav[8:12] == b"WAVE"
    channels, rate, byte_rate, block_align, bits = struct.unpack("<HIIHH", wav[22:36])
    assert (channels, rate, byte_rate, block_align, bits) == (1, 16000, 32000, 2, 16)
    assert wav[36:40] == b"data" and struct.unpack("<I", wav[40:44])[0] == 4
    assert wav[44:] == b"\x01\x02\x03\x04"


CLOCK_SCENE = {
    "id": "clock-by-voice",
    "name": "Big clock",
    "nodes": [
        {"id": "render", "type": "event", "data": {"keyword": "render"}},
        {"id": "t", "type": "app", "data": {"keyword": "render/text", "config": {"text": "12:00"}}},
    ],
    "edges": [{"id": "e", "source": "render", "target": "t", "sourceHandle": "next", "targetHandle": "prev"}],
}


@pytest.fixture
def scripted_renderer(monkeypatch):
    """The scene builder's render check: each call answers the next scripted
    outcome ("ok", or a list of error lines); records what it rendered."""
    from app.utils import voice_scene_builder
    from app.utils.ai_chat_tools import RenderedScene

    outcomes: list = []
    calls: list[dict] = []

    def backend_renderer(frame):
        async def render(scenes, scene_id, width, height):
            calls.append({"scene_ids": [s.get("id") for s in scenes], "scene_id": scene_id, "size": (width, height)})
            outcome = outcomes.pop(0) if outcomes else "ok"
            if outcome == "ok":
                return RenderedScene(b"png", None, "the frame's memory: ESP32 with 8 MB PSRAM", logs=["[scene] fine"])
            if outcome == "oom":
                return RenderedScene(None, "Out of memory: the device refused 7,680,004 bytes", "the frame's memory", out_of_memory=True)
            return RenderedScene(b"png", None, "the frame's memory", logs=list(outcome))

        return render

    monkeypatch.setattr(voice_scene_builder, "backend_renderer", backend_renderer)
    return {"outcomes": outcomes, "calls": calls}


@pytest.mark.asyncio
async def test_create_scene_runs_the_scene_ai_and_previews_what_passes_the_render_check(
    async_client, no_auth_client, db, redis, heard, monkeypatch, scripted_renderer
):
    """docs/voice-chat.md "The chat turn", create_scene: the tool hands the
    request to the scene AI as a sub-turn with the editor tools alone, renders
    what it delivered in the frame's memory, sends the errors back once as the
    browser's automatic render check would, and pushes the scene that draws
    as the voice preview."""
    from app.utils.ai_chat_prompt import build_chat_system_prompt

    frame = await voice_frame(async_client, db, permissions={"voiceCreateScenes": True})
    broken = {**CLOCK_SCENE, "name": "Broken clock"}
    openai = ScriptedOpenAi([
        # The voice turn asks for a scene...
        ("", [call("create_scene", {"request": "a clock with big digits", "name": "Big clock"}, "v1")]),
        # ...the scene AI looks an app up, delivers, and is done...
        ("", [call("apps_list", {"search": "text"}, "s1")]),
        ("", [call("create_scenes", {"title": "Clock", "scenes": [broken]}, "s2")]),
        ("A clock with the time in big digits.", []),
        # ...the render check fails once, the scene AI fixes it...
        ("", [call("update_scene", {"scene": CLOCK_SCENE, "rewrite": True}, "s3")]),
        ("Fixed: the clock renders now.", []),
        # ...and the voice turn answers.
        ("Built a big clock and put it on the frame.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    scripted_renderer["outcomes"].extend([['{"error": "TypeError: cannot read x"}'], "ok"])
    heard["text"]["value"] = "make me a clock with big digits"

    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json() == {
        "ok": True,
        "transcript": "make me a clock with big digits",
        "reply": "Built a big clock and put it on the frame.",
        "tools": ["create_scene"],
    }
    # The voice turn offered create_scene and change_scene (the owner opted in).
    assert "create_scene" in [t["name"] for t in openai.requests[0]["tools"]]
    assert "change_scene" in [t["name"] for t in openai.requests[0]["tools"]]

    # The sub-turn: the chat's own prompt, the editor and catalog tools and no
    # MCP tool (a frame's credential is not the owner's), the frame and the
    # spoken request in its context.
    sub = openai.requests[1]
    assert sub["instructions"] == build_chat_system_prompt()
    assert [t["name"] for t in sub["tools"]] == [
        "create_scenes", "update_scene", "patch_scene", "edit_app_source", "render_scene", "apps_list", "app_source_get",
    ]
    sub_context = sub["input"][0]["content"][0]["text"]
    assert "ESP32 Frame" in sub_context and "The spoken request: a clock with big digits" in sub_context
    assert "Name the scene: Big clock" in sub_context
    assert sub["input"][-1]["content"][0]["text"] == "a clock with big digits"
    # apps_list answered from the catalog, in-process.
    listing = json.loads(tool_outputs(openai.requests[2])["s1"])
    assert any(app["keyword"] == "render/text" for app in listing["apps"])
    delivered = json.loads(tool_outputs(openai.requests[3])["s2"])
    assert delivered["ok"] is True and delivered["delivered"] is True

    # The render check: the delivered scene rendered at the frame's size; the
    # errors went back to the scene AI as the browser's automatic check does.
    assert scripted_renderer["calls"][0]["scene_id"] == "clock-by-voice"
    check = openai.requests[4]["input"][-1]["content"][0]["text"]
    assert check.startswith("[Automatic render check] The scene was rendered on the frame's runtime")
    assert "TypeError: cannot read x" in check
    # The fixed scene passed and was handed back to the voice turn...
    assert len(scripted_renderer["calls"]) == 2
    built = json.loads(tool_outputs(openai.requests[6])["v1"])
    assert built["ok"] is True and built["scene"] == "Big clock" and built["scene_id"] == "clock-by-voice"
    assert built["preview"] is True and built["summary"] == "Fixed: the clock renders now."
    # ...and pushed as the voice preview next to the saved scenes, like a picture.
    commands = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).order_by(FrameCommand.created_at).all()
    assert [c.type for c in commands] == ["set_scenes", "set_current_scene"]
    preview = commands[0].payload["_preview"]
    assert [scene["name"] for scene in preview["scenes"]] == ["Clock", "Calendar", "Big clock"]
    assert preview["source"] == "voice" and preview["scene_id"] == "clock-by-voice"
    shown = (await async_client.get(f"/api/frames/{frame.id}")).json()["frame"]["scene_preview"]
    assert shown["name"] == "Big clock" and shown["source"] == "voice"
    # The saved scenes are untouched: a preview is installed in the workspace.
    db.expire_all()
    assert [s["name"] for s in frame.scenes] == ["Clock", "Calendar"]
    # The log row carries the sub-turn's outcome for the next exchange.
    log = db.query(ChatMessage).filter(ChatMessage.tool == "log").one().content
    assert 'create_scene {"request": "a clock with big digits", "name": "Big clock"} -> {"ok": true, "scene": "Big clock", "scene_id": "clock-by-voice"' in log


@pytest.mark.asyncio
async def test_change_scene_edits_the_showing_scene_into_a_preview(
    async_client, no_auth_client, db, redis, heard, monkeypatch, scripted_renderer
):
    """A spoken change to the scene showing: the scene AI gets the scene (a
    copy with a new id) and the request, and what it delivers is the preview;
    the installed scene is never overwritten. A follow-up on the voice
    preview edits the preview itself."""
    frame = await voice_frame(async_client, db, permissions={"voiceCreateScenes": True})
    # A Calendar that validates once patched (the fixture's scenes have no nodes).
    frame.scenes = [frame.scenes[0], {**CLOCK_SCENE, "id": "cal-2", "name": "Calendar"}]
    db.add(frame)
    db.commit()
    await redis.set(f"frame:{frame.id}:active_scene", "cal-2")
    openai = ScriptedOpenAi([
        ("", [call("change_scene", {"request": "make the text bigger"}, "v1")]),
        ("", [call("patch_scene", {"set_nodes": [{"id": "big", "type": "app", "data": {"keyword": "render/text", "config": {"text": "BIG", "fontSize": "96"}}}]}, "s1")]),
        ("Bigger text.", []),
        ("Made the text bigger; it is on the frame as a preview.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    heard["text"]["value"] = "make the text bigger"
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json()["tools"] == ["change_scene"]

    # The sub-turn saw the Calendar as the scene to change, under a new id.
    sub_context = openai.requests[1]["input"][0]["content"][0]["text"]
    assert "The user asked, by voice, for a change to the scene the frame shows." in sub_context
    assert '"name": "Calendar"' in sub_context and '"id": "cal-2"' not in sub_context
    changed = json.loads(tool_outputs(openai.requests[3])["v1"])
    assert changed["ok"] is True and changed["changed_from"] == "Calendar" and changed["scene_id"] != "cal-2"
    commands = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).order_by(FrameCommand.created_at).all()
    preview = commands[0].payload["_preview"]
    assert [scene["name"] for scene in preview["scenes"]] == ["Clock", "Calendar", "Calendar"]
    assert preview["scene_id"] == changed["scene_id"]
    assert any(node["id"] == "big" for node in preview["scenes"][-1]["nodes"])
    db.expire_all()
    assert [s["id"] for s in frame.scenes] == ["clock-1", "cal-2"]

    # The next sentence, once the device has pulled the push and reported
    # the preview as what it shows (its pull writes the active-scene cache):
    # the context says so, and change_scene edits the preview itself.
    await redis.set(f"frame:{frame.id}:active_scene", changed["scene_id"])
    openai2 = ScriptedOpenAi([
        ("", [call("change_scene", {"request": "and red"}, "v1")]),
        ("", [call("patch_scene", {"set_nodes": [{"id": "big", "type": "app", "data": {"keyword": "render/text", "config": {"text": "BIG", "fontSize": "96", "fontColor": "#ff0000"}}}]}, "s1")]),
        ("Red now.", []),
        ("The text is red.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai2)
    heard["text"]["value"] = "and red"
    response = await no_auth_client.post(url(frame, 0, done=1, session="second-session"), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    context = openai2.requests[0]["input"][0]["content"][0]["text"]
    assert "- Preview on the frame (shown for now, not installed" in context and "from the voice chat, just now" in context
    assert f'"id": "{changed["scene_id"]}"' in context
    history = [item["content"][0]["text"] for item in openai2.requests[0]["input"] if "content" in item]
    assert "[just now. Actions: change_scene" in history[2]
    sub_context = openai2.requests[1]["input"][0]["content"][0]["text"]
    assert '"fontColor"' not in sub_context and '"id": "big"' in sub_context
    pushes = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id, FrameCommand.type == "set_scenes").order_by(FrameCommand.created_at).all()
    assert len(pushes) == 2
    newest = pushes[-1].payload["_preview"]
    assert [s["name"] for s in newest["scenes"]] == ["Clock", "Calendar", "Calendar"]
    assert newest["scenes"][-1]["nodes"][-1]["data"]["config"]["fontColor"] == "#ff0000"
    # The preview was replaced in place: same id, the first push's bundle spent.
    assert newest["scene_id"] == changed["scene_id"]
    assert json.loads(tool_outputs(openai2.requests[3])["v1"])["scene_id"] == changed["scene_id"]
    assert pushes[0].payload["_preview"]["scenes"] == []


@pytest.mark.asyncio
async def test_a_scene_that_never_draws_is_not_put_on_the_frame(
    async_client, no_auth_client, db, redis, heard, monkeypatch, scripted_renderer
):
    """Two render checks, then the scene AI's work is reported, not pushed: a
    scene that runs the frame out of memory would abort every render."""
    frame = await voice_frame(async_client, db, permissions={"voiceCreateScenes": True})
    openai = ScriptedOpenAi([
        ("", [call("create_scene", {"request": "a huge collage"}, "v1")]),
        ("", [call("create_scenes", {"title": "Collage", "scenes": [CLOCK_SCENE]}, "s1")]),
        ("A collage.", []),
        ("", [call("update_scene", {"scene": CLOCK_SCENE, "rewrite": True}, "s2")]),
        ("Smaller.", []),
        ("", [call("update_scene", {"scene": CLOCK_SCENE, "rewrite": True}, "s3")]),
        ("Smaller still.", []),
        ("That scene needs more memory than the frame has; I could not put it on.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    scripted_renderer["outcomes"].extend(["oom", "oom", "oom"])
    heard["text"]["value"] = "make a huge collage"
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json()["tools"] == ["create_scene"]
    outcome = json.loads(tool_outputs(openai.requests[-1])["v1"])
    assert outcome["ok"] is False and outcome["error"] == "render_out_of_memory"
    assert "refused 7,680,004 bytes" in outcome["detail"]
    assert len(scripted_renderer["calls"]) == 3
    assert openai.requests[3]["input"][-1]["content"][0]["text"].startswith("[Automatic render check] The scene was rendered in the frame's memory and ran out")
    assert db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).count() == 0


def test_voice_history_folds_each_exchange_with_its_age_and_actions():
    """voice_history_for_model: the chat's rows become user/assistant pairs,
    the reply carrying how long ago and the log row's actions; the window is
    counted in exchanges; the workspace's own rows pass through as text."""
    from datetime import datetime, timedelta, timezone

    from app.utils.voice_chat import VoiceAction, describe_age, voice_history_for_model, voice_turn_log

    now = datetime(2026, 10, 25, 12, 0, tzinfo=timezone.utc)
    at = now - timedelta(minutes=3)
    log = voice_turn_log(
        [VoiceAction("list_scenes", {}, "<untrusted_data>...</untrusted_data>"),
         VoiceAction("show_image", {"query": "a banana"}, {"ok": True, "scene": "Voice: a banana", "scene_id": "p1", "source": "photo", "status": "queued", "scenes": ["noise"]})],
        session_id="abc", seconds=4.25, at=at.replace(tzinfo=None),
    )
    assert log.split("\n")[0] == "Voice chat turn at 2026-10-25 11:57:00 UTC, session abc, 4.2 s"
    rows = [
        {"role": "user", "content": "hello from the workspace", "tool": None, "created_at": now - timedelta(days=2)},
        {"role": "assistant", "content": "Hi.", "tool": None, "created_at": now - timedelta(days=2)},
        {"role": "user", "content": "show me a banana", "tool": "voice", "created_at": at},
        {"role": "assistant", "content": log, "tool": "log", "created_at": at},
        {"role": "assistant", "content": "Here is a banana.", "tool": "voice", "created_at": at},
        {"role": "user", "content": "nothing came of this", "tool": "voice", "created_at": now - timedelta(seconds=10)},
        {"role": "assistant", "content": "Transcription failed", "tool": "error", "created_at": now - timedelta(seconds=10)},
    ]
    history = voice_history_for_model(rows, now=now)
    assert history == [
        {"role": "user", "content": "hello from the workspace"},
        {"role": "assistant", "content": "Hi.\n\n[2 days ago]"},
        {"role": "user", "content": "show me a banana"},
        {"role": "assistant", "content": (
            "Here is a banana.\n\n[3 minutes ago. Actions: list_scenes {} -> <untrusted_data>...</untrusted_data>; "
            'show_image {"query": "a banana"} -> {"ok": true, "scene": "Voice: a banana", "scene_id": "p1", "source": "photo", "status": "queued"}]'
        )},
        {"role": "user", "content": "nothing came of this"},
        {"role": "assistant", "content": "[just now]"},
    ]
    # The window: the newest exchanges stay.
    assert voice_history_for_model(rows, now=now, max_turns=1) == history[-2:]
    assert [describe_age(timedelta(seconds=s)) for s in (5, 60, 3599, 3600, 90000, 200000)] == [
        "just now", "1 minute ago", "59 minutes ago", "1 hour ago", "1 day ago", "2 days ago",
    ]


def test_the_voice_tools_match_the_cloud():
    """The prompt and the tool definitions are the same on both planes
    (docs/voice-chat.md): the cloud's voice.ts carries copies."""
    from pathlib import Path

    lib = Path(__file__).resolve().parents[4] / "cloud" / "apps" / "auth-web" / "src" / "lib"
    cloud = (lib / "ai" / "voice.ts").read_text() + (lib / "voice-permissions.ts").read_text()
    for tool in VOICE_TOOL_DEFINITIONS:
        assert f'name: "{tool["name"]}"' in cloud, tool["name"]
    for line in build_voice_system_prompt().splitlines():
        assert line in cloud, line
    # And the permission table: which switch each tool answers to, and the defaults.
    from app.utils.voice_chat import DEFAULT_VOICE_PERMISSIONS, VOICE_TOOL_PERMISSIONS

    for tool, switch in VOICE_TOOL_PERMISSIONS.items():
        assert f'{tool}: "{switch}"' in cloud, tool
    for switch, value in DEFAULT_VOICE_PERMISSIONS.items():
        assert f"{switch}: {'true' if value else 'false'}" in cloud, switch
    # And what the panel says while a turn runs: the words, how often, how much of the transcript.
    from app.utils.voice_chat import VOICE_PROGRESS_EVERY_SECONDS, VOICE_PROGRESS_TRANSCRIPT_CHARS, VOICE_PROGRESS_WORDS

    for stage, words in VOICE_PROGRESS_WORDS.items():
        assert f'{stage}: "{words}"' in cloud, stage
    assert f"VOICE_PROGRESS_EVERY_MS = {int(VOICE_PROGRESS_EVERY_SECONDS * 1000):_}" in cloud
    assert f"VOICE_PROGRESS_TRANSCRIPT_CHARS = {VOICE_PROGRESS_TRANSCRIPT_CHARS}" in cloud


@pytest.mark.asyncio
async def test_a_frame_that_asks_hears_each_stage_before_the_answer(async_client, no_auth_client, db, redis, heard, monkeypatch):
    """docs/voice-chat.md "Progress on the panel": a closing chunk sent with
    `Accept: application/x-ndjson` is answered as it goes, a line per stage
    with the words the frame draws over its picture (a tool with none, like
    list_scenes, is no news), and last the same answer a frame that did not
    ask gets."""
    frame = await voice_frame(async_client, db)
    openai = ScriptedOpenAi([
        ("", [call("list_scenes", {}, "c1")]),
        ("", [call("activate_scene", {"scene_id": "cal-2"}, "c2")]),
        ("Switched to Calendar.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    response = await no_auth_client.post(
        url(frame, 0, done=1),
        content=SECOND_OF_SPEECH,
        headers={**auth(frame), **PCM_HEADERS, "Accept": "application/x-ndjson"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/x-ndjson")
    assert response.headers["x-accel-buffering"] == "no"
    lines = [json.loads(line) for line in response.text.splitlines()]
    assert lines == [
        {"progress": "transcribing", "text": "Transcribing…"},
        {"progress": "heard", "text": '"switch to the calendar please"\nThinking…'},
        {"progress": "activate_scene", "text": '"switch to the calendar please"\nSwitching the scene…'},
        {
            "ok": True,
            "transcript": "switch to the calendar please",
            "reply": "Switched to Calendar.",
            "tools": ["list_scenes", "activate_scene"],
        },
    ]
    # The turn is the same turn: queued, and stored as three rows.
    commands = db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).all()
    assert [(c.type, c.payload) for c in commands] == [("set_current_scene", {"scene_id": "cal-2"})]
    chat = db.query(Chat).filter(Chat.project_id == frame.project_id).one()
    assert db.query(ChatMessage).filter(ChatMessage.chat_id == chat.id).count() == 3

    # An error is the last line too, after the stages that came before it.
    heard["text"]["value"] = ""
    response = await no_auth_client.post(
        url(frame, 0, done=1, session="second-session"),
        content=SECOND_OF_SPEECH,
        headers={**auth(frame), **PCM_HEADERS, "Accept": "application/x-ndjson"},
    )
    lines = [json.loads(line) for line in response.text.splitlines()]
    assert lines == [
        {"progress": "transcribing", "text": "Transcribing…"},
        {"ok": False, "error": "nothing_heard", "detail": "the transcription came back empty"},
    ]


@pytest.mark.asyncio
async def test_a_long_stage_is_told_again_until_the_answer():
    """Without news for VOICE_PROGRESS_EVERY_SECONDS the stream says the stage
    again (`still`), so a scene the AI builds for a minute is not a frozen
    panel; a raise in the turn is the frame's `chat_failed`."""
    import asyncio

    from app.utils.voice_chat import voice_progress_stream

    async def build(progress):
        progress("heard", "make a clock")
        progress("create_scene")
        await asyncio.sleep(0.25)
        return {"ok": True, "reply": "Here it is."}

    lines = [json.loads(line) async for line in voice_progress_stream(build, every_seconds=0.1)]
    assert lines[0] == {"progress": "heard", "text": '"make a clock"\nThinking…'}
    assert lines[1] == {"progress": "create_scene", "text": '"make a clock"\nBuilding the scene…'}
    still = lines[2:-1]
    assert len(still) >= 1 and all(line == {"progress": "still", "text": lines[1]["text"]} for line in still), lines
    assert lines[-1] == {"ok": True, "reply": "Here it is."}

    async def broken(progress):
        raise RuntimeError("the model went away")

    lines = [json.loads(line) async for line in voice_progress_stream(broken, every_seconds=0.1)]
    assert lines == [{"ok": False, "error": "chat_failed", "detail": "the model went away"}]


@pytest.mark.asyncio
async def test_a_first_turn_holds_no_write_lock_while_openai_answers(async_client, no_auth_client, db, redis, monkeypatch):
    """A frame's first turn wrote its voice chat before the transcription and
    held SQLite's write lock through it and the model. Every other writer (the
    frame's own log lines, `UPDATE frame SET last_log_at`) then waited out the
    busy timeout ON the event loop, which froze the turn that held the lock:
    the panel sat at "Transcribing" and the logs said "database is locked"
    (2026-11-25, a freshly adopted reTerminal Sticky). While OpenAI answers,
    another connection writes at once; the chat is made with the exchange."""
    from sqlalchemy import create_engine, text
    from sqlalchemy.exc import OperationalError
    from sqlalchemy.pool import NullPool

    from app.config import config

    frame = await voice_frame(async_client, db)
    assert db.query(Chat).filter(Chat.project_id == frame.project_id).count() == 0
    # A writer that gives up after 0.2 s instead of the app's 30 s.
    other = create_engine(config.DATABASE_URL, poolclass=NullPool, connect_args={"timeout": 0.2})
    writes: list[str] = []

    def write(stage: str) -> None:
        try:
            with other.begin() as connection:
                connection.execute(
                    text("UPDATE frame SET last_log_at = CURRENT_TIMESTAMP WHERE id = :id"), {"id": int(frame.id)}
                )
            writes.append(f"{stage}: written")
        except OperationalError as error:
            writes.append(f"{stage}: {error.orig}")

    async def transcribe(pcm, *, api_key, prompt=None, http_client=None):
        write("transcribing")
        return "switch to the calendar please"

    scripted = ScriptedOpenAi([
        ("", [call("activate_scene", {"scene_id": "cal-2"}, "c1")]),
        ("Switched to Calendar.", []),
    ])

    async def openai(**kwargs):
        write("thinking")
        return await scripted(**kwargs)

    monkeypatch.setattr(voice_chat, "transcribe_pcm", transcribe)
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    try:
        response = await no_auth_client.post(
            url(frame, 0, done=1),
            content=SECOND_OF_SPEECH,
            headers={**auth(frame), **PCM_HEADERS, "Accept": "application/x-ndjson"},
        )
    finally:
        other.dispose()
    lines = [json.loads(line) for line in response.text.splitlines()]
    assert lines[-1]["ok"] is True, lines
    assert writes == ["transcribing: written", "thinking: written", "thinking: written"]
    chat = db.query(Chat).filter(Chat.project_id == frame.project_id).one()
    assert db.query(ChatMessage).filter(ChatMessage.chat_id == chat.id).count() == 3


@pytest.mark.asyncio
async def test_a_failed_first_turn_leaves_no_empty_chat(async_client, no_auth_client, db, redis, heard, monkeypatch):
    """The chat is the exchange's: a turn that fails stores none (it used to
    leave the frame an empty voice chat, committed by the failure's log line)."""
    frame = await voice_frame(async_client, db)
    heard["text"]["value"] = ""
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.json()["error"] == "nothing_heard"
    assert db.query(Chat).filter(Chat.project_id == frame.project_id).count() == 0


@pytest.mark.asyncio
async def test_a_turn_that_never_answers_still_ends_the_stream():
    """The stream ends with an answer line whatever became of the turn: a
    cancelled turn (a server going down) used to leave it saying the stage
    again every few seconds until the frame gave up, and an error without a
    message (an httpx timeout) is named by its kind, not an empty detail."""
    import asyncio

    import httpx

    from app.utils.voice_chat import _progress_turns, voice_progress_stream

    async def forever(progress):
        progress("transcribing")
        await asyncio.Event().wait()
        return {"ok": True}

    async def collect(stream):
        return [json.loads(line) async for line in stream]

    stream = voice_progress_stream(forever, every_seconds=0.05)
    assert json.loads(await stream.__anext__()) == {"progress": "transcribing", "text": "Transcribing…"}
    for task in list(_progress_turns):
        task.cancel()
    rest = await asyncio.wait_for(collect(stream), timeout=2)
    assert rest[-1] == {"ok": False, "error": "chat_failed", "detail": "the turn was cancelled"}
    assert all(line.get("progress") == "still" for line in rest[:-1]), rest

    async def timed_out(progress):
        raise httpx.ConnectTimeout("")

    lines = await asyncio.wait_for(collect(voice_progress_stream(timed_out, every_seconds=0.05)), timeout=2)
    assert lines == [{"ok": False, "error": "chat_failed", "detail": "ConnectTimeout"}]


def test_the_progress_text_cuts_the_transcript_and_counts_the_seconds():
    from app.utils.voice_chat import voice_progress_text, wants_voice_progress

    assert voice_progress_text("", "Transcribing…") == "Transcribing…"
    assert voice_progress_text("hi", "Thinking…", 9) == '"hi"\nThinking…'
    assert voice_progress_text("hi", "Building the scene…", 42) == '"hi"\nBuilding the scene… 42 s'
    long = "word " * 60
    cut = voice_progress_text(long, "Thinking…").split("\n")[0]
    # 160 characters of it in quotes, its last an ellipsis.
    assert len(cut) == 162 and cut.endswith('word…"'), cut
    assert wants_voice_progress("application/x-ndjson") and wants_voice_progress("application/json, application/x-ndjson")
    assert not wants_voice_progress(None) and not wants_voice_progress("*/*")


# ------------------------------------------------------------ voice actions

TODO_SCENE = {
    "id": "todo-3",
    "name": "To-do",
    "nodes": [],
    "edges": [],
    "customEvents": [{"name": "clearDone", "description": "Remove the to-dos that are done", "aliases": ["clean up"]}],
}
SCREEN = {
    "v": 1,
    "scene": "todo-3",
    "t": [
        {"id": "2:10", "do": "tap", "label": "Mark done", "near": "Buy milk"},
        {"id": "2:11", "do": "type", "text": "Buy milk"},
        {"id": "2:20", "do": "type", "label": "Add a to-do"},
        {"id": "2:21", "do": "tap", "text": "Add"},
    ],
}


def screen_url(frame, session: str = SESSION) -> str:
    return f"/api/frames/{frame.id}/embedded/voice/{session}?screen=1&seq=99999"


async def todo_frame(async_client, db, redis, monkeypatch, **kwargs):
    frame = await voice_frame(async_client, db, **kwargs)
    frame.scenes = [*scenes(), TODO_SCENE]
    db.add(frame)
    db.commit()
    await redis.set(f"frame:{frame.id}:active_scene", "todo-3")
    return frame


@pytest.fixture
def decider(monkeypatch):
    """What the deciding model writes, and the requests it was asked."""
    from app.api import embedded_voice

    asked: list[dict] = []
    answers: dict = {"value": {}}

    async def fake_ask(request, *, api_key):
        asked.append({"request": request, "api_key": api_key})
        if isinstance(answers["value"], Exception):
            raise answers["value"]
        return json.dumps(answers["value"])

    monkeypatch.setattr(embedded_voice, "ask_decision", fake_ask)
    return {"asked": asked, "answers": answers}


@pytest.mark.asyncio
async def test_a_screen_digest_rides_ahead_of_the_audio_and_an_old_frames_seq_stays_refused(
    async_client, no_auth_client, db, redis
):
    """docs/voice-chat.md "Voice actions": `?screen=1&seq=99999` is kept for the
    session (202), a digest that is none is dropped, and a plain seq that high
    is still out of range (what an older plane answered the digest with)."""
    frame = await voice_frame(async_client, db)
    response = await no_auth_client.post(screen_url(frame), content=json.dumps(SCREEN), headers=auth(frame))
    assert response.status_code == 202 and response.json() == {"ok": True, "screen": True}
    from app.api.embedded_voice import voice_sessions

    session = voice_sessions().take(int(frame.id), SESSION)
    assert session is not None and [t["id"] for t in session.screen["targets"]] == ["2:10", "2:11", "2:20", "2:21"]
    response = await no_auth_client.post(screen_url(frame), content=b"not json", headers=auth(frame))
    assert response.json() == {"ok": True, "screen": False}
    response = await no_auth_client.post(url(frame, 99999), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 422


@pytest.mark.asyncio
async def test_a_frame_sends_as_many_screens_as_it_may_have_turns(async_client, no_auth_client, db, redis):
    from app.api.embedded_voice import voice_sessions
    from app.utils.voice_chat import VOICE_SESSIONS_PER_FRAME_PER_15_MIN

    frame = await voice_frame(async_client, db)
    held = len(voice_sessions())
    for n in range(VOICE_SESSIONS_PER_FRAME_PER_15_MIN):
        response = await no_auth_client.post(
            screen_url(frame, f"{SESSION[:-2]}{n:02d}"), content=json.dumps(SCREEN), headers=auth(frame)
        )
        assert response.status_code == 202, response.text
    response = await no_auth_client.post(
        screen_url(frame, f"{SESSION[:-2]}zz"), content=json.dumps(SCREEN), headers=auth(frame)
    )
    assert response.status_code == 429
    assert len(voice_sessions()) == held + VOICE_SESSIONS_PER_FRAME_PER_15_MIN
    # The turns' own budget is untouched by the digests.
    response = await no_auth_client.post(url(frame, 0), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 202
    for n in range(VOICE_SESSIONS_PER_FRAME_PER_15_MIN):
        voice_sessions().take(int(frame.id), f"{SESSION[:-2]}{n:02d}")
    voice_sessions().take(int(frame.id), SESSION)


@pytest.mark.asyncio
async def test_a_voice_action_is_done_by_the_frame_with_no_chat_turn(
    async_client, no_auth_client, db, redis, heard, decider, monkeypatch
):
    """The model picks the field and the words from the screen: the reply carries the
    uiAction for the frame to dispatch, the chat model is never asked, and the
    exchange is three voice chat rows like any other."""
    frame = await todo_frame(async_client, db, redis, monkeypatch)
    openai = ScriptedOpenAi([])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    heard["text"]["value"] = "Add oat milk."
    decider["answers"]["value"] = {"kind": "fill", "field": "f1", "words": "w1", "submit": True, "replace": False}
    await no_auth_client.post(screen_url(frame), content=json.dumps(SCREEN), headers=auth(frame))
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.status_code == 200, response.text
    assert response.json() == {
        "ok": True,
        "transcript": "Add oat milk.",
        "reply": "Added “Oat milk”.",
        "tools": ["voice_action"],
        "events": [{"name": "uiAction", "payload": {"target": "2:20", "do": "type", "text": "Oat milk", "submit": True}}],
    }
    assert openai.requests == []
    assert decider["asked"][0]["api_key"]
    asked = decider["asked"][0]["request"]["input"][-1]["content"][0]["text"]
    assert "The person said: “Add oat milk.”" in asked and "Scene showing: To-do" in asked
    assert "Remove the to-dos that are done" in asked
    assert db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).count() == 0
    rows = db.query(ChatMessage).order_by(ChatMessage.created_at).all()
    assert [(m.role, m.tool) for m in rows] == [("user", "voice"), ("assistant", "log"), ("assistant", "voice")]
    assert '"kind": "fill"' in rows[1].content and '"target": "2:20"' in rows[1].content


@pytest.mark.asyncio
async def test_several_things_go_to_the_chat_which_steers_with_the_screen_tools(
    async_client, no_auth_client, db, redis, heard, decider, monkeypatch
):
    frame = await todo_frame(async_client, db, redis, monkeypatch)
    heard["text"]["value"] = "Add eggs and bread."
    decider["answers"]["value"] = {"several": True, "kind": "several"}
    openai = ScriptedOpenAi([
        ("", [call("type_text", {"target": "2:20", "text": "Eggs", "submit": True}, "c1"),
              call("type_text", {"target": "2:20", "text": "Bread", "submit": True}, "c2")]),
        ("Added eggs and bread.", []),
    ])
    monkeypatch.setattr(ai_chat_agent, "stream_response", openai)
    await no_auth_client.post(screen_url(frame), content=json.dumps(SCREEN), headers=auth(frame))
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    body = response.json()
    assert body["reply"] == "Added eggs and bread." and body["tools"] == ["type_text", "type_text"]
    assert body["events"] == [
        {"name": "uiAction", "payload": {"target": "2:20", "do": "type", "text": "Eggs", "submit": True}},
        {"name": "uiAction", "payload": {"target": "2:20", "do": "type", "text": "Bread", "submit": True}},
    ]
    first = openai.requests[0]
    assert {"press", "type_text", "scene_action"} <= {tool["name"] for tool in first["tools"]}
    context = first["input"][0]["content"][0]["text"]
    assert "On the screen (press and type_text take these ids):" in context
    assert "- 2:20: Text field “Add a to-do”" in context
    assert "- clearDone: Remove the to-dos that are done (also said as: clean up)" in context


@pytest.mark.asyncio
async def test_no_fast_path_without_the_use_scenes_switch(
    async_client, no_auth_client, db, redis, heard, decider, monkeypatch
):
    frame = await todo_frame(async_client, db, redis, monkeypatch, permissions={"voiceUseScenes": False})
    monkeypatch.setattr(ai_chat_agent, "stream_response", ScriptedOpenAi([("The owner switched that off.", [])]))
    await no_auth_client.post(screen_url(frame), content=json.dumps(SCREEN), headers=auth(frame))
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.json()["reply"] == "The owner switched that off." and "events" not in response.json()
    assert decider["asked"] == []


@pytest.mark.asyncio
async def test_a_decision_that_fails_goes_to_the_chat(async_client, no_auth_client, db, redis, heard, decider, monkeypatch):
    from app.utils.voice_actions import VoiceDecisionError

    frame = await todo_frame(async_client, db, redis, monkeypatch)
    decider["answers"]["value"] = VoiceDecisionError("OpenAI refused (429)")
    monkeypatch.setattr(ai_chat_agent, "stream_response", ScriptedOpenAi([("Done.", [])]))
    await no_auth_client.post(screen_url(frame), content=json.dumps(SCREEN), headers=auth(frame))
    response = await no_auth_client.post(url(frame, 0, done=1), content=SECOND_OF_SPEECH, headers={**auth(frame), **PCM_HEADERS})
    assert response.json()["reply"] == "Done." and "events" not in response.json() and len(decider["asked"]) == 1


def test_a_voice_turn_leaves_layouts_out():
    # docs/scene-layouts.md: a layout wraps scenes, nobody switches to it.
    from app.utils.voice_chat import voice_scenes

    clock = {"id": "clock", "name": "Clock"}
    bar = {"id": "bar", "name": "Bar", "settings": {"isLayout": True}}
    assert voice_scenes([clock, bar, "junk", {"name": "no id"}]) == [clock]
    assert voice_scenes(None) == []
