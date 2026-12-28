import json

import pytest

from app.models.frame import Frame
from app.tasks.embedded_firmware import ensure_embedded_frame_defaults


@pytest.fixture
def virtual_assets_dir(tmp_path, monkeypatch):
    root = tmp_path / "virtual_assets"
    monkeypatch.setenv("FRAMEOS_VIRTUAL_ASSETS_DIR", str(root))
    return root


@pytest.fixture
def no_wasm_bundle(monkeypatch):
    """No wasm runtime, as on CI: with a bundle in the checkout
    (frameos/wasm/dist/assets after an npm build) the virtual frame renders
    for real and the state it reads back gains the implicit refreshInterval,
    which a test of the public-field filter must not depend on."""
    from app.utils import embedded_render

    monkeypatch.setattr(embedded_render, "wasm_assets_dir", lambda: None)


async def create_virtual_frame(async_client, db) -> Frame:
    response = await async_client.post('/api/frames/new', json={
        'name': 'Virtual Frame',
        'frame_host': '',
        'server_host': 'localhost',
        'mode': 'embedded',
        'platform': 'virtual',
    })
    assert response.status_code == 200, response.text
    frame = db.get(Frame, response.json()['frame']['id'])
    ensure_embedded_frame_defaults(frame, 'virtual')
    frame.width = 320
    frame.height = 240
    db.add(frame)
    db.commit()
    assert frame.server_api_key
    return frame


@pytest.mark.asyncio
async def test_virtual_image_requires_token(async_client, no_auth_client, db):
    frame = await create_virtual_frame(async_client, db)
    response = await no_auth_client.get(f'/api/frames/{frame.id}/virtual/image')
    assert response.status_code == 401
    response = await no_auth_client.get(f'/api/frames/{frame.id}/virtual/image?k=wrong')
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_virtual_image_rejected_for_hardware_frames(async_client, no_auth_client, db):
    response = await async_client.post('/api/frames/new', json={
        'name': 'ESP32 Frame',
        'frame_host': '',
        'server_host': 'localhost',
        'mode': 'embedded',
        'platform': 'esp32-s3',
    })
    frame = db.get(Frame, response.json()['frame']['id'])
    ensure_embedded_frame_defaults(frame)
    db.add(frame)
    db.commit()

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/virtual/image?k=any-token')
    assert response.status_code == 400


@pytest.mark.asyncio
async def test_virtual_image_serves_png_at_configured_size(async_client, no_auth_client, db):
    import io

    from PIL import Image

    frame = await create_virtual_frame(async_client, db)
    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/virtual/image?k={frame.device_config["viewToken"]}')
    assert response.status_code == 200, response.text
    assert response.headers['content-type'] == 'image/png'
    assert response.headers['cache-control'] == 'no-store'
    image = Image.open(io.BytesIO(response.content))
    assert image.size == (320, 240)


@pytest.mark.asyncio
async def test_virtual_image_answers_503_when_the_render_queue_is_full(async_client, no_auth_client, db, monkeypatch):
    from app.utils.embedded_render import RenderQueueFull

    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [{'id': 'scene-1', 'name': 'Busy', 'nodes': [], 'edges': []}]
    db.add(frame)
    db.commit()

    async def queue_full(*_args, **_kwargs):
        raise RenderQueueFull()

    monkeypatch.setattr('app.api.virtual_frame.render_scene_rgba_and_state', queue_full)

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/virtual/image?k={frame.device_config["viewToken"]}')
    assert response.status_code == 503, response.text
    assert response.headers['Retry-After'] == '5'


@pytest.mark.asyncio
async def test_virtual_image_bw_color_mode(async_client, no_auth_client, db):
    import io

    from PIL import Image

    frame = await create_virtual_frame(async_client, db)
    frame.device_config = {**(frame.device_config or {}), 'colorMode': 'bw'}
    db.add(frame)
    db.commit()

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/virtual/image?k={frame.device_config["viewToken"]}')
    assert response.status_code == 200
    image = Image.open(io.BytesIO(response.content)).convert('RGB')
    colors = image.getcolors(maxcolors=16)
    assert colors is not None  # quantized to a handful of colors
    for _count, color in colors:
        assert color in ((0, 0, 0), (255, 255, 255))


@pytest.mark.asyncio
async def test_virtual_page_embeds_image_and_paces_by_the_scene(async_client, no_auth_client, db):
    frame = await create_virtual_frame(async_client, db)
    # The page asks again when the picture says the scene wants its next one,
    # else after a minute.

    response = await no_auth_client.get(
        f'/api/frames/{frame.id}/virtual/page?k={frame.device_config["viewToken"]}')
    assert response.status_code == 200
    body = response.text
    assert f'/api/frames/{frame.id}/virtual/image?k={frame.device_config["viewToken"]}' in body
    assert 'X-FrameOS-Next-Render' in body
    assert 'let next = 60;' in body


@pytest.mark.asyncio
async def test_virtual_image_says_when_the_scene_wants_the_next(async_client, no_auth_client, db, monkeypatch):
    from app.api import virtual_frame as vf

    frame = await create_virtual_frame(async_client, db)
    next_state: dict = {'sceneId': 'scene-a', 'state': {}, 'refreshInterval': 900}

    async def fake_render(frame_arg, width, height, **kwargs):
        return b'\x00' * (width * height * 4), dict(next_state), None

    monkeypatch.setattr(vf, 'render_scene_rgba_and_state', fake_render)
    url = f'/api/frames/{frame.id}/virtual/image?k={frame.device_config["viewToken"]}'

    response = await no_auth_client.get(url)
    assert response.status_code == 200
    assert response.headers['X-FrameOS-Next-Render'] == '900'

    # This render's nextSleep wins over the interval.
    next_state['nextSleep'] = 120
    response = await no_auth_client.get(url)
    assert response.headers['X-FrameOS-Next-Render'] == '120'

    # A render that says nothing: no header, and the page waits its minute.
    next_state.clear()
    response = await no_auth_client.get(url)
    assert response.status_code == 200
    assert 'X-FrameOS-Next-Render' not in response.headers


@pytest.mark.asyncio
async def test_virtual_frame_defaults(async_client, db):
    frame = await create_virtual_frame(async_client, db)
    assert frame.device == 'virtual'
    assert frame.embedded['platform'] == 'virtual'


@pytest.mark.asyncio
async def test_virtual_deploy_renders_and_succeeds(async_client, db, redis):
    frame = await create_virtual_frame(async_client, db)
    response = await async_client.post(f'/api/frames/{frame.id}/deploy')
    assert response.status_code == 200, response.text
    assert response.json()['message'] == 'Success'


@pytest.mark.asyncio
async def test_virtual_set_current_scene_event(async_client, db, redis):
    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [
        {'id': 'scene-a', 'name': 'A', 'nodes': [], 'edges': []},
        {'id': 'scene-b', 'name': 'B', 'nodes': [], 'edges': []},
    ]
    db.add(frame)
    db.commit()

    response = await async_client.post(
        f'/api/frames/{frame.id}/event/setCurrentScene',
        json={'sceneId': 'scene-b'},
        headers={'content-type': 'application/json'})
    assert response.status_code == 200, response.text
    assert await redis.get(f'frame:{frame.id}:active_scene') in (b'scene-b', 'scene-b')


@pytest.mark.asyncio
async def test_virtual_render_event(async_client, db, redis):
    frame = await create_virtual_frame(async_client, db)
    response = await async_client.post(f'/api/frames/{frame.id}/event/render')
    assert response.status_code == 200, response.text


@pytest.mark.asyncio
async def test_virtual_activation_persists_scene_image(async_client, db, redis):
    from app.models.scene_image import SceneImage

    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [
        {'id': 'scene-a', 'name': 'A', 'nodes': [], 'edges': []},
        {'id': 'scene-b', 'name': 'B', 'nodes': [], 'edges': []},
    ]
    db.add(frame)
    db.commit()

    response = await async_client.post(
        f'/api/frames/{frame.id}/event/setCurrentScene',
        json={'sceneId': 'scene-b'},
        headers={'content-type': 'application/json'})
    assert response.status_code == 200, response.text

    row = db.query(SceneImage).filter_by(frame_id=frame.id, scene_id='scene-b').first()
    assert row is not None, "SceneImage row should persist for the activated scene"
    assert row.image and row.width == 320

    # And the UI's reload path serves it.
    response = await async_client.get(f'/api/frames/{frame.id}/scene_images/scene-b')
    assert response.status_code == 200, response.text
    assert response.headers['content-type'].startswith('image/')


# ------------------------------------------------------------------- assets


@pytest.mark.asyncio
async def test_virtual_assets_upload_list_download(async_client, db, redis, virtual_assets_dir):
    frame = await create_virtual_frame(async_client, db)

    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/upload',
        data={'path': 'photos'},
        files={'file': ('hello.txt', b'hello world')})
    assert response.status_code == 200, response.text
    assert response.json()['path'] == 'photos/hello.txt'
    assert (virtual_assets_dir / f'frame_{frame.id}' / 'photos' / 'hello.txt').read_bytes() == b'hello world'

    response = await async_client.get(f'/api/frames/{frame.id}/assets')
    assert response.status_code == 200, response.text
    assets = response.json()['assets']
    paths = {a['path']: a for a in assets}
    assert '/srv/assets/photos' in paths and paths['/srv/assets/photos']['is_dir']
    entry = paths['/srv/assets/photos/hello.txt']
    assert entry['size'] == len(b'hello world')
    assert not entry['is_dir']

    response = await async_client.get(
        f'/api/projects/{async_client.project_id}/frames/{frame.id}/asset'
        '?path=photos/hello.txt&mode=download')
    assert response.status_code == 200, response.text
    assert response.content == b'hello world'


@pytest.mark.asyncio
async def test_virtual_assets_mkdir_rename_delete(async_client, db, redis, virtual_assets_dir):
    frame = await create_virtual_frame(async_client, db)

    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/mkdir', data={'path': 'a/b'})
    assert response.status_code == 200, response.text
    assert (virtual_assets_dir / f'frame_{frame.id}' / 'a' / 'b').is_dir()

    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/upload',
        data={'path': 'a/b'},
        files={'file': ('one.txt', b'one')})
    assert response.status_code == 200, response.text

    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/rename',
        data={'src': 'a/b/one.txt', 'dst': 'a/two.txt'})
    assert response.status_code == 200, response.text
    root = virtual_assets_dir / f'frame_{frame.id}'
    assert not (root / 'a' / 'b' / 'one.txt').exists()
    assert (root / 'a' / 'two.txt').read_bytes() == b'one'

    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/delete', data={'path': 'a'})
    assert response.status_code == 200, response.text
    assert not (root / 'a').exists()

    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/delete', data={'path': 'a/two.txt'})
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_virtual_assets_missing_download_404(async_client, db, redis, virtual_assets_dir):
    frame = await create_virtual_frame(async_client, db)
    response = await async_client.get(
        f'/api/projects/{async_client.project_id}/frames/{frame.id}/asset'
        '?path=nope.txt&mode=download')
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_virtual_assets_quota(async_client, db, redis, virtual_assets_dir):
    frame = await create_virtual_frame(async_client, db)
    # ~1 KB quota via the per-frame override.
    frame.device_config = {**(frame.device_config or {}), 'assetsQuotaMb': 0.001}
    db.add(frame)
    db.commit()

    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/upload',
        files={'file': ('big.bin', b'x' * 2000)})
    assert response.status_code == 507, response.text
    assert 'quota' in response.json()['detail'].lower()

    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/upload',
        files={'file': ('small.bin', b'x' * 600)})
    assert response.status_code == 200, response.text

    # The second small file pushes the total over the quota.
    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/upload',
        files={'file': ('small2.bin', b'x' * 600)})
    assert response.status_code == 507

    # Replacing the existing file does not double-count its old bytes.
    response = await async_client.post(
        f'/api/frames/{frame.id}/assets/upload',
        files={'file': ('small.bin', b'y' * 700)})
    assert response.status_code == 200, response.text


def test_virtual_assets_quota_parsing():
    from app.utils.virtual_assets import DEFAULT_QUOTA_MB, quota_bytes

    mb = 1024 * 1024
    assert quota_bytes(Frame(device_config={'assetsQuotaMb': 250})) == 250 * mb
    # Settings forms may deliver numbers as strings.
    assert quota_bytes(Frame(device_config={'assetsQuotaMb': '250'})) == 250 * mb
    for bad in (None, 0, -5, 'lots', True, {}):
        assert quota_bytes(Frame(device_config={'assetsQuotaMb': bad})) == DEFAULT_QUOTA_MB * mb
    assert quota_bytes(Frame(device_config=None)) == DEFAULT_QUOTA_MB * mb


# -------------------------------------------------------------------- state


def _stateful_scene(scene_id='scene-a'):
    return {
        'id': scene_id,
        'name': 'Stateful',
        'nodes': [],
        'edges': [],
        'fields': [
            {'name': 'word', 'type': 'string', 'access': 'public', 'value': 'hi'},
            {'name': 'config', 'type': 'json', 'access': 'public'},
            {'name': 'secret', 'type': 'string', 'access': 'private'},
        ],
    }


@pytest.mark.asyncio
async def test_virtual_set_scene_state_roundtrip(async_client, db, redis, no_wasm_bundle):
    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [_stateful_scene()]
    db.add(frame)
    db.commit()

    response = await async_client.post(
        f'/api/frames/{frame.id}/event/setSceneState',
        json={'sceneId': 'scene-a', 'render': True,
              'state': {'word': 'hello', 'secret': 'nope', 'unknown': 'dropped'}},
        headers={'content-type': 'application/json'})
    assert response.status_code == 200, response.text

    response = await async_client.get(f'/api/frames/{frame.id}/states')
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload['sceneId'] == 'scene-a'
    # Only declared public fields survive the filter.
    assert payload['states']['scene-a'] == {'word': 'hello'}

    response = await async_client.get(f'/api/frames/{frame.id}/state')
    assert response.status_code == 200, response.text
    assert response.json() == {'sceneId': 'scene-a', 'state': {'word': 'hello'}}


@pytest.mark.asyncio
async def test_virtual_state_accepts_the_refresh_interval(async_client, db, redis):
    # Every scene's last control is its refresh interval: implicit here (the
    # scene declares none), or the field a scene gave the role to.
    frame = await create_virtual_frame(async_client, db)
    role_scene = _stateful_scene('scene-b')
    role_scene['fields'].append(
        {'name': 'seconds', 'type': 'float', 'access': 'public', 'value': '600', 'role': 'refreshInterval'})
    frame.scenes = [_stateful_scene(), role_scene]
    db.add(frame)
    db.commit()

    for scene_id, state in (('scene-a', {'refreshInterval': 60}),
                            ('scene-b', {'seconds': 30, 'refreshInterval': 5})):
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setSceneState',
            json={'sceneId': scene_id, 'state': state},
            headers={'content-type': 'application/json'})
        assert response.status_code == 200, response.text

    response = await async_client.get(f'/api/frames/{frame.id}/states')
    states = response.json()['states']
    assert states['scene-a']['refreshInterval'] == 60
    # Once a field has the role, `refreshInterval` is just an undeclared key.
    assert states['scene-b']['seconds'] == 30
    assert 'refreshInterval' not in states['scene-b']


@pytest.mark.asyncio
async def test_virtual_state_merges_and_parses_json_fields(async_client, db, redis, no_wasm_bundle):
    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [_stateful_scene()]
    db.add(frame)
    db.commit()

    for state in ({'word': 'first'}, {'config': '{"a": 1}'}):
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setSceneState',
            json={'sceneId': 'scene-a', 'state': state},
            headers={'content-type': 'application/json'})
        assert response.status_code == 200, response.text

    response = await async_client.get(f'/api/frames/{frame.id}/states')
    states = response.json()['states']
    # Merged across events; json-typed strings parsed like the device does.
    assert states['scene-a'] == {'word': 'first', 'config': {'a': 1}}


@pytest.mark.asyncio
async def test_virtual_set_current_scene_applies_state(async_client, db, redis, no_wasm_bundle):
    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [_stateful_scene('scene-a'), _stateful_scene('scene-b')]
    db.add(frame)
    db.commit()

    response = await async_client.post(
        f'/api/frames/{frame.id}/event/setCurrentScene',
        json={'sceneId': 'scene-b', 'state': {'word': 'switched'}},
        headers={'content-type': 'application/json'})
    assert response.status_code == 200, response.text

    response = await async_client.get(f'/api/frames/{frame.id}/states')
    payload = response.json()
    assert payload['sceneId'] == 'scene-b'
    assert payload['states']['scene-b'] == {'word': 'switched'}


@pytest.mark.asyncio
async def test_virtual_state_rejects_oversized_payload(async_client, db, redis):
    from app.api.virtual_frame import VIRTUAL_STATE_QUOTA_BYTES

    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [_stateful_scene()]
    db.add(frame)
    db.commit()

    response = await async_client.post(
        f'/api/frames/{frame.id}/event/setSceneState',
        json={'sceneId': 'scene-a',
              'state': {'word': 'x' * (VIRTUAL_STATE_QUOTA_BYTES + 1)}},
        headers={'content-type': 'application/json'})
    assert response.status_code == 413


# ------------------------------------------------------- asset write-back


@pytest.mark.asyncio
async def test_virtual_render_passes_save_assets_and_budget(
    async_client, db, redis, virtual_assets_dir, monkeypatch
):
    """The render pipeline forwards the frame's saveAssets config and the
    remaining quota, and a reported write-back invalidates the asset cache."""
    from app.api import virtual_frame as vf

    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [{'id': 'scene-a', 'name': 'A', 'nodes': [], 'edges': []}]
    frame.save_assets = True
    frame.device_config = {**(frame.device_config or {}), 'assetsQuotaMb': 1}
    db.add(frame)
    db.commit()

    # Prime the asset list cache so we can observe the invalidation.
    response = await async_client.get(f'/api/frames/{frame.id}/assets')
    assert response.status_code == 200
    assert response.json()['assets'] == []

    captured = {}

    async def fake_render(frame_arg, width, height, **kwargs):
        captured.update(kwargs)
        # Simulate the harness writing a scene-saved asset back to disk.
        target = virtual_assets_dir / f'frame_{frame_arg.id}' / 'wikicommons' / 'img.abc123.jpg'
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b'jpeg-bytes')
        rgba = b'\x00' * (width * height * 4)
        return rgba, None, {'files': ['wikicommons/img.abc123.jpg'], 'skippedOverBudget': 0}

    monkeypatch.setattr(vf, 'render_scene_rgba_and_state', fake_render)

    response = await async_client.post(f'/api/frames/{frame.id}/event/render')
    assert response.status_code == 200, response.text

    assert captured['save_assets'] is True
    assert captured['assets_write_budget'] == 1024 * 1024  # empty store: full quota
    assert captured['assets_dir'].endswith(f'frame_{frame.id}')

    # The write-back invalidated the cached (empty) listing.
    response = await async_client.get(f'/api/frames/{frame.id}/assets')
    assert response.status_code == 200
    paths = [a['path'] for a in response.json()['assets']]
    assert '/srv/assets/wikicommons/img.abc123.jpg' in paths


@pytest.mark.asyncio
async def test_virtual_set_next_scene_applies_state_and_renders(async_client, db, redis):
    # The workspace's "Apply to active scene" / "Deploy & activate" for a scene
    # it counts as unsaved or undeployed posts here, not to the event route.
    # Until 2026-10-12 a virtual frame fell through to the SSH branch and
    # failed with "No SSH private keys available for this frame", losing the
    # state; now it is the same switch the event route makes, plus the deploy
    # record.
    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [_stateful_scene('scene-a'), _stateful_scene('scene-b')]
    db.add(frame)
    db.commit()

    response = await async_client.post(
        f'/api/frames/{frame.id}/set_next_scene',
        json={'sceneId': 'scene-b', 'state': {'word': 'switched', 'secret': 'nope'}, 'fastDeploy': True})
    assert response.status_code == 200, response.text
    assert response.json() == {'message': 'Scene applied'}

    response = await async_client.get(f'/api/frames/{frame.id}/states')
    payload = response.json()
    assert payload['sceneId'] == 'scene-b'
    # A checkout with a wasm bundle renders for real and the readback adds
    # the implicit refreshInterval; CI has no bundle. Either way the public
    # field is kept and the private one filtered.
    stored = payload['states']['scene-b']
    assert stored['word'] == 'switched'
    assert 'secret' not in stored
    assert await redis.get(f'frame:{frame.id}:active_scene') in (b'scene-b', 'scene-b')

    db.refresh(frame)
    assert frame.last_successful_deploy is not None
    assert [s['id'] for s in frame.last_successful_deploy['scenes']] == ['scene-a', 'scene-b']

    response = await async_client.get(f'/api/frames/{frame.id}/logs')
    events = []
    for entry in response.json()['logs']:
        try:
            events.append(__import__('json').loads(entry['line']))
        except ValueError:
            continue
    switch = next(e for e in events if e.get('event') == 'event:setCurrentScene')
    assert switch['origin'] == 'http:admin'
    assert switch['sceneId'] == 'scene-b'
    assert switch['payload'] == {'sceneId': 'scene-b', 'state': {'word': 'switched', 'secret': 'nope'}}
    rendered = [e for e in events if e.get('event') == 'render:done']
    assert rendered and rendered[-1]['sceneId'] == 'scene-b'


@pytest.mark.asyncio
async def test_virtual_set_next_scene_without_state_keeps_the_stored_state(async_client, db, redis):
    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [_stateful_scene('scene-a')]
    db.add(frame)
    db.commit()
    response = await async_client.post(
        f'/api/frames/{frame.id}/event/setSceneState',
        json={'sceneId': 'scene-a', 'state': {'word': 'kept'}},
        headers={'content-type': 'application/json'})
    assert response.status_code == 200, response.text

    response = await async_client.post(
        f'/api/frames/{frame.id}/set_next_scene', json={'sceneId': 'scene-a'})
    assert response.status_code == 200, response.text
    response = await async_client.get(f'/api/frames/{frame.id}/states')
    assert response.json()['states']['scene-a']['word'] == 'kept'


@pytest.mark.asyncio
async def test_virtual_scene_events_are_logged_like_a_device(async_client, db, redis):
    frame = await create_virtual_frame(async_client, db)
    frame.scenes = [_stateful_scene('scene-a')]
    db.add(frame)
    db.commit()
    response = await async_client.post(
        f'/api/frames/{frame.id}/event/setSceneState',
        json={'sceneId': 'scene-a', 'state': {'word': 'logged'}},
        headers={'content-type': 'application/json'})
    assert response.status_code == 200, response.text
    response = await async_client.get(f'/api/frames/{frame.id}/logs')
    lines = [entry['line'] for entry in response.json()['logs']]
    assert any('"event":"event:setSceneState"' in line and '"origin":"http:admin"' in line for line in lines)


@pytest.mark.asyncio
async def test_virtual_scene_events_are_logged_without_secret_fields(async_client, db, redis):
    frame = await create_virtual_frame(async_client, db)
    scene = _stateful_scene('scene-a')
    scene['fields'] = [
        *scene['fields'],
        {'name': 'apiKey', 'type': 'string', 'access': 'public', 'persist': 'disk', 'secret': True},
    ]
    frame.scenes = [scene]
    db.add(frame)
    db.commit()
    response = await async_client.post(
        f'/api/frames/{frame.id}/event/setSceneState',
        json={'sceneId': 'scene-a', 'state': {'word': 'logged', 'apiKey': 'k-123'}},
        headers={'content-type': 'application/json'})
    assert response.status_code == 200, response.text
    response = await async_client.get(f'/api/frames/{frame.id}/logs')
    lines = [entry['line'] for entry in response.json()['logs']]
    assert not any('k-123' in line for line in lines)
    assert any('"apiKey":"[redacted]"' in line and '"word":"logged"' in line for line in lines)
    # The scene still has it.
    response = await async_client.get(f'/api/frames/{frame.id}/states')
    assert response.json()['states']['scene-a']['apiKey'] == 'k-123'


def test_the_state_of_a_scene_nobody_knows_is_redacted_whole():
    from app.utils.frame_secrets import redact_scene_secrets

    scenes = [{'id': 'a', 'fields': [{'name': 'apiKey', 'secret': True}]}]
    payload = {'sceneId': 'b', 'state': {'word': 'w', 'token': 't-1', 'cleared': ''}}
    assert redact_scene_secrets(payload, scenes, 'b')['state'] == {
        'word': '[redacted]', 'token': '[redacted]', 'cleared': ''}
    assert payload['state']['token'] == 't-1'
    assert redact_scene_secrets(payload, scenes, None)['state'] == payload['state']


@pytest.mark.asyncio
async def test_a_virtual_frames_render_errors_are_logged(async_client, db, redis, monkeypatch):
    import app.api.virtual_frame as vf
    from app.models.log import Log

    frame = await create_virtual_frame(async_client, db)

    async def fake_render(frame_arg, width, height, **kwargs):
        kwargs['scene_logs'].append('{"event":"error:1:render","error":"HTTP request failed"}')
        return bytes((0, 0, 0, 255)) * (width * height), None, None

    monkeypatch.setattr(vf, 'render_scene_rgba_and_state', fake_render)
    await vf.refresh_virtual_frame_image(db, redis, frame)
    events = [json.loads(row.line)['event'] for row in
              db.query(Log).filter(Log.frame_id == frame.id, Log.type == 'webhook').order_by(Log.id)]
    assert events[-3:] == ['render:scene', 'error:1:render', 'render:done']
