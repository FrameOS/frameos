"""A virtual frame shown on a Samsung EMDX over the network
(app/api/virtual_display.py, app/tasks/virtual_display.py): its render, the
picture held for the display, the push and its retries, the download routes."""

import functools
import io
import json

import pytest
from PIL import Image

from app.api import virtual_frame as vf
from app.api.tests.test_virtual_frame import create_virtual_frame
from app.api.virtual_display import display_state, held_picture, hold_display_picture
from app.models.log import Log
from app.models.metrics import Metrics
from app.tasks import virtual_display as service
from app.utils import samsung_mdc
from app.utils.samsung_mdc import DisplayBattery, DisplayError, DisplayUnreachable, PushResult

INKS = {(0, 0, 0), (255, 255, 255), (255, 255, 0), (255, 0, 0), (0, 0, 255), (0, 255, 0)}


async def display_frame(async_client, db, *, rotate=0, host="192.168.1.60", **config):
    frame = await create_virtual_frame(async_client, db)
    frame.device = "samsung.em32dx"
    frame.rotate = rotate
    frame.server_host = "192.168.1.10"
    frame.server_port = 8989
    frame.server_scheme = "http"
    frame.device_config = {**frame.device_config, "emdxHost": host, "emdxPin": "123456", **config}
    db.add(frame)
    db.commit()
    return frame


def fake_render(calls: list, color=(200, 30, 30, 255), refresh=900):
    async def render(frame_arg, width, height, **kwargs):
        calls.append({"width": width, "height": height, **kwargs})
        pixel = bytes(color)
        return pixel * (width * height), {"sceneId": "scene-a", "state": {}, "refreshInterval": refresh}, None

    return render


def frame_logs(db, frame) -> list[dict]:
    lines = []
    for log in db.query(Log).filter_by(frame_id=frame.id).order_by(Log.id).all():
        try:
            entry = json.loads(log.line)
        except ValueError:
            continue
        if isinstance(entry, dict) and str(entry.get("event", "")).startswith("driver:samsungEmdx"):
            lines.append(entry)
    return lines


@pytest.mark.asyncio
async def test_a_frame_on_a_display_draws_at_its_size_turned_and_holds_its_picture(async_client, db, redis, monkeypatch):
    frame = await display_frame(async_client, db, rotate=90)
    calls: list = []
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render(calls))

    assert vf.virtual_frame_dimensions(frame) == (2560, 1440)
    await vf.refresh_virtual_frame_image(db, redis, frame)

    # The scene drawn turned, told the display's inks so it is fitted to them.
    assert (calls[0]["width"], calls[0]["height"]) == (2560, 1440)
    assert calls[0]["frame_json"]["inks"] == "spectra6"
    assert calls[0]["frame_json"]["pixelFormat"] == 9
    assert calls[0]["frame_json"]["panel"] == "samsung.em32dx"
    picture = await held_picture(redis, frame.id)
    assert picture is not None
    image = Image.open(io.BytesIO(picture)).convert("RGB")
    # The display's own shape, every pixel one of its inks: the dark red is
    # mostly red, with what the nearest mixable color takes (ink_reach.py).
    assert image.size == (1440, 2560)
    colors = {color: count for count, color in image.getcolors()}
    assert set(colors) <= INKS
    assert colors[(255, 0, 0)] > 0.5 * image.width * image.height, colors
    state = await display_state(redis, frame.id)
    assert state["next_render_at"] - state["due_at"] == pytest.approx(900, abs=2)


@pytest.mark.asyncio
async def test_a_frame_without_a_display_holds_nothing(async_client, db, redis, monkeypatch):
    frame = await create_virtual_frame(async_client, db)
    calls: list = []
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render(calls))
    await vf.refresh_virtual_frame_image(db, redis, frame)
    assert calls[0].get("frame_json") is None
    assert await held_picture(redis, frame.id) is None


@pytest.mark.asyncio
async def test_a_push_serves_the_picture_and_records_the_battery(async_client, no_auth_client, db, redis, monkeypatch):
    frame = await display_frame(async_client, db)
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render([]))
    await vf.refresh_virtual_frame_image(db, redis, frame)
    picture = await held_picture(redis, frame.id)
    seen: dict = {}

    async def push(host, pin, content_url_for, served, *, mac=""):
        seen.update(host=host, pin=pin, mac=mac)
        url = await content_url_for("192.168.1.10")
        path = url.split("http://192.168.1.10:8989", 1)[1]
        content = (await no_auth_client.get(path)).json()
        image_url = content["schedule"][0]["contents"][0]["image_url"]
        image_path = image_url.split("http://192.168.1.10:8989", 1)[1]
        head = await no_auth_client.get(image_path, headers={"Range": "bytes=0-7"})
        assert head.status_code == 206 and head.content == picture[:8]
        assert not await served()  # a part is not the picture
        whole = await no_auth_client.get(image_path)
        assert whole.content == picture
        assert await served()
        seen["url"] = url
        return PushResult(local_address="192.168.1.10", battery=DisplayBattery(percent=29, plugged_in=True))

    await service.run_display_cycle(db, redis, frame, push=push)

    assert seen["host"] == "192.168.1.60" and seen["pin"] == "123456"
    assert seen["url"].startswith(f"http://192.168.1.10:8989/api/frames/{frame.id}/display/")
    pushed = [entry for entry in frame_logs(db, frame) if entry["event"] == "driver:samsungEmdx"]
    assert pushed and pushed[0]["battery"] == 29 and pushed[0]["pluggedIn"] is True
    assert "123456" not in json.dumps(frame_logs(db, frame))
    metrics = db.query(Metrics).filter_by(frame_id=frame.id).all()
    assert metrics and metrics[-1].metrics["batteryPercent"] == 29 and metrics[-1].metrics["onBattery"] is False
    assert await held_picture(redis, frame.id) is None
    # The download is gone with the push.
    assert (await no_auth_client.get(seen["url"].split("8989", 1)[1])).status_code == 404

    # The same picture again is not sent: every push refreshes the glass.
    await hold_display_picture(redis, frame, picture, 900)

    async def no_push(*args, **kwargs):
        raise AssertionError("the display has this picture")

    await service.run_display_cycle(db, redis, frame, push=no_push)
    assert await held_picture(redis, frame.id) is None


@pytest.mark.asyncio
async def test_a_backend_on_loopback_is_reached_where_the_display_was(async_client, db, redis, monkeypatch):
    frame = await display_frame(async_client, db)
    frame.server_host = "localhost"
    db.add(frame)
    db.commit()
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render([]))
    urls: list = []

    async def push(host, pin, content_url_for, served, *, mac=""):
        urls.append(await content_url_for("192.168.1.10"))
        return PushResult()

    await service.run_display_cycle(db, redis, frame, push=push)
    assert urls[0].startswith(f"http://192.168.1.10:8989/api/frames/{frame.id}/display/")


@pytest.mark.asyncio
async def test_a_sleeping_display_is_tried_every_minute_until_the_wait_runs_out(async_client, db, redis, monkeypatch):
    frame = await display_frame(async_client, db, emdxWaitMinutes=5)
    calls: list = []
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render(calls, refresh=3600))
    tries: list = []

    async def asleep(host, pin, content_url_for, served, *, mac=""):
        tries.append(host)
        raise DisplayUnreachable("Could not reach the display at 192.168.1.60:1515: timed out")

    t0 = (await _render_now(db, redis, frame))
    await service.run_display_cycle(db, redis, frame, push=asleep, now=t0)
    state = await display_state(redis, frame.id)
    assert state["asleep"] and state["due_at"] == pytest.approx(t0 + 60)
    for minute in (1, 2, 3, 4):
        await service.run_display_cycle(db, redis, frame, push=asleep, now=t0 + 60 * minute)
    assert len(tries) == 5
    # Said once, not once a minute; the picture is still the first render's.
    errors = [entry for entry in frame_logs(db, frame) if entry["event"] == "driver:samsungEmdx:error"]
    assert len(errors) == 1 and "may be asleep" in errors[0]["error"] and "5 min" in errors[0]["error"]
    assert len(calls) == 1
    assert await held_picture(redis, frame.id) is not None

    # Five minutes on: given up, and the scene's next picture tries again.
    await service.run_display_cycle(db, redis, frame, push=asleep, now=t0 + 300)
    errors = [entry for entry in frame_logs(db, frame) if entry["event"] == "driver:samsungEmdx:error"]
    assert "gave up" in errors[-1]["error"]
    assert await held_picture(redis, frame.id) is None
    state = await display_state(redis, frame.id)
    assert "waiting_since" not in state
    assert state["due_at"] == pytest.approx(state["next_render_at"])


@pytest.mark.asyncio
async def test_a_display_that_wakes_gets_the_picture_and_says_how_long_it_waited(async_client, db, redis, monkeypatch):
    frame = await display_frame(async_client, db)
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render([], refresh=3600))
    awake = {"now": False}

    async def push(host, pin, content_url_for, served, *, mac=""):
        if not awake["now"]:
            raise DisplayUnreachable("Could not reach the display")
        return PushResult()

    t0 = await _render_now(db, redis, frame)
    await service.run_display_cycle(db, redis, frame, push=push, now=t0)
    awake["now"] = True
    await service.run_display_cycle(db, redis, frame, push=push, now=t0 + 60)
    pushed = [entry for entry in frame_logs(db, frame) if entry["event"] == "driver:samsungEmdx"]
    assert len(pushed) == 1 and "waitedSeconds" in pushed[0]
    state = await display_state(redis, frame.id)
    assert "waiting_since" not in state and "asleep" not in state


@pytest.mark.asyncio
async def test_a_display_that_answers_and_fails_is_backed_off(async_client, db, redis, monkeypatch):
    frame = await display_frame(async_client, db)
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render([], refresh=86400))

    async def refused(host, pin, content_url_for, served, *, mac=""):
        raise DisplayError("The display refused the PIN")

    t0 = await _render_now(db, redis, frame)
    await service.run_display_cycle(db, redis, frame, push=refused, now=t0)
    assert (await display_state(redis, frame.id))["due_at"] == pytest.approx(t0 + 60)
    await service.run_display_cycle(db, redis, frame, push=refused, now=t0 + 60)
    assert (await display_state(redis, frame.id))["due_at"] == pytest.approx(t0 + 60 + 120)
    errors = [entry["error"] for entry in frame_logs(db, frame) if entry["event"] == "driver:samsungEmdx:error"]
    assert errors == [
        "The display refused the PIN; trying again in 60 s",
        "The display refused the PIN; trying again in 120 s",
    ]


@pytest.mark.asyncio
async def test_a_display_with_no_address_says_so_once(async_client, db, redis, monkeypatch):
    frame = await display_frame(async_client, db, host="")
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render([]))

    async def no_push(*args, **kwargs):
        raise AssertionError("no address, no push")

    await service.run_display_cycle(db, redis, frame, push=no_push)
    await service.run_display_cycle(db, redis, frame, push=no_push)
    errors = [entry for entry in frame_logs(db, frame) if entry["event"] == "driver:samsungEmdx:error"]
    assert len(errors) == 1 and "No display address or PIN" in errors[0]["error"]


@pytest.mark.asyncio
async def test_the_service_runs_the_frames_that_are_due(async_client, db, redis, monkeypatch):
    due = await display_frame(async_client, db)
    later = await display_frame(async_client, db)
    plain = await create_virtual_frame(async_client, db)
    ran: list = []

    async def cycle(db_arg, redis_arg, frame, **kwargs):
        ran.append(frame.id)

    monkeypatch.setattr(service, "run_display_cycle", cycle)
    state = await display_state(redis, later.id)
    state["due_at"] = 9e12
    from app.api.virtual_display import save_display_state

    await save_display_state(redis, later.id, state)
    loop = service.VirtualDisplayService()
    await loop.tick(redis)
    for task in list(loop._cycles.values()):
        await task
    assert ran == [due.id]
    assert plain.id not in ran


@pytest.mark.asyncio
async def test_a_download_is_found_only_under_its_token(async_client, no_auth_client, db, redis):
    frame = await display_frame(async_client, db)
    from app.api.virtual_display import open_download

    await open_download(redis, frame.id, "t" * 32, b"\x89PNG-bytes", "A.png", "{}")
    assert (await no_auth_client.get(f"/api/frames/{frame.id}/display/{'t' * 32}/content.json")).status_code == 200
    assert (await no_auth_client.get(f"/api/frames/{frame.id}/display/{'u' * 32}/content.json")).status_code == 404
    assert (await no_auth_client.get(f"/api/frames/{frame.id}/display/{'t' * 32}/B.png")).status_code == 404
    assert (await no_auth_client.get(f"/api/frames/{frame.id + 1}/display/{'t' * 32}/A.png")).status_code == 404
    bad = await no_auth_client.get(f"/api/frames/{frame.id}/display/{'t' * 32}/A.png", headers={"Range": "bytes=50-"})
    assert bad.status_code == 416


async def _render_now(db, redis, frame) -> float:
    """A render as the service makes one, and its time."""
    await vf.refresh_virtual_frame_image(db, redis, frame)
    return float((await display_state(redis, frame.id))["due_at"])


def test_the_wait_is_the_frames_or_a_day():
    class Frame:
        device_config: dict = {}

    frame = Frame()
    assert service.wait_limit_seconds(frame) == 24 * 3600
    frame.device_config = {"emdxWaitMinutes": 30}
    assert service.wait_limit_seconds(frame) == 1800
    frame.device_config = {"emdxWaitMinutes": "nonsense"}
    assert service.wait_limit_seconds(frame) == 24 * 3600
    assert samsung_mdc.SERVE_WINDOW_SECONDS < 300


@pytest.mark.asyncio
async def test_the_settings_put_a_virtual_frame_on_a_display(async_client, db):
    frame = await create_virtual_frame(async_client, db)
    response = await async_client.post(f"/api/frames/{frame.id}", json={
        "device": "samsung.em32dx",
        "width": 1440,
        "height": 2560,
        "rotate": 90,
        "device_config": {**frame.device_config, "emdxHost": "192.168.1.60", "emdxPin": "123456", "emdxWaitMinutes": 30},
    })
    assert response.status_code == 200, response.text
    db.expire_all()
    frame = db.get(type(frame), frame.id)
    assert frame.device == "samsung.em32dx"
    assert frame.device_config["emdxWaitMinutes"] == 30
    assert frame.device_config["viewToken"]
    assert vf.virtual_frame_dimensions(frame) == (2560, 1440)
    assert service.wait_limit_seconds(frame) == 1800


@pytest.mark.asyncio
async def test_a_display_downloads_the_picture_from_the_backend(
    async_client, no_auth_client, db, redis, monkeypatch, tmp_path
):
    """The whole way: the cycle's push over TLS to a fake display, which
    fetches content.json and the picture from this backend's routes."""
    from app.utils.tests.test_samsung_mdc import FakeDisplay, display_tls_context

    frame = await display_frame(async_client, db, host="127.0.0.1")
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render([]))
    await vf.refresh_virtual_frame_image(db, redis, frame)
    picture = await held_picture(redis, frame.id)
    fetched: dict = {}

    async def download(url: str):
        origin = "http://192.168.1.10:8989"
        assert url.startswith(origin)
        content = (await no_auth_client.get(url[len(origin):])).json()
        image_url = content["schedule"][0]["contents"][0]["image_url"]
        fetched["picture"] = (await no_auth_client.get(image_url[len(origin):])).content

    async with FakeDisplay(display_tls_context(tmp_path), download=download) as display:
        push = functools.partial(samsung_mdc.push, port=display.port, poll_seconds=0.05)
        await service.run_display_cycle(db, redis, frame, push=push)

    assert fetched["picture"] == picture
    pushed = [entry for entry in frame_logs(db, frame) if entry["event"] == "driver:samsungEmdx"]
    assert len(pushed) == 1 and pushed[0]["battery"] == 29
    state = await display_state(redis, frame.id)
    assert state["shown_md5"] and await held_picture(redis, frame.id) is None


@pytest.mark.asyncio
async def test_a_picture_held_during_a_push_goes_next(async_client, db, redis, monkeypatch):
    """A deploy or a scene switch while the display downloads the older
    picture: the newer one is not lost, and goes at once."""
    import time

    frame = await display_frame(async_client, db)
    monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render([], refresh=3600))
    await vf.refresh_virtual_frame_image(db, redis, frame)

    async def push(host, pin, content_url_for, served, *, mac=""):
        monkeypatch.setattr(vf, "render_scene_rgba_and_state", fake_render([], color=(20, 80, 160, 255), refresh=3600))
        await vf.refresh_virtual_frame_image(db, redis, frame)
        return PushResult()

    await service.run_display_cycle(db, redis, frame, push=push)
    newer = await held_picture(redis, frame.id)
    assert newer is not None
    assert (0, 0, 255) in set(Image.open(io.BytesIO(newer)).convert("RGB").getdata())
    state = await display_state(redis, frame.id)
    assert state["due_at"] <= time.time()
    assert state["next_render_at"] > time.time() + 3000
