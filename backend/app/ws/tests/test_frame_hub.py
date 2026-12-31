"""A frame on the cloud's protocol against this backend: enrollment, the
management WebSocket, its queue, its files and a deploy, with a fake device
that speaks the wire as frameos/src/frameos/cloud/hub_client.nim does."""
import asyncio
import base64
import json
import threading
import time

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.database import SessionLocal
from app.fastapi import app
from app.models.frame import Frame, delete_frame
from app.models.frame_command import FrameCommand
from app.models.frame_link import FrameClaimToken, FrameLink
from app.models.log import Log
from app.models.metrics import Metrics
from app.models.settings import Settings
from app.models.user import User
from app.redis import close_redis_connection, create_redis_connection
from app.tenancy import ensure_default_project_for_user
from app.utils.frame_commands import enqueue_frame_command, utcnow

SCENE = {"id": "scene-1", "name": "One", "nodes": [], "edges": [], "fields": []}
HARDWARE = {
    "platform": "rpios", "device": "web_only", "width": 800, "height": 480, "rotate": 90, "renderScale": 0,
    "gpioButtons": [{"pin": 5, "label": "A"}], "eventMap": [],
}


class Device:
    """Its own thread reads the socket and answers what `answers` says."""

    def __init__(self, client, token, key, answers=None, **hello):
        self.client, self.key, self.token = client, key, token
        self.hello = {
            "frameos_version": "2026.12.8", "hardware": HARDWARE, "states": {}, "active_scene": "",
            "scenes_checksum": "", "scene_count": 0, **hello,
        }
        self.received: list[dict] = []
        # Set before the thread starts: a queued command comes right after `ready`.
        self.answers = answers or {}
        self.close_code = None

    def __enter__(self):
        self.session = self.client.websocket_connect(
            "/api/frames/ws", headers={"Authorization": f"Bearer {self.token}"}
        )
        # Known done when the hub's own end of the socket is, so that a test
        # reads what it left behind and never what it was about to.
        hub, self.hub_done = self.session.app, threading.Event()

        async def run(*args):
            try:
                await hub(*args)
            finally:
                self.hub_done.set()

        self.session.app = run
        self.ws = self.session.__enter__()
        try:
            return self._handshake()
        except BaseException:
            self.session.__exit__(None, None, None)
            raise

    def _handshake(self):
        challenge = self.ws.receive_json()
        assert challenge["type"] == "challenge"
        nonce = base64.b64decode(challenge["nonce"])
        assert len(nonce) == 32
        self.say("hello", **self.hello)
        self.say("auth", signature=base64.b64encode(self.key.sign(nonce)).decode())
        self.ready = self.ws.receive_json()
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        if self.close_code is None:
            self.ws.close()
        ended = self.hub_done.wait(5)
        # Leaving the session is what ends the thread's read.
        self.session.__exit__(None, None, None)
        self.thread.join(5)
        assert ended, "the hub kept a closed socket"

    def say(self, kind, **fields):
        self.ws.send_json({"type": kind, **fields})

    def ack(self, message, **fields):
        self.say("ack", **{"id": message["id"], "ok": True, **fields})

    def _loop(self):
        while True:
            try:
                message = self.ws.receive_json()
            except WebSocketDisconnect as gone:
                self.close_code = gone.code
                return
            except Exception:  # noqa: BLE001 - the test closed the socket
                self.close_code = self.close_code or 1000
                return
            self.received.append(message)
            answer = self.answers.get(message["type"])
            if answer is not False:
                (answer or self._default)(message)

    def _default(self, message):
        self.ack(message)
        if message["type"] == "set_scenes":
            self.say("scene_ack", id=message["id"], checksum=message["checksum"], active_scene="scene-1")

    def stream(self, message, data, chunk=5, **fields):
        self.ack(message)
        parts = [data[i:i + chunk] for i in range(0, len(data), chunk)] or [b""]
        for seq, part in enumerate(parts):
            self.say(
                "asset_chunk", id=message["id"], seq=seq, data=base64.b64encode(part).decode(),
                done=seq == len(parts) - 1, **fields,
            )

    def types(self):
        return [message["type"] for message in self.received]

    def of(self, kind):
        return [message for message in self.received if message["type"] == kind]


def until(check, seconds=5.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if value := check():
            return value
        time.sleep(0.02)
    raise AssertionError("it did not happen in time")


def in_redis(work):
    async def run():
        redis = create_redis_connection()
        try:
            return await work(redis)
        finally:
            await close_redis_connection(redis)

    return asyncio.run(run())


class Bench:
    def __init__(self, client):
        self.client = client
        in_redis(lambda redis: redis.flushdb())
        with SessionLocal() as db:
            user = User(email="owner@example.com")
            user.set_password("testpassword")
            db.add(user)
            db.commit()
            self.project_id = ensure_default_project_for_user(db, user).id
        login = client.post("/api/login", data={"username": "owner@example.com", "password": "testpassword"})
        self.auth = {"Authorization": f"Bearer {login.json()['access_token']}"}
        self.key = Ed25519PrivateKey.generate()

    @property
    def public_key(self):
        raw = self.key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        return base64.b64encode(raw).decode()

    def api(self, method, path, **kwargs):
        return self.client.request(method, f"/api/projects/{self.project_id}{path}", headers=self.auth, **kwargs)

    def claim(self, **body):
        answer = self.api("POST", "/frames/claim_tokens", json=body)
        assert answer.status_code == 200, answer.text
        return answer.json()["claim_token"]

    def enroll(self, token, **fields):
        body = {
            "claim_token": token, "public_key": self.public_key, "hardware": HARDWARE,
            "frameos_version": "2026.12.8", "name": "Kitchen", **fields,
        }
        return self.client.post("/api/frames/enroll", json=body)

    def linked(self, **fields):
        answer = self.enroll(self.claim(), **fields).json()
        self.frame_id, self.token = int(answer["frame_id"]), answer["access_token"]
        return self

    def device(self, answers=None, **hello):
        return Device(self.client, self.token, self.key, answers, **hello)

    def edit(self, **columns):
        with SessionLocal() as db:
            frame = db.get(Frame, self.frame_id)
            for key, value in columns.items():
                setattr(frame, key, value)
            db.commit()

    def queue(self, verb, payload=None):
        with SessionLocal() as db:
            return enqueue_frame_command(db, db.get(Frame, self.frame_id), verb, payload).id

    def row(self, command_id):
        with SessionLocal() as db:
            command = db.get(FrameCommand, command_id)
            return command.status, command.error

    def frame(self):
        with SessionLocal() as db:
            return db.get(Frame, self.frame_id).to_dict()

    def link(self):
        with SessionLocal() as db:
            link = db.get(FrameLink, self.frame_id)
            db.expunge(link)
            return link

    def logs(self):
        with SessionLocal() as db:
            return [line for (line,) in db.query(Log.line).filter_by(frame_id=self.frame_id)]

    def deploy(self, **kwargs):
        from app.tasks.fast_deploy_frame import fast_deploy_frame_task

        async def run(redis):
            with SessionLocal() as db:
                await fast_deploy_frame_task({"db": db, "redis": redis, "job_id": None}, self.frame_id, **kwargs)

        in_redis(run)


@pytest.fixture
def bench():
    with TestClient(app) as client:
        yield Bench(client)


# --------------------------------------------------------------- enrollment


def test_a_claim_token_makes_one_frame(bench):
    token = bench.claim(name="Hallway")
    answer = bench.enroll(token, local_origin="http://192.168.1.20:8787").json()
    assert answer["scope"] == "frame:managed settings:services telemetry:logs telemetry:metrics"
    assert answer["ws_path"] == "/api/frames/ws" and isinstance(answer["frame_id"], str)
    bench.frame_id = int(answer["frame_id"])
    frame = bench.frame()
    assert (frame["name"], frame["linked"], frame["rotate"], frame["frame_host"]) == ("Hallway", True, 90, "192.168.1.20")

    # The answer was lost: the same key gets another bearer for the same frame.
    again = bench.enroll(token).json()
    assert again["frame_id"] == answer["frame_id"] and again["access_token"] != answer["access_token"]
    # Another key does not, and neither does the same one once it connected.
    first, bench.key = bench.key, Ed25519PrivateKey.generate()
    assert bench.enroll(token).json() == {"error": "invalid_claim_token"}
    bench.key, bench.token = first, again["access_token"]
    with bench.device():
        pass
    assert bench.enroll(token).status_code == 400
    with SessionLocal() as db:
        assert db.query(Frame).count() == 1


@pytest.mark.parametrize("fields, code", [
    ({"claim_token": "FRCT_nope"}, "invalid_claim_token"),
    ({"claim_token": 7}, "invalid_claim_token"),
    ({"public_key": "AAAA"}, "invalid_public_key"),
    ({"hardware": {"platform": "esp32-s3"}}, "unsupported_platform"),
    ({"hardware": {"platform": "rpios", "x": "y" * 9000}}, "invalid_hardware"),
])
def test_enrollment_refusals(bench, fields, code):
    token = bench.claim()
    answer = bench.enroll(token, **fields)
    assert (answer.status_code, answer.json()) == (400, {"error": code})
    # A refused enrollment does not spend the token.
    assert bench.enroll(token).status_code == 200


def test_expired_and_deleted_claim_tokens(bench):
    token = bench.claim()
    with SessionLocal() as db:
        db.query(FrameClaimToken).update({"expires_at": utcnow().replace(year=2020)})
        db.commit()
    assert bench.enroll(token).json() == {"error": "invalid_claim_token"}
    token = bench.claim()
    [listed] = bench.api("GET", "/frames/claim_tokens").json()["claim_tokens"]
    assert "claim_token" not in listed
    assert bench.api("DELETE", f"/frames/claim_tokens/{listed['id']}").status_code == 200
    assert bench.enroll(token).status_code == 400
    bench.client.cookies.clear()  # the login's session
    assert bench.client.post(f"/api/projects/{bench.project_id}/frames/claim_tokens", json={}).status_code == 401


def test_service_settings(bench):
    bench.linked()
    app_scene = {
        **SCENE, "apps": {"a": {"sources": {"config.json": json.dumps({"name": "A", "settings": ["openAI"]})}}},
        "nodes": [{"id": "n", "type": "app", "data": {"keyword": "a", "sources": {
            "config.json": json.dumps({"name": "A", "settings": ["openAI"]})}}}],
    }
    bench.edit(scenes=[app_scene])
    with SessionLocal() as db:
        db.add(Settings(project_id=bench.project_id, key="openAI", value={"apiKey": "sk-secret"}))
        db.commit()
    url, bearer = f"/api/frames/{bench.frame_id}/service-settings", {"Authorization": f"Bearer {bench.token}"}
    answer = bench.client.get(url, headers=bearer)
    assert answer.json() == {"settings": {"openAI": {"apiKey": "sk-secret"}}, "groups": ["openAI"]}
    assert answer.headers["cache-control"] == "no-store"
    same = bench.client.get(url, headers={**bearer, "If-None-Match": answer.headers["etag"]})
    assert same.status_code == 304 and not same.content
    assert bench.client.get(url).json() == {"error": "invalid_link_token"}
    assert bench.client.get("/api/frames/999/service-settings", headers=bearer).json() == {"error": "frame_mismatch"}
    assert not any("sk-secret" in line for line in bench.logs())


# ------------------------------------------------------------- the session


def test_a_bad_bearer_never_upgrades(bench):
    with pytest.raises(Exception) as refused:
        with bench.client.websocket_connect("/api/frames/ws", headers={"Authorization": "Bearer nope"}):
            pass
    assert getattr(refused.value, "status_code", 401) == 401


def test_a_wrong_key_is_closed(bench):
    bench.linked()
    device = bench.device()
    device.key = Ed25519PrivateKey.generate()
    with pytest.raises(WebSocketDisconnect) as closed:
        device.__enter__()
    assert closed.value.code == 4401


def test_what_waited_is_written_and_acked(bench):
    bench.linked()
    press = bench.queue("scene_event", {"name": "button", "payload": {"label": "A"}})
    render = bench.queue("render")
    with bench.device() as device:
        assert device.ready["pending_commands"] == 2
        assert "frame:managed" in device.ready["scopes"]
        until(lambda: bench.row(render)[0] == "acked" and bench.row(press)[0] == "acked")
        assert device.types() == ["scene_event", "render"]
        assert device.received[0]["payload"] == {"label": "A"} and device.received[0]["id"] == press
        # A verb queued by another process reaches the open session.
        answer = bench.api("POST", f"/frames/{bench.frame_id}/event/setCurrentScene", json={"sceneId": "scene-1"})
        assert answer.json()["status"] == "applied"
        assert device.received[-1]["scene_id"] == "scene-1"
        device.answers["set_display_power"] = lambda m: device.say("ack", id=m["id"], ok=False, error="no_display")
        refused = bench.api("POST", f"/frames/{bench.frame_id}/event/turnOff", json={})
        assert refused.status_code == 502 and "no_display" in refused.json()["detail"]
        assert device.received[-1]["on"] is False


def test_what_a_dead_socket_took_goes_again_but_a_press_does_not(bench):
    bench.linked()
    press = bench.queue("scene_event", {"name": "button", "payload": {}})
    render = bench.queue("render")
    with bench.device(answers={"render": False, "scene_event": False}) as device:
        until(lambda: len(device.received) == 2)
    with bench.device() as device:
        until(lambda: bench.row(render)[0] == "acked")
        assert device.types() == ["render"]
    assert bench.row(press) == ("expired", "delivered_once")


def test_a_newer_session_closes_the_older(bench):
    bench.linked()
    with bench.device() as older:
        with bench.device() as newer:
            until(lambda: older.close_code)
            assert older.close_code == 4409
            answer = bench.api("POST", f"/frames/{bench.frame_id}/event/render", json={})
            assert answer.json()["status"] == "applied" and newer.types() == ["render"]


def test_a_deleted_frame_is_closed_and_leaves_nothing(bench):
    bench.linked()
    bench.queue("set_schedule", {"schedule": {"events": []}})
    with bench.device() as device:
        until(lambda: device.received)

        async def remove(redis):
            with SessionLocal() as db:
                await delete_frame(db, redis, bench.frame_id, bench.project_id)

        in_redis(remove)
        until(lambda: device.close_code)
        assert device.close_code == 4401
    with SessionLocal() as db:
        assert db.query(FrameLink).count() == 0 and db.query(FrameCommand).count() == 0


def test_a_delete_awaits_nothing_with_the_database_locked(bench):
    bench.linked()
    seen = []

    async def remove(redis):
        class Watched:
            def __getattr__(self, name):
                # What another session sees at the first await: the row gone.
                with SessionLocal() as other:
                    seen.append(other.get(Frame, bench.frame_id))
                return getattr(redis, name)

        with SessionLocal() as db:
            await delete_frame(db, Watched(), bench.frame_id, bench.project_id)

    in_redis(remove)
    assert seen and seen[0] is None


def test_logs_metrics_and_state(bench):
    bench.linked()
    with bench.device() as device:
        now = time.time()
        device.say("log_batch", logs=[
            {"timestamp": now - 5, "payload": {"event": "render:done", "sceneId": "scene-1"}},
            {"timestamp": now, "payload": None},
            {"timestamp": int(now * 1000), "payload": "plain"},
        ])
        device.say("metrics", metrics={"load": 1})
        device.say("state", active_scene="scene-1", states={"scene-1": {"color": "red"}})
        until(lambda: (bench.link().last_state or {}).get("sceneId"))
        assert bench.link().last_state == {"sceneId": "scene-1", "states": {"scene-1": {"color": "red"}}}
        assert any('"render:done"' in line for line in bench.logs())
        assert any('"plain"' in line for line in bench.logs())
        with SessionLocal() as db:
            assert [m.metrics for m in db.query(Metrics)] == [{"load": 1}]


def test_a_scale_set_at_the_frame_is_taken_over(bench):
    bench.linked()
    with bench.device(hardware={**HARDWARE, "rotate": 180, "renderScale": 2}):
        pass
    assert (bench.frame()["rotate"], bench.frame()["render_scale"]) == (180, 2)
    # But not over a change of ours that is still on its way.
    bench.edit(rotate=270)
    bench.queue("set_settings", {"settings": {"rotate": 270}})
    with bench.device(hardware={**HARDWARE, "rotate": 180, "renderScale": 2}) as device:
        until(lambda: device.received and bench.link().acked_settings.get("rotate") == 270)
    assert bench.frame()["rotate"] == 270


def test_the_scenes_a_frame_came_with_are_kept(bench):
    bench.linked()
    device = bench.device(scene_count=1, scenes_checksum="its-own")
    document = json.dumps({"scenes": [SCENE], "active_scene": "scene-1", "skipped_compiled": []}).encode()
    device.answers["scenes_get"] = lambda m: device.stream(m, document, 40)
    with device:
        until(lambda: bench.frame()["scenes"])
    assert [s["id"] for s in bench.frame()["scenes"]] == ["scene-1"]


# ------------------------------------------------------------------- files


def test_the_frame_answers_the_http_routes_over_its_link(bench):
    bench.linked()
    with bench.device() as device:
        device.answers.update({
            "get_state": lambda m: device.ack(m, state={"active_scene": "s", "states": {"s": {"a": 1}}}),
            "image_get": lambda m: device.stream(m, b"a picture, in pieces", content_type="image/png"),
            "assets_list": lambda m: (device.ack(m), device.say("assets", id=m["id"], assets=[
                {"path": "photos", "size": 0, "mtime": 1, "is_dir": True},
                {"path": "photos/a.jpg", "size": 3, "mtime": 2, "is_dir": False},
            ])),
            "asset_get": lambda m: device.say("ack", id=m["id"], ok=False, error="not_found"),
        })

        async def ask(redis):
            from app.utils import admin_api_assets
            from app.utils.frame_http import _fetch_frame_http_bytes

            with SessionLocal() as db:
                frame = db.get(Frame, bench.frame_id)
                states = await _fetch_frame_http_bytes(frame, redis, path="/states")
                assert json.loads(states[1]) == {"sceneId": "s", "states": {"s": {"a": 1}}}
                status, image, headers = await _fetch_frame_http_bytes(frame, redis, path="/image")
                assert (status, image, headers["content-type"]) == (200, b"a picture, in pieces", "image/png")
                listing = await admin_api_assets.list_assets(frame, redis)
                assert [a["path"] for a in listing.assets] == ["/srv/assets/photos", "/srv/assets/photos/a.jpg"]
                [child] = await admin_api_assets.list_assets_folder(frame, redis, "/srv/assets/photos")
                assert child["path"] == "/srv/assets/photos/a.jpg"
                with pytest.raises(Exception) as missing:
                    await admin_api_assets.download_asset(frame, redis, "/srv/assets/nope.jpg")
                assert missing.value.status_code == 404
                await admin_api_assets.upload_asset(frame, redis, "/srv/assets/photos/b.bin", b"x" * (2 * 1024 * 1024 + 7))
                await admin_api_assets.rename_path(frame, redis, "/srv/assets/a", "/srv/assets/b")
                assert (await _fetch_frame_http_bytes(frame, redis, path="/api/nothing"))[0] == 501

        in_redis(ask)
        first, last = device.of("asset_put_chunk")
        assert first["offset"] == 0 and "complete" not in first
        assert last["offset"] == 2 * 1024 * 1024 and last["complete"] and last["path"] == "photos/b.bin"
        assert (device.of("asset_rename")[0]["src"], device.of("asset_rename")[0]["dst"]) == ("a", "b")
        assert bench.api("GET", f"/frames/{bench.frame_id}/ping").json()["ok"] is True
        assert bench.api("GET", f"/frames/{bench.frame_id}/sync").json()["sync"]["has_changes"] is False
    assert bench.api("GET", f"/frames/{bench.frame_id}/ping").json()["message"] == "The frame is not connected"
    # Nothing of a question is a row of the queue.
    with SessionLocal() as db:
        assert db.query(FrameCommand).count() == 0


# ------------------------------------------------------------------ deploys


def test_a_deploy_sends_what_changed_and_is_recorded_on_the_ack(bench):
    bench.linked()
    bench.edit(scenes=[SCENE], debug=True)
    with bench.device() as device:
        bench.deploy()
        [settings] = device.of("set_settings")
        assert settings["settings"] == {"debug": True}  # not the rest of what the frame reported itself
        [scenes] = device.of("set_scenes")
        assert [s["id"] for s in scenes["scenes"]] == ["scene-1"]
        assert not any(key.startswith("_") for key in scenes)
        assert device.types()[0] == "refresh_service_settings"
        until(lambda: bench.frame()["last_successful_deploy_at"])
        assert bench.link().assigned_checksum == scenes["checksum"]
        device.say("render", active_scene="scene-1")

        # Deployed again unchanged: the same set, no settings.
        device.received.clear()
        bench.deploy()
        assert device.of("set_settings") == [] and device.of("set_scenes")[0]["checksum"] == scenes["checksum"]
        # With a scene to show, and a schedule.
        device.received.clear()
        bench.edit(schedule={"events": [{"id": "e", "hour": 7}, {"id": "off", "hour": 8, "disabled": True}]})
        bench.deploy(activate_scene={"sceneId": "scene-1", "state": {"a": 1}})
        assert device.of("set_scenes")[0]["scene_id"] == "scene-1" and device.of("set_scenes")[0]["state"] == {"a": 1}
        assert device.of("set_schedule")[0]["schedule"] == {"events": [{"id": "e", "hour": 7}]}


def test_a_refused_deploy_is_no_baseline(bench):
    bench.linked()
    bench.edit(scenes=[SCENE])
    with bench.device() as device:
        device.answers["set_scenes"] = lambda m: device.say("ack", id=m["id"], ok=False, error="app_not_allowed")
        with pytest.raises(RuntimeError, match="app_not_allowed"):
            bench.deploy()
    assert bench.frame()["last_successful_deploy_at"] is None


def test_a_deploy_waits_for_a_frame_that_is_away_and_the_last_one_counts(bench):
    bench.linked()
    bench.edit(scenes=[SCENE], debug=True)
    bench.deploy()
    bench.edit(debug=False, name="Renamed", scenes=[{**SCENE, "name": "Later"}])
    bench.deploy()
    # An edit nobody deployed stays here.
    bench.edit(scenes=[{**SCENE, "name": "Undeployed"}])
    assert bench.frame()["last_successful_deploy_at"] is None
    with bench.device() as device:
        until(lambda: bench.frame()["last_successful_deploy_at"])
        assert [m["settings"] for m in device.of("set_settings")] == [{"name": "Renamed", "debug": False}]
        [pushed] = device.of("set_scenes")
        assert pushed["scenes"][0]["name"] == "Later"
    # A card swapped for an empty one gets the deployed set again.
    with bench.device(scenes_checksum="") as device:
        [again] = until(lambda: device.of("set_scenes"))
        assert again["scenes"][0]["name"] == "Later" and again["checksum"] == pushed["checksum"]
    # One that still has it does not.
    with bench.device(scenes_checksum=pushed["checksum"]) as device:
        time.sleep(0.3)
        assert device.received == []


def test_a_preview_rides_with_the_saved_scenes(bench):
    bench.linked()
    bench.edit(scenes=[SCENE])
    preview = {**SCENE, "id": "preview-1", "name": "Try"}
    with bench.device() as device:
        answer = bench.api("POST", f"/frames/{bench.frame_id}/event/uploadScenes",
                           json={"scenes": [preview], "sceneId": "preview-1"})
        assert answer.status_code == 200 and answer.json()["status"] == "applied"
        [pushed] = device.of("set_scenes")
        assert [s["id"] for s in pushed["scenes"]] == ["scene-1", "preview-1"] and pushed["scene_id"] == "preview-1"
        # The next deploy carries it along.
        bench.deploy()
        assert [s["id"] for s in device.of("set_scenes")[-1]["scenes"]] == ["scene-1", "preview-1"]
        assert bench.api("GET", f"/frames/{bench.frame_id}").json()["frame"]["scene_preview"]["name"] == "Try"


def test_restart_over_the_link(bench):
    from app.tasks.restart_frame import restart_frame_task

    bench.linked()

    async def restart(redis):
        with SessionLocal() as db:
            await restart_frame_task({"db": db, "redis": redis}, bench.frame_id)

    in_redis(restart)
    assert any("waits for the frame to connect" in line for line in bench.logs())
    with bench.device() as device:
        until(lambda: device.of("restart_runtime"))
