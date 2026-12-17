"""The frame command queue end to end: the device's pull and ack routes
(app/api/embedded_commands.py), the owner's queue routes, and the producers
that queue instead of pushing for an ESP32 (events, scene switches, OTA)."""
from __future__ import annotations

import json
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, patch

import pytest

from app.api.embedded_device import embedded_scenes_etag, embedded_settings_etag
from app.models.frame import Frame
from app.models.frame_command import FrameCommand
from app.models.log import process_log
from app.utils.frame_commands import enqueue_frame_command

from .test_embedded_firmware import create_embedded_frame


async def _embedded_frame(async_client, db) -> Frame:
    frame_json = await create_embedded_frame(async_client)
    frame = db.get(Frame, frame_json['id'])
    frame.scenes = [{"id": "clock", "name": "Clock", "nodes": [], "edges": []}]
    frame.last_log_at = datetime(2026, 10, 11, 10, 0, 0)
    db.commit()
    return frame


def _device_headers(frame: Frame) -> dict[str, str]:
    return {'Authorization': f'Bearer {frame.server_api_key}'}


def _no_nudge():
    return patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock, return_value=False)


# ------------------------------------------------------------ device routes

@pytest.mark.asyncio
async def test_device_routes_require_the_frames_key(async_client, no_auth_client, db):
    frame = await _embedded_frame(async_client, db)
    response = await no_auth_client.post(f'/api/frames/{frame.id}/embedded/commands', json={})
    assert response.status_code == 401
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands', json={}, headers={'Authorization': 'Bearer nope'}
    )
    assert response.status_code == 401
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands/x/ack', json={'ok': True}, headers={'Authorization': 'Bearer nope'}
    )
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_pull_hands_over_the_queue_and_the_ack_closes_it(async_client, no_auth_client, db, redis):
    frame = await _embedded_frame(async_client, db)
    switch = enqueue_frame_command(db, frame, 'set_current_scene', {'scene_id': 'clock', 'state': {'size': 3}}, detail='Clock')
    frame.next_wake_at = datetime(2026, 10, 11, 12, 0, 0)
    frame.sleep_reason = 'battery'
    db.commit()

    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands',
        json={'frameos_version': '2026.10.5', 'active_scene': 'clock', 'states': {'size': 1}},
        headers=_device_headers(frame),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body['commands'] == [{'id': switch.id, 'type': 'set_current_scene', 'scene_id': 'clock', 'state': {'size': 3}}]
    assert body['pending'] == 1
    assert body['sync'] is False
    db.refresh(switch)
    assert switch.status == 'sent' and switch.sent_at is not None
    # The device is talking: its sleep forecast is spent.
    db.refresh(frame)
    assert frame.next_wake_at is None and frame.sleep_reason is None
    # What it said it shows is what the workspace reads, without a device round trip.
    states = await async_client.get(f'/api/frames/{frame.id}/states')
    assert states.status_code == 200
    assert states.json()['sceneId'] == 'clock'
    assert states.json()['states'] == {'clock': {'size': 1}}

    # The owner's view while it waits.
    listing = await async_client.get(f'/api/frames/{frame.id}/commands')
    assert listing.status_code == 200
    assert [row['status'] for row in listing.json()['commands']] == ['sent']
    assert listing.json()['commands'][0]['scene_id'] == 'clock'
    assert listing.json()['commands'][0]['detail'] == 'Clock'

    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands/{switch.id}/ack',
        json={'ok': True, 'active_scene': 'clock', 'states': {'size': 3}},
        headers=_device_headers(frame),
    )
    assert response.status_code == 200, response.text
    assert response.json() == {'ok': True, 'status': 'acked'}
    db.refresh(switch)
    assert switch.status == 'acked'
    states = await async_client.get(f'/api/frames/{frame.id}/states')
    assert states.json()['states'] == {'clock': {'size': 3}}
    listing = await async_client.get(f'/api/frames/{frame.id}/commands')
    assert listing.json()['commands'] == []
    # Nothing left to cancel.
    cancel = await async_client.delete(f'/api/frames/{frame.id}/commands/{switch.id}')
    assert cancel.status_code == 404


@pytest.mark.asyncio
async def test_ack_records_a_refusal_and_rejects_bad_shapes(async_client, no_auth_client, db):
    frame = await _embedded_frame(async_client, db)
    event = enqueue_frame_command(db, frame, 'scene_event', {'name': 'button'})
    headers = _device_headers(frame)
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands/{event.id}/ack', json={'ok': 'yes'}, headers=headers
    )
    assert response.status_code == 400
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands/unknown/ack', json={'ok': True}, headers=headers
    )
    assert response.status_code == 404
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands/{event.id}/ack', json={'ok': False, 'error': 'busy'}, headers=headers
    )
    assert response.status_code == 200
    assert response.json()['status'] == 'failed'
    db.refresh(event)
    assert event.status == 'failed' and event.error == 'busy'


@pytest.mark.asyncio
async def test_pull_acks_a_deploy_when_the_device_holds_the_current_pulls(async_client, no_auth_client, db):
    frame = await _embedded_frame(async_client, db)
    snapshot = {'id': frame.id, 'name': 'ESP32 Frame', 'mode': 'embedded'}
    enqueue_frame_command(db, frame, 'set_scenes', {'_deploy': {'id': 'd1', 'snapshot': snapshot}}, detail='1 scene')
    enqueue_frame_command(db, frame, 'set_settings', {'_deploy': {'id': 'd1'}}, detail='live settings')
    headers = _device_headers(frame)

    # Stale ETags: the rows wait, and they are never handed over as verbs.
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands',
        json={'scenes_etag': '"old"', 'settings_etag': '"old"'},
        headers=headers,
    )
    assert response.status_code == 200
    # ...and the device is told to pull now, whatever its own sync rules say.
    assert response.json() == {'commands': [], 'pending': 2, 'sync': True}
    db.refresh(frame)
    assert frame.last_successful_deploy is None

    # The scenes pull landed, the settings pull did not yet.
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands',
        json={'scenes_etag': embedded_scenes_etag(db, frame), 'settings_etag': '"old"'},
        headers=headers,
    )
    assert response.json()['pending'] == 1
    db.refresh(frame)
    assert frame.last_successful_deploy is None

    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands',
        json={'scenes_checksum': embedded_scenes_etag(db, frame), 'settings_etag': embedded_settings_etag(db, frame)},
        headers=headers,
    )
    assert response.json()['pending'] == 0
    assert response.json()['sync'] is False
    db.refresh(frame)
    assert frame.last_successful_deploy is not None
    assert frame.last_successful_deploy['name'] == 'ESP32 Frame'
    assert frame.last_successful_deploy_at is not None
    rows = db.query(FrameCommand).filter_by(frame_id=frame.id).all()
    assert {row.status for row in rows} == {'acked'}


@pytest.mark.asyncio
async def test_a_preview_is_pulled_like_a_deploy_and_holds_until_the_next_one(async_client, no_auth_client, db):
    frame = await _embedded_frame(async_client, db)
    headers = _device_headers(frame)
    saved = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes', headers=headers)
    saved_etag = saved.headers['etag']
    preview = {'id': 'p', 'name': 'Preview me', 'nodes': [], 'edges': []}
    with _no_nudge():
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes', json={'scenes': [preview], 'sceneId': 'p'}
        )
    assert response.status_code == 200, response.text
    preview_row_id = response.json()['command']['id']

    # The wake's scenes pull gets the saved scenes with the preview after
    # them: the frame keeps its list (an Activate of a saved scene finds it),
    # and an ESP32's patch carries the previewed scene alone.
    pulled = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/scenes', headers={**headers, 'If-None-Match': saved_etag}
    )
    assert pulled.status_code == 200
    assert pulled.json() == [*saved.json(), preview]
    preview_etag = pulled.headers['etag']
    assert preview_etag != saved_etag

    # A device that still holds the old set is told to pull, and gets the
    # switch; the scenes row is never handed over as a verb.
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands', json={'scenes_checksum': saved_etag}, headers=headers
    )
    body = response.json()
    assert body['sync'] is True
    assert [(c['type'], c.get('scene_id')) for c in body['commands']] == [('set_current_scene', 'p')]

    # Holding the preview acks it, and it is not recorded as a deploy.
    response = await no_auth_client.post(
        f'/api/frames/{frame.id}/embedded/commands', json={'scenes_checksum': preview_etag}, headers=headers
    )
    assert response.json()['sync'] is False
    assert db.get(FrameCommand, preview_row_id).status == 'acked'
    db.refresh(frame)
    assert frame.last_successful_deploy is None

    # Acked, it stays what the frame pulls: the next wake keeps the preview.
    again = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/scenes', headers={**headers, 'If-None-Match': preview_etag}
    )
    assert again.status_code == 304

    # A deploy is a newer scene set, and it carries the preview along: the
    # saved scenes with the previewed one after them, the set the frame holds
    # already, so it has nothing to pull. Discard, and the saved scenes alone
    # are served again: one scene less.
    enqueue_frame_command(db, frame, 'set_scenes', {'_deploy': {'id': 'd1', 'snapshot': {}}}, detail='1 scene')
    deployed = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/scenes', headers={**headers, 'If-None-Match': preview_etag}
    )
    assert deployed.status_code == 304
    assert (await async_client.delete(f'/api/frames/{frame.id}/scene_preview')).status_code == 200
    discarded = await no_auth_client.get(
        f'/api/frames/{frame.id}/embedded/scenes', headers={**headers, 'If-None-Match': preview_etag}
    )
    assert discarded.headers['etag'] == saved_etag


@pytest.mark.asyncio
async def test_a_cancelled_preview_is_not_served(async_client, no_auth_client, db):
    frame = await _embedded_frame(async_client, db)
    headers = _device_headers(frame)
    saved_etag = (await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes', headers=headers)).headers['etag']
    with _no_nudge():
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes',
            json={'scenes': [{'id': 'p', 'nodes': [], 'edges': []}], 'sceneId': 'p'},
        )
    preview_row_id = response.json()['command']['id']
    assert (await async_client.delete(f'/api/frames/{frame.id}/commands/{preview_row_id}')).status_code == 200
    pulled = await no_auth_client.get(f'/api/frames/{frame.id}/embedded/scenes', headers=headers)
    assert pulled.headers['etag'] == saved_etag


# ------------------------------------------------------------- owner routes

@pytest.mark.asyncio
async def test_owner_lists_and_cancels_queued_commands(async_client, db):
    frame = await _embedded_frame(async_client, db)
    render = enqueue_frame_command(db, frame, 'render')
    listing = await async_client.get(f'/api/frames/{frame.id}/commands')
    assert listing.status_code == 200
    (row,) = listing.json()['commands']
    assert row['id'] == render.id and row['type'] == 'render' and row['status'] == 'pending'
    assert row['expires_at'] is not None and row['sent_at'] is None
    cancel = await async_client.delete(f'/api/frames/{frame.id}/commands/{render.id}')
    assert cancel.status_code == 200
    db.refresh(render)
    assert render.status == 'expired' and render.error == 'cancelled'
    assert (await async_client.get(f'/api/frames/{frame.id}/commands')).json()['commands'] == []
    assert (await async_client.delete(f'/api/frames/{frame.id}/commands/{render.id}')).status_code == 404


# ---------------------------------------------------------------- producers

@pytest.mark.asyncio
async def test_a_scene_event_for_a_queued_thin_client_is_held_and_it_pulls(async_client, db, redis):
    """A thin client's firmware has no runtime to run a scene_event: the event
    waits for its render pull, and the queue only tells it to pull."""
    frame = await _embedded_frame(async_client, db)
    frame.device_config = {**(frame.device_config or {}), 'renderMode': 'remote'}
    db.commit()
    with _no_nudge():
        response = await async_client.post(f'/api/frames/{frame.id}/event/nextPage', json={'page': 2})
        assert response.status_code == 200, response.text
        assert response.json()['command']['type'] == 'render'
    held = await redis.lrange(f'frame:{frame.id}:thin_client_events', 0, -1)
    assert [json.loads(item) for item in held] == [{'name': 'nextPage', 'payload': {'page': 2}, 'origin': 'http:admin'}]


@pytest.mark.asyncio
async def test_event_route_queues_for_an_embedded_frame(async_client, db):
    frame = await _embedded_frame(async_client, db)
    with _no_nudge() as nudge, patch('app.api.frames._forward_frame_request', new_callable=AsyncMock) as forward:
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setCurrentScene', json={'sceneId': 'clock', 'state': {'size': 2}}
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body['status'] == 'queued' and body['applied'] is False
        assert body['command']['type'] == 'set_current_scene'
        assert body['command']['scene_id'] == 'clock'
        assert body['command']['detail'] == 'Clock'

        # A state change for the showing scene: the contract's scene_event.
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/setSceneState', json={'state': {'size': 4}, 'render': True}
        )
        assert response.status_code == 200, response.text
        assert response.json()['command']['type'] == 'scene_event'

        # A custom scene event rides the same verb.
        response = await async_client.post(f'/api/frames/{frame.id}/event/nextPage', json={})
        assert response.status_code == 200, response.text
        assert response.json()['command']['type'] == 'scene_event'

        response = await async_client.post(f'/api/frames/{frame.id}/event/render', json={})
        assert response.status_code == 200, response.text
        assert response.json()['command']['type'] == 'render'

        # A preview on the frame waits for a sleeping frame too: the scenes
        # as a pulled set_scenes row, the switch to the previewed scene after it.
        preview = {'id': 'p', 'name': 'Preview me', 'nodes': [], 'edges': []}
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes', json={'scenes': [preview], 'sceneId': 'p'}
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body['status'] == 'queued' and body['applied'] is False
        assert body['command']['type'] == 'set_scenes'
        assert body['command']['detail'] == 'preview of Preview me'

        assert nudge.await_count == 5
        forward.assert_not_awaited()

    rows = db.query(FrameCommand).filter_by(frame_id=frame.id).order_by(FrameCommand.created_at).all()
    assert [(row.type, row.status) for row in rows] == [
        ('set_current_scene', 'expired'),  # superseded by the preview's switch
        ('scene_event', 'pending'),
        ('scene_event', 'pending'),
        ('render', 'pending'),
        ('set_scenes', 'pending'),
        ('set_current_scene', 'pending'),
    ]
    # The name and the source outlive the bundle (spend_older_scene_pushes):
    # the workspace's preview row reads them.
    assert rows[4].payload == {'_preview': {'scenes': [preview], 'scene_id': 'p', 'name': 'Preview me', 'source': 'editor'}}
    assert rows[5].payload == {'scene_id': 'p'}
    assert rows[0].payload == {'scene_id': 'clock', 'state': {'size': 2}}
    assert rows[1].payload == {'name': 'setSceneState', 'payload': {'state': {'size': 4}, 'render': True}}
    assert rows[2].payload == {'name': 'nextPage', 'payload': {}}


@pytest.mark.asyncio
async def test_a_preview_shows_in_the_workspace_and_can_be_installed(async_client, db):
    """docs/scene-previews.md: the frame reports the scene it shows for now,
    the previewed scene is there to install, a newer push spends the older
    bundle, and a deploy row takes the preview off."""
    from app.api.embedded_device import embedded_settings_payload
    from app.utils.frame_commands import enqueue_frame_command

    frame = await _embedded_frame(async_client, db)
    assert (await async_client.get(f'/api/frames/{frame.id}')).json()['frame']['scene_preview'] is None
    assert (await async_client.get(f'/api/frames/{frame.id}/scene_preview')).status_code == 404

    banana = {
        'id': 'banana',
        'name': 'Banana',
        'nodes': [{'id': 'n1', 'type': 'app', 'data': {'keyword': 'unsplash', 'config': {'search': 'banana'}}}],
        'edges': [],
    }
    with _no_nudge():
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes', json={'scenes': [banana], 'sceneId': 'banana'}
        )
        assert response.status_code == 200, response.text

    shown = (await async_client.get(f'/api/frames/{frame.id}')).json()['frame']['scene_preview']
    assert shown['scene_id'] == 'banana' and shown['name'] == 'Banana' and shown['source'] == 'editor' and shown['at']
    listed = (await async_client.get('/api/frames')).json()['frames']
    assert next(f for f in listed if f['id'] == frame.id)['scene_preview']['name'] == 'Banana'
    kept = (await async_client.get(f'/api/frames/{frame.id}/scene_preview')).json()
    assert kept['preview']['name'] == 'Banana' and kept['scene'] == banana
    # The previewed scene's apps declare what the device's settings pull
    # carries, though the saved scenes declare nothing (the stand-in walk).
    assert 'unsplash' in embedded_settings_payload(db, frame) or embedded_settings_payload(db, frame) == {}

    # A second preview: the first row keeps its name and loses its bundle.
    with _no_nudge():
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes',
            json={'scenes': [{**banana, 'id': 'apple', 'name': 'Apple'}], 'sceneId': 'apple'},
        )
        assert response.status_code == 200, response.text
    pushes = (
        db.query(FrameCommand)
        .filter_by(frame_id=frame.id, type='set_scenes')
        .order_by(FrameCommand.created_at)
        .all()
    )
    assert pushes[0].payload['_preview']['scenes'] == [] and pushes[0].payload['_preview']['spent'] is True
    assert pushes[0].payload['_preview']['name'] == 'Banana'
    assert [s['name'] for s in pushes[1].payload['_preview']['scenes']] == ['Apple']
    assert (await async_client.get(f'/api/frames/{frame.id}/scene_preview')).json()['scene']['name'] == 'Apple'

    # A deploy's set_scenes row is the newest, and it carries the preview
    # along (the next test): the preview row stays, the older bundle is spent.
    enqueue_frame_command(db, frame, 'set_scenes', {'_deploy': {'id': 'd1'}})
    assert (await async_client.get(f'/api/frames/{frame.id}')).json()['frame']['scene_preview']['name'] == 'Apple'
    assert (await async_client.get(f'/api/frames/{frame.id}/scene_preview')).json()['scene']['name'] == 'Apple'
    db.expire_all()
    assert pushes[1].payload['_preview']['scenes'] == []


@pytest.mark.asyncio
async def test_a_preview_rides_along_until_it_is_installed_or_discarded(async_client, db):
    """docs/scene-previews.md "A preview rides along": a deploy or a push of
    the saved list keeps the previewed scene on the frame (the device keeps
    showing the id it holds), a push that holds a scene of that id replaces
    it, and Discard ends it."""
    from app.api.embedded_device import embedded_scenes_payload
    from app.utils.frame_commands import enqueue_frame_command

    frame = await _embedded_frame(async_client, db)
    saved_ids = [s['id'] for s in frame.scenes]
    assert saved_ids
    banana = {'id': 'banana', 'name': 'Banana', 'nodes': [], 'edges': []}
    with _no_nudge():
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes', json={'scenes': [*frame.scenes, banana], 'sceneId': 'banana'}
        )
        assert response.status_code == 200, response.text

    # The deploy: the device's pull serves the saved list plus the banana,
    # and the preview is still reported, from the editor, by its name.
    deploy = enqueue_frame_command(db, frame, 'set_scenes', {'_deploy': {'id': 'd1', 'snapshot': {}}})
    assert deploy.payload['_preview'] == {
        'scenes': [banana], 'scene_id': 'banana', 'name': 'Banana', 'source': 'editor', 'carried': True,
    }
    served = json.loads(embedded_scenes_payload(db, frame))
    assert [s['id'] for s in served] == [*saved_ids, 'banana']
    shown = (await async_client.get(f'/api/frames/{frame.id}')).json()['frame']['scene_preview']
    assert shown['scene_id'] == 'banana' and shown['source'] == 'editor'
    assert (await async_client.get(f'/api/frames/{frame.id}/scene_preview')).json()['scene'] == banana

    # A second deploy carries it again (the carry is from the standing row,
    # whose bundle is the one kept), and the first deploy's bundle is spent.
    again = enqueue_frame_command(db, frame, 'set_scenes', {'_deploy': {'id': 'd2', 'snapshot': {}}})
    assert again.payload['_preview']['scenes'] == [banana]
    db.expire_all()
    assert deploy.payload['_preview']['scenes'] == [] and deploy.payload['_preview']['spent'] is True

    # Installed: the saved list holds the id, so the next deploy carries
    # nothing and the preview is over; the pull serves the saved list.
    frame.scenes = [*frame.scenes, {**banana, 'name': 'Banana (saved)'}]
    db.commit()
    installed = enqueue_frame_command(db, frame, 'set_scenes', {'_deploy': {'id': 'd3', 'snapshot': {}}})
    assert '_preview' not in installed.payload
    assert (await async_client.get(f'/api/frames/{frame.id}')).json()['frame']['scene_preview'] is None
    assert [s['name'] for s in json.loads(embedded_scenes_payload(db, frame))][-1] == 'Banana (saved)'

    # A new preview, then Discard: the preview is gone from the workspace at
    # once, the pull serves the saved list, and the deploy after it is bare.
    frame.scenes = [s for s in frame.scenes if s['id'] != 'banana']
    db.commit()
    with _no_nudge():
        response = await async_client.post(
            f'/api/frames/{frame.id}/event/uploadScenes', json={'scenes': [*frame.scenes, banana], 'sceneId': 'banana'}
        )
        assert response.status_code == 200, response.text
    assert (await async_client.get(f'/api/frames/{frame.id}')).json()['frame']['scene_preview']['name'] == 'Banana'
    assert (await async_client.delete(f'/api/frames/{frame.id}/scene_preview')).status_code == 200
    assert (await async_client.get(f'/api/frames/{frame.id}')).json()['frame']['scene_preview'] is None
    assert (await async_client.get(f'/api/frames/{frame.id}/scene_preview')).status_code == 404
    assert (await async_client.delete(f'/api/frames/{frame.id}/scene_preview')).status_code == 404
    assert [s['id'] for s in json.loads(embedded_scenes_payload(db, frame))] == saved_ids
    bare = enqueue_frame_command(db, frame, 'set_scenes', {'_deploy': {'id': 'd4', 'snapshot': {}}})
    assert '_preview' not in bare.payload


@pytest.mark.asyncio
async def test_event_route_reports_a_refusal(async_client, db):
    frame = await _embedded_frame(async_client, db)

    async def refuse(_db, _frame, command_id, _timeout):
        command = db.get(FrameCommand, command_id)
        command.status = 'failed'
        command.error = 'unknown_scene'
        db.commit()
        return command

    with patch('app.utils.embedded_commands.nudge_embedded_frame', new_callable=AsyncMock, return_value=True), \
            patch('app.utils.embedded_commands.wait_for_frame_command', side_effect=refuse):
        response = await async_client.post(f'/api/frames/{frame.id}/event/setCurrentScene', json={'sceneId': 'clock'})
    assert response.status_code == 502
    assert 'unknown_scene' in response.json()['detail']


@pytest.mark.asyncio
async def test_set_next_scene_queues_the_switch_behind_the_deploy(async_client, db):
    frame = await _embedded_frame(async_client, db)
    with _no_nudge(), patch('app.tasks.fast_deploy_frame', new_callable=AsyncMock) as deploy:
        response = await async_client.post(
            f'/api/frames/{frame.id}/set_next_scene', json={'sceneId': 'clock', 'state': {'size': 5}}
        )
    assert response.status_code == 200, response.text
    assert response.json()['status'] == 'queued'
    assert 'queued' in response.json()['message']
    deploy.assert_awaited_once()
    (row,) = db.query(FrameCommand).filter_by(frame_id=frame.id).all()
    assert row.type == 'set_current_scene' and row.payload == {'scene_id': 'clock', 'state': {'size': 5}}


@pytest.mark.asyncio
async def test_a_switch_to_a_scene_the_frame_has_not_pulled_comes_with_a_sync(async_client, no_auth_client, db):
    """"Push & activate" saves the scene and queues the switch while its deploy
    job is still queueing the rows, so the switch can be handed over before
    any deploy row exists. The pull says `sync` all the same when the frame's
    scenes are behind what the backend serves: the device pulls (the changed
    scenes alone, `?patch=1`) before it runs the switch (fos_commands.c)."""
    frame = await _embedded_frame(async_client, db)
    current = embedded_scenes_etag(db, frame)

    def pull(scenes_etag):
        return no_auth_client.post(
            f'/api/frames/{frame.id}/embedded/commands',
            json={'scenes_etag': scenes_etag},
            headers=_device_headers(frame),
        )

    enqueue_frame_command(db, frame, 'set_current_scene', {'scene_id': 'clock'}, detail='Clock')
    db.commit()
    body = (await pull('"older"')).json()
    assert [command['type'] for command in body['commands']] == ['set_current_scene']
    assert body['sync'] is True

    # Behind but no switch: the frame's own poll is enough.
    assert (await pull('"older"')).json()['sync'] is False
    # A switch to a frame that holds what is served: nothing to pull.
    enqueue_frame_command(db, frame, 'set_current_scene', {'scene_id': 'clock'}, detail='Clock')
    db.commit()
    assert (await pull(current)).json()['sync'] is False
    # A store the frame was handed locally (USB, its own HTTP API) waits for
    # a deploy, as it always has.
    enqueue_frame_command(db, frame, 'set_current_scene', {'scene_id': 'clock'}, detail='Clock')
    db.commit()
    assert (await pull('local')).json()['sync'] is False


# ----------------------------------------------------------- sleep forecast

@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_sleep_log_sets_the_forecast_and_a_wake_clears_it(_pub, async_client, db, redis):
    frame = await _embedded_frame(async_client, db)
    at = datetime(2026, 10, 11, 12, 0, 0)
    await process_log(db, redis, frame, [at.timestamp() + 0.0, {
        'event': 'sleep', 'source': 'esp32', 'wakeInSeconds': 540, 'nextRenderAt': 1791892800,
        'reason': 'battery', 'wakeCheck': True,
    }])
    db.refresh(frame)
    assert frame.next_wake_at == datetime.utcfromtimestamp(at.timestamp()) + timedelta(seconds=540)
    assert frame.next_render_at == datetime.utcfromtimestamp(1791892800)
    assert frame.sleep_reason == 'battery'
    payload = (await async_client.get(f'/api/frames/{frame.id}')).json()['frame']
    assert payload['next_wake_at'] is not None and payload['sleep_reason'] == 'battery'

    # A command queued meanwhile outlives the sleep.
    render = enqueue_frame_command(db, frame, 'render')
    assert render.expires_at > frame.next_wake_at

    await process_log(db, redis, frame, {'event': 'wake', 'source': 'esp32', 'cause': 'timer'})
    db.refresh(frame)
    assert frame.next_wake_at is None and frame.next_render_at is None and frame.sleep_reason is None


@pytest.mark.asyncio
async def test_states_refresh_leaves_a_sleeping_frame_alone(async_client, db, redis):
    from app.api import frames as frames_api

    frame = await _embedded_frame(async_client, db)
    frame.next_wake_at = datetime.utcnow() + timedelta(minutes=10)
    db.commit()
    with patch.object(frames_api, '_load_frame_states', new_callable=AsyncMock) as load:
        await frames_api._refresh_frame_states_cache(
            frame.id,
            frames_api._frame_states_cache_key(frame.id),
            frames_api._frame_states_cache_lock_key(frame.id),
            frames_api._frame_states_cache_invalidated_key(frame.id),
            0.0,
        )
    load.assert_not_awaited()


# ---------------------------------------------------------- firmware floor

@pytest.mark.asyncio
async def test_firmware_before_the_queue_is_still_pushed_to(async_client, db):
    """A board that last booted on firmware without fos_commands.c never asks
    for the queue: a queued command would wait until its TTL, a deploy
    forever. Until it takes an update, every action goes to its HTTP server
    as before."""
    from app.utils.embedded_commands import embedded_frame_pulls_commands, is_queued_embedded_frame

    frame = await _embedded_frame(async_client, db)
    assert embedded_frame_pulls_commands(frame)  # no boot reported: the fresh flash is current
    frame.embedded = {**frame.embedded, 'lastBoot': {'frameosVersion': 'v2026.10.4'}}
    db.commit()
    assert not embedded_frame_pulls_commands(frame)
    assert not is_queued_embedded_frame(frame)
    with patch('app.api.frames._forward_frame_request', new_callable=AsyncMock, return_value='OK') as forward:
        response = await async_client.post(f'/api/frames/{frame.id}/event/setCurrentScene', json={'sceneId': 'clock'})
    assert response.status_code == 200
    forward.assert_awaited_once()
    assert db.query(FrameCommand).filter_by(frame_id=frame.id).count() == 0

    frame.embedded = {**frame.embedded, 'lastBoot': {'frameosVersion': 'v2026.10.5+abc'}}
    db.commit()
    assert embedded_frame_pulls_commands(frame)


@pytest.mark.asyncio
async def test_the_address_in_a_pull_moves_the_host_only_from_where_it_came(async_client, no_auth_client, db):
    frame = await _embedded_frame(async_client, db)
    frame.frame_host = "192.168.1.5"
    db.commit()
    # The claim is not where the request came from: the host stays, and
    # nothing else the body says (a network's name) lands anywhere.
    response = await no_auth_client.post(
        f"/api/frames/{frame.id}/embedded/commands",
        headers=_device_headers(frame),
        json={"ip": "192.168.7.9", "wifiSsid": "Cafe"},
    )
    assert response.status_code == 200
    db.expire_all()
    frame = db.get(Frame, frame.id)
    assert frame.frame_host == "192.168.1.5"
    assert "Cafe" not in str(frame.embedded)

    with patch("app.api.embedded_commands.client_ip_for_request", return_value="192.168.7.9"):
        response = await no_auth_client.post(
            f"/api/frames/{frame.id}/embedded/commands",
            headers=_device_headers(frame),
            json={"ip": "192.168.7.9"},
        )
    assert response.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).frame_host == "192.168.7.9"


@pytest.mark.asyncio
async def test_the_device_reports_what_its_state_partition_holds(async_client, no_auth_client, db):
    frame = await _embedded_frame(async_client, db)
    storage = {"stateTotalBytes": 957314, "stateUsedBytes": 412000, "scenesBytes": 312000, "sceneCount": 18}

    response = await no_auth_client.post(
        f"/api/frames/{frame.id}/embedded/commands",
        headers=_device_headers(frame),
        json={"storage": {**storage, "secret": "ignored", "stateUsedBytes": 412000}},
    )
    assert response.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).embedded["storage"] == storage

    # Only the numbers it reports, never anything else.
    response = await no_auth_client.post(
        f"/api/frames/{frame.id}/embedded/commands",
        headers=_device_headers(frame),
        json={"storage": {"stateUsedBytes": "lots"}},
    )
    assert response.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).embedded["storage"] == storage

    # Each scene's footprint by id, numbers only.
    sizes = {"clock": 4769, "visited-world-map": 89824}
    response = await no_auth_client.post(
        f"/api/frames/{frame.id}/embedded/commands",
        headers=_device_headers(frame),
        json={"storage": {**storage, "sceneBytes": {**sizes, "bad": "big", "": 3, "neg": -1}}},
    )
    assert response.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).embedded["storage"] == {**storage, "sceneBytes": sizes}


# ------------------------------------------------- the frame page's changes

@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_frame_page_rotation_and_scale_land_on_the_row_and_baseline(_pub, async_client, db, redis):
    frame = await _embedded_frame(async_client, db)
    frame.rotate = 0
    frame.render_scale = 0
    frame.last_successful_deploy = {"rotate": 0, "render_scale": 0, "interval": 300}
    db.commit()
    await process_log(db, redis, frame, {
        'event': 'settings:frame', 'source': 'esp32', 'origin': 'panel', 'changes': 'rotate,renderScale',
        'rotate': 90, 'renderScale': 1.5,
    })
    db.refresh(frame)
    assert frame.rotate == 90 and frame.render_scale == 1.5
    # The drawer has nothing to deploy for them: the frame already has them.
    assert frame.last_successful_deploy == {"rotate": 90, "render_scale": 1.5, "interval": 300}

    # Only the page speaks for the person at the frame, and only in range.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'scene', 'rotate': 180})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'rotate': 45,
                                         'renderScale': 9})
    db.refresh(frame)
    assert frame.rotate == 90 and frame.render_scale == 1.5


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_frame_page_click_sounds_land_in_device_config(_pub, async_client, db, redis):
    frame = await _embedded_frame(async_client, db)
    frame.device_config = {"hardwarePreset": "seeed_reterminal_sticky", "click_sounds": "normal"}
    db.commit()
    await process_log(db, redis, frame, {
        'event': 'settings:frame', 'source': 'esp32', 'origin': 'panel', 'changes': 'clickSounds',
        'clickSounds': 'silent',
    })
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "seeed_reterminal_sticky", "clickSounds": "silent"}
    # An unknown mode, or one from anyone but the page, changes nothing.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'clickSounds': 'loud'})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'scene', 'clickSounds': 'normal'})
    db.refresh(frame)
    assert frame.device_config["clickSounds"] == "silent"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_frame_page_auto_rotate_lands_in_device_config(_pub, async_client, db, redis):
    frame = await _embedded_frame(async_client, db)
    frame.device_config = {"hardwarePreset": "seeed_reterminal_sticky", "auto_rotate": False}
    db.commit()
    await process_log(db, redis, frame, {
        'event': 'settings:frame', 'source': 'esp32', 'origin': 'panel', 'changes': 'autoRotate',
        'autoRotate': True,
    })
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "seeed_reterminal_sticky", "autoRotate": True}
    # Not a bool, or from anyone but the page: nothing changes.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'autoRotate': 'off'})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'scene', 'autoRotate': False})
    db.refresh(frame)
    assert frame.device_config["autoRotate"] is True


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_frame_page_epaper_waveform_lands_in_device_config(_pub, async_client, db, redis):
    """docs/epaper-waveforms.md: the waveform picked on the frame is adopted
    like its rotation, so the next deploy keeps it."""
    frame = await _embedded_frame(async_client, db)
    frame.device_config = {"hardwarePreset": "xteink_x4_pro", "epaper_waveform": "stock"}
    db.commit()
    # Stock is the default: saying it again changes nothing.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'epaperWaveform': 'stock'})
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "xteink_x4_pro", "epaper_waveform": "stock"}
    await process_log(db, redis, frame, {
        'event': 'settings:frame', 'source': 'esp32', 'origin': 'panel', 'changes': 'epaperWaveform',
        'epaperWaveform': 'fastwave',
    })
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "xteink_x4_pro", "epaperWaveform": "fastwave"}
    # One no table knows, or from anyone but the page: nothing changes.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'epaperWaveform': 'turbo'})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'scene', 'epaperWaveform': 'stock'})
    db.refresh(frame)
    assert frame.device_config["epaperWaveform"] == "fastwave"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_frame_page_epaper_waveform_options_land_in_device_config(_pub, async_client, db, redis):
    """docs/epaper-waveforms.md "Options": the text typed on the frame is
    adopted beside the waveform, as text, so the next deploy keeps it."""
    frame = await _embedded_frame(async_client, db)
    frame.device_config = {"hardwarePreset": "xteink_x4_pro", "epaperWaveform": "fastwave"}
    db.commit()
    # "" is the default (the waveform's own values): saying it changes nothing.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'epaperWaveformOptions': ''})
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "xteink_x4_pro", "epaperWaveform": "fastwave"}
    await process_log(db, redis, frame, {
        'event': 'settings:frame', 'source': 'esp32', 'origin': 'panel', 'changes': 'epaperWaveformOptions',
        'epaperWaveform': 'fastwave', 'epaperWaveformOptions': ' stock_every=100 stock_quiet_ms=1000 ',
    })
    db.refresh(frame)
    assert frame.device_config == {
        "hardwarePreset": "xteink_x4_pro", "epaperWaveform": "fastwave",
        "epaperWaveformOptions": "stock_every=100 stock_quiet_ms=1000",
    }
    # Longer than the contract's 128 characters, no text, or from anyone but
    # the page: nothing changes.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'epaperWaveformOptions': 'x' * 129})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'epaperWaveformOptions': 100})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'scene', 'epaperWaveformOptions': 'stock_every=2'})
    db.refresh(frame)
    assert frame.device_config["epaperWaveformOptions"] == "stock_every=100 stock_quiet_ms=1000"
    # A name no table knows is the frame's to pass over: the plane keeps the text.
    frame.device_config = {**frame.device_config, "epaper_waveform_options": "stock_every=9"}
    db.commit()
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'epaperWaveformOptions': 'made_up=1'})
    db.refresh(frame)
    assert frame.device_config["epaperWaveformOptions"] == "made_up=1"
    assert "epaper_waveform_options" not in frame.device_config
    # Emptied on the page: the waveform's own values again.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'epaperWaveformOptions': ''})
    db.refresh(frame)
    assert frame.device_config["epaperWaveformOptions"] == ""


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_frame_page_brightness_lands_in_device_config(_pub, async_client, db, redis):
    frame = await _embedded_frame(async_client, db)
    frame.device_config = {"hardwarePreset": "elecrow_crowpanel_watch_2in01"}
    db.commit()
    # 100 % is the default: a frame that never had one changes nothing at it.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'brightness': 100})
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "elecrow_crowpanel_watch_2in01"}
    await process_log(db, redis, frame, {
        'event': 'settings:frame', 'source': 'esp32', 'origin': 'panel', 'changes': 'brightness', 'brightness': 40,
    })
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "elecrow_crowpanel_watch_2in01", "brightness": 40}
    # Out of range, not a whole number, or from anyone but the page: nothing.
    for value in (4, 101, 50.5, True):
        await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'brightness': value})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'scene', 'brightness': 70})
    db.refresh(frame)
    assert frame.device_config["brightness"] == 40


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_frame_page_time_awake_lands_in_device_config(_pub, async_client, db, redis):
    frame = await _embedded_frame(async_client, db)
    frame.device_config = {"hardwarePreset": "seeed_reterminal_sticky", "awake_after_input_seconds": 300,
                           "clickSounds": "silent"}
    db.commit()
    await process_log(db, redis, frame, {
        'event': 'settings:frame', 'source': 'esp32', 'origin': 'panel', 'changes': 'awakeAfterInputSeconds',
        'awakeAfterInputSeconds': 60,
    })
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "seeed_reterminal_sticky", "clickSounds": "silent",
                                   "awakeAfterInputSeconds": 60}
    # Out of range, not a whole number, or from anyone but the page: nothing.
    for value in (-1, 3601, 30.5, True):
        await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel',
                                             'awakeAfterInputSeconds': value})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'scene', 'awakeAfterInputSeconds': 0})
    db.refresh(frame)
    assert frame.device_config["awakeAfterInputSeconds"] == 60
    # The default on a frame that never had one changes nothing either.
    frame.device_config = {"hardwarePreset": "seeed_reterminal_sticky"}
    db.commit()
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'awakeAfterInputSeconds': 300})
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "seeed_reterminal_sticky"}


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_the_frame_page_sleep_mark_lands_in_device_config(_pub, async_client, db, redis):
    frame = await _embedded_frame(async_client, db)
    frame.device_config = {"hardwarePreset": "seeed_reterminal_sticky", "sleep_mark": True}
    db.commit()
    await process_log(db, redis, frame, {
        'event': 'settings:frame', 'source': 'esp32', 'origin': 'panel', 'changes': 'sleepMark', 'sleepMark': False,
    })
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "seeed_reterminal_sticky", "sleepMark": False}
    # Not a bool, or from anyone but the page: nothing.
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'sleepMark': 'on'})
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'scene', 'sleepMark': True})
    db.refresh(frame)
    assert frame.device_config["sleepMark"] is False
    # The default on a frame that never had one changes nothing either.
    frame.device_config = {"hardwarePreset": "seeed_reterminal_sticky"}
    db.commit()
    await process_log(db, redis, frame, {'event': 'settings:frame', 'origin': 'panel', 'sleepMark': True})
    db.refresh(frame)
    assert frame.device_config == {"hardwarePreset": "seeed_reterminal_sticky"}
