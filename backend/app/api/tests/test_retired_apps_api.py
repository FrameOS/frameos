"""The retired Nim Immich app (app/utils/retired_apps.py) at the routes that
store scenes and the routes that send them to a device."""

from unittest.mock import AsyncMock, patch

import pytest

from app.api.tests.test_embedded_device import auth, device_frame
from app.models.settings import Settings
from app.utils.retired_apps import frame_runtime_version, replacement_app_entry


def immich_js_scene() -> dict:
    """A scene as the backend stores it once data/immich is retired."""
    return {
        'id': 'photos',
        'name': 'Photos',
        'nodes': [{'id': 'n1', 'type': 'app', 'data': {'keyword': 'immich', 'config': {'mode': 'favorites'}}}],
        'edges': [],
        'apps': {'immich': replacement_app_entry('repo/apps/image/immich')},
    }


def assert_sent_as_an_app_with_immich(scene: dict) -> None:
    """The scene as a runtime that reads the calls is sent it: its graph
    written as one app (docs/graph-to-app.md "Sent to a frame"), which holds
    the immich JS app's code. Where node is not installed the backend sends
    the graph, with the JS app as its node."""
    import shutil

    if shutil.which('node') is None:
        assert scene['nodes'][0]['data']['keyword'] == 'immich'
        return
    assert not scene.get('nodes') and scene['app'] in scene['apps']
    assert 'apps/immich/app.ts' in scene['apps'][scene['app']]['sources']


def immich_nim_scene() -> dict:
    return {
        'id': 'photos',
        'name': 'Photos',
        'nodes': [{'id': 'n1', 'type': 'app', 'data': {'keyword': 'data/immich', 'config': {'mode': 'favorites'}}}],
        'edges': [],
    }


def report_boot(db, frame, version: str) -> None:
    """What models/log.py records from the board's bootup line."""
    frame.embedded = {**(frame.embedded or {}), 'lastBoot': {'frameosVersion': version}}
    db.add(frame)
    db.commit()


@pytest.mark.asyncio
async def test_esp32_on_older_firmware_gets_the_retired_keyword(async_client, no_auth_client, db):
    """Firmware from before the Nim Immich app was retired still has it and
    lacks frameos.fetchImage: it gets `data/immich`. Once the board boots a
    release with the replacement it gets the JS app — and a different ETag,
    which is what moves it over on its first pull after the OTA (the bootup
    line is posted before that pull)."""
    frame = await device_frame(async_client, db)
    frame.scenes = [immich_js_scene()]
    report_boot(db, frame, '2026.10.10')
    url = f'/api/frames/{frame.id}/embedded/scenes'

    older = await no_auth_client.get(url, headers=auth(frame))
    assert older.status_code == 200, older.text
    assert older.json()[0]['nodes'][0]['data'] == {'keyword': 'data/immich', 'config': {'mode': 'favorites'}}
    assert 'apps' not in older.json()[0]

    report_boot(db, frame, '2026.10.11')
    current = await no_auth_client.get(url, headers={**auth(frame), 'If-None-Match': older.headers['etag']})
    assert current.status_code == 200, current.text
    assert current.json()[0]['nodes'][0]['data']['keyword'] == 'immich'
    assert current.json()[0]['apps']['immich']['origin'] == 'repo/apps/image/immich'
    assert current.headers['etag'] != older.headers['etag']

    # The stored scenes are untouched.
    db.refresh(frame)
    assert frame.scenes[0]['nodes'][0]['data']['keyword'] == 'immich'
    assert frame_runtime_version(frame) == '2026.10.11'


@pytest.mark.asyncio
async def test_esp32_that_never_reported_a_version_gets_the_js_app(async_client, no_auth_client, db):
    """Unknown is a fresh flash of the release this backend carries."""
    frame = await device_frame(async_client, db)
    frame.scenes = [immich_js_scene()]
    db.add(frame)
    db.commit()
    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert_sent_as_an_app_with_immich(response.json()[0])


@pytest.mark.asyncio
async def test_settings_follow_a_scene_on_the_immich_js_app(async_client, no_auth_client, db):
    """The JS app declares the `immich` settings group in its own config.json,
    so the group still reaches the device once the scene stops naming the Nim
    app."""
    frame = await device_frame(async_client, db)
    frame.scenes = [immich_js_scene()]
    db.add_all([
        frame,
        Settings(project_id=frame.project_id, key='immich', value={'url': 'https://photos.example', 'apiKey': 'k'}),
    ])
    db.commit()

    response = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/settings', headers=auth(frame))
    assert response.status_code == 200, response.text
    assert response.json()['immich'] == {'url': 'https://photos.example', 'apiKey': 'k'}


@pytest.mark.asyncio
async def test_saving_a_frame_stores_the_js_app(async_client, db):
    """An editor tab (or a saved draft) from before the upgrade still holds
    data/immich: the save stores what it became."""
    frame = await device_frame(async_client, db)
    response = await async_client.post(f'/api/frames/{frame.id}', json={'scenes': [immich_nim_scene()]})
    assert response.status_code == 200, response.text
    db.refresh(frame)
    scene = frame.scenes[0]
    assert scene['nodes'][0]['data']['keyword'] == 'immich'
    assert scene['apps']['immich']['origin'] == 'repo/apps/image/immich'


@pytest.mark.asyncio
async def test_preview_upload_goes_out_as_the_frames_runtime_reads_it(async_client, db):
    frame = await device_frame(async_client, db)
    frame.embedded = {**(frame.embedded or {}), 'lastBoot': {'frameosVersion': '2026.10.10'}}
    db.add(frame)
    db.commit()
    forwarded = AsyncMock(return_value=None)
    with patch('app.api.frames._forward_frame_request', forwarded):
        response = await async_client.post(
            f'/api/frames/{frame.id}/upload_scenes',
            json={'scenes': [immich_js_scene()], 'sceneId': 'photos'},
        )
    assert response.status_code == 200, response.text
    body = forwarded.await_args.kwargs['json_body']
    assert body['scenes'][0]['nodes'][0]['data']['keyword'] == 'data/immich'
    assert 'apps' not in body['scenes'][0]


def test_get_interpreted_scenes_json_follows_the_runtime(db):
    from app.models.frame import Frame, get_interpreted_scenes_json

    frame = Frame(scenes=[{**immich_js_scene(), 'settings': {'execution': 'interpreted'}}])
    assert get_interpreted_scenes_json(frame, '2026.10.10')[0]['nodes'][0]['data']['keyword'] == 'data/immich'
    assert get_interpreted_scenes_json(frame, '2026.10.11')[0]['nodes'][0]['data']['keyword'] == 'immich'
    # A runtime that reads the calls a written graph makes (2026.12.3 on, and
    # one that never said) gets the graph as an app, the JS app inside it.
    assert get_interpreted_scenes_json(frame, '2026.12.2')[0]['nodes'][0]['data']['keyword'] == 'immich'
    assert_sent_as_an_app_with_immich(get_interpreted_scenes_json(frame, '2026.12.3')[0])
    assert_sent_as_an_app_with_immich(get_interpreted_scenes_json(frame)[0])
    # The stored row is never rewritten for a device.
    assert frame.scenes[0]['nodes'][0]['data']['keyword'] == 'immich'
