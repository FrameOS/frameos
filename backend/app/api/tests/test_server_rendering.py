"""Rendering on the server (docs/server-rendering.md), on the self-hosted
backend: the render pull's ETag, which scene it draws, and the picture drawn
before a sleeping frame wakes."""

import base64
import hashlib
import json
import os
import shutil
import struct
import time
import zlib
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import unquote

import pytest
from PIL import Image

from app.api.embedded_device import prerender_thin_client
from app.api.virtual_frame import apply_virtual_scene_state, get_virtual_scene_states
from app.models.frame import Frame
from app.models.log import process_log
from app.tasks.embedded_firmware import is_thin_client_frame
from app.utils import server_render
from app.utils.embedded_render import SceneRender, render_scene, thin_client_renderer_available
from app.utils.frame_commands import enqueue_frame_command
from app.utils.server_render import (
    PRERENDER_MAX_SKEW_SECONDS,
    epoch_ms,
    etag_matches,
    fosb_delta_runs,
    fosb_etag,
    fosb_reads_v2,
    fosb_v2,
    prerender_lead_seconds,
    prerender_usable,
)

from .test_embedded_device import auth, device_frame


SCENES = [
    {
        'id': 'clock',
        'name': 'Clock',
        'nodes': [],
        'edges': [],
        'fields': [{'name': 'label', 'type': 'string', 'value': 'hi', 'access': 'public'}],
    },
    {'id': 'photos', 'name': 'Photos', 'nodes': [], 'edges': [], 'fields': []},
]


def recording_renderer(calls: list, rgba_pixel=(0, 0, 0, 255), state=None):
    """Stands in for the node + wasm render: records each call's keyword
    arguments and answers one flat-colour frame and the state it ended with."""
    async def fake_render(frame_arg, width, height, **kwargs):
        calls.append(kwargs)
        return bytes(rgba_pixel) * (width * height), state, None

    return fake_render


async def refusing_render(frame_arg, width, height, **kwargs):
    raise AssertionError('the pull rendered although a kept picture fit')


async def server_rendered_frame(async_client, db, **device_config) -> Frame:
    """An ESP32-S3 set to render on the server, with two scenes."""
    frame = await device_frame(async_client, db)
    frame.device_config = {**(frame.device_config or {}), 'renderMode': 'remote', **device_config}
    frame.scenes = SCENES
    db.add(frame)
    db.commit()
    assert is_thin_client_frame(frame)
    return frame


def asleep_until(db, frame: Frame, seconds: float) -> int:
    """Put the frame to sleep with its next render `seconds` from now; the
    render time in epoch milliseconds."""
    wake = datetime.utcnow() + timedelta(seconds=seconds)
    frame.next_wake_at = wake
    frame.next_render_at = wake
    db.add(frame)
    db.commit()
    return epoch_ms(wake)


# ------------------------------------------------------------------ ETag


@pytest.mark.asyncio
async def test_the_pull_carries_an_etag_and_answers_304_for_the_picture_shown(
    async_client, no_auth_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer([]))
    url = f'/api/frames/{frame.id}/embedded/render'

    first = await no_auth_client.get(url, headers=auth(frame))
    assert first.status_code == 200, first.text
    etag = first.headers['etag']
    assert etag == fosb_etag(first.content)
    assert len(etag) == 34 and etag.startswith('"') and etag.endswith('"')
    assert first.headers['cache-control'] == 'no-store'

    same = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': etag})
    assert same.status_code == 304
    assert same.content == b''
    assert same.headers['etag'] == etag

    # A board showing something else gets the bitmap.
    other = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': '"0123456789abcdef0123456789abcdef"'})
    assert other.status_code == 200
    assert other.content == first.content


@pytest.mark.asyncio
async def test_the_diagnostic_card_is_answered_304_too(async_client, no_auth_client, db, redis, monkeypatch):
    frame = await device_frame(async_client, db)  # no scenes: the card

    def card(_frame, width, height):
        return Image.new('RGB', (width, height), (255, 255, 255))

    monkeypatch.setattr('app.api.embedded_device.embedded_diagnostic_image', card)
    url = f'/api/frames/{frame.id}/embedded/render'
    first = await no_auth_client.get(url, headers=auth(frame))
    assert first.status_code == 200
    again = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': first.headers['etag']})
    assert again.status_code == 304


def test_etag_matching_reads_weak_lists_and_star():
    etag = '"abc"'
    assert etag_matches('"abc"', etag)
    assert etag_matches('W/"abc"', etag)
    assert etag_matches('"zzz", "abc"', etag)
    assert etag_matches('*', etag)
    assert not etag_matches('"abd"', etag)
    assert not etag_matches(None, etag)
    assert not etag_matches('', etag)


# ------------------------------------------------------------ which scene


@pytest.mark.asyncio
async def test_the_pull_draws_the_scene_the_board_is_on_and_remembers_it(
    async_client, no_auth_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', params={'scene': 'photos'}, headers=auth(frame))
    assert response.status_code == 200
    assert calls[-1]['scene_id'] == 'photos'
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'photos'


@pytest.mark.asyncio
async def test_a_switch_the_board_has_not_taken_yet_is_the_backends(
    async_client, no_auth_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    # The workspace switched to Photos; the queued switch still waits for the
    # board, which pulls still saying it is on the clock.
    await redis.set(f'frame:{frame.id}:active_scene', 'photos')
    enqueue_frame_command(db, frame, 'set_current_scene', {'scene_id': 'photos'})
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', params={'scene': 'clock'}, headers=auth(frame))
    assert response.status_code == 200
    assert calls[-1]['scene_id'] == 'photos'
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'photos'


@pytest.mark.asyncio
async def test_a_scene_the_frame_does_not_have_is_not_drawn(async_client, no_auth_client, db, redis, monkeypatch):
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', params={'scene': 'gone'}, headers=auth(frame))
    assert response.status_code == 200
    assert calls[-1]['scene_id'] == 'clock'
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'clock'


# -------------------------------------------------- drawn before the wake


@pytest.mark.asyncio
async def test_a_picture_drawn_before_the_wake_is_the_pulls_once(
    async_client, no_auth_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    as_of_ms = asleep_until(db, frame, 30)
    calls: list = []
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer(calls, state={'sceneId': 'clock', 'state': {'label': 'drawn ahead'}}),
    )

    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True
    # Drawn as of the wake, the scene's clock set to it.
    assert calls[-1]['now_ms'] == as_of_ms
    assert calls[-1]['scene_id'] == 'clock'
    # Its state waits for the pull: nothing is the scene's until it is shown.
    assert 'clock' not in await get_virtual_scene_states(redis, frame)

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', refusing_render)
    url = f'/api/frames/{frame.id}/embedded/render'
    response = await no_auth_client.get(url, params={'scene': 'clock'}, headers=auth(frame))
    assert response.status_code == 200, response.text
    assert response.content[:4] == b'FOSB'
    assert (await get_virtual_scene_states(redis, frame))['clock'] == {'label': 'drawn ahead'}

    # Used once: the next pull renders.
    calls.clear()
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    again = await no_auth_client.get(url, params={'scene': 'clock'}, headers=auth(frame))
    assert again.status_code == 200
    assert len(calls) == 1
    assert 'now_ms' not in calls[0] or calls[0]['now_ms'] is None


@pytest.mark.asyncio
async def test_a_tone_drawn_before_the_wake_sounds_at_the_wake(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """A reminder due at the wake (docs/tones.md): the pre-render's tone goes
    out with the picture it was drawn with, and not with the next one."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    as_of_ms = asleep_until(db, frame, 30)
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'tones': '2093:120,0:40,3136:240'}),
    )
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer([]))
    url = f'/api/frames/{frame.id}/embedded/render'
    woke = await no_auth_client.get(url, params={'scene': 'clock'}, headers=auth(frame))
    assert woke.status_code == 200
    assert woke.headers['x-frameos-tone'] == '2093:120,0:40,3136:240'
    after = await no_auth_client.get(url, params={'scene': 'clock'}, headers=auth(frame))
    assert 'x-frameos-tone' not in after.headers


@pytest.mark.asyncio
async def test_a_state_written_since_it_was_drawn_sends_the_pull_to_render(
    async_client, no_auth_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    as_of_ms = asleep_until(db, frame, 30)
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer([]))
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True

    # The workspace sets a field while the frame sleeps.
    await apply_virtual_scene_state(redis, frame, 'clock', {'label': 'new'})

    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/render', params={'scene': 'clock'}, headers=auth(frame))
    assert response.status_code == 200
    assert len(calls) == 1
    assert calls[0]['scene_states']['clock'] == {'label': 'new'}


@pytest.mark.asyncio
async def test_another_scene_or_a_held_event_sends_the_pull_to_render(
    async_client, no_auth_client, db, redis, monkeypatch
):
    from app.api.embedded_device import hold_thin_client_event

    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    url = f'/api/frames/{frame.id}/embedded/render'

    # The board took a key press while asleep and woke on another scene.
    as_of_ms = asleep_until(db, frame, 30)
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer([]))
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    await no_auth_client.get(url, params={'scene': 'photos'}, headers=auth(frame))
    assert [call['scene_id'] for call in calls] == ['photos']

    # An event held since: the pull runs it, so it renders.
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer([]))
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True
    await hold_thin_client_event(redis, frame, 'next', {})
    calls.clear()
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    await no_auth_client.get(url, params={'scene': 'clock'}, headers=auth(frame))
    assert len(calls) == 1
    assert [event['name'] for event in calls[0]['control_events']] == ['next']


@pytest.mark.asyncio
async def test_nothing_is_drawn_ahead_for_a_frame_that_is_awake_or_has_an_event_waiting(
    async_client, db, redis, monkeypatch
):
    from app.api.embedded_device import hold_thin_client_event

    frame = await server_rendered_frame(async_client, db)
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    now_ms = int(time.time() * 1000)

    # Awake: no wake to draw for.
    assert await prerender_thin_client(db, redis, frame, now_ms + 30_000) is False
    # Asleep, but for another wake than the job's.
    as_of_ms = asleep_until(db, frame, 30)
    assert await prerender_thin_client(db, redis, frame, as_of_ms + 60_000) is False
    # An event waits: the pull at the wake must hear it.
    await hold_thin_client_event(redis, frame, 'next', {})
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is False
    assert calls == []


@pytest.mark.asyncio
async def test_a_frame_that_renders_itself_is_not_drawn_ahead(async_client, db, redis, monkeypatch):
    frame = await device_frame(async_client, db)  # an S3 rendering locally
    frame.scenes = SCENES
    db.add(frame)
    db.commit()
    as_of_ms = asleep_until(db, frame, 30)
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is False
    assert calls == []


def test_a_kept_picture_fits_only_its_fingerprint_revision_and_time():
    now_ms = 1_800_000_000_000
    record = {'asOfMs': now_ms, 'fingerprint': 'f', 'revision': 3}
    assert prerender_usable(record, fingerprint='f', revision=3, now_ms=now_ms)
    assert prerender_usable(record, fingerprint='f', revision=3, now_ms=now_ms + PRERENDER_MAX_SKEW_SECONDS * 1000)
    assert not prerender_usable(record, fingerprint='f', revision=3, now_ms=now_ms + PRERENDER_MAX_SKEW_SECONDS * 1000 + 1)
    assert not prerender_usable(record, fingerprint='f', revision=3, now_ms=now_ms - PRERENDER_MAX_SKEW_SECONDS * 1000 - 1)
    assert not prerender_usable(record, fingerprint='g', revision=3, now_ms=now_ms)
    assert not prerender_usable(record, fingerprint='f', revision=4, now_ms=now_ms)
    assert not prerender_usable({'fingerprint': 'f', 'revision': 3}, fingerprint='f', revision=3, now_ms=now_ms)


def test_the_lead_is_twice_the_last_render_plus_ten_seconds_within_bounds():
    assert prerender_lead_seconds(None) == 20
    assert prerender_lead_seconds(2_000) == 20
    assert prerender_lead_seconds(10_000) == 30
    assert prerender_lead_seconds(30_000) == 70
    assert prerender_lead_seconds(60_000) == 90


@pytest.mark.asyncio
async def test_a_sleep_line_queues_the_drawing_lead_seconds_before_the_render(
    async_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:server_render_ms', 20_000)  # lead 50 s
    queued: list = []

    async def fake_enqueue(function, **kwargs):
        queued.append((function, kwargs))
        return object()

    monkeypatch.setattr(redis, 'enqueue_job', fake_enqueue, raising=False)
    render_at = int(time.time()) + 900
    await process_log(db, redis, frame, {'event': 'sleep', 'wakeInSeconds': 895, 'nextRenderAt': render_at})

    assert len(queued) == 1
    function, kwargs = queued[0]
    assert function == 'prerender_thin_client'
    assert kwargs['id'] == frame.id
    assert kwargs['as_of_ms'] == render_at * 1000
    assert kwargs['_job_id'] == f'prerender:{frame.id}:{render_at * 1000}'
    assert int(kwargs['_defer_until'].timestamp()) == render_at - 50


@pytest.mark.asyncio
async def test_a_sleep_line_from_a_frame_that_renders_itself_queues_nothing(async_client, db, redis, monkeypatch):
    frame = await device_frame(async_client, db)
    queued: list = []

    async def fake_enqueue(function, **kwargs):
        queued.append(function)
        return object()

    monkeypatch.setattr(redis, 'enqueue_job', fake_enqueue, raising=False)
    await process_log(db, redis, frame, {'event': 'sleep', 'wakeInSeconds': 900})
    assert queued == []


@pytest.mark.asyncio
async def test_a_sleep_shorter_than_the_lead_is_drawn_at_once(async_client, db, redis, monkeypatch):
    frame = await server_rendered_frame(async_client, db)
    queued: list = []

    async def fake_enqueue(function, **kwargs):
        queued.append(kwargs)
        return object()

    monkeypatch.setattr(redis, 'enqueue_job', fake_enqueue, raising=False)
    await process_log(db, redis, frame, {'event': 'sleep', 'wakeInSeconds': 10})
    assert len(queued) == 1
    assert '_defer_until' not in queued[0]


# ---------------------------------------------------------------- clock


@pytest.mark.asyncio
async def test_the_harness_tells_the_scene_the_time_it_is_drawn_for(tmp_path, monkeypatch):
    """The render harness shifts Date.now before the wasm module is made, so
    the runtime's clock (emscripten's `_emscripten_date_now`) reads `nowMs`.
    A stand-in module reports the clock it saw instead of rendering."""
    if shutil.which('node') is None:
        pytest.skip('node not available')
    (tmp_path / 'frameos.wasm').write_bytes(b'\0asm')
    (tmp_path / 'frameos.js').write_text(
        'export default async function createFrameOS() {\n'
        '  const seen = String(Date.now())\n'
        '  return { ccall: (name) => (name === "frameos_wasm_last_error" ? "clock " + seen : false) }\n'
        '}\n'
    )
    monkeypatch.setenv('FRAMEOS_WASM_DIR', str(tmp_path))
    frame = Frame(id=1, name='clock', scenes=[{'id': 's', 'name': 's', 'nodes': [], 'edges': []}])
    as_of_ms = 1_893_456_000_000  # 2030-01-01
    shifted = await render_scene(frame, 16, 16, now_ms=as_of_ms, timeout=20)
    assert shifted.rgba is None
    assert shifted.error is not None and shifted.error.startswith('init failed: clock ')
    seen = int(shifted.error.removeprefix('init failed: clock '))
    assert abs(seen - as_of_ms) < 10_000

    plain = await render_scene(frame, 16, 16, timeout=20)
    assert plain.error is not None
    assert abs(int(plain.error.removeprefix('init failed: clock ')) - time.time() * 1000) < 10_000


def test_the_scene_fetch_child_is_not_given_the_shifted_clock():
    """The scene's HTTP runs in a child Node (FETCH_CHILD_SCRIPT, spawned by
    process.execPath -e): a process of its own with the real clock, so TLS
    certificates are judged at the real time."""
    harness = os.path.join(os.path.dirname(__file__), '..', '..', '..', 'tools', 'embedded_wasm_render.mjs')
    source = open(harness).read()
    shift = source.index('Date.now = () => realNow() + offsetMs')
    assert "spawnSync(process.execPath, ['-e', FETCH_CHILD_SCRIPT]" in source
    assert 'Date.now' not in source[source.index('const FETCH_CHILD_SCRIPT'):source.index('// Set once the request has been read')]
    assert shift > source.index('const request = JSON.parse(await readStdin())')
    assert shift < source.index('const Module = await createFrameOS(')


def test_the_lead_constants_match_the_spec():
    spec = open(os.path.join(os.path.dirname(__file__), '..', '..', '..', '..', 'docs', 'server-rendering.md')).read()
    assert 'at least 20 s and at most 90 s' in spec
    assert 'within 120 s of the time it was drawn for' in spec
    assert (server_render.PRERENDER_LEAD_MIN_SECONDS, server_render.PRERENDER_LEAD_MAX_SECONDS) == (20, 90)
    assert server_render.PRERENDER_MAX_SKEW_SECONDS == 120


# ------------------------------------------------------- an S3 board end to end


@pytest.mark.asyncio
async def test_a_xiao_ee02_rendered_on_the_server_pulls_its_13_inch_spectra_6_picture(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """The board the switch was asked for (issue #706): an ESP32-S3 with the
    13.3" Spectra 6 panel. Its settings pull says remote, and its render pull
    is the panel's native 1200x1600 in the 4-bit Spectra 6 format."""
    import struct

    from app.api.embedded_device import embedded_frame_settings
    from app.tasks.embedded_firmware import FOS_PIXEL_4BPP_SPECTRA6, embedded_provisioning_plan

    response = await async_client.post('/api/frames/new', json={
        'name': 'EE02',
        'frame_host': '',
        'server_host': 'localhost',
        'mode': 'embedded',
        'platform': 'esp32-s3',
        'device_config': {'hardwarePreset': 'seeed_xiao_ee02', 'renderMode': 'remote'},
    })
    assert response.status_code == 200, response.text
    frame = db.get(Frame, response.json()['frame']['id'])
    frame.scenes = SCENES
    db.add(frame)
    db.commit()
    assert is_thin_client_frame(frame)
    assert embedded_frame_settings(frame)['renderMode'] == 'remote'
    plan = embedded_provisioning_plan(frame)
    assert {'key': 'render_mode', 'value': 'remote'}.items() <= next(
        setting for setting in plan['settings'] if setting['key'] == 'render_mode').items()

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer([]))
    pulled = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert pulled.status_code == 200, pulled.text
    _version, pixel_format, width, height, _reserved = struct.unpack('<BBHHH', pulled.content[4:12])
    assert (pixel_format, width, height) == (FOS_PIXEL_4BPP_SPECTRA6, 1200, 1600)
    assert len(pulled.content) == 12 + 600 * 1600


# ----------------------------------------------------------- the scene's network


@pytest.mark.asyncio
async def test_a_physical_frame_rendered_here_reaches_its_lan_and_vpn_by_default(async_client, db):
    """docs/lan-access.md: a frame managed by a self-hosted backend has no
    local-network block, so moving its scene onto the backend must not take
    its NAS or VPN hosts away. The backend host's own addresses stay out."""
    from app.utils.embedded_render import scene_network_policy

    local = await device_frame(async_client, db)  # an S3 rendering itself
    assert scene_network_policy(local) == 'public'
    remote = await server_rendered_frame(async_client, db)
    assert scene_network_policy(remote) == 'private'
    remote.network = {'allowLocalNetworkAccess': True}
    assert scene_network_policy(remote) == 'all'
    remote.network = {'allowLocalNetworkAccess': False}
    assert scene_network_policy(remote) == 'public'

    response = await async_client.post('/api/frames/new', json={
        'name': 'C3', 'frame_host': '', 'server_host': 'localhost', 'mode': 'embedded', 'platform': 'esp32-c3',
    })
    c3 = db.get(Frame, response.json()['frame']['id'])
    assert is_thin_client_frame(c3)
    assert scene_network_policy(c3) == 'private'


@pytest.mark.asyncio
async def test_a_virtual_frame_keeps_the_opt_in_rule(async_client, db):
    from app.utils.embedded_render import scene_network_policy

    response = await async_client.post('/api/frames/new', json={
        'name': 'Virtual', 'frame_host': '', 'server_host': 'localhost', 'mode': 'embedded', 'platform': 'virtual',
    })
    assert response.status_code == 200, response.text
    virtual = db.get(Frame, response.json()['frame']['id'])
    from app.tasks.embedded_firmware import is_virtual_frame

    assert is_virtual_frame(virtual)
    assert not is_thin_client_frame(virtual)
    assert scene_network_policy(virtual) == 'public'
    virtual.network = {'allowLocalNetworkAccess': True}
    assert scene_network_policy(virtual) == 'all'


@pytest.mark.asyncio
async def test_the_render_request_carries_the_policy(async_client, db, tmp_path, monkeypatch):
    """What reaches the harness: `networkPolicy`, and `allowLocalNetwork` for
    an older harness (true only for `all`)."""
    import asyncio as asyncio_module

    from app.utils import embedded_render

    (tmp_path / 'frameos.wasm').write_bytes(b'\0asm')
    (tmp_path / 'frameos.js').write_text('export default async () => ({})\n')
    monkeypatch.setenv('FRAMEOS_WASM_DIR', str(tmp_path))
    sent: list = []

    class FakeProcess:
        returncode = 1

        async def communicate(self, data):
            sent.append(json.loads(data))
            return b'', b'embedded_wasm_render: stand-in\n'

    async def fake_exec(*args, **kwargs):
        return FakeProcess()

    monkeypatch.setattr(asyncio_module, 'create_subprocess_exec', fake_exec)
    frame = await server_rendered_frame(async_client, db)
    await embedded_render.render_scene(frame, 16, 16)
    frame.network = {'allowLocalNetworkAccess': True}
    await embedded_render.render_scene(frame, 16, 16)
    assert [(r['networkPolicy'], r['allowLocalNetwork']) for r in sent] == [('private', False), ('all', True)]


# One request per case through the harness's own fetch child (its
# FETCH_CHILD_SCRIPT, taken out of the .mjs as the harness spawns it), to a
# literal address: a refusal is the guard's, anything else (refused, timed
# out, unreachable) means the guard let the connect happen.
_CHILD_RUNNER = r"""
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const source = fs.readFileSync(process.argv[1], 'utf8');
const marker = 'const FETCH_CHILD_SCRIPT = `';
const start = source.indexOf(marker) + marker.length;
const end = source.indexOf('\n`\n', start);
const script = new Function('return `' + source.slice(start, end) + '`')();
const cases = JSON.parse(process.argv[2]);
const results = cases.map((request) => {
  const child = spawnSync(process.execPath, ['-e', script], { input: JSON.stringify(request), timeout: 10000 });
  try {
    return JSON.parse(child.stdout.toString('utf8'));
  } catch {
    return { status: -1, error: String(child.stderr) };
  }
});
process.stdout.write(JSON.stringify(results));
"""


def _fetch_outcomes(cases: list[tuple[dict, str]]) -> list[str]:
    harness = os.path.join(os.path.dirname(__file__), '..', '..', '..', 'tools', 'embedded_wasm_render.mjs')
    requests = [
        {'method': 'GET', 'url': url, 'headers': {}, 'timeoutMs': 300, **policy} for policy, url in cases
    ]
    import subprocess

    done = subprocess.run(
        ['node', '-e', _CHILD_RUNNER, harness, json.dumps(requests)],
        capture_output=True, timeout=120, check=True,
    )
    outcomes = []
    for result in json.loads(done.stdout):
        error = result.get('error') or ''
        if error.startswith('Error: blocked: cloud metadata'):
            outcomes.append('metadata')
        elif error.startswith('Error: blocked: the backend'):
            outcomes.append('host')
        elif error.startswith('Error: blocked: local network access is off'):
            outcomes.append('local')
        else:
            outcomes.append('allowed')
    return outcomes


PRIVATE = {'networkPolicy': 'private'}
PUBLIC = {'networkPolicy': 'public'}
ALL = {'networkPolicy': 'all'}


def test_the_private_policy_reaches_lan_and_vpn_ranges_and_not_the_hosts_own():
    if shutil.which('node') is None:
        pytest.skip('node not available')
    cases = [
        (PRIVATE, 'http://10.20.30.40:9/', 'allowed'),
        (PRIVATE, 'http://172.16.5.4:9/', 'allowed'),
        (PRIVATE, 'http://192.168.1.20:9/', 'allowed'),
        (PRIVATE, 'http://100.101.102.103:9/', 'allowed'),  # Tailscale
        (PRIVATE, 'http://[fd7a:115c:a1e0::1]:9/', 'allowed'),  # Tailscale IPv6
        (PRIVATE, 'http://[::ffff:192.168.1.20]:9/', 'allowed'),
        (PRIVATE, 'http://127.0.0.1:9/', 'host'),
        (PRIVATE, 'http://[::1]:9/', 'host'),
        (PRIVATE, 'http://0.0.0.0:9/', 'host'),
        (PRIVATE, 'http://169.254.10.10:9/', 'host'),
        (PRIVATE, 'http://[fe80::1]:9/', 'host'),
        (PRIVATE, 'http://224.0.0.1:9/', 'host'),
        (PRIVATE, 'http://[::ffff:127.0.0.1]:9/', 'host'),
        (PRIVATE, 'http://169.254.169.254/latest/', 'metadata'),
        (PRIVATE, 'http://[fd00:ec2::254]/', 'metadata'),
        (PUBLIC, 'http://10.20.30.40:9/', 'local'),
        (PUBLIC, 'http://100.101.102.103:9/', 'local'),
        (PUBLIC, 'http://127.0.0.1:9/', 'local'),
        (ALL, 'http://10.20.30.40:9/', 'allowed'),
        (ALL, 'http://127.0.0.1:9/', 'allowed'),
        (ALL, 'http://169.254.169.254/', 'metadata'),
        # An older caller's word for the same.
        ({'allowLocalNetwork': True}, 'http://127.0.0.1:9/', 'allowed'),
        ({'allowLocalNetwork': False}, 'http://192.168.1.20:9/', 'local'),
        ({}, 'http://192.168.1.20:9/', 'local'),
    ]
    outcomes = _fetch_outcomes([(policy, url) for policy, url, _ in cases])
    assert [(url, policy, outcome) for (policy, url, _), outcome in zip(cases, outcomes)] == [
        (url, policy, expected) for policy, url, expected in cases
    ]


def test_a_name_that_resolves_to_the_hosts_own_address_is_refused_in_the_lookup():
    """Names go through the socket's own lookup: `localhost` answers with
    loopback, which a frame rendered here never reaches without the switch."""
    if shutil.which('node') is None:
        pytest.skip('node not available')
    assert _fetch_outcomes([(PRIVATE, 'http://localhost:9/'), (ALL, 'http://localhost:9/')]) == ['host', 'allowed']


def test_the_fetch_child_stops_a_body_that_inflates_past_the_cap():
    """A few kilobytes of gzip are megabytes once decoded, and the parent's
    cap only sees what the child prints when it holds the whole body: the
    child counts as it inflates and gives up at the cap."""
    if shutil.which('node') is None:
        pytest.skip('node not available')
    import gzip
    import subprocess
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    bomb = gzip.compress(bytes(8 * 1024 * 1024))
    assert len(bomb) < 16 * 1024

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = bomb if self.path == '/bomb' else gzip.compress(b'x' * 1000)
            self.send_response(200)
            self.send_header('Content-Encoding', 'gzip')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = HTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        base = f'http://127.0.0.1:{server.server_address[1]}'
        harness = os.path.join(os.path.dirname(__file__), '..', '..', '..', 'tools', 'embedded_wasm_render.mjs')
        requests = [
            {'method': 'GET', 'url': f'{base}{path}', 'headers': {}, 'timeoutMs': 5000, 'networkPolicy': 'all',
             'maxBodyBytes': 64 * 1024}
            for path in ('/bomb', '/small')
        ]
        done = subprocess.run(
            ['node', '-e', _CHILD_RUNNER, harness, json.dumps(requests)], capture_output=True, timeout=60, check=True
        )
    finally:
        server.shutdown()
        server.server_close()
    bombed, small = json.loads(done.stdout)
    assert bombed['status'] == 0 and 'response body over 65536 bytes' in bombed['error']
    assert small['status'] == 200 and len(base64.b64decode(small['bodyBase64'])) == 1000
    # The harness asks for a cap that fits the pipe it reads the answer from.
    source = open(harness).read()
    assert 'maxBodyBytes: MAX_FETCH_BODY_BYTES' in source and 'maxBuffer: FETCH_CHILD_MAX_BUFFER' in source


# ------------------------------------------- keys, touch and the schedule


def relayed(origin: str, name: str, payload=None) -> dict:
    event: dict = {'origin': origin, 'name': name}
    if payload is not None:
        event['payload'] = payload
    return event


GPIO_DOWN = {'pin': 3, 'label': 'RIGHT', 'level': 0, 'action': 'down', 'atMs': 8_000}
GPIO_UP = {'pin': 3, 'label': 'RIGHT', 'level': 1, 'action': 'up', 'atMs': 8_900, 'claimed': True}


@pytest.mark.asyncio
async def test_an_esp32s_pull_relays_its_producers_events_with_their_origins(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """docs/server-rendering.md "Keys, touch and the schedule": the body is
    what fos_events_dispatch would have handed the board's own scene, each
    event from its own origin. What the plane sent it, the console's and
    whatever says nothing usable stays out."""
    frame = await server_rendered_frame(async_client, db)
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    body = {'nowMs': 9_000, 'events': [
        relayed('driver', 'gpio', GPIO_DOWN),
        relayed('driver', 'gpio', GPIO_UP),
        relayed('driver', 'pointerDown', {'x': 10, 'y': 20, 'pointerId': 1, 'atMs': 8_950}),
        relayed('schedule', 'setCurrentScene', {'sceneId': 'photos'}),
        relayed('http:write', 'setSceneState', {'state': {'label': 'yo'}}),
        relayed('http:admin', 'refreshNews'),
        relayed('cloud', 'setSceneState', {'state': {}}),
        relayed('system', 'render'),
        relayed('scene', 'next'),
        relayed('schedule', 'render', ['not', 'an', 'object']),
        relayed('schedule', ''),
        relayed('schedule', 'x' * 65),
        'render',
    ]}

    response = await no_auth_client.post(f'/api/frames/{frame.id}/embedded/render', json=body, headers=auth(frame))
    assert response.status_code == 200, response.text
    assert calls[-1]['device_input'] == {'nowMs': 9_000, 'edges': [], 'events': [
        relayed('driver', 'gpio', GPIO_DOWN),
        relayed('driver', 'gpio', GPIO_UP),
        relayed('driver', 'pointerDown', {'x': 10, 'y': 20, 'pointerId': 1, 'atMs': 8_950}),
        relayed('schedule', 'setCurrentScene', {'sceneId': 'photos'}),
        relayed('http:write', 'setSceneState', {'state': {'label': 'yo'}}),
        relayed('http:admin', 'refreshNews', {}),
    ]}


@pytest.mark.asyncio
async def test_a_body_with_neither_edges_nor_events_is_refused(async_client, no_auth_client, db, redis, monkeypatch):
    frame = await server_rendered_frame(async_client, db)
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer([]))
    url = f'/api/frames/{frame.id}/embedded/render'
    for body in ({'nowMs': 1}, {'nowMs': 1, 'events': 'render'}, {'nowMs': 1, 'edges': [], 'events': {}},
                 {'events': [relayed('schedule', 'render')]}):
        response = await no_auth_client.post(url, json=body, headers=auth(frame))
        assert response.status_code == 400, body


def test_edges_and_events_share_one_cap_and_a_voice_hold_stays_claimed():
    from app.api.embedded_device import MAX_DEVICE_INPUT_EDGES, embedded_device_input

    edges = [{'label': 'A', 'action': 'down', 'atMs': 1}, {'label': 'A', 'action': 'up', 'atMs': 2, 'claimed': True}]
    kept = embedded_device_input({'nowMs': 10, 'edges': edges, 'events': [relayed('schedule', 'render')] * 40})
    assert kept['edges'][1] == {'label': 'A', 'action': 'up', 'atMs': 2, 'claimed': True}
    assert len(kept['edges']) + len(kept['events']) == MAX_DEVICE_INPUT_EDGES
    # The Pico's body is what it always was: no `events` key.
    assert embedded_device_input({'nowMs': 10, 'edges': edges[:1]}) == {'nowMs': 10, 'edges': edges[:1]}


@pytest.mark.asyncio
async def test_the_scene_the_render_ended_on_is_the_frames_now(async_client, no_auth_client, db, redis, monkeypatch):
    """A relayed key that switched scenes (the event map's next, a scene's own
    setCurrentScene) is a switch on the plane: the next pull draws that scene."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state',
                        recording_renderer(calls, state={'sceneId': 'photos', 'state': {}}))
    url = f'/api/frames/{frame.id}/embedded/render'
    pressed = await no_auth_client.post(url, json={'nowMs': 9_000, 'events': [
        relayed('driver', 'gpio', GPIO_DOWN), relayed('driver', 'gpio', {**GPIO_UP, 'claimed': False})]},
        headers=auth(frame))
    assert pressed.status_code == 200
    assert calls[-1]['scene_id'] == 'clock'
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'photos'

    await no_auth_client.get(url, headers=auth(frame))
    assert calls[-1]['scene_id'] == 'photos'


@pytest.mark.asyncio
async def test_a_scene_the_render_names_that_the_frame_lacks_is_not_kept(
    async_client, no_auth_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state',
                        recording_renderer([], state={'sceneId': 'gone', 'state': {}}))
    await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'clock'


@pytest.mark.asyncio
async def test_a_render_from_an_old_bundle_that_seeded_nothing_keeps_the_scene(
    async_client, no_auth_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state',
                        recording_renderer([], state={'sceneId': 'photos', 'state': {}, 'seeded': False}))
    await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'clock'


SWITCHER = 'system/sceneSwitcher'


@pytest.mark.asyncio
async def test_the_scene_switcher_is_kept_while_the_frame_is_awake_and_left_when_it_sleeps(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """The event map's swipe opened the switcher: the plane keeps it, with all
    of its state (what it was opened from, the highlight), so the next pull's
    tap lands in it. Going to sleep, the frame goes back to the scene it was
    opened from, as its own runtime would."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    switcher_state = {'from': 'clock', 'highlight': 'photos', 'page': 0, 'touchedAt': 1.5}
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state',
                        recording_renderer(calls, state={'sceneId': SWITCHER, 'state': switcher_state}))
    url = f'/api/frames/{frame.id}/embedded/render'
    await no_auth_client.post(url, json={'nowMs': 9_000, 'events': [
        relayed('driver', 'pointerDown', {'x': 400, 'y': 470, 'atMs': 8_000}),
        relayed('driver', 'pointerUp', {'x': 400, 'y': 200, 'atMs': 8_200})]}, headers=auth(frame))
    assert await redis.get(f'frame:{frame.id}:active_scene') == SWITCHER.encode()
    assert (await get_virtual_scene_states(redis, frame))[SWITCHER] == switcher_state

    await no_auth_client.get(url, headers=auth(frame))
    assert calls[-1]['scene_id'] == SWITCHER
    assert calls[-1]['scene_states'][SWITCHER] == switcher_state
    # The workspace reads the plane's memory too.
    from app.api.virtual_frame import virtual_frame_states_payload
    assert (await virtual_frame_states_payload(redis, frame))['sceneId'] == SWITCHER

    queued: list = []

    async def fake_enqueue(function, **kwargs):
        queued.append(kwargs)
        return object()

    monkeypatch.setattr(redis, 'enqueue_job', fake_enqueue, raising=False)
    await process_log(db, redis, frame, {'event': 'sleep', 'wakeInSeconds': 900})
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'clock'
    assert SWITCHER not in await get_virtual_scene_states(redis, frame)
    assert len(queued) == 1


@pytest.mark.asyncio
async def test_a_switcher_opened_from_nothing_it_knows_leaves_no_scene_at_the_sleep(async_client, db, redis, monkeypatch):
    from app.api.embedded_device import leave_built_in_scene
    from app.api.virtual_frame import replace_virtual_scene_states

    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', SWITCHER)
    await replace_virtual_scene_states(redis, frame, {SWITCHER: {'from': 'gone'}, 'clock': {'label': 'x'}})
    await leave_built_in_scene(redis, frame)
    assert await redis.get(f'frame:{frame.id}:active_scene') is None
    assert await get_virtual_scene_states(redis, frame) == {'clock': {'label': 'x'}}

    # A frame that renders itself is left alone.
    local = await device_frame(async_client, db)
    await redis.set(f'frame:{local.id}:active_scene', SWITCHER)
    await leave_built_in_scene(redis, local)
    assert await redis.get(f'frame:{local.id}:active_scene') == SWITCHER.encode()


KEPT = ('{"targets":[{"sceneId":"clock","nodeId":1,"focus":1,"caret":0,"text":"","keyboard":true,"page":0,"shift":0}],'
        '"apps":[{"sceneId":"clock","nodeId":2,"memory":{"count":"3"}}]}')


@pytest.mark.asyncio
async def test_what_the_process_kept_is_handed_to_the_next_pull_and_dropped_at_the_sleep(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """docs/server-rendering.md "Kept between pulls": the keyboard a tap
    brought up is still up when the tap on one of its keys arrives, and an
    app's remembered values are still there, though each pull renders in a
    new process. The plane keeps what the runtime wrote, hands it to the next
    render, and forgets it when the frame sleeps."""
    frame = await server_rendered_frame(async_client, db)
    key = f'frame:{frame.id}:kept_state'
    first_version_key = f'frame:{frame.id}:ui_state'
    url = f'/api/frames/{frame.id}/embedded/render'
    calls: list = []

    def renders(kept_state):
        state = {'sceneId': 'clock', 'state': {}}
        if kept_state is not None:
            state['keptState'] = kept_state
        monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls, state=state))

    renders(KEPT)
    tap = {'nowMs': 9_000, 'events': [relayed('driver', 'pointerDown', {'x': 10, 'y': 20, 'pointerId': 1, 'atMs': 8_000}),
                                      relayed('driver', 'pointerUp', {'x': 10, 'y': 20, 'pointerId': 1, 'atMs': 8_050})]}
    assert (await no_auth_client.post(url, json=tap, headers=auth(frame))).status_code == 200
    assert calls[-1].get('kept_state') is None
    assert await redis.get(key) == KEPT.encode()

    typed = KEPT.replace('"text":""', '"text":"q"')
    renders(typed)
    assert (await no_auth_client.post(url, json=tap, headers=auth(frame))).status_code == 200
    assert calls[-1]['kept_state'] == KEPT
    assert await redis.get(key) == typed.encode()

    # A bundle without the export says nothing of what it keeps: what was kept stays.
    renders(None)
    await no_auth_client.get(url, headers=auth(frame))
    assert calls[-1]['kept_state'] == typed
    assert await redis.get(key) == typed.encode()

    # A render that failed (the diagnostic card) leaves it too.
    async def failing(frame_arg, width, height, **kwargs):
        calls.append(kwargs)
        return None, None, None

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', failing)
    await no_auth_client.get(url, headers=auth(frame))
    assert await redis.get(key) == typed.encode()

    # Nothing kept, or more than a node's remember budget on a board: gone,
    # and so is the key the first version kept the UIs alone under.
    await redis.set(first_version_key, '{"targets":[]}')
    renders('{}')
    await no_auth_client.get(url, headers=auth(frame))
    assert await redis.get(key) is None
    assert await redis.get(first_version_key) is None
    from app.api.embedded_device import MAX_KEPT_STATE_BYTES

    renders('{"apps":[{"sceneId":"clock","nodeId":2,"memory":{"list":"\\"' + 'x' * MAX_KEPT_STATE_BYTES + '\\""}}]}')
    await no_auth_client.get(url, headers=auth(frame))
    assert await redis.get(key) is None

    # A board loses its memory in a deep sleep: its UIs and apps start afresh,
    # and the picture drawn ahead of the wake is drawn without them.
    renders(KEPT)
    await no_auth_client.post(url, json=tap, headers=auth(frame))
    assert await redis.get(key) == KEPT.encode()

    async def fake_enqueue(function, **kwargs):
        return object()

    monkeypatch.setattr(redis, 'enqueue_job', fake_enqueue, raising=False)
    await redis.set(first_version_key, '{"targets":[]}')
    await process_log(db, redis, frame, {'event': 'sleep', 'wakeInSeconds': 900})
    assert await redis.get(key) is None
    assert await redis.get(first_version_key) is None
    db.refresh(frame)
    calls.clear()
    as_of = server_render.prerender_as_of(frame)
    assert as_of is not None
    assert await prerender_thin_client(db, redis, frame, epoch_ms(as_of)) is True
    assert calls and calls[-1].get('kept_state') is None


@pytest.mark.asyncio
async def test_the_boards_own_word_on_its_scene_does_not_undo_the_planes(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """The commands pull carries what the board's own runtime holds: for a
    frame rendered here that is left from before, and the plane is its memory."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'photos')
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands',
        json={'active_scene': 'clock', 'states': {'label': 'old'}}, headers=auth(frame))
    assert response.status_code == 200, response.text
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'photos'


@pytest.mark.asyncio
async def test_the_render_is_told_the_frames_event_map_palette_colours_buttons_and_rotation(
    async_client, no_auth_client, db, redis, monkeypatch
):
    from app.tasks.embedded_firmware import EMBEDDED_HARDWARE_PRESETS

    reterminal_map = EMBEDDED_HARDWARE_PRESETS['seeed_reterminal_e1004']['eventMap']
    frame = await server_rendered_frame(async_client, db)
    frame.event_map = reterminal_map
    frame.palette = {'name': 'Measured', 'colors': ['#101010', '#F0F0F0', '#d0c040', '#a03030']}
    frame.colors = {'autoFit': 'off'}
    # A key's role rides along: the map's arrows and Back match by role.
    frame.gpio_buttons = [{'pin': 3, 'label': 'RIGHT', 'role': 'right'}]
    frame.rotate = 90
    db.add(frame)
    db.commit()
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    sent = calls[-1]['frame_json']
    assert sent['eventMap'] == reterminal_map
    assert any(rule['match'].get('role') == 'next' for rule in sent['eventMap'])
    assert sent['palette'] == ['#101010', '#f0f0f0', '#d0c040', '#a03030']
    assert sent['colors'] == {'autoFit': 'off'}
    assert sent['gpioButtons'] == [{'pin': 3, 'label': 'RIGHT', 'role': 'right'}]
    assert sent['rotate'] == 90
    assert isinstance(sent['pixelFormat'], int)


@pytest.mark.asyncio
async def test_opendisplay_dithering_switches_the_renders_auto_fit_off_even_when_set_on(
    async_client, no_auth_client, db, redis, monkeypatch
):
    # docs/dithering.md: OpenDisplay fits to the panel's white itself; the
    # render's auto fit on top darkens the picture twice.
    frame = await server_rendered_frame(async_client, db)
    frame.colors = {'autoFit': 'on', 'dither': 'warm', 'global': {'whites': 10}}
    frame.dither = {'method': 'opendisplay'}
    db.add(frame)
    db.commit()
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert calls[-1]['frame_json']['colors'] == {'autoFit': 'off', 'global': {'whites': 10}}
    assert frame.colors == {'autoFit': 'on', 'dither': 'warm', 'global': {'whites': 10}}

    # A frame never given a map leaves the key out (the board's own applies).
    frame.event_map = None
    db.add(frame)
    db.commit()
    await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert 'eventMap' not in calls[-1]['frame_json']


# ------------------------------------------------------------------ palette


def nim_palette(name: str) -> list[tuple[int, int, int]]:
    """A stock table as frameos/src/frameos/utils/dither.nim spells it."""
    import re

    source = open(os.path.join(os.path.dirname(__file__), '..', '..', '..', '..',
                               'frameos', 'src', 'frameos', 'utils', 'dither.nim')).read()
    body = source[source.index(f'const {name}* = @['):]
    body = body[:body.index(']')]
    return [(int(r), int(g), int(b)) for r, g, b in re.findall(r'\((\d+),\s*(\d+),\s*(\d+)\)', body)]


def test_the_stock_tables_are_the_runtimes():
    from app.api.embedded_device import BWYR_PALETTE, SEVEN_COLOR_PALETTE, SPECTRA6_PALETTE

    assert BWYR_PALETTE == nim_palette('saturated4ColorPalette')
    assert SEVEN_COLOR_PALETTE == nim_palette('saturated7ColorPalette')
    assert SPECTRA6_PALETTE == nim_palette('spectra6ColorPalette')


def test_the_palette_is_fitted_as_the_device_fits_it():
    from app.api.embedded_device import BWYR_PALETTE, SPECTRA6_PALETTE, panel_palette
    from app.tasks.embedded_firmware import FOS_PIXEL_1BPP, FOS_PIXEL_2BPP_BWYR, FOS_PIXEL_4BPP_SPECTRA6

    four = ['#000000', '#ffffff', '#ffff00', '#ff0000']
    assert panel_palette(FOS_PIXEL_2BPP_BWYR) == BWYR_PALETTE
    assert panel_palette(FOS_PIXEL_2BPP_BWYR, {'colors': four}) == [(0, 0, 0), (255, 255, 255), (255, 255, 0), (255, 0, 0)]
    # Any other length is not this panel's: the stock table.
    assert panel_palette(FOS_PIXEL_2BPP_BWYR, {'colors': four[:3]}) == BWYR_PALETTE
    # One unreadable colour empties the list.
    assert panel_palette(FOS_PIXEL_2BPP_BWYR, {'colors': [*four[:3], 'red']}) == BWYR_PALETTE
    # Spectra 6: six colours, the hole at index 4 put back.
    six = ['#000000', '#ffffff', '#ffff00', '#ff0000', '#0000ff', '#00ff00']
    fitted = panel_palette(FOS_PIXEL_4BPP_SPECTRA6, {'colors': six})
    assert fitted == [(0, 0, 0), (255, 255, 255), (255, 255, 0), (255, 0, 0), SPECTRA6_PALETTE[4], (0, 0, 255), (0, 255, 0)]
    # A photo's own palette wins over the frame's, fitted the same way.
    photo = ['#111111', '#eeeeee', '#eeee11', '#ee1111', '#1111ee', '#11ee11']
    assert panel_palette(FOS_PIXEL_4BPP_SPECTRA6, {'colors': six}, photo)[0] == (17, 17, 17)
    assert panel_palette(FOS_PIXEL_4BPP_SPECTRA6, {'colors': six}, photo[:2]) == fitted
    assert panel_palette(FOS_PIXEL_1BPP, {'colors': four}) is None


def test_the_packer_dithers_to_the_palette_and_writes_the_panels_indexes():
    from app.api.embedded_device import pack_image_for_panel, panel_palette
    from app.tasks.embedded_firmware import FOS_PIXEL_4BPP_SPECTRA6

    # A teal the stock table puts on its blue (24, 83, 154), index 5. On a
    # panel whose green the owner measured as (0, 160, 160) it is that green,
    # index 6: the colours move what a pixel is dithered to, not which index
    # each colour is written as.
    teal = Image.new('RGB', (2, 1), (0, 140, 120))
    six = ['#000000', '#ffffff', '#ffff00', '#ff0000', '#0000ff', '#00a0a0']
    measured = panel_palette(FOS_PIXEL_4BPP_SPECTRA6, {'colors': six})
    assert pack_image_for_panel(teal, FOS_PIXEL_4BPP_SPECTRA6) == bytes([0x55])
    assert pack_image_for_panel(teal, FOS_PIXEL_4BPP_SPECTRA6, measured) == bytes([0x66])
    # Index 4, the hole, is never written.
    grey = Image.new('RGB', (16, 4), (120, 120, 120))
    for palette in (None, measured):
        packed = pack_image_for_panel(grey, FOS_PIXEL_4BPP_SPECTRA6, palette)
        assert all(nibble != 4 for byte in packed for nibble in (byte >> 4, byte & 0x0F))


@pytest.mark.asyncio
async def test_the_pull_packs_with_the_frames_palette_and_the_photos(async_client, db, redis, monkeypatch):
    """_fosb_from_rgba, as the pull and the pre-render call it: the frame's
    palette, and a photo's own when the render reports one."""
    from types import SimpleNamespace

    from app.api.embedded_device import _fosb_from_rgba, pack_image_for_panel, panel_palette
    from app.tasks.embedded_firmware import FOS_PIXEL_2BPP_BWYR

    four = ['#000000', '#ffffff', '#ffff00', '#ff0000']
    photo = ['#202020', '#fafafa', '#c0c000', '#c00000']
    frame = SimpleNamespace(id=1, name='f', rotate=0, palette={'colors': four})
    plan = SimpleNamespace(scene_width=8, scene_height=2, width=8, height=2, pixel_format=FOS_PIXEL_2BPP_BWYR)
    rgba = bytes((200, 30, 30, 255)) * 16
    image = Image.frombytes('RGBA', (8, 2), rgba).convert('RGB')
    framed = _fosb_from_rgba(frame, plan, rgba)
    assert framed[12:] == pack_image_for_panel(image, FOS_PIXEL_2BPP_BWYR, panel_palette(FOS_PIXEL_2BPP_BWYR, {'colors': four}))
    photographed = _fosb_from_rgba(frame, plan, rgba, photo)
    assert photographed[12:] == pack_image_for_panel(image, FOS_PIXEL_2BPP_BWYR, panel_palette(FOS_PIXEL_2BPP_BWYR, None, photo))


@pytest.mark.asyncio
async def test_a_render_reports_the_photo_palette_to_the_packer(async_client, no_auth_client, db, redis, monkeypatch):
    frame = await server_rendered_frame(async_client, db)
    seen: list = []

    async def photo_render(frame_arg, width, height, **kwargs):
        kwargs['render_palette'].extend(['#202020', '#fafafa'])
        return bytes((0, 0, 0, 255)) * (width * height), None, None

    def fosb(frame_arg, plan, rgba, photo_palette=None):
        seen.append(photo_palette)
        return b'FOSB' + bytes(8)

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', photo_render)
    monkeypatch.setattr('app.api.embedded_device._fosb_from_rgba', fosb)
    await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert seen == [['#202020', '#fafafa']]


@pytest.mark.asyncio
async def test_a_picture_the_runtime_packed_goes_out_as_it_is(async_client, no_auth_client, db, redis, monkeypatch):
    """FrameOS Warm is packed by the runtime (docs/server-rendering.md
    "Packing"); bytes of another size are not the panel's, and the plane packs."""
    from app.api.embedded_device import _fosb_off_the_loop, _thin_client_plan, embedded_buffer_size, fosb_payload

    frame = await server_rendered_frame(async_client, db)
    plan = await _thin_client_plan(db, redis, frame)
    size = embedded_buffer_size(plan.width, plan.height, plan.pixel_format)
    rgba = bytes((0, 0, 0, 255)) * (plan.scene_width * plan.scene_height)
    packed = bytes([0x5A]) * size
    assert await _fosb_off_the_loop(frame, plan, rgba, None, packed) == fosb_payload(
        plan.width, plan.height, plan.pixel_format, packed
    )
    assert await _fosb_off_the_loop(frame, plan, rgba, None, packed[1:]) == await _fosb_off_the_loop(frame, plan, rgba)


@pytest.mark.asyncio
async def test_the_pull_packs_off_the_event_loop(async_client, no_auth_client, db, redis, monkeypatch):
    """Dithering a 13.3" panel is ~0.2 s of CPU: the pull packs on a worker
    thread, handed the frame's packing facts, never the ORM row."""
    import threading

    from app.api.embedded_device import _PanelFrame

    frame = await server_rendered_frame(async_client, db)
    seen: list = []

    async def render(frame_arg, width, height, **kwargs):
        return bytes((0, 0, 0, 255)) * (width * height), None, None

    def fosb(frame_arg, plan, rgba, photo_palette=None):
        seen.append((threading.current_thread() is threading.main_thread(), type(frame_arg)))
        return b'FOSB' + bytes(8)

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', render)
    monkeypatch.setattr('app.api.embedded_device._fosb_from_rgba', fosb)
    await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert seen == [(False, _PanelFrame)]


# ------------------------------------------- the plane's scene, the plane's picture
#
# Found on an E1003 rendered on the dev backend (2026-11-12): a workspace
# switch was drawn by the pull and undone within a second, because the
# board's render lines, its picture push and its own /image named the scene
# its idle runtime had before. The backend is the memory for a frame it
# renders: it names the scene it drew, and it keeps the picture it served.


@pytest.mark.asyncio
async def test_the_boards_render_lines_do_not_name_the_scene(async_client, db, redis):
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'photos')
    await process_log(db, redis, frame, {'event': 'render:scene', 'sceneId': 'clock', 'mode': 'remote'})
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'photos'

    # A board that renders itself still says which scene it drew.
    frame.device_config = {**(frame.device_config or {}), 'renderMode': 'local'}
    db.add(frame)
    db.commit()
    await process_log(db, redis, frame, {'event': 'render:scene', 'sceneId': 'clock', 'mode': 'local'})
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'clock'


@pytest.mark.asyncio
async def test_a_pushed_picture_does_not_name_the_scene(async_client, no_auth_client, db, redis):
    """An older board still pushes its picture after a pull, with its idle
    runtime's scene: kept as the frame's image, under the backend's scene."""
    from app.api import frames as frames_api

    from .test_embedded_device import bmp_bytes

    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'photos')
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/image?scene_id=clock',
        content=bmp_bytes((4, 2), 'red'),
        headers={**auth(frame), 'Content-Type': 'image/bmp'},
    )
    assert response.status_code == 200, response.text
    assert response.json()['sceneId'] == 'photos'
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'photos'
    assert (await redis.get(frames_api._frame_image_cache_key(frame.id))).startswith(b'\x89PNG')


@pytest.mark.asyncio
async def test_a_picture_fetched_from_the_board_does_not_name_the_scene(async_client, db, redis):
    import io
    from unittest.mock import patch

    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'photos')
    bmp = io.BytesIO()
    Image.new('RGB', (2, 1), 'white').save(bmp, format='BMP')

    async def fetch(frame_obj, redis_obj, *, path, method='GET'):
        return 200, bmp.getvalue(), {'content-type': 'image/bmp', 'x-scene-id': 'clock'}

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=1')
    assert response.status_code == 200
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'photos'


@pytest.mark.asyncio
async def test_the_state_routes_answer_from_the_backends_store(async_client, db, redis):
    """Not from the board, whose runtime holds what is left from before."""
    from unittest.mock import patch

    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    await apply_virtual_scene_state(redis, frame, 'clock', {'label': 'from the plane'})

    async def board(*args, **kwargs):
        raise AssertionError('asked the board')

    with patch('app.api.frames._forward_frame_request', side_effect=board):
        state = await async_client.get(f'/api/frames/{frame.id}/state')
        states = await async_client.get(f'/api/frames/{frame.id}/states')
    assert state.status_code == 200, state.text
    assert state.json()['sceneId'] == 'clock'
    assert state.json()['state'] == {'label': 'from the plane'}
    assert states.status_code == 200, states.text
    assert states.json()['sceneId'] == 'clock'


@pytest.mark.asyncio
async def test_the_pull_names_the_scene_it_drew(async_client, no_auth_client, db, redis, monkeypatch):
    """`X-FrameOS-Scene`, URI-encoded as the cloud's route sends it: the
    scene the render ended on, on the picture and on the 304 alike."""
    from urllib.parse import unquote

    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state',
                        recording_renderer([], state={'sceneId': 'photos', 'state': {}}))
    url = f'/api/frames/{frame.id}/embedded/render'
    first = await no_auth_client.get(url, headers=auth(frame))
    assert first.status_code == 200
    assert first.headers['x-frameos-scene'] == 'photos'
    same = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': first.headers['etag']})
    assert same.status_code == 304
    assert same.headers['x-frameos-scene'] == 'photos'

    from app.api.embedded_device import SERVER_RENDER_SCENE_HEADER, quote

    assert SERVER_RENDER_SCENE_HEADER == 'X-FrameOS-Scene'
    # encodeURIComponent's set: what the cloud's route sends for the same id.
    assert quote("Kitchen: d'été", safe="-_.!~*'()") == "Kitchen%3A%20d'%C3%A9t%C3%A9"
    assert unquote(quote('a/b c', safe="-_.!~*'()")) == 'a/b c'


@pytest.mark.asyncio
async def test_the_picture_a_pull_served_is_the_frames_image(async_client, no_auth_client, db, redis, monkeypatch):
    """The board stopped pushing its picture back in remote mode: the backend
    keeps what it served, upright as the scene drew it, under that scene."""
    import io

    from app.api import frames as frames_api
    from app.models.scene_image import SceneImage

    frame = await server_rendered_frame(async_client, db)
    frame.rotate = 90
    db.add(frame)
    db.commit()
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state',
                        recording_renderer([], rgba_pixel=(255, 0, 0, 255), state={'sceneId': 'clock', 'state': {}}))
    url = f'/api/frames/{frame.id}/embedded/render'
    first = await no_auth_client.get(url, headers=auth(frame))
    assert first.status_code == 200

    cached = await redis.get(frames_api._frame_image_cache_key(frame.id))
    assert cached and cached.startswith(b'\x89PNG')
    with Image.open(io.BytesIO(cached)) as image:
        # Upright: the scene's canvas, before the panel's turn.
        plan_w, plan_h = image.size
        assert plan_w < plan_h
        assert image.convert('RGB').getpixel((0, 0)) == (255, 0, 0)
    assert await redis.get(frames_api._frame_image_pushed_key(frame.id)) == b'1'
    db.expire_all()
    assert db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='clock').count() == 1
    # And it is what the image route serves, without asking the board.
    served = await async_client.get(f'/api/frames/{frame.id}/image?t=2')
    assert served.status_code == 200
    assert served.content == cached

    # A 304 is the board's picture already: nothing is written again, and
    # another picture of the same scene within the interval waits.
    await redis.delete(frames_api._frame_image_cache_key(frame.id))
    same = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': first.headers['etag']})
    assert same.status_code == 304
    assert await redis.get(frames_api._frame_image_cache_key(frame.id)) is None

    # A new scene is written at once.
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state',
                        recording_renderer([], rgba_pixel=(0, 0, 255, 255), state={'sceneId': 'photos', 'state': {}}))
    other = await no_auth_client.get(url, headers=auth(frame))
    assert other.status_code == 200
    cached = await redis.get(frames_api._frame_image_cache_key(frame.id))
    with Image.open(io.BytesIO(cached)) as image:
        assert image.convert('RGB').getpixel((0, 0)) == (0, 0, 255)
    db.expire_all()
    assert db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='photos').count() == 1


@pytest.mark.asyncio
async def test_a_picture_drawn_before_the_wake_is_published_when_taken_not_when_drawn(
    async_client, no_auth_client, db, redis, monkeypatch
):
    from app.api import frames as frames_api

    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    as_of_ms = asleep_until(db, frame, 30)
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state',
                        recording_renderer([], state={'sceneId': 'clock', 'state': {'label': 'ahead'}}))
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True
    # The board still shows the picture before: nothing published yet.
    assert await redis.get(frames_api._frame_image_cache_key(frame.id)) is None

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', refusing_render)
    taken = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert taken.status_code == 200
    assert taken.headers['x-frameos-scene'] == 'clock'
    assert (await redis.get(frames_api._frame_image_cache_key(frame.id))).startswith(b'\x89PNG')


@pytest.mark.asyncio
async def test_a_frame_without_a_map_or_buttons_of_its_own_renders_with_its_presets(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """The board runs its preset's map and buttons when the backend holds
    none (fos_board.c), so its render here does too; a map the owner cleared
    stays clear. `/embedded/settings` still sends only what the backend holds."""
    from app.tasks.embedded_firmware import EMBEDDED_HARDWARE_PRESETS
    from app.models.frame import normalize_event_map

    frame = await server_rendered_frame(async_client, db, hardwarePreset='seeed_reterminal_e1003')
    frame.event_map = None
    frame.gpio_buttons = None
    db.add(frame)
    db.commit()
    preset = EMBEDDED_HARDWARE_PRESETS['seeed_reterminal_e1003']
    calls: list = []
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', recording_renderer(calls))
    url = f'/api/frames/{frame.id}/embedded/render'
    await no_auth_client.get(url, headers=auth(frame))
    sent = calls[-1]['frame_json']
    assert sent['eventMap'] == normalize_event_map(preset['eventMap'])
    assert any(rule.get('emit') == 'setCurrentScene' for rule in sent['eventMap'])
    assert sent['gpioButtons'] == preset['gpioButtons']
    settings = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert 'eventMap' not in settings.json()['frame']
    assert 'gpioButtons' not in settings.json()['frame']

    frame.event_map = []
    db.add(frame)
    db.commit()
    await no_auth_client.get(url, headers=auth(frame))
    assert calls[-1]['frame_json']['eventMap'] == []


# ------------------------------------------------- when the next picture is due


def test_the_next_render_is_next_sleep_else_the_interval_within_reason():
    """docs/server-rendering.md "When the next picture is due": this render's
    nextSleep beats the scene's interval; never under 10 s, never over 7
    days; a scene with no opinion has none."""
    from app.api.embedded_device import (
        NEXT_RENDER_MAX_SECONDS,
        NEXT_RENDER_MIN_SECONDS,
        SERVER_RENDER_NEXT_RENDER_HEADER,
        next_render_seconds,
    )

    assert (NEXT_RENDER_MIN_SECONDS, NEXT_RENDER_MAX_SECONDS) == (10, 7 * 24 * 3600)
    assert SERVER_RENDER_NEXT_RENDER_HEADER == 'X-FrameOS-Next-Render'
    assert next_render_seconds({'nextSleep': 42, 'refreshInterval': 60}) == 42
    assert next_render_seconds({'nextSleep': -1, 'refreshInterval': 60}) == 60
    assert next_render_seconds({'refreshInterval': 59.6}) == 60
    # Within reason: a second-by-second clock, a nextSleep of 0, a layout's 0.9999 s.
    assert next_render_seconds({'nextSleep': -1, 'refreshInterval': 1}) == 10
    assert next_render_seconds({'nextSleep': 0, 'refreshInterval': 3600}) == 10
    assert next_render_seconds({'refreshInterval': 0.9999}) == 10
    assert next_render_seconds({'nextSleep': 30 * 86400}) == 7 * 24 * 3600
    # No opinion, or nothing readable.
    assert next_render_seconds({'nextSleep': -1, 'refreshInterval': 0}) is None
    assert next_render_seconds({'sceneId': 'clock', 'state': {}}) is None
    assert next_render_seconds(None) is None
    assert next_render_seconds({'nextSleep': True, 'refreshInterval': float('nan')}) is None
    assert next_render_seconds({'nextSleep': '30', 'refreshInterval': '60'}) is None


@pytest.mark.asyncio
async def test_the_pull_says_when_the_scene_wants_its_next_picture(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """On the picture and on the 304 for it: the board wakes for it instead
    of on the frame's interval."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'nextSleep': -1, 'refreshInterval': 60}),
    )
    url = f'/api/frames/{frame.id}/embedded/render'
    first = await no_auth_client.get(url, headers=auth(frame))
    assert first.status_code == 200
    assert first.headers['x-frameos-next-render'] == '60'
    same = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': first.headers['etag']})
    assert same.status_code == 304
    assert same.headers['x-frameos-next-render'] == '60'

    # The render's own nextSleep beats the interval.
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'nextSleep': 900, 'refreshInterval': 60}),
    )
    slept = await no_auth_client.get(url, headers=auth(frame))
    assert slept.headers['x-frameos-next-render'] == '900'

    # A scene with no opinion (or a bundle that says nothing): no header, the
    # board keeps the frame's interval.
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'nextSleep': -1, 'refreshInterval': 0}),
    )
    silent = await no_auth_client.get(url, headers=auth(frame))
    assert silent.status_code == 200
    assert 'x-frameos-next-render' not in silent.headers


@pytest.mark.asyncio
async def test_the_diagnostic_card_says_nothing_about_the_next_picture(async_client, no_auth_client, db, redis, monkeypatch):
    frame = await device_frame(async_client, db)  # no scenes: the card

    def card(_frame, width, height):
        return Image.new('RGB', (width, height), (255, 255, 255))

    monkeypatch.setattr('app.api.embedded_device.embedded_diagnostic_image', card)
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200
    assert 'x-frameos-next-render' not in response.headers


@pytest.mark.asyncio
async def test_a_picture_drawn_before_the_wake_answers_with_its_own_next_render(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """A kept picture keeps the scene's wish from when it was drawn; a record
    from before the field has none."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    url = f'/api/frames/{frame.id}/embedded/render'

    as_of_ms = asleep_until(db, frame, 30)
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'nextSleep': 120, 'refreshInterval': 60}),
    )
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', refusing_render)
    kept = await no_auth_client.get(url, params={'scene': 'clock'}, headers=auth(frame))
    assert kept.status_code == 200, kept.text
    assert kept.headers['x-frameos-next-render'] == '120'

    # A record kept by a backend from before the field.
    as_of_ms = asleep_until(db, frame, 30)
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'nextSleep': 120, 'refreshInterval': 60}),
    )
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True
    meta_key = server_render._prerender_meta_key(int(frame.id))
    record = json.loads(await redis.get(meta_key))
    del record['nextRender']
    await redis.set(meta_key, json.dumps(record))
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', refusing_render)
    old = await no_auth_client.get(url, params={'scene': 'clock'}, headers=auth(frame))
    assert old.status_code == 200, old.text
    assert 'x-frameos-next-render' not in old.headers


# ------------------------------------------------------- nothing on the board


SECRET_SCENES = [
    {
        'id': 'immich',
        'name': 'Album',
        'nodes': [
            {'id': 'a', 'type': 'app', 'data': {'keyword': 'data/openaiImage'}},
            {'id': 'b', 'type': 'app', 'data': {'keyword': 'image/photoAlbum', 'config': {'url': 'https://h/shared/pk_secretlink'}}},
        ],
        'edges': [],
        'fields': [{'name': 'token', 'type': 'string', 'value': 'field-secret', 'access': 'public'}],
    },
]


@pytest.mark.asyncio
async def test_a_board_rendered_here_holds_one_empty_scene_and_no_keys(async_client, no_auth_client, db):
    """docs/server-rendering.md "Nothing to keep on the board": its scenes and
    the account's keys stay here, where they run."""
    from app.api.embedded_device import embedded_settings_payload
    from app.models.settings import Settings
    from app.utils.server_render import SERVER_RENDERED_BOARD_SCENE

    frame = await server_rendered_frame(async_client, db)
    frame.scenes = SECRET_SCENES
    db.add_all([frame, Settings(project_id=frame.project_id, key='openAI', value={'apiKey': 'sk-account'})])
    db.commit()

    scenes = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes', headers=auth(frame))
    settings = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))

    assert scenes.status_code == 200, scenes.text
    assert scenes.json() == [SERVER_RENDERED_BOARD_SCENE]
    assert settings.status_code == 200, settings.text
    assert set(settings.json()) == {'frame', 'schedule'}
    assert settings.json()['frame']['renderMode'] == 'remote'
    for secret in ('sk-account', 'pk_secretlink', 'field-secret'):
        assert secret not in scenes.text and secret not in settings.text
    # The render here is still given them.
    assert embedded_settings_payload(db, frame) == {'openAI': {'apiKey': 'sk-account'}}

    # Back to rendering itself: the scenes and the key come back.
    frame.device_config = {**frame.device_config, 'renderMode': 'local'}
    db.add(frame)
    db.commit()
    scenes = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes', headers=auth(frame))
    settings = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert [scene['id'] for scene in scenes.json()] == ['immich']
    assert settings.json()['openAI'] == {'apiKey': 'sk-account'}


@pytest.mark.asyncio
async def test_a_preview_stays_here_too(async_client, no_auth_client, db, redis):
    """"Preview on frame" on a board rendered here: the render runs the
    preview, the board still holds the empty scene."""
    from app.utils.embedded_commands import queue_embedded_scene_preview
    from app.utils.server_render import SERVER_RENDERED_BOARD_SCENE

    frame = await server_rendered_frame(async_client, db)
    await queue_embedded_scene_preview(db, redis, frame, SECRET_SCENES, 'immich')
    db.commit()

    scenes = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes', headers=auth(frame))
    assert scenes.json() == [SERVER_RENDERED_BOARD_SCENE]


@pytest.mark.asyncio
async def test_a_deploy_is_acked_when_the_board_holds_the_empty_scene(async_client, no_auth_client, db):
    """The ETag is the empty scene's, so the queue's deploy bookkeeping holds."""
    from app.models.frame_command import FrameCommand

    frame = await server_rendered_frame(async_client, db)
    command = enqueue_frame_command(db, frame, 'set_scenes', {})
    db.commit()

    scenes = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes', headers=auth(frame))
    pulled = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands',
        json={'scenes_checksum': scenes.headers['etag']},
        headers=auth(frame),
    )
    assert pulled.status_code == 200, pulled.text
    db.expire_all()
    assert db.get(FrameCommand, command.id).status == 'acked'


@pytest.mark.asyncio
async def test_a_switch_or_a_state_reaches_the_board_without_the_state(async_client, no_auth_client, db, redis):
    """The backend holds them before the queue; the board only pulls on
    them. A frame that renders itself still gets them whole."""
    frame = await server_rendered_frame(async_client, db)
    with_state = {'scene_id': 'clock', 'state': {'label': 'field-secret'}}
    event = {'name': 'setSceneState', 'payload': {'state': {'label': 'field-secret'}}}
    enqueue_frame_command(db, frame, 'set_current_scene', with_state)
    enqueue_frame_command(db, frame, 'scene_event', event)
    db.commit()

    pulled = await no_auth_client.post(f'/api/frames/{frame.id}/embedded/commands', json={}, headers=auth(frame))
    assert pulled.status_code == 200, pulled.text
    commands = pulled.json()['commands']
    assert [(c['type'], c.get('scene_id'), c.get('state'), c.get('payload')) for c in commands] == [
        ('set_current_scene', 'clock', None, None),
        ('scene_event', None, None, {}),
    ]
    assert 'field-secret' not in pulled.text

    frame.device_config = {**frame.device_config, 'renderMode': 'local'}
    db.add(frame)
    enqueue_frame_command(db, frame, 'set_current_scene', with_state)
    enqueue_frame_command(db, frame, 'scene_event', event)
    db.commit()
    pulled = await no_auth_client.post(f'/api/frames/{frame.id}/embedded/commands', json={}, headers=auth(frame))
    commands = pulled.json()['commands']
    assert commands[0]['state'] == {'label': 'field-secret'}
    assert commands[1]['payload'] == event['payload']


def test_the_empty_scene_is_the_corpus():
    """Both planes send the same one (docs/server-rendered-board-scene.json)."""
    from pathlib import Path

    from app.utils.server_render import SERVER_RENDERED_BOARD_SCENE

    corpus = Path(__file__).resolve().parents[4] / 'docs' / 'server-rendered-board-scene.json'
    assert json.loads(corpus.read_text())['scene'] == SERVER_RENDERED_BOARD_SCENE


# ------------------------------------------------- only what changed

FOSB_FIXTURES = Path(__file__).resolve().parents[4] / 'docs' / 'fosb-fixtures.json'


def _inflate(body: bytes) -> bytes:
    """A version 2 body's payload, as the board's ROM inflater reads it."""
    return zlib.decompress(body[44:], -15)


def _apply(payload: bytes, base_packed: bytes, delta: bool) -> bytes:
    """What the board writes into its panel buffer (fos_fosb_writer_feed)."""
    if not delta:
        return payload
    out = bytearray(base_packed)
    at = 0
    while at < len(payload):
        offset, length = struct.unpack_from('<II', payload, at)
        out[offset:offset + length] = payload[at + 8:at + 8 + length]
        at += 8 + length
    return bytes(out)


def test_the_fosb_corpus():
    """Both planes make the same deltas (docs/fosb-fixtures.json; the cloud's
    fosb.test.ts replays the same cases)."""
    corpus = json.loads(FOSB_FIXTURES.read_text())
    assert corpus['block'] == server_render.FOSB_DELTA_BLOCK
    for case in corpus['cases']:
        body = bytes.fromhex(case['body'])
        base = bytes.fromhex(case['base']) if case['base'] is not None else None
        if case['runs'] is not None:
            assert [list(run) for run in fosb_delta_runs(base[12:], body[12:])] == case['runs'], case['name']
        answer = fosb_v2(body, base)
        assert answer[:4] == b'FOSB' and answer[4] == 2, case['name']
        assert answer[5:10] == body[5:10], case['name']
        flags = struct.unpack_from('<H', answer, 10)[0]
        assert flags == (server_render.FOSB_FLAG_DEFLATE | (server_render.FOSB_FLAG_DELTA if case['delta'] else 0))
        assert answer[12:44].hex() == case['sha256']
        payload = _inflate(answer)
        assert payload.hex() == case['payload'], case['name']
        assert _apply(payload, (base or body)[12:], case['delta']) == body[12:], case['name']


def test_a_board_that_reads_version_2_says_so_with_a_number():
    assert fosb_reads_v2('2') and fosb_reads_v2(' 3 ')
    assert not fosb_reads_v2(None) and not fosb_reads_v2('1') and not fosb_reads_v2('yes')


def changing_renderer(width_hint: int, state=None):
    """One picture, then the same with one band of rows changed: what a tap
    on a field does to a form."""
    calls = {'n': 0}

    async def fake_render(frame_arg, width, height, **kwargs):
        calls['n'] += 1
        pixels = bytearray(bytes((255, 255, 255, 255)) * (width * height))
        if calls['n'] > 1:
            for y in range(height // 4, height // 4 + 4):
                pixels[y * width * 4:(y + 1) * width * 4] = bytes((0, 0, 0, 255)) * width
        return bytes(pixels), state, None

    return fake_render


@pytest.mark.asyncio
async def test_a_board_that_reads_version_2_gets_what_changed_since_its_picture(
    async_client, no_auth_client, db, redis, monkeypatch
):
    frame = await server_rendered_frame(async_client, db)
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', changing_renderer(0))
    url = f'/api/frames/{frame.id}/embedded/render'
    v2 = {**auth(frame), 'X-FrameOS-Fosb': '2'}

    # Its first picture, whole and deflated.
    first = await no_auth_client.get(url, headers=v2)
    assert first.status_code == 200, first.text
    assert first.content[4] == 2
    assert struct.unpack_from('<H', first.content, 10)[0] == server_render.FOSB_FLAG_DEFLATE
    picture = _inflate(first.content)
    assert hashlib.sha256(picture).digest() == first.content[12:44]
    # The ETag names the picture, whatever the encoding: the version 1 body's.
    etag = first.headers['etag']
    assert etag == fosb_etag(first.content[:4] + bytes((1,)) + first.content[5:10] + b'\0\0' + picture)

    # The next, against it: the rows that changed, and the board's buffer
    # becomes the new picture.
    second = await no_auth_client.get(url, headers={**v2, 'If-None-Match': etag})
    assert second.status_code == 200
    flags = struct.unpack_from('<H', second.content, 10)[0]
    assert flags == server_render.FOSB_FLAG_DEFLATE | server_render.FOSB_FLAG_DELTA
    assert len(second.content) < len(first.content)
    after = _apply(_inflate(second.content), picture, True)
    assert hashlib.sha256(after).digest() == second.content[12:44]
    assert second.headers['etag'] == fosb_etag(first.content[:4] + bytes((1,)) + first.content[5:10] + b'\0\0' + after)

    # A board that shows something else gets the picture whole.
    other = await no_auth_client.get(url, headers={**v2, 'If-None-Match': '"0123456789abcdef0123456789abcdef"'})
    assert struct.unpack_from('<H', other.content, 10)[0] == server_render.FOSB_FLAG_DEFLATE
    # And one that does not say it reads version 2, version 1 as ever.
    old = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': etag})
    assert old.content[4] == 1 and old.content[12:] == after


@pytest.mark.asyncio
async def test_the_pull_says_where_a_press_does_something(async_client, no_auth_client, db, redis, monkeypatch):
    """On the picture and on its 304: the board clicks at a press it takes
    before it asks (docs/server-rendering.md "The click")."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'pressMap': '10,20,110,70;!0,0,200,100'}),
    )
    url = f'/api/frames/{frame.id}/embedded/render'
    first = await no_auth_client.get(url, headers=auth(frame))
    assert first.headers['x-frameos-press'] == '10,20,110,70;!0,0,200,100'
    same = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': first.headers['etag']})
    assert same.status_code == 304
    assert same.headers['x-frameos-press'] == '10,20,110,70;!0,0,200,100'

    # Nothing takes a press, or the bundle says nothing, or it is not a map.
    for press_map in ('', None, '1,2,3,4\r\nX-Injected: 1', 'a,b,c,d'):
        monkeypatch.setattr(
            'app.api.embedded_device.render_scene_rgba_and_state',
            recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'pressMap': press_map}),
        )
        quiet = await no_auth_client.get(url, headers=auth(frame))
        assert 'x-frameos-press' not in quiet.headers, press_map


@pytest.mark.asyncio
async def test_the_pull_carries_the_scenes_tone(async_client, no_auth_client, db, redis, monkeypatch):
    """The render's frameos.tone() goes to the board as X-FrameOS-Tone, on a
    304 too: the scene asked for it in this render (docs/tones.md)."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    monkeypatch.setattr(
        'app.api.embedded_device.render_scene_rgba_and_state',
        recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'tones': '880:200,0:50,1320:300'}),
    )
    url = f'/api/frames/{frame.id}/embedded/render'
    first = await no_auth_client.get(url, headers=auth(frame))
    assert first.headers['x-frameos-tone'] == '880:200,0:50,1320:300'
    same = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': first.headers['etag']})
    assert same.status_code == 304
    assert same.headers['x-frameos-tone'] == '880:200,0:50,1320:300'

    # No tone, or the bundle says nothing, or it is not notes.
    for tones in ('', None, '880:200\r\nX-Injected: 1', '880', 'a:b', '1:' + '9' * 300):
        monkeypatch.setattr(
            'app.api.embedded_device.render_scene_rgba_and_state',
            recording_renderer([], state={'sceneId': 'clock', 'state': {}, 'tones': tones}),
        )
        quiet = await no_auth_client.get(url, headers=auth(frame))
        assert 'x-frameos-tone' not in quiet.headers, tones


# ------------------------------------------------- what went wrong, in the log


def _logged(db, frame: Frame) -> list[dict]:
    from app.models.log import Log

    db.expire_all()
    rows = db.query(Log).filter(Log.frame_id == frame.id, Log.type == 'webhook').order_by(Log.id).all()
    return [json.loads(row.line) for row in rows]


def renderer_that_logs(lines: list[str]):
    async def fake_render(frame_arg, width, height, **kwargs):
        kwargs['scene_logs'].extend(lines)
        return bytes((0, 0, 0, 255)) * (width * height), None, None

    return fake_render


@pytest.mark.asyncio
@pytest.mark.skipif(not thin_client_renderer_available(), reason='no node or wasm bundle')
async def test_a_scenes_error_reaches_the_frames_log(async_client, no_auth_client, db, redis):
    """The real runtime: an app that throws still leaves a picture, and the
    reason was lost with the render process."""
    source = "export function get() { throw new Error('no forecast today') }"
    config = {'name': 'Broken', 'category': 'data', 'fields': [], 'output': [{'name': 'image', 'type': 'image'}]}
    frame = await server_rendered_frame(async_client, db)
    frame.scenes = [{
        'id': 'broken', 'name': 'Broken', 'default': True, 'settings': {'execution': 'interpreted'}, 'fields': [],
        'apps': {'broken': {'sources': {'app.ts': source, 'config.json': json.dumps(config)}}},
        'nodes': [
            {'id': '1', 'type': 'event', 'data': {'keyword': 'render'}},
            {'id': '2', 'type': 'app', 'data': {'keyword': 'render/image', 'config': {}}},
            {'id': '3', 'type': 'app', 'data': {'keyword': 'broken', 'config': {}}},
        ],
        'edges': [
            {'id': 'e1', 'source': '1', 'sourceHandle': 'next', 'target': '2', 'targetHandle': 'prev'},
            {'id': 'e2', 'source': '3', 'sourceHandle': 'fieldOutput', 'target': '2',
             'targetHandle': 'fieldInput/image'},
        ],
    }]
    db.add(frame)
    db.commit()

    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert unquote(response.headers['X-FrameOS-Scene']) == 'broken'
    assert any('no forecast today' in str(line.get('error')) for line in _logged(db, frame))


@pytest.mark.asyncio
async def test_only_the_errors_of_an_ordinary_pull_are_logged(async_client, no_auth_client, db, redis, monkeypatch):
    frame = await server_rendered_frame(async_client, db)
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', renderer_that_logs([
        '{"event":"render:scene","sceneId":"clock"}',
        'http: GET https://api.example failed: Error: timed out',
        '{"event":"event:button","origin":"driver"}',
        '{"event":"error:1:render","error":"HTTP request failed"}',
        '{"event":"render:done","sceneId":"clock"}',
    ]))
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert _logged(db, frame) == [
        {'event': 'log', 'message': 'http: GET https://api.example failed: Error: timed out'},
        {'event': 'error:1:render', 'error': 'HTTP request failed'},
    ]


@pytest.mark.asyncio
async def test_a_render_without_a_picture_says_why_in_the_log(async_client, no_auth_client, db, redis, monkeypatch):
    frame = await server_rendered_frame(async_client, db)

    async def failing_render(*args, **kwargs):
        return SceneRender(None, error='The scene did not render within 30 seconds.')

    monkeypatch.setattr('app.utils.embedded_render.render_scene', failing_render)
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert _logged(db, frame) == [
        {'event': 'render:error', 'error': 'The scene did not render within 30 seconds.'}]


@pytest.mark.asyncio
async def test_the_errors_of_a_picture_drawn_before_the_wake_are_logged_at_the_wake(
    async_client, no_auth_client, db, redis, monkeypatch
):
    """Not while the frame sleeps: its log would say it was heard from."""
    frame = await server_rendered_frame(async_client, db)
    await redis.set(f'frame:{frame.id}:active_scene', 'clock')
    as_of_ms = asleep_until(db, frame, 30)
    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', renderer_that_logs(
        ['{"event":"error:1:render","error":"HTTP request failed"}']))
    assert await prerender_thin_client(db, redis, frame, as_of_ms) is True
    assert _logged(db, frame) == []

    monkeypatch.setattr('app.api.embedded_device.render_scene_rgba_and_state', refusing_render)
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/render', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert _logged(db, frame) == [{'event': 'error:1:render', 'error': 'HTTP request failed'}]
