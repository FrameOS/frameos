import io
import json
import struct

import httpx
import pytest
from unittest.mock import AsyncMock, patch

from app.api import firmware_release
from app.models.frame import Frame, normalize_frame_admin_auth
from app.models.settings import Settings
from app.tasks.embedded_firmware import (
    FOS_PIXEL_1BPP,
    FOS_PIXEL_2BPP_BWYR,
    FOS_PIXEL_2BPP_GRAY,
    FOS_PIXEL_4BPP_7COLOR,
    FOS_PIXEL_4BPP_GRAY,
    FOS_PIXEL_4BPP_SPECTRA6,
    FOS_PIXEL_DUAL_1BPP_RED,
    ensure_embedded_frame_defaults,
)


@pytest.fixture(autouse=True)
def _clear_release_cache():
    """The OTA routes read the same in-process release cache as the flasher
    listing; a release mocked in one test must not leak into the next."""
    firmware_release.clear_release_cache()
    yield
    firmware_release.clear_release_cache()


RELEASE_TAG = 'v2026.9.2'


def release_asset(name: str, size: int) -> dict:
    return {
        'name': name,
        'size': size,
        'browser_download_url': (
            f'https://github.com/FrameOS/frameos/releases/download/{RELEASE_TAG}/{name}'
        ),
    }


def release_with(*platforms: str, minisig: bool = True, tag: str = RELEASE_TAG) -> dict:
    """A GitHub release listing carrying the merged provisioning image, the
    bare OTA app image and its minisign signature for each platform."""
    version = tag[1:]
    assets = []
    for index, platform in enumerate(platforms):
        assets.append(release_asset(f'frameos-{version}-{platform}.bin', 900 + index))
        assets.append(release_asset(f'frameos-{version}-{platform}-app.bin', 700 + index))
        if minisig:
            assets.append(release_asset(f'frameos-{version}-{platform}-app.bin.minisig', 120))
    return {'tag_name': tag, 'assets': assets}


MINISIG_TEXT = (
    'untrusted comment: signature from minisign secret key\n'
    'RUQf6LRCGA9i559r3g5aCzCVKMRZ9F4qpZ6E1234567890abcdefghijklmnopqrstuvwxyz==\n'
)


def mocked_httpx(handler):
    """Answer every outbound httpx request from ``handler`` — the release
    asset pipe builds its own client, so there is nothing else to patch."""
    real_async_client = httpx.AsyncClient

    def factory(*args, **kwargs):
        kwargs.pop('timeout', None)
        kwargs.pop('follow_redirects', None)
        return real_async_client(transport=httpx.MockTransport(handler), **kwargs)

    return patch.object(httpx, 'AsyncClient', factory)


def patch_release(release):
    """Both halves of a release lookup: the listing and the small text asset
    fetch that carries the .minisig body."""
    return (
        patch('app.api.firmware_release._fetch_latest_release', new_callable=AsyncMock,
              return_value=release),
        patch('app.api.firmware_release.fetch_release_asset_text', new_callable=AsyncMock,
              return_value=MINISIG_TEXT),
    )


async def create_embedded_frame(async_client) -> dict:
    response = await async_client.post('/api/frames/new', json={
        'name': 'ESP32 Frame',
        'frame_host': '',
        'server_host': 'localhost',
        'mode': 'embedded',
        'platform': 'esp32-s3',
    })
    assert response.status_code == 200, response.text
    return response.json()['frame']


async def device_frame(async_client, db) -> Frame:
    frame_json = await create_embedded_frame(async_client)
    frame = db.get(Frame, frame_json['id'])
    ensure_embedded_frame_defaults(frame)
    db.add(frame)
    db.commit()
    assert frame.server_api_key
    return frame


def auth(frame: Frame) -> dict:
    return {'Authorization': f'Bearer {frame.server_api_key}'}


async def pico_spectra_frame(async_client, db) -> Frame:
    """A Pimoroni Inky Frame 7.3" Spectra: Pico 2 W, thin client only."""
    response = await async_client.post('/api/frames/new', json={
        'name': 'Inky Frame',
        'frame_host': '',
        'server_host': 'localhost',
        'mode': 'embedded',
        'platform': 'pico-2w',
        'device_config': {'hardwarePreset': 'pimoroni_inky_frame_7_3_spectra'},
    })
    assert response.status_code == 200, response.text
    frame = db.get(Frame, response.json()['frame']['id'])
    assert frame.device == 'waveshare.EPD_7in3e'
    assert frame.embedded['platform'] == 'pico-2w'
    assert frame.server_api_key
    return frame


def scene_renderer(calls: list, rgba_pixel=(0, 0, 0, 255), state=None):
    """Stands in for the node + wasm render: records what the route passed
    and answers one flat-colour frame plus the state the scene ended with."""
    async def fake_render(frame_arg, width, height, **kwargs):
        calls.append(kwargs)
        return bytes(rgba_pixel) * (width * height), state, None

    return fake_render


@pytest.mark.asyncio
async def test_render_requires_device_auth(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render')
    assert response.status_code == 401
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render',
        headers={'Authorization': 'Bearer wrong-key'})
    assert response.status_code == 401
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render',
        headers={'Authorization': f'Token {frame.server_api_key}'})
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_render_rejects_other_frames_key(async_client, no_auth_client, db):
    frame_a = await device_frame(async_client, db)
    frame_b = await device_frame(async_client, db)
    response = await no_auth_client.get(
        f'/api/frames/{frame_a.id}/embedded/render', headers=auth(frame_b))
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_render_returns_fosb_bitmap(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    assert frame.device == 'waveshare.EPD_7in5_V2'

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    body = response.content
    assert body[:4] == b'FOSB'
    version, pixel_format, width, height, _ = struct.unpack('<BBHHH', body[4:12])
    assert version == 1
    assert pixel_format == 1
    assert (width, height) == (800, 480)
    assert len(body) == 12 + (width // 8) * height


@pytest.mark.asyncio
async def test_render_returns_spectra6_fosb_bitmap(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    frame.device = 'waveshare.EPD_7in3e'
    db.add(frame)
    db.commit()

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    body = response.content
    assert body[:4] == b'FOSB'
    version, pixel_format, width, height, _ = struct.unpack('<BBHHH', body[4:12])
    assert version == 1
    assert pixel_format == FOS_PIXEL_4BPP_SPECTRA6
    assert (width, height) == (800, 480)
    assert len(body) == 12 + ((width + 1) // 2) * height


@pytest.mark.asyncio
async def test_render_uses_wasm_scene_render_when_available(async_client, no_auth_client, db, monkeypatch):
    frame = await device_frame(async_client, db)
    frame.scenes = [{'id': 'scene-1', 'name': 'Black', 'nodes': [], 'edges': []}]
    db.add(frame)
    db.commit()

    # Solid black RGBA → the 1bpp packing must come out all zeros, which the
    # (mostly white) diagnostic card never does.
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', scene_renderer([]))

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    body = response.content
    assert body[:4] == b'FOSB'
    payload = body[12:]
    assert payload == b'\x00' * len(payload)


class _FakeRedis:
    def __init__(self, value):
        self._value = value

    async def get(self, key):
        return self._value


@pytest.mark.asyncio
async def test_active_scene_id_ignores_a_cached_scene_the_frame_no_longer_has():
    """A stale frame:{id}:active_scene (the scene was deleted or scenes.json
    was replaced) made the wasm harness fail "scene not found" on every poll,
    so the thin client showed the diagnostic card until another activation."""
    from app.api.embedded_device import _active_scene_id

    frame = Frame(id=66, scenes=[{'id': 'oled-hello', 'name': 'x', 'nodes': [], 'edges': []}])
    assert await _active_scene_id(_FakeRedis(b'oled-hello'), frame) == 'oled-hello'
    assert await _active_scene_id(_FakeRedis('oled-hello'), frame) == 'oled-hello'
    assert await _active_scene_id(_FakeRedis(b'aa342667-gone'), frame) is None
    assert await _active_scene_id(_FakeRedis(None), frame) is None
    assert await _active_scene_id(None, frame) is None
    assert await _active_scene_id(_FakeRedis(b'oled-hello'), Frame(id=67, scenes=None)) is None


@pytest.mark.asyncio
async def test_render_falls_back_to_diagnostic_when_scene_render_fails(
    async_client, no_auth_client, db, monkeypatch
):
    frame = await device_frame(async_client, db)
    frame.scenes = [{'id': 'scene-1', 'name': 'Broken', 'nodes': [], 'edges': []}]
    db.add(frame)
    db.commit()

    async def failing_render(frame_arg, width, height, **kwargs):
        return None, None, None

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', failing_render)

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    body = response.content
    assert body[:4] == b'FOSB'
    # The diagnostic card has a white background: 1bpp packing is mostly 0xFF.
    payload = body[12:]
    assert payload.count(0xFF) > len(payload) // 2


@pytest.mark.asyncio
async def test_render_for_a_pico_inky_frame_is_a_spectra6_fosb(async_client, no_auth_client, db, monkeypatch):
    """What embedded/pico pulls: a 12-byte FOSB header and the 800x480
    Spectra 6 payload, two pixels per byte."""
    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [{'id': 'scene-1', 'name': 'White', 'nodes': [], 'edges': []}]
    db.add(frame)
    db.commit()

    calls: list = []
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        scene_renderer(calls, rgba_pixel=(255, 255, 255, 255)))

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))

    assert response.status_code == 200, response.text
    assert response.headers['content-type'] == 'application/octet-stream'
    body = response.content
    assert body[:4] == b'FOSB'
    assert struct.unpack('<BBHHH', body[4:12]) == (1, FOS_PIXEL_4BPP_SPECTRA6, 800, 480, 0)
    assert FOS_PIXEL_4BPP_SPECTRA6 == 7
    assert len(body) == 12 + 192000
    # Flat white is Spectra palette index 1 in both nibbles, all the way down.
    assert body[12:] == b'\x11' * 192000
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_render_for_a_portrait_thin_client_is_rendered_upright_and_turned(
    async_client, no_auth_client, db, monkeypatch
):
    """A thin client cannot rotate anything itself: a frame hung in portrait
    gets its scene rendered on the swapped canvas and turned clockwise to the
    panel's native 800x480, the way runner.nim + rotateDegrees do on a frame
    with its own renderer."""
    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [{'id': 'scene-1', 'name': 'Corner', 'nodes': [], 'edges': []}]
    frame.rotate = 90
    db.add(frame)
    db.commit()

    sizes: list = []

    async def corner_render(frame_arg, width, height, **kwargs):
        sizes.append((width, height))
        # Black top-left quadrant on white, in the scene's own orientation.
        rows = []
        for y in range(height):
            black = b'\x00\x00\x00\xff' * (width // 2) if y < height // 2 else b''
            rows.append(black + b'\xff\xff\xff\xff' * (width - len(black) // 4))
        return b''.join(rows), None, None

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', corner_render)

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))

    assert response.status_code == 200, response.text
    assert sizes == [(480, 800)]
    body = response.content
    # The payload is still the panel's native shape.
    assert struct.unpack('<BBHHH', body[4:12]) == (1, FOS_PIXEL_4BPP_SPECTRA6, 800, 480, 0)
    assert len(body) == 12 + 192000
    payload = body[12:]

    def index_at(x: int, y: int) -> int:
        byte = payload[y * 400 + x // 2]
        return byte >> 4 if x % 2 == 0 else byte & 0x0F

    # Clockwise by 90: the scene's top-left lands in the panel's top-right.
    assert index_at(799, 0) == 0
    assert index_at(0, 0) == 1
    assert index_at(799, 479) == 1
    assert index_at(0, 479) == 1
    assert index_at(401, 239) == 0
    assert index_at(399, 239) == 1


def _slideshow_scene() -> dict:
    return {
        'id': 'slides',
        'name': 'Slides',
        'nodes': [],
        'edges': [],
        'fields': [
            {'name': 'index', 'type': 'integer', 'access': 'public', 'value': '0'},
            {'name': 'cursor', 'type': 'string', 'access': 'private', 'persist': 'disk'},
            {'name': 'scratch', 'type': 'string', 'access': 'private'},
        ],
    }


def _states_key(frame: Frame) -> str:
    # The store virtual frames use; thin clients share it, key and all.
    return f'frame:{frame.id}:virtual:scene_states'


@pytest.mark.asyncio
async def test_render_seeds_the_stored_scene_state_and_keeps_what_comes_back(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """A thin client's renderer is a fresh wasm process every poll, so the
    backend is the scene's memory — without it a slideshow never advances."""
    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene()]
    db.add(frame)
    db.commit()
    await redis.set(_states_key(frame), json.dumps({'slides': {'index': 2}}))

    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', scene_renderer(calls, state={
        'sceneId': 'slides',
        'state': {'index': 3, 'cursor': 'page-2', 'scratch': 'gone', 'undeclared': 'gone'},
    }))

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))

    assert response.status_code == 200, response.text
    assert calls[0]['scene_states'] == {'slides': {'index': 2}}
    # Stored under the scene the renderer showed: public fields and the
    # persist=disk ones, the same contract as a virtual frame.
    assert json.loads(await redis.get(_states_key(frame))) == {'slides': {'index': 3, 'cursor': 'page-2'}}

    # The next poll starts where this one ended.
    await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert calls[1]['scene_states'] == {'slides': {'index': 3, 'cursor': 'page-2'}}


@pytest.mark.asyncio
async def test_render_keeps_the_stored_state_when_seeding_failed(
    async_client, no_auth_client, db, redis, monkeypatch
):
    # An old wasm bundle without the set_scene_state export reads back bare
    # scene defaults; they must not replace what the store holds.
    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene()]
    db.add(frame)
    db.commit()
    await redis.set(_states_key(frame), json.dumps({'slides': {'index': 2}}))

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', scene_renderer([], state={
        'sceneId': 'slides', 'seeded': False, 'state': {'index': 0},
    }))

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))

    assert response.status_code == 200, response.text
    assert json.loads(await redis.get(_states_key(frame))) == {'slides': {'index': 2}}


@pytest.mark.asyncio
async def test_scene_state_event_reaches_the_store_before_the_thin_client(async_client, db, redis):
    """The device re-renders on any /event/*; the render it pulls must
    already carry the state that event posted."""
    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene()]
    db.add(frame)
    db.commit()

    stored_when_forwarded: list = []

    async def forward(frame_arg, redis_arg, **kwargs):
        stored_when_forwarded.append((kwargs['path'], await redis.get(_states_key(frame))))
        # Asked to render, and told nothing of the state (docs/server-
        # rendering.md "Nothing to keep on the board").
        assert kwargs['json_body'] == {}
        return 'OK'

    with patch('app.api.frames._forward_frame_request', side_effect=forward):
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setSceneState',
            json={'sceneId': 'slides', 'render': True, 'state': {'index': 5, 'scratch': 'nope'}},
            headers={'content-type': 'application/json'})

    assert response.status_code == 200, response.text
    assert [path for path, _ in stored_when_forwarded] == ['/event/render']
    assert json.loads(stored_when_forwarded[0][1]) == {'slides': {'index': 5}}


@pytest.mark.asyncio
async def test_a_pico_frame_is_reached_over_plain_http(async_client, db):
    """The Pico's server has no TLS listener: HTTPS stays off however the
    frame was made or edited, or every push would go to a closed port."""
    from app.utils.frame_http import _frame_scheme_port

    frame = await pico_spectra_frame(async_client, db)
    assert frame.https_proxy['enable'] is False
    assert _frame_scheme_port(frame) == ('http', 80)

    response = await async_client.post(
        f'/api/frames/{frame.id}', json={'https_proxy': {**frame.https_proxy, 'enable': True}})
    assert response.status_code == 200, response.text
    db.refresh(frame)
    assert frame.https_proxy['enable'] is False

    response = await async_client.get(f'/api/frames/{frame.id}/embedded/provisioning')
    assert response.status_code == 200, response.text
    assert not any('HTTPS' in warning for warning in response.json()['provisioning']['warnings'])


@pytest.mark.asyncio
async def test_scene_switch_event_for_a_pico_is_pushed_after_the_store_moves(async_client, db, redis):
    """The Pico pulls no command queue: the event goes to its HTTP server,
    and the scene it switches to is already the one its render pull reads."""
    from app.models.frame_command import FrameCommand

    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene(), {**_slideshow_scene(), 'id': 'other', 'name': 'Other'}]
    frame.embedded = {**frame.embedded, 'lastBoot': {'frameosVersion': '2026.10.18'}}
    db.add(frame)
    db.commit()

    seen_when_forwarded: list = []

    async def forward(frame_arg, redis_arg, **kwargs):
        seen_when_forwarded.append((
            kwargs['path'],
            await redis.get(f'frame:{frame.id}:active_scene'),
            await redis.get(_states_key(frame)),
        ))
        assert kwargs['json_body'] == {}
        return 'OK'

    with patch('app.api.frames._forward_frame_request', side_effect=forward):
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setCurrentScene',
            json={'sceneId': 'other', 'state': {'index': 4}},
            headers={'content-type': 'application/json'})

    assert response.status_code == 200, response.text
    assert len(seen_when_forwarded) == 1
    path, active, states = seen_when_forwarded[0]
    assert path == '/event/render'
    assert active in (b'other', 'other')
    assert json.loads(states) == {'other': {'index': 4}}
    assert db.query(FrameCommand).filter(FrameCommand.frame_id == frame.id).count() == 0


@pytest.mark.asyncio
async def test_preview_on_a_pico_is_what_its_render_pull_runs_until_a_switch(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """"Preview on frame" for a board that pulls no queue: the posted scenes
    replace the saved ones in its render pull until a scene switch."""
    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene()]
    db.add(frame)
    db.commit()
    draft = {**_slideshow_scene(), 'id': 'draft', 'name': 'Draft'}

    with patch('app.api.frames._forward_frame_request', new_callable=AsyncMock, return_value='OK') as forward:
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes',
            json={'scenes': [draft], 'sceneId': 'draft', 'state': {'index': 9}},
            headers={'content-type': 'application/json'})
        assert response.status_code == 200, response.text
        forward.assert_awaited_once()
        # The previewed scenes stay here; the board is asked to render.
        assert forward.await_args.kwargs['path'] == '/event/render'
        assert forward.await_args.kwargs['json_body'] == {}

    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', scene_renderer(calls))
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert [scene['id'] for scene in calls[-1]['scenes_override']] == ['draft']
    assert calls[-1]['scene_id'] == 'draft'
    assert calls[-1]['scene_states'] == {'draft': {'index': 9}}

    with patch('app.api.frames._forward_frame_request', new_callable=AsyncMock, return_value='OK'):
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setCurrentScene',
            json={'sceneId': 'slides'},
            headers={'content-type': 'application/json'})
        assert response.status_code == 200, response.text

    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert calls[-1]['scenes_override'] is None
    assert calls[-1]['scene_id'] == 'slides'


@pytest.mark.asyncio
async def test_a_pico_that_does_not_answer_gets_the_switch_on_its_next_pull(async_client, db, redis):
    """The switch is in the store before the push; a board asleep on battery
    does not answer it, and that is the queued answer, not a 502."""
    from fastapi import HTTPException

    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene(), {**_slideshow_scene(), 'id': 'other', 'name': 'Other'}]
    db.add(frame)
    db.commit()

    with patch('app.api.frames._forward_frame_request', new_callable=AsyncMock,
               side_effect=HTTPException(status_code=502, detail='All connection attempts failed')):
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setCurrentScene', json={'sceneId': 'other'},
            headers={'content-type': 'application/json'})
        assert response.status_code == 200, response.text
        assert response.json()['status'] == 'queued'
        assert await redis.get(f'frame:{frame.id}:active_scene') in (b'other', 'other')

        # A custom event waits for the next pull the same way.
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/wiggle', json={}, headers={'content-type': 'application/json'})
        assert response.status_code == 200, response.text
        assert response.json()['status'] == 'queued'
        assert await redis.llen(f'frame:{frame.id}:thin_client_events') == 1

        # An event with nothing held for it (a metrics request) still fails.
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/metrics', json={}, headers={'content-type': 'application/json'})
        assert response.status_code == 502


@pytest.mark.asyncio
async def test_set_next_scene_on_a_pico_moves_the_store_and_deploys(async_client, db, redis):
    """No SSH, no files, no queue: the switch is the store the render pull
    reads, and the deploy job asks the board to pull."""
    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene(), {**_slideshow_scene(), 'id': 'other', 'name': 'Other'}]
    db.add(frame)
    db.commit()

    with patch('app.tasks.fast_deploy_frame', new_callable=AsyncMock) as fast_deploy:
        response = await async_client.post(
            f'/api/frames/{frame.id}/set_next_scene',
            json={'sceneId': 'other', 'state': {'index': 7}, 'fastDeploy': True})

    assert response.status_code == 200, response.text
    assert response.json()['message'] == 'Scene applied'
    fast_deploy.assert_awaited_once()
    assert await redis.get(f'frame:{frame.id}:active_scene') in (b'other', 'other')
    assert json.loads(await redis.get(_states_key(frame))) == {'other': {'index': 7}}


@pytest.mark.asyncio
async def test_a_render_pull_with_presses_hands_them_to_the_scene(async_client, no_auth_client, db, redis, monkeypatch):
    """A thin client's buttons ride its render pull (POST): the renderer gets
    the edges, and what the scene heard of them lands in the frame log."""
    from app.models.log import Log

    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene()]
    db.add(frame)
    db.commit()
    calls: list = []

    async def fake_render(frame_arg, width, height, **kwargs):
        calls.append(kwargs)
        if kwargs.get('device_input'):
            kwargs['scene_logs'].extend([
                '{"event":"event:open","origin":"system","payload":{}}',
                '{"event":"event:gpio","origin":"driver","payload":{"label":"B","action":"down"}}',
                '{"event":"event:button","origin":"driver","payload":{"label":"B","action":"press"}}',
                '{"event":"render:done","sceneId":"slides"}',
                'scene "Slides" initialized',
            ])
        return bytes((0, 0, 0, 255)) * (width * height), None, None

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', fake_render)
    tap = {'nowMs': 9_000, 'edges': [
        {'label': 'B', 'action': 'down', 'atMs': 8_000, 'wake': True},
        {'label': 'B', 'action': 'up', 'atMs': 8_090, 'pin': -1, 'extra': 'dropped'},
    ]}
    response = await no_auth_client.post(f'/api/frames/{frame.id}/embedded/render', json=tap, headers=auth(frame))
    assert response.status_code == 200, response.text
    assert response.content[:4] == b'FOSB'
    assert calls[-1]['device_input'] == {'nowMs': 9_000, 'edges': [
        {'label': 'B', 'action': 'down', 'atMs': 8_000, 'wake': True},
        {'label': 'B', 'action': 'up', 'atMs': 8_090, 'pin': -1},
    ]}
    lines = [row.line for row in db.query(Log).filter(Log.frame_id == frame.id).all()]
    assert any('"event:button"' in line for line in lines)
    assert any('"event:gpio"' in line for line in lines)
    assert not any('event:open' in line or 'render:done' in line or 'initialized' in line for line in lines)

    # An ordinary pull (GET) carries none, and logs none.
    before = db.query(Log).filter(Log.frame_id == frame.id).count()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200
    assert calls[-1]['device_input'] is None
    assert db.query(Log).filter(Log.frame_id == frame.id).count() == before


@pytest.mark.asyncio
async def test_a_custom_event_for_a_pico_waits_for_its_next_pull(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """The board has no runtime to hand a scene event to: it is held, the
    board is asked to pull, and that pull runs it in the scene once."""
    from app.models.log import Log

    frame = await pico_spectra_frame(async_client, db)
    frame.scenes = [_slideshow_scene()]
    db.add(frame)
    db.commit()

    with patch('app.api.frames._forward_frame_request', new_callable=AsyncMock, return_value='OK') as forward:
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/wiggle', json={'times': 3}, headers={'content-type': 'application/json'})
        assert response.status_code == 200, response.text
        # Held here; the board is asked to render, and pulls it.
        assert forward.await_args.kwargs['path'] == '/event/render'
        assert forward.await_args.kwargs['json_body'] == {}
        # Said over HTTP, `button` is a scene event too.
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/button', json={'label': 'A'}, headers={'content-type': 'application/json'})
        assert response.status_code == 200, response.text

    calls: list = []

    async def fake_render(frame_arg, width, height, **kwargs):
        calls.append(kwargs)
        if kwargs.get('control_events'):
            kwargs['scene_logs'].append('{"event":"event:wiggle","origin":"http:admin","payload":{"times":3}}')
        return bytes((0, 0, 0, 255)) * (width * height), None, None

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', fake_render)
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert calls[-1]['control_events'] == [
        {'name': 'wiggle', 'payload': {'times': 3}, 'origin': 'http:admin'},
        {'name': 'button', 'payload': {'label': 'A'}, 'origin': 'http:admin'},
    ]
    lines = [row.line for row in db.query(Log).filter(Log.frame_id == frame.id).all()]
    assert any('event:wiggle' in line for line in lines)

    # Once.
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200
    assert calls[-1]['control_events'] is None


@pytest.mark.asyncio
async def test_a_pull_turned_away_keeps_the_held_events(async_client, no_auth_client, db, redis, monkeypatch):
    from app.api.embedded_device import hold_thin_client_event
    from app.utils.embedded_render import RenderQueueFull

    frame = await pico_spectra_frame(async_client, db)
    await hold_thin_client_event(redis, frame, 'first', {})

    async def queue_full(frame_arg, width, height, **kwargs):
        raise RenderQueueFull()

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', queue_full)
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 503
    await hold_thin_client_event(redis, frame, 'second', {})

    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', scene_renderer(calls))
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200
    assert [event['name'] for event in calls[-1]['control_events']] == ['first', 'second']


@pytest.mark.asyncio
async def test_held_events_keep_the_newest(async_client, db, redis):
    from app.api.embedded_device import MAX_THIN_CLIENT_EVENTS, _take_thin_client_events, hold_thin_client_event

    frame = await pico_spectra_frame(async_client, db)
    for index in range(MAX_THIN_CLIENT_EVENTS + 5):
        await hold_thin_client_event(redis, frame, f'e{index}', {'index': index})
    events = await _take_thin_client_events(redis, frame)
    assert len(events) == MAX_THIN_CLIENT_EVENTS
    assert events[0]['name'] == 'e5' and events[-1]['name'] == f'e{MAX_THIN_CLIENT_EVENTS + 4}'
    assert await _take_thin_client_events(redis, frame) == []


@pytest.mark.asyncio
async def test_a_render_pull_takes_only_edges_it_can_time(async_client, no_auth_client, db, monkeypatch):
    frame = await pico_spectra_frame(async_client, db)
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', scene_renderer(calls))
    url = f'/api/frames/{frame.id}/embedded/render'

    edges = [
        {'label': 'A', 'action': 'down', 'atMs': 100},
        {'label': 'A', 'action': 'press', 'atMs': 100},     # not an edge
        {'label': 'A', 'action': 'up', 'atMs': 5_000},      # after the board's now
        {'label': 'A', 'action': 'up', 'atMs': -1},
        {'label': 'A', 'action': 'up', 'atMs': True},
        {'label': '<b>', 'action': 'up', 'atMs': 200},
        {'label': 'A', 'action': 'up'},
        'A',
    ] + [{'label': 'C', 'action': 'down', 'atMs': 1} for _ in range(40)]
    response = await no_auth_client.post(url, json={'nowMs': 1_000, 'edges': edges}, headers=auth(frame))
    assert response.status_code == 200, response.text
    kept = calls[-1]['device_input']['edges']
    assert kept[0] == {'label': 'A', 'action': 'down', 'atMs': 100}
    assert len(kept) == 32 and all(edge['label'] == 'C' for edge in kept[1:])

    # Nothing it can time is an ordinary render.
    response = await no_auth_client.post(url, json={'nowMs': 1_000, 'edges': []}, headers=auth(frame))
    assert response.status_code == 200
    assert calls[-1]['device_input'] is None

    for body in ([], {'edges': []}, {'nowMs': 'soon', 'edges': []}, {'nowMs': 1, 'edges': {}}):
        response = await no_auth_client.post(url, json=body, headers=auth(frame))
        assert response.status_code == 400, body
    response = await no_auth_client.post(url, content=b'{not json', headers=auth(frame))
    assert response.status_code == 400
    response = await no_auth_client.post(url, content=b'x' * (17 * 1024), headers=auth(frame))
    assert response.status_code == 413
    response = await no_auth_client.post(url, json={'nowMs': 1, 'edges': []})
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_scene_state_event_for_a_local_render_frame_is_only_forwarded(async_client, db, redis):
    # An ESP32-S3 rendering on-device holds its own state; the backend store
    # is not its memory. (Firmware from before the command queue, so the
    # event is pushed rather than queued; either way the store stays empty.)
    frame = await device_frame(async_client, db)
    frame.scenes = [_slideshow_scene()]
    frame.embedded = {**frame.embedded, 'lastBoot': {'frameosVersion': '2026.10.4'}}
    db.add(frame)
    db.commit()

    with patch('app.api.frames._forward_frame_request', new_callable=AsyncMock, return_value='OK') as forward:
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setSceneState',
            json={'sceneId': 'slides', 'state': {'index': 5}},
            headers={'content-type': 'application/json'})

    assert response.status_code == 200, response.text
    forward.assert_awaited_once()
    assert await redis.get(_states_key(frame)) is None


@pytest.mark.asyncio
async def test_ota_manifest_404_for_a_pico_frame(async_client, no_auth_client, db):
    """The pico UF2 is provisioning-only. Listing it as the frame's release
    image must not make an OTA image appear — whatever platform is named."""
    frame = await pico_spectra_frame(async_client, db)
    release = release_with('esp32-s3-generic')
    release['assets'].append(release_asset('frameos-2026.9.2-pico-2w.uf2', 800_000))
    listing, text = patch_release(release)

    with listing, text:
        for query in ('', '?platform=pico-2w', '?platform=esp32-s3-generic'):
            response = await no_auth_client.get(
                f'/api/frames/{frame.id}/embedded/ota/manifest{query}', headers=auth(frame))
            assert response.status_code == 404, response.text
            assert response.json()['detail'] == 'ota_image_not_published'
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/download', headers=auth(frame))
        assert response.status_code == 404
        assert response.json()['detail'] == 'ota_image_not_published'


@pytest.mark.asyncio
async def test_render_end_to_end_wasm_scene(async_client, no_auth_client, db):
    """Full path: real Node subprocess hosting the wasm scene runtime.

    Runs only where the toolchain exists (node on PATH + the emscripten
    bundle built by frameos/tools/build_wasm.sh) — CI's docker images and
    dev checkouts that ran build_wasm.sh.
    """
    import json as jsonlib
    from pathlib import Path

    from app.utils.embedded_render import thin_client_renderer_available

    if not thin_client_renderer_available():
        pytest.skip('node + wasm bundle not available')
    # The fixture's source, not e2e/generated/scenes.json: that file is the
    # last e2e run's build output (gitignored), and a run filtered to other
    # scenes leaves it without this one.
    fixture = Path(__file__).resolve().parents[4] / 'e2e' / 'scenes' / 'dataGradient.json'
    gradient = [jsonlib.loads(fixture.read_text())]

    frame = await device_frame(async_client, db)
    frame.scenes = gradient
    db.add(frame)
    db.commit()

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    body = response.content
    assert body[:4] == b'FOSB'
    version, pixel_format, width, height, _ = struct.unpack('<BBHHH', body[4:12])
    assert (width, height) == (800, 480)
    payload = body[12:]
    assert len(payload) == (width // 8) * height
    # A gradient dithers to a genuine mix of black and white — nothing like
    # the diagnostic card's near-uniform white field.
    ones = sum(bin(byte).count('1') for byte in payload[:4800])
    total_bits = 4800 * 8
    assert 0.05 < ones / total_bits < 0.95


def bmp_bytes(size=(4, 2), color='white') -> bytes:
    from PIL import Image

    out = io.BytesIO()
    Image.new('RGB', size, color).save(out, format='BMP')
    return out.getvalue()


@pytest.mark.asyncio
async def test_image_push_requires_device_auth(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    other = await device_frame(async_client, db)
    url = f'/api/frames/{frame.id}/embedded/image'
    assert (await no_auth_client.post(url, content=bmp_bytes())).status_code == 401
    assert (await no_auth_client.post(url, content=bmp_bytes(), headers=auth(other))).status_code == 401


@pytest.mark.asyncio
async def test_image_push_is_what_get_image_serves(async_client, no_auth_client, db, redis):
    """A deep-sleeping ESP32 cannot be pulled from: once it pushes, the image
    route serves the push and never tries the frame."""
    from app.api import frames as frames_api

    frame = await device_frame(async_client, db)
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/image?scene_id=scene-1',
        content=bmp_bytes((4, 2), 'red'),
        headers={**auth(frame), 'Content-Type': 'image/bmp'},
    )
    assert response.status_code == 200, response.text
    assert response.json()['sceneId'] == 'scene-1'
    cached = await redis.get(frames_api._frame_image_cache_key(frame.id))
    assert cached.startswith(b'\x89PNG')
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'scene-1'

    pull = AsyncMock(side_effect=AssertionError('a pushing frame is not pulled'))
    with patch('app.api.frames._fetch_frame_http_bytes', pull):
        image = await async_client.get(f'/api/frames/{frame.id}/image?t=123')
    assert image.status_code == 200
    assert image.content == cached
    pull.assert_not_called()


@pytest.mark.asyncio
async def test_image_push_rejects_what_is_not_an_image(async_client, no_auth_client, db, redis):
    from app.api import frames as frames_api

    frame = await device_frame(async_client, db)
    url = f'/api/frames/{frame.id}/embedded/image'
    assert (await no_auth_client.post(url, content=b'', headers=auth(frame))).status_code == 400
    response = await no_auth_client.post(url, content=b'not a bitmap', headers=auth(frame))
    assert response.status_code == 400
    assert await redis.get(frames_api._frame_image_cache_key(frame.id)) is None
    assert await redis.get(frames_api._frame_image_pushed_key(frame.id)) is None


@pytest.mark.asyncio
async def test_image_push_is_rate_limited(async_client, no_auth_client, db, redis):
    from app.api.frames import EMBEDDED_IMAGE_PUSHES_PER_MINUTE

    frame = await device_frame(async_client, db)
    url = f'/api/frames/{frame.id}/embedded/image'
    body = bmp_bytes()
    for _ in range(EMBEDDED_IMAGE_PUSHES_PER_MINUTE):
        assert (await no_auth_client.post(url, content=body, headers=auth(frame))).status_code == 200
    assert (await no_auth_client.post(url, content=body, headers=auth(frame))).status_code == 429


@pytest.mark.asyncio
async def test_scenes_requires_device_auth(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes')
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_scenes_returns_payload_with_etag(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    frame.scenes = [{
        'id': 'scene-1',
        'name': 'Clock',
        'nodes': [],
        'edges': [],
        'settings': {'refreshInterval': 60},
    }]
    db.add(frame)
    db.commit()

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/scenes', headers=auth(frame))
    assert response.status_code == 200, response.text
    etag = response.headers['etag']
    assert etag.startswith('"') and etag.endswith('"')
    scenes = response.json()
    assert len(scenes) == 1
    assert scenes[0]['id'] == 'scene-1'

    # Unchanged payload + If-None-Match → 304 (device polls every render)
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/scenes',
        headers={**auth(frame), 'If-None-Match': etag})
    assert response.status_code == 304

    # Changed scenes → new ETag + fresh payload
    frame.scenes = [{**frame.scenes[0], 'name': 'Clock v2'}]
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/scenes',
        headers={**auth(frame), 'If-None-Match': etag})
    assert response.status_code == 200
    assert response.headers['etag'] != etag
    assert response.json()[0]['name'] == 'Clock v2'


@pytest.mark.asyncio
async def test_scenes_patch_sends_only_what_changed(async_client, no_auth_client, db, redis):
    frame = await device_frame(async_client, db)
    scene = {'id': 'a', 'name': 'A', 'nodes': [], 'edges': []}
    other = {'id': 'b', 'name': 'B', 'nodes': [], 'edges': []}
    frame.scenes = [scene, other]
    db.commit()
    url = f'/api/frames/{frame.id}/embedded/scenes?patch=1'

    # A first pull is the whole list; the backend remembers what it served.
    first = await no_auth_client.get(url, headers=auth(frame))
    assert isinstance(first.json(), list)
    etag = first.headers['etag']

    # One scene changes: only it travels, with the order of the whole set.
    frame.scenes = [scene, {**other, 'name': 'B2'}]
    db.commit()
    response = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': etag})
    assert response.status_code == 200
    body = response.json()
    assert body['patch'] is True
    assert body['base'] == etag
    assert body['order'] == ['a', 'b']
    assert [item['name'] for item in body['put']] == ['B2']
    new_etag = response.headers['etag']
    assert new_etag != etag

    # The patched set is what is remembered: removing a scene patches too.
    frame.scenes = [scene]
    db.commit()
    response = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': new_etag})
    assert response.json() == {'patch': True, 'base': new_etag, 'order': ['a'], 'put': []}

    # Older firmware does not ask; a set this backend did not serve gets it all.
    plain = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/scenes',
        headers={**auth(frame), 'If-None-Match': etag})
    assert isinstance(plain.json(), list)
    unknown = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': '"nope"'})
    assert isinstance(unknown.json(), list)


@pytest.mark.asyncio
async def test_a_pull_made_again_gets_the_same_answer(async_client, no_auth_client, db, redis):
    """A board with no room on /state for an answer asks again from the same
    base, to read it in memory sized by the first answer (fos_scenes.c
    `held`). The second answer must be the first one: when serving the first
    moved what the backend remembered, the second was the whole list, bigger
    than the board made room for, and it refused the set (the SenseCAP's
    layout push, 2026-11-28)."""
    frame = await device_frame(async_client, db)
    a = {'id': 'a', 'name': 'A', 'nodes': [], 'edges': []}
    b = {'id': 'b', 'name': 'B', 'nodes': [], 'edges': []}
    c = {'id': 'c', 'name': 'C', 'nodes': [], 'edges': []}
    frame.scenes = [a, b, c]
    db.commit()
    url = f'/api/frames/{frame.id}/embedded/scenes?patch=1'
    held = (await no_auth_client.get(url, headers=auth(frame))).headers['etag']

    frame.scenes = [a, {**b, 'name': 'B laid out'}, c]
    db.commit()
    first = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': held})
    again = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': held})
    assert first.json()['patch'] is True
    assert again.content == first.content
    assert again.headers['etag'] == first.headers['etag']

    # The set changes again before the board took either: still a patch
    # against what it holds, and against the set it was served in between.
    frame.scenes = [{**a, 'name': 'A laid out'}, {**b, 'name': 'B laid out'}, c]
    db.commit()
    later = (await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': held})).json()
    assert later['patch'] is True and later['base'] == held
    assert [item['name'] for item in later['put']] == ['A laid out', 'B laid out']
    between = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': first.headers['etag']})
    assert [item['name'] for item in between.json()['put']] == ['A laid out']


@pytest.mark.asyncio
async def test_what_a_backend_before_kept_still_patches(async_client, no_auth_client, db, redis):
    """One remembered set, as a backend before 2026.11.17 kept it: the pull
    after an upgrade is still a patch."""
    from app.api.embedded_device import SERVED_SCENES_KEY, _scene_hash

    frame = await device_frame(async_client, db)
    a = {'id': 'a', 'name': 'A', 'nodes': [], 'edges': []}
    frame.scenes = [a, {'id': 'b', 'name': 'B2', 'nodes': [], 'edges': []}]
    db.commit()
    await redis.set(SERVED_SCENES_KEY.format(frame.id),
                    json.dumps({'etag': '"old"', 'hashes': {'a': _scene_hash(a), 'b': 'x'}}))
    url = f'/api/frames/{frame.id}/embedded/scenes?patch=1'
    body = (await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': '"old"'})).json()
    assert body['patch'] is True and [item['name'] for item in body['put']] == ['B2']


@pytest.mark.asyncio
async def test_a_preview_patches_in_one_scene_and_keeps_the_list(async_client, no_auth_client, db, redis):
    """The editor's preview goes to an ESP32 as its saved scenes with the
    previewed one in them: one scene put, the list kept. Served alone, the
    bundle's patch named only its own scenes, so the frame dropped every other
    one, and an Activate of a saved scene while the preview stood found
    nothing. Its Discard takes the one scene out again."""
    frame = await device_frame(async_client, db)
    a = {'id': 'a', 'name': 'A', 'nodes': [], 'edges': []}
    b = {'id': 'b', 'name': 'B', 'nodes': [], 'edges': []}
    frame.scenes = [a, b]
    db.commit()
    url = f'/api/frames/{frame.id}/embedded/scenes?patch=1'
    first = await no_auth_client.get(url, headers=auth(frame))
    etag = first.headers['etag']

    preview = {'id': 'p', 'name': 'Preview me', 'nodes': [], 'edges': []}
    with patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock, return_value=False):
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes', json={'scenes': [preview], 'sceneId': 'p'}
        )
    assert response.status_code == 200, response.text
    pulled = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': etag})
    body = pulled.json()
    assert body['patch'] is True
    assert body['order'] == ['a', 'b', 'p']
    assert body['put'] == [preview]

    # An edited saved scene previewed: the edit in its place, nothing else.
    edited = {**b, 'name': 'B edited'}
    with patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock, return_value=False):
        await async_client.post(f'/api/frames/{frame.id}/event/uploadScenes', json={'scenes': [edited], 'sceneId': 'b'})
    again = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': pulled.headers['etag']})
    body = again.json()
    assert body['order'] == ['a', 'b']
    assert body['put'] == [edited]

    # Discard: the saved list again, the saved b back in place.
    assert (await async_client.delete(f'/api/frames/{frame.id}/scene_preview')).status_code == 200
    discarded = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': again.headers['etag']})
    assert discarded.json() == {'patch': True, 'base': again.headers['etag'], 'order': ['a', 'b'], 'put': [b]}


@pytest.mark.asyncio
async def test_scenes_patch_never_sends_every_scene_as_one(async_client, no_auth_client, db, redis):
    frame = await device_frame(async_client, db)
    frame.scenes = [{'id': 'a', 'name': 'A', 'nodes': [], 'edges': []}]
    db.commit()
    url = f'/api/frames/{frame.id}/embedded/scenes?patch=1'
    first = await no_auth_client.get(url, headers=auth(frame))
    frame.scenes = [{'id': 'a', 'name': 'A2', 'nodes': [], 'edges': []}]
    db.commit()
    response = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': first.headers['etag']})
    assert isinstance(response.json(), list)


@pytest.mark.asyncio
async def test_settings_returns_scene_required_service_settings(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    frame.scenes = [{
        'id': 'scene-1',
        'name': 'Service Scene',
        'nodes': [
            {'type': 'app', 'data': {'keyword': 'data/openaiImage'}},
            {'type': 'app', 'data': {'keyword': 'data/unsplash'}},
            {'type': 'app', 'data': {'keyword': 'data/haSensor'}},
        ],
        'edges': [],
        'settings': {'refreshInterval': 60},
    }]
    db.add_all([
        frame,
        Settings(project_id=frame.project_id, key='openAI', value={'apiKey': 'sk-frame', 'backendApiKey': 'sk-backend'}),
        Settings(project_id=frame.project_id, key='unsplash', value={'accessKey': 'unsplash-key'}),
        Settings(project_id=frame.project_id, key='homeAssistant', value={'accessToken': 'not-for-esp'}),
    ])
    db.commit()

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))

    assert response.status_code == 200, response.text
    payload = response.json()
    frame_object = payload.pop('frame')
    payload.pop('schedule')  # covered by test_settings_includes_schedule_and_utc_offset
    assert set(payload.pop('serviceKeys')['scenes']['scene-1']) == {'homeAssistant', 'openAI', 'unsplash'}
    # The registry's fields only: the plane's own `backendApiKey` never ships
    # (docs/service-keys.md "What a frame may get").
    groups = {
        'homeAssistant': {'accessToken': 'not-for-esp'},
        'openAI': {'apiKey': 'sk-frame'},
        'unsplash': {'accessKey': 'unsplash-key'},
    }
    assert payload == {**groups, 'serviceSettings': groups}
    assert frame_object['name'] == 'ESP32 Frame'


@pytest.mark.asyncio
async def test_settings_pull_follows_the_granted_set(async_client, no_auth_client, db):
    """The pull used to hard-code four groups. It is the granted set now (the
    same walk frame.json ships): a group outside the old four that the
    owner's scene declares flows through; a group a store-origin scene
    declares reaches the device only once the owner granted it."""
    frame = await device_frame(async_client, db)
    frame.scenes = [
        {
            'id': 'own-scene',
            'name': 'Own scene',
            'nodes': [{'type': 'app', 'data': {'keyword': 'ownApp'}}],
            'edges': [],
            'apps': {'ownApp': {'sources': {
                'app.ts': 'export function get() {}',
                'config.json': json.dumps({'name': 'Own app', 'settings': ['frameOS']}),
            }}},
        },
        {
            'id': 'store-unsplash',
            'name': 'Store scene',
            'origin': {'storeSceneId': 'abc', 'href': 'https://store/x', 'version': 1},
            'nodes': [{'type': 'app', 'data': {'keyword': 'data/unsplash'}}],
            'edges': [],
        },
    ]
    frame.service_setting_groups = []
    db.add_all([
        frame,
        Settings(project_id=frame.project_id, key='frameOS', value={'apiKey': 'gallery-key'}),
        Settings(project_id=frame.project_id, key='unsplash', value={'accessKey': 'unsplash-key'}),
        Settings(project_id=frame.project_id, key='openAI', value={'apiKey': 'never-declared'}),
    ])
    db.commit()

    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    payload = response.json()
    payload.pop('frame')
    payload.pop('schedule')
    service_keys = payload.pop('serviceKeys')
    # The groups by name for firmware that reads them, and at the top level
    # for firmware that knows six (docs/service-keys.md "On the wire").
    assert payload == {'frameOS': {'apiKey': 'gallery-key'}, 'serviceSettings': {'frameOS': {'apiKey': 'gallery-key'}}}
    assert service_keys['scenes'] == {'own-scene': {'frameOS': 'frameOS'}, 'store-unsplash': {'unsplash': None}}
    assert service_keys['keys'] == {'frameOS': {'service': 'frameOS', 'values': {'apiKey': 'gallery-key'}}}

    frame.service_setting_groups = ['unsplash']
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    payload = response.json()
    payload.pop('frame')
    payload.pop('schedule')
    service_keys = payload.pop('serviceKeys')
    groups = {'frameOS': {'apiKey': 'gallery-key'}, 'unsplash': {'accessKey': 'unsplash-key'}}
    assert payload == {**groups, 'serviceSettings': groups}
    assert service_keys['scenes']['store-unsplash'] == {'unsplash': 'unsplash'}


@pytest.mark.asyncio
async def test_settings_pull_sends_any_service_by_name(async_client, no_auth_client, db):
    """A service the registry does not know reaches the board in
    `serviceSettings` and `serviceKeys`; one named like a key of the document
    stays out of the top level, where old firmware reads its six."""
    frame = await device_frame(async_client, db)
    frame.scenes = [{
        'id': 'weather',
        'nodes': [{'type': 'app', 'data': {'keyword': 'acme'}}],
        'edges': [],
        'apps': {'acme': {'sources': {
            'app.ts': 'export function get() {}',
            'config.json': json.dumps({'name': 'Acme', 'settings': ['acmeWeather', 'frame']}),
        }}},
    }]
    db.add_all([
        frame,
        Settings(project_id=frame.project_id, key='acmeWeather', value={'apiKey': 'acme-1'}),
        Settings(project_id=frame.project_id, key='frame', value={'apiKey': 'odd-1'}),
    ])
    db.commit()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    payload = response.json()
    assert payload['serviceSettings'] == {'acmeWeather': {'apiKey': 'acme-1'}, 'frame': {'apiKey': 'odd-1'}}
    assert payload['acmeWeather'] == {'apiKey': 'acme-1'}
    assert 'apiKey' not in payload['frame']  # the frame settings, not the service
    assert payload['serviceKeys']['scenes'] == {'weather': {'acmeWeather': 'acmeWeather', 'frame': 'frame'}}


@pytest.mark.asyncio
async def test_render_answers_503_with_retry_after_when_the_queue_is_full(
    async_client, no_auth_client, db, monkeypatch
):
    from app.utils.embedded_render import RenderQueueFull

    frame = await device_frame(async_client, db)
    frame.scenes = [{'id': 'scene-1', 'name': 'Busy', 'nodes': [], 'edges': []}]
    db.add(frame)
    db.commit()

    async def queue_full(frame_arg, width, height, **kwargs):
        raise RenderQueueFull()

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', queue_full)

    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 503, response.text
    assert response.headers['Retry-After'] == '5'


@pytest.mark.asyncio
async def test_settings_includes_live_frame_settings(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    frame.name = 'Kitchen'
    frame.scaling_mode = 'contain'
    frame.render_scale = 1.5
    frame.timezone = None  # deterministic utcOffsetMinutes
    frame.device_config = {
        **(frame.device_config or {}),
        'renderMode': 'remote',
        'deepSleep': True,
        'wakeSchedule': False,
    }
    # The colours this panel really shows, which the device's packer dithers to.
    measured = {'name': 'Measured', 'colors': ['#1a1a1a', '#f0f0e8', '#e6c619', '#b0251c', '#2a4f9e', '#3b6e3b']}
    frame.palette = measured
    db.add(frame)
    db.commit()

    admin_auth = normalize_frame_admin_auth(frame.frame_admin_auth)
    # Every embedded frame is created with a generated device login and its
    # own self-signed certificate; both reach a stock release image through
    # this poll, because neither fits on a USB console line.
    expected_admin_auth = {
        'enabled': True,
        'user': admin_auth['user'],
        'pass': admin_auth['pass'],
    }
    expected_tls = {
        'enable': True,
        'port': 8443,
        'cert': frame.https_proxy['certs']['server'],
        'key': frame.https_proxy['certs']['server_key'],
    }

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert response.json()['frame'] == {
        'name': 'Kitchen',
        'renderMode': 'remote',  # thin client — string form fos_settings.c parses
        'deepSleep': True,
        'wakeSchedule': False,
        # The optional power keys (deepSleepOnBattery, wakeCheckSeconds,
        # batteryPin, batteryDivider) are present-only: absent from
        # device_config means absent from the poll, so the device's own
        # (console-provisioned) values are never clobbered by defaults.
        # No timezone set on the frame: no timeZone / timeZoneData either,
        # so a zone the console gave the board stays (an empty name is UTC
        # to the firmware).
        'utcOffsetMinutes': 0,
        'rotate': 0,
        'scalingMode': 'contain',
        'renderScale': 1.5,
        'frameSettingsOnScreen': True,
        'colors': {},
        'palette': measured,
        'maxHttpResponseBytes': 4 * 1024 * 1024,
        'adminAuth': expected_admin_auth,
        'tls': expected_tls,
    }

    # Defaults: local render on PSRAM boards, power flags off, and an unset
    # scaling mode falls back to the embedded default "cover"; the render
    # scale is automatic (0), the firmware works it out from its panel
    frame.scaling_mode = None
    frame.render_scale = 0
    frame.palette = None
    frame.device_config = {
        key: value
        for key, value in (frame.device_config or {}).items()
        if key not in ('renderMode', 'deepSleep', 'wakeSchedule')
    }
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['frame'] == {
        'name': 'Kitchen',
        'renderMode': 'local',
        'deepSleep': False,
        'wakeSchedule': False,
        'utcOffsetMinutes': 0,
        'rotate': 0,
        'scalingMode': 'cover',
        'renderScale': 0.0,
        'frameSettingsOnScreen': True,
        'colors': {},
        'palette': {},  # the panel's own table
        'maxHttpResponseBytes': 4 * 1024 * 1024,
        'adminAuth': expected_admin_auth,
        'tls': expected_tls,
    }


@pytest.mark.asyncio
async def test_settings_carry_the_buzzer_pin_only_when_set(async_client, no_auth_client, db):
    """The button chirp's buzzer is present-only like the battery wiring: a
    frame whose console preset gave it GPIO45 keeps it until the backend holds
    a value, and -1 (the GPIO section's way to silence it) travels as -1."""
    frame = await device_frame(async_client, db)
    base_config = {
        key: value
        for key, value in (frame.device_config or {}).items()
        if key not in ('buzzerPin', 'buzzer_pin')
    }
    frame.device_config = base_config
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert 'buzzerPin' not in response.json()['frame']

    assert 'buzzerToneHz' not in response.json()['frame']

    # Either spelling: a USB-console provisioning writes snake_case.
    for stored, sent in ({'buzzerPin': 45}, 45), ({'buzzer_pin': -1}, -1):
        frame.device_config = {**base_config, **stored}
        db.add(frame)
        db.commit()
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
        assert response.json()['frame']['buzzerPin'] == sent

    # The pitch travels the same way, only once the backend holds one.
    frame.device_config = {**base_config, 'buzzerPin': 45, 'buzzerToneHz': 2700}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['frame']['buzzerToneHz'] == 2700


@pytest.mark.asyncio
async def test_settings_carry_the_microphone_pins_only_when_set(async_client, no_auth_client, db):
    """The PDM microphone's pins (docs/voice-chat.md) are present-only like
    the buzzer: a board whose preset gave it 42/41/38 keeps them until the
    backend holds a value, each pin on its own, and -1 travels as -1."""
    frame = await device_frame(async_client, db)
    mic_keys = ('micClkPin', 'mic_clk_pin', 'micDataPin', 'mic_data_pin', 'micPwrPin', 'mic_pwr_pin')
    base_config = {key: value for key, value in (frame.device_config or {}).items() if key not in mic_keys}
    frame.device_config = base_config
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    for key in ('micClkPin', 'micDataPin', 'micPwrPin'):
        assert key not in response.json()['frame']

    # Either spelling, each pin on its own.
    frame.device_config = {**base_config, 'micClkPin': 42, 'mic_data_pin': 41, 'micPwrPin': -1}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['frame']['micClkPin'] == 42
    assert response.json()['frame']['micDataPin'] == 41
    assert response.json()['frame']['micPwrPin'] == -1


@pytest.mark.asyncio
async def test_settings_carry_the_status_led_only_when_set(async_client, no_auth_client, db):
    """The status LED (fos_led.c) is present-only like the buzzer: the board
    keeps its preset's LED until the backend holds a value; the type travels
    only as one of the contract's three names."""
    frame = await device_frame(async_client, db)
    led_keys = ('ledPin', 'led_pin', 'ledType', 'led_type')
    base_config = {key: value for key, value in (frame.device_config or {}).items() if key not in led_keys}
    frame.device_config = base_config
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert 'ledPin' not in response.json()['frame']
    assert 'ledType' not in response.json()['frame']

    frame.device_config = {**base_config, 'led_pin': 6, 'ledType': 'gpio_inverted'}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['frame']['ledPin'] == 6
    assert response.json()['frame']['ledType'] == 'gpio_inverted'

    # A type outside the enum never reaches the board.
    frame.device_config = {**base_config, 'ledPin': -1, 'ledType': 'rgb'}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['frame']['ledPin'] == -1
    assert 'ledType' not in response.json()['frame']


@pytest.mark.asyncio
async def test_settings_carry_the_click_sounds_only_when_set(async_client, no_auth_client, db):
    """The sounds of a tap and a press (click_sounds): present-only, and only
    as one of the contract's modes."""
    frame = await device_frame(async_client, db)
    base_config = {
        key: value for key, value in (frame.device_config or {}).items() if key not in ('clickSounds', 'click_sounds')
    }
    for config, expected in (
        (base_config, None),
        ({**base_config, 'click_sounds': 'silent'}, 'silent'),
        ({**base_config, 'clickSounds': 'normal'}, 'normal'),
        ({**base_config, 'clickSounds': 'loud'}, None),
    ):
        frame.device_config = config
        db.add(frame)
        db.commit()
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
        assert response.status_code == 200, response.text
        assert response.json()['frame'].get('clickSounds') == expected


@pytest.mark.asyncio
async def test_settings_carry_auto_rotate_only_when_set(async_client, no_auth_client, db):
    """Auto-rotate by the accelerometer (auto_rotate): present-only, a bool."""
    frame = await device_frame(async_client, db)
    base_config = {
        key: value for key, value in (frame.device_config or {}).items() if key not in ('autoRotate', 'auto_rotate')
    }
    for config, expected in (
        (base_config, None),
        ({**base_config, 'auto_rotate': True}, True),
        ({**base_config, 'autoRotate': False}, False),
        ({**base_config, 'autoRotate': 'yes'}, None),
    ):
        frame.device_config = config
        db.add(frame)
        db.commit()
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
        assert response.status_code == 200, response.text
        assert response.json()['frame'].get('autoRotate') == expected


@pytest.mark.asyncio
async def test_settings_carry_the_sleep_mark_only_when_set(async_client, no_auth_client, db):
    """The moon over a sleeping frame's picture (sleep_mark): present-only, a bool."""
    frame = await device_frame(async_client, db)
    base_config = {
        key: value for key, value in (frame.device_config or {}).items() if key not in ('sleepMark', 'sleep_mark')
    }
    for config, expected in (
        (base_config, None),
        ({**base_config, 'sleepMark': False}, False),
        ({**base_config, 'sleep_mark': True}, True),
        ({**base_config, 'sleepMark': 'off'}, None),
    ):
        frame.device_config = config
        db.add(frame)
        db.commit()
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
        assert response.status_code == 200, response.text
        assert response.json()['frame'].get('sleepMark') == expected


@pytest.mark.asyncio
async def test_settings_carry_the_cpu_mode_only_when_set(async_client, no_auth_client, db):
    """The chip's clock (cpu_mode) is present-only: unset, the board runs its
    own rule (160 MHz on e-paper, 240 on an LCD or touch panel), and a value
    travels only as one of the contract's three names."""
    frame = await device_frame(async_client, db)
    base_config = {
        key: value for key, value in (frame.device_config or {}).items() if key not in ('cpuMode', 'cpu_mode')
    }
    frame.device_config = base_config
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert 'cpuMode' not in response.json()['frame']

    frame.device_config = {**base_config, 'cpu_mode': 'performance'}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['frame']['cpuMode'] == 'performance'

    frame.device_config = {**base_config, 'cpuMode': 'turbo'}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert 'cpuMode' not in response.json()['frame']


@pytest.mark.asyncio
async def test_settings_carry_the_epaper_waveform_only_when_set(async_client, no_auth_client, db):
    """The experimental e-paper waveform (docs/epaper-waveforms.md) is
    present-only: unset, the panel runs its own, and a value travels only as
    one of the table's ids."""
    frame = await device_frame(async_client, db)
    base_config = {
        key: value for key, value in (frame.device_config or {}).items()
        if key not in ('epaperWaveform', 'epaper_waveform')
    }
    for config, expected in (
        (base_config, None),
        ({**base_config, 'epaper_waveform': 'fastwave'}, 'fastwave'),
        ({**base_config, 'epaperWaveform': 'spectra6-fast'}, 'spectra6-fast'),
        ({**base_config, 'epaperWaveform': 'turbo'}, None),
    ):
        frame.device_config = config
        db.add(frame)
        db.commit()
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
        assert response.status_code == 200, response.text
        assert response.json()['frame'].get('epaperWaveform') == expected


@pytest.mark.asyncio
async def test_settings_carry_the_epaper_waveform_options_only_when_held(async_client, no_auth_client, db):
    """The waveform's options (docs/epaper-waveforms.md "Options") are text the
    board reads: present-only, trimmed, at most the contract's 128 characters,
    and an emptied one travels as "" so the board lets an older text go."""
    frame = await device_frame(async_client, db)
    base_config = {
        key: value for key, value in (frame.device_config or {}).items()
        if key not in ('epaperWaveformOptions', 'epaper_waveform_options')
    }
    missing = object()
    for config, expected in (
        (base_config, missing),
        ({**base_config, 'epaperWaveformOptions': ' stock_every=100 stock_quiet_ms=1000 '},
         'stock_every=100 stock_quiet_ms=1000'),
        ({**base_config, 'epaper_waveform_options': 'pulse_white=8'}, 'pulse_white=8'),
        ({**base_config, 'epaperWaveformOptions': 'made_up=1 and words'}, 'made_up=1 and words'),
        ({**base_config, 'epaperWaveformOptions': ''}, ''),
        ({**base_config, 'epaperWaveformOptions': 'x' * 129}, missing),
        ({**base_config, 'epaperWaveformOptions': 100}, missing),
    ):
        frame.device_config = config
        db.add(frame)
        db.commit()
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
        assert response.status_code == 200, response.text
        assert response.json()['frame'].get('epaperWaveformOptions', missing) == expected


@pytest.mark.asyncio
async def test_settings_carry_what_a_console_line_cannot(async_client, no_auth_client, db):
    """The three settings a stock release image can only learn from this poll:
    the HTTP response cap (kilobyte-scale integer, but read once at boot), the
    board's own admin login, and its HTTPS listener + PEM material."""
    frame = await device_frame(async_client, db)
    frame.max_http_response_bytes = 512 * 1024
    frame.frame_admin_auth = {'enabled': True, 'user': 'kitchen', 'pass': 's3cret'}
    frame.https_proxy = {
        'enable': True,
        'port': 9443,
        'certs': {
            'server': '-----BEGIN CERTIFICATE-----\nserver\n-----END CERTIFICATE-----\n',
            'server_key': '-----BEGIN EC PRIVATE KEY-----\nkey\n-----END RSA PRIVATE KEY-----\n',
            'client_ca': '-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----\n',
        },
    }
    db.add(frame)
    db.commit()

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    settings = response.json()['frame']
    assert settings['maxHttpResponseBytes'] == 512 * 1024
    assert settings['adminAuth'] == {'enabled': True, 'user': 'kitchen', 'pass': 's3cret'}
    assert settings['tls'] == {
        'enable': True,
        'port': 9443,
        'cert': '-----BEGIN CERTIFICATE-----\nserver\n-----END CERTIFICATE-----\n',
        'key': '-----BEGIN EC PRIVATE KEY-----\nkey\n-----END RSA PRIVATE KEY-----\n',
        # The client CA is the backend's business, never the device's.
    }

    # The device refuses admin auth enabled without credentials, so the
    # backend must not ask for it either.
    frame.frame_admin_auth = {'enabled': True, 'user': 'kitchen', 'pass': ''}
    frame.https_proxy = {'enable': False, 'certs': {}}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    settings = response.json()['frame']
    assert settings['adminAuth'] == {'enabled': False, 'user': 'kitchen', 'pass': ''}
    assert settings['tls'] == {'enable': False, 'port': 8443, 'cert': '', 'key': ''}


@pytest.mark.asyncio
async def test_settings_includes_schedule_and_utc_offset(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    frame.schedule = {
        'events': [
            {'id': 'a', 'minute': 0, 'hour': 7, 'weekday': 8,
             'event': 'setCurrentScene', 'payload': {'sceneId': 'morning'}},
        ]
    }
    frame.timezone = 'UTC'
    db.add(frame)
    db.commit()

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body['schedule'] == frame.schedule
    assert body['frame']['utcOffsetMinutes'] == 0

    # A real zone produces its current offset; UTC+ zones are positive.
    frame.timezone = 'Etc/GMT-2'  # POSIX sign convention: this is UTC+2
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['frame']['utcOffsetMinutes'] == 120
    # Firmware from 2026.8.34 installs the zone itself, from its name and
    # the tzdata slice beside it.
    assert response.json()['frame']['timeZone'] == 'Etc/GMT-2'
    assert response.json()['frame']['timeZoneData']['timezones']

    # No schedule → explicit null, so the device clears a stored one.
    frame.schedule = None
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['schedule'] is None


@pytest.mark.asyncio
async def test_settings_schedule_leaves_out_what_the_panel_switched_off(async_client, no_auth_client, db):
    # fos_schedule.c reads no switch: an entry that is off, or every entry of
    # a schedule that is off, is left out (the cloud's scheduleDevicePayload).
    frame = await device_frame(async_client, db)
    on = {'id': 'a', 'minute': 0, 'hour': 7, 'weekday': 0, 'event': 'render', 'payload': {}}
    off = {'id': 'b', 'minute': 0, 'hour': 8, 'weekday': 0, 'event': 'render', 'payload': {}, 'disabled': True}
    frame.schedule = {'disabled': False, 'events': [{**on, 'disabled': False}, off]}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['schedule'] == {'events': [on]}

    frame.schedule = {'disabled': True, 'events': [on, off]}
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['schedule'] == {'events': []}


@pytest.mark.asyncio
async def test_settings_etag_supports_cheap_polling(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    etag = response.headers['etag']
    assert etag.startswith('"') and etag.endswith('"')

    # Unchanged payload + If-None-Match → 304 (device polls between renders)
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings',
        headers={**auth(frame), 'If-None-Match': etag})
    assert response.status_code == 304
    assert response.headers['etag'] == etag

    # A settings change → new ETag + fresh payload
    frame.name = 'Renamed'
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/settings',
        headers={**auth(frame), 'If-None-Match': etag})
    assert response.status_code == 200
    assert response.headers['etag'] != etag
    assert response.json()['frame']['name'] == 'Renamed'
    # A frame has no interval: a board renders when its scene says.
    assert 'interval' not in response.json()['frame']


@pytest.mark.asyncio
async def test_ota_manifest_relays_the_published_release(async_client, no_auth_client, db):
    """The backend builds nothing: the manifest is the GitHub release's, for
    the flash layout the device names, with the download pointed back here."""
    frame = await device_frame(async_client, db)
    listing, text = patch_release(release_with('esp32-s3-generic'))

    with listing, text:
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest?platform=esp32-s3-generic',
            headers=auth(frame))

    assert response.status_code == 200, response.text
    manifest = response.json()
    assert manifest['platform'] == 'esp32-s3-generic'
    assert manifest['version'] == '2026.9.2'
    assert manifest['size'] == 700
    assert manifest['minisig'] == MINISIG_TEXT
    # The download names the version the manifest signed for, so a release
    # published in between cannot swap the image under it.
    assert manifest['downloadUrl'] == (
        f'/api/frames/{frame.id}/embedded/ota/download?platform=esp32-s3-generic&version=2026.9.2'
    )
    # Legacy identifier for firmware from before the signed release OTA: it
    # compares the sha against the image it last applied, so a stable
    # per-release token is what moves those boards onto the release image.
    import hashlib
    assert manifest['sha256'] == hashlib.sha256(b'2026.9.2:esp32-s3-generic').hexdigest()
    assert response.headers['cache-control'] == 'private, max-age=300'


@pytest.mark.asyncio
async def test_ota_manifest_serves_the_layout_the_device_asks_for(async_client, no_auth_client, db):
    """Firmware since the signed release OTA names its own flash layout, and
    that — not the backend's idea of the board — picks the image."""
    frame = await device_frame(async_client, db)
    listing, text = patch_release(release_with('esp32-s3-generic', 'esp32-s3-16mb'))

    with listing, text:
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest?platform=esp32-s3-16mb',
            headers=auth(frame))

    assert response.status_code == 200, response.text
    manifest = response.json()
    assert manifest['platform'] == 'esp32-s3-16mb'
    assert manifest['size'] == 701  # the -16mb app image, not the generic one
    assert manifest['downloadUrl'].endswith('platform=esp32-s3-16mb&version=2026.9.2')


@pytest.mark.asyncio
async def test_ota_manifest_without_a_platform_uses_the_frames_layout(async_client, no_auth_client, db):
    """Older firmware sends no platform. The fallback resolves the frame's
    own release image — and with no listing to consult it is the generic one
    for the chip, which for an 8MB S3 IS its layout."""
    frame = await device_frame(async_client, db)
    frame.embedded = {**(frame.embedded or {}), 'flashSize': '16MB'}
    db.add(frame)
    db.commit()

    listing, text = patch_release(release_with('esp32-s3-generic', 'esp32-s3-16mb'))
    with listing, text:
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest', headers=auth(frame))

    assert response.status_code == 200, response.text
    # embedded_release_firmware_for_frame is called without a published-asset
    # listing here, so it can only offer the generic image for the chip.
    assert response.json()['platform'] == 'esp32-s3-generic'


@pytest.mark.asyncio
async def test_ota_manifest_rejects_an_unknown_platform(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    listing, text = patch_release(release_with('esp32-s3-generic'))

    with listing, text:
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest?platform=esp32-s9-mega',
            headers=auth(frame))

    assert response.status_code == 400
    assert response.json()['detail'] == 'invalid_platform'


@pytest.mark.asyncio
async def test_ota_manifest_404_when_the_release_has_no_app_image(async_client, no_auth_client, db):
    """A release from before the per-layout OTA images: nothing to install."""
    frame = await device_frame(async_client, db)
    release = {
        'tag_name': RELEASE_TAG,
        'assets': [release_asset('frameos-2026.9.2-esp32-s3-generic.bin', 900)],
    }
    listing, text = patch_release(release)

    with listing, text:
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest?platform=esp32-s3-generic',
            headers=auth(frame))

    assert response.status_code == 404
    assert response.json()['detail'] == 'ota_image_not_published'


@pytest.mark.asyncio
async def test_ota_manifest_409_for_an_unsigned_release(async_client, no_auth_client, db):
    """The device verifies against the release key baked into every image, so
    an app image without its .minisig is one it could never install."""
    frame = await device_frame(async_client, db)
    listing, text = patch_release(release_with('esp32-s3-generic', minisig=False))

    with listing, text:
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest?platform=esp32-s3-generic',
            headers=auth(frame))

    assert response.status_code == 409
    assert response.json()['detail'] == 'unsigned_release'


@pytest.mark.asyncio
async def test_ota_manifest_502_when_github_is_unreachable(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    listing, text = patch_release(None)

    with listing, text:
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest?platform=esp32-s3-generic',
            headers=auth(frame))

    assert response.status_code == 502
    assert response.json()['detail'] == 'release_lookup_failed'


@pytest.mark.asyncio
async def test_ota_download_streams_the_release_app_image(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    image = b'\xe9' + b'\x5a' * 63
    requested: list[tuple[str, str | None]] = []

    def handler(request):
        requested.append((str(request.url), request.headers.get('range')))
        return httpx.Response(200, content=image,
                              headers={'content-length': str(len(image))})

    listing, text = patch_release(release_with('esp32-s3-generic'))
    with listing, text, mocked_httpx(handler):
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/download?platform=esp32-s3-generic',
            headers=auth(frame))

    assert response.status_code == 200, response.text
    assert response.content == image
    assert response.headers['content-type'] == 'application/octet-stream'
    assert response.headers['accept-ranges'] == 'bytes'
    assert response.headers['x-frameos-image-name'] == 'frameos-2026.9.2-esp32-s3-generic-app.bin'
    assert requested == [
        ('https://github.com/FrameOS/frameos/releases/download/v2026.9.2/'
         'frameos-2026.9.2-esp32-s3-generic-app.bin', None),
    ]


@pytest.mark.asyncio
async def test_ota_download_forwards_a_range_request(async_client, no_auth_client, db):
    """Firmware from before the signed release OTA resumes its download in
    512 KB ranges; it must keep updating, or it never reaches the release
    image at all."""
    frame = await device_frame(async_client, db)
    forwarded: list[str | None] = []

    def handler(request):
        forwarded.append(request.headers.get('range'))
        return httpx.Response(
            206,
            content=b'\x5a' * 16,
            headers={'content-length': '16', 'content-range': 'bytes 0-15/64'},
        )

    listing, text = patch_release(release_with('esp32-s3-generic'))
    with listing, text, mocked_httpx(handler):
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/download?platform=esp32-s3-generic',
            headers={**auth(frame), 'Range': 'bytes=0-15'})

    assert response.status_code == 206, response.text
    assert response.content == b'\x5a' * 16
    assert response.headers['content-range'] == 'bytes 0-15/64'
    assert forwarded == ['bytes=0-15']


@pytest.mark.asyncio
async def test_ota_routes_require_device_auth(async_client, no_auth_client, db):
    frame = await device_frame(async_client, db)
    for path in ('ota/manifest', 'ota/download'):
        response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/{path}')
        assert response.status_code == 401, path
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/{path}',
            headers={'Authorization': 'Bearer wrong-key'})
        assert response.status_code == 401, path


def _unpack_levels(packed: bytes, width: int, height: int, bits: int) -> list[int]:
    """Every pixel's packed index, for the sub-byte formats."""
    per_byte = 8 // bits
    row = (width + per_byte - 1) // per_byte
    mask = (1 << bits) - 1
    return [
        (packed[y * row + (x // per_byte)] >> (8 - bits - (x % per_byte) * bits)) & mask
        for y in range(height) for x in range(width)
    ]


@pytest.mark.parametrize('pixel_format,bits,fill', [
    (FOS_PIXEL_1BPP, 1, (128, 128, 128)),
    # Between the 85 and 170 levels: nearest-colour picks one flat level.
    (FOS_PIXEL_2BPP_GRAY, 2, (128, 128, 128)),
    (FOS_PIXEL_4BPP_GRAY, 4, (128, 128, 128)),
    # Halfway between the palette's white and yellow.
    (FOS_PIXEL_2BPP_BWYR, 2, (232, 222, 163)),
    (FOS_PIXEL_4BPP_7COLOR, 4, (232, 222, 163)),
    (FOS_PIXEL_4BPP_SPECTRA6, 4, (188, 190, 96)),
])
def test_packers_dither_a_flat_field(pixel_format, bits, fill):
    """A flat off-palette field must come out as a mix, not one flat level.

    The thin-client packers used to quantize to the nearest colour, which
    turned gradients and photos into hard bands on the panel — the on-device
    renderers Floyd-Steinberg dither before packing, and these must match.
    """
    from PIL import Image

    from app.api.embedded_device import pack_image_for_panel

    width, height = 64, 16
    packed = pack_image_for_panel(Image.new('RGB', (width, height), fill), pixel_format)
    levels = _unpack_levels(packed, width, height, bits)
    assert len(set(levels)) > 1, 'flat field quantized to a single level — dithering is gone'


def test_rgb565_packer_writes_little_endian_words():
    """The LCD's format is the colour itself: one 5/6/5 word per pixel, low
    byte first, the way the ESP32's LCD peripheral scans its frame buffer."""
    from PIL import Image

    from app.api.embedded_device import pack_image_for_panel
    from app.tasks.embedded_firmware import FOS_PIXEL_RGB565, embedded_buffer_size

    image = Image.new('RGB', (3, 1))
    image.putdata([(255, 0, 0), (0, 255, 0), (0, 0, 255)])
    packed = pack_image_for_panel(image, FOS_PIXEL_RGB565)
    assert len(packed) == embedded_buffer_size(3, 1, FOS_PIXEL_RGB565) == 6
    assert packed == bytes([0x00, 0xF8, 0xE0, 0x07, 0x1F, 0x00])
    white = pack_image_for_panel(Image.new('RGB', (2, 2), (255, 255, 255)), FOS_PIXEL_RGB565)
    assert white == b'\xff' * 8


def test_dual_1bpp_dithers_a_flat_field():
    from PIL import Image

    from app.api.embedded_device import pack_image_for_panel

    width, height = 64, 16
    # Halfway between black and red: must mix the two planes, not pick one.
    packed = pack_image_for_panel(
        Image.new('RGB', (width, height), (128, 0, 0)), FOS_PIXEL_DUAL_1BPP_RED)
    plane = len(packed) // 2
    black_bits = sum(bin(byte).count('1') for byte in packed[:plane])
    red_bits = sum(bin(byte).count('1') for byte in packed[plane:])
    total = plane * 8
    assert 0 < black_bits < total
    assert 0 < red_bits < total


def test_spectra6_packer_skips_the_missing_palette_index():
    """Index 4 is a hole in the Spectra 6 wire palette — never emit it."""
    from PIL import Image

    from app.api.embedded_device import SPECTRA6_PALETTE, pack_image_for_panel

    width, height = 60, 4
    image = Image.new('RGB', (width, height))
    colors = [rgb for rgb in SPECTRA6_PALETTE if max(rgb) <= 255]
    for x in range(width):
        for y in range(height):
            image.putpixel((x, y), colors[(x * len(colors)) // width])
    levels = _unpack_levels(
        pack_image_for_panel(image, FOS_PIXEL_4BPP_SPECTRA6), width, height, 4)
    assert 4 not in levels
    assert set(levels) == {0, 1, 2, 3, 5, 6}


@pytest.mark.asyncio
async def test_settings_carry_the_gpio_button_map_when_the_backend_holds_one(async_client, no_auth_client, db):
    """The Settings panel's GPIO buttons used to change nothing on a
    provisioned board: the pull left the map to the USB console. The cloud
    pushes the same list through set_settings; the pull now carries it as
    `gpioButtons`, present only when the backend holds a map (an E1004
    whose map was corrected in Settings, 2026-10-12)."""
    frame = await device_frame(async_client, db)
    frame.gpio_buttons = None
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert 'gpioButtons' not in response.json()['frame']

    frame.gpio_buttons = [{'pin': 3, 'label': 'RIGHT'}, {'pin': 4, 'label': 'LEFT'}, {'pin': 5, 'label': 'REFRESH'}]
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert response.json()['frame']['gpioButtons'] == [
        {'pin': 3, 'label': 'RIGHT'},
        {'pin': 4, 'label': 'LEFT'},
        {'pin': 5, 'label': 'REFRESH'},
    ]


@pytest.mark.asyncio
async def test_settings_carry_the_event_map_when_the_backend_holds_one(async_client, no_auth_client, db):
    """The frame's event map (docs/events.md "Event map") rides the pull as
    `eventMap`, like the buttons: only when the backend holds one, so a board
    running its preset's own map keeps it until the owner edits it; an empty
    list clears the board's."""
    frame = await device_frame(async_client, db)
    frame.event_map = None
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert 'eventMap' not in response.json()['frame']

    rule = {'event': 'button', 'match': {'label': 'LEFT', 'action': 'longPress'}, 'emit': 'setCurrentScene', 'as': {'direction': 'prev'}}
    frame.event_map = [rule, {'event': 'button', 'as': 'not a rule'}]
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert response.json()['frame']['eventMap'] == [rule]

    frame.event_map = []
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.json()['frame']['eventMap'] == []


@pytest.mark.asyncio
async def test_a_render_for_the_board_is_told_its_panel(async_client, db):
    # The panel's name says its size ("EPD_10in3"), which the runtime's
    # automatic render scale goes by (frameos/render_scale.nim): the render
    # here draws at the scale the board would.
    from app.api.embedded_device import thin_client_frame_json

    frame = await device_frame(async_client, db)
    frame.device = "waveshare.EPD_10in3"
    assert thin_client_frame_json(frame, 8)["panel"] == "waveshare.EPD_10in3"
    frame.device = ""
    assert "panel" not in thin_client_frame_json(frame, 8)


@pytest.mark.asyncio
async def test_a_usb_disk_render_is_told_its_displays_inks(async_client, db):
    # A picture dithered to Spectra 6's inks is fitted to them, as every
    # Spectra 6 panel's is (docs/usb-disk.md "Colors").
    from app.api.embedded_device import thin_client_frame_json

    frame = await device_frame(async_client, db)
    frame.device = "samsung.em32dx_usb_thin"
    assert thin_client_frame_json(frame, 9)["inks"] == "spectra6"
    frame.device_config = {**(frame.device_config or {}), "usbInks": "rgb"}
    assert "inks" not in thin_client_frame_json(frame, 9)
    frame.device = "usb.disk"
    frame.device_config = {}
    assert "inks" not in thin_client_frame_json(frame, 9)
    frame.device_config = {"usbInks": "spectra6"}
    assert thin_client_frame_json(frame, 9)["inks"] == "spectra6"


@pytest.mark.asyncio
async def test_ota_manifest_offers_a_required_stop_first(async_client, no_auth_client, db):
    """docs/upgrade-stops.md: a board that last booted below a required stop
    of the `esp32` component is offered the stop, by its own tag, and the
    latest release once it runs it."""
    frame = await device_frame(async_client, db)
    frame.embedded = {**(frame.embedded or {}), 'lastBoot': {'frameosVersion': '2026.9.0'}}
    db.commit()
    latest = release_with('esp32-s3-generic', tag='v2026.9.2')
    latest['assets'].append(release_asset('upgrade-stops.json', 200))
    stop = release_with('esp32-s3-generic', tag='v2026.9.1')
    listing, text = patch_release(latest)
    stops = patch('app.api.firmware_release._fetch_upgrade_stops_asset', new_callable=AsyncMock, return_value={
        'stops': [{'version': '2026.9.1', 'components': ['esp32'], 'reason': 'Moves the state partition.'}],
    })
    tagged = patch('app.api.firmware_release._fetch_release_by_version', new_callable=AsyncMock, return_value=stop)

    with listing, text, stops, tagged:
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest?platform=esp32-s3-generic', headers=auth(frame))
        assert response.status_code == 200, response.text
        assert response.json()['version'] == '2026.9.1'
        assert response.json()['downloadUrl'].endswith('&version=2026.9.1')

        frame.embedded = {**frame.embedded, 'lastBoot': {'frameosVersion': '2026.9.1'}}
        db.commit()
        response = await no_auth_client.get(
            f'/api/frames/{frame.id}/embedded/ota/manifest?platform=esp32-s3-generic', headers=auth(frame))
        assert response.json()['version'] == '2026.9.2'
