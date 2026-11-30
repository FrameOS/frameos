"""A scenes patch the ESP32's scene store could not fit is not sent: the
whole list goes up front (embedded/esp32/README.md "Scene storage").

A patch is one change in fos_scene_store.c: each put goes to a new slot while
every scene the board holds keeps its own until the index switches. 25 scenes
held and 24 changed need 49 of the 32 slots firmware before 2026.11.12 has;
the board answered `no free scene slot` and asked for the whole list anyway.
From 2026.11.12 a store has 256 slots for the 128 scenes a set holds, and the
same change is a patch; from 2026.11.17, 512 slots for 256 scenes."""

import re
from pathlib import Path

import pytest

from app.api.embedded_device import (
    ESP32_SCENE_STORE_SCENES,
    ESP32_SCENE_STORE_SCENES_BEFORE,
    ESP32_SCENE_STORE_SLOTS,
    ESP32_SCENE_STORE_SLOTS_BEFORE,
    ESP32_SCENE_STORE_TIERS,
    esp32_scene_store_scenes,
    esp32_scene_store_slots,
)

from .test_embedded_device import auth, device_frame

ROOT = Path(__file__).resolve().parents[4]


def test_the_slot_count_is_the_firmwares_and_the_clouds():
    header = (ROOT / "embedded/esp32/main/fos_scene_store.h").read_text()
    firmware = re.search(r"#define\s+FOS_SCENE_STORE_SLOTS\s+(\d+)", header)
    assert firmware and int(firmware.group(1)) == ESP32_SCENE_STORE_SLOTS
    scenes_max = re.search(r"#define\s+FOS_SCENE_STORE_SCENES\s+(\d+)", header)
    assert scenes_max and int(scenes_max.group(1)) == ESP32_SCENE_STORE_SCENES
    # The newest firmware's store is the header's.
    assert ESP32_SCENE_STORE_TIERS[0][1:] == (ESP32_SCENE_STORE_SLOTS, ESP32_SCENE_STORE_SCENES)
    cloud = (ROOT / "cloud/apps/auth-web/src/lib/scenes-patch.ts").read_text()
    tiers = re.search(r"export const esp32SceneStoreTiers = \[(.*?)\] as const;", cloud, re.S)
    assert tiers
    mirrored = tuple(
        (since, int(slots), int(scenes))
        for since, slots, scenes in re.findall(
            r'\{ since: "([0-9.]+)", slots: (\d+), scenes: (\d+) \}', tiers.group(1)
        )
    )
    assert mirrored == ESP32_SCENE_STORE_TIERS
    # And both planes say the same of the firmware before them.
    before = re.search(r"export const esp32SceneStoreSlotsBefore = (\d+);", cloud)
    assert before and int(before.group(1)) == ESP32_SCENE_STORE_SLOTS_BEFORE
    scenes_before = re.search(r"export const esp32SceneStoreScenesBefore = (\d+);", cloud)
    assert scenes_before and int(scenes_before.group(1)) == ESP32_SCENE_STORE_SCENES_BEFORE
    # A set holds half as many scenes as the store has slots, on every tier.
    for _, slots, scenes in ESP32_SCENE_STORE_TIERS:
        assert slots == 2 * scenes
    # Newest first.
    assert [since for since, _, _ in ESP32_SCENE_STORE_TIERS] == sorted(
        (since for since, _, _ in ESP32_SCENE_STORE_TIERS), key=lambda v: tuple(map(int, v.split("."))), reverse=True
    )


def test_the_slots_follow_the_firmware_a_board_runs():
    assert esp32_scene_store_slots("2026.11.11") == 32
    assert esp32_scene_store_slots("2026.11.12") == 256
    assert esp32_scene_store_slots("2026.11.16") == 256
    assert esp32_scene_store_slots("v2026.11.16+abc") == 256
    assert esp32_scene_store_slots("2026.11.17") == ESP32_SCENE_STORE_SLOTS
    assert esp32_scene_store_slots("v2026.12.0+abc") == ESP32_SCENE_STORE_SLOTS
    # Not known: the fewest, a patch that fits any board.
    assert esp32_scene_store_slots(None) == 32
    assert esp32_scene_store_slots("dev") == 32


def test_the_scenes_a_set_holds_follow_the_firmware_a_board_runs():
    assert esp32_scene_store_scenes("2026.11.11") == 32
    assert esp32_scene_store_scenes("2026.11.12") == 128
    assert esp32_scene_store_scenes("2026.11.16+abc") == 128
    assert esp32_scene_store_scenes("2026.11.17") == ESP32_SCENE_STORE_SCENES == 256
    assert esp32_scene_store_scenes("2027.1.0") == 256
    assert esp32_scene_store_scenes(None) == 32


@pytest.mark.asyncio
async def test_a_set_over_what_the_board_holds_is_said_in_its_log_once(async_client, no_auth_client, db, redis):
    """A board on 2026.11.16 holds 128 scenes and refuses a set of 130 whole
    (it keeps the scenes it has): the frame's log says why, once a set."""
    from app.models.log import Log

    frame = await device_frame(async_client, db)
    frame.embedded = {**(frame.embedded or {}), "lastBoot": {"frameosVersion": "2026.11.16"}}
    frame.scenes = scenes(130)
    db.commit()
    url = f"/api/frames/{frame.id}/embedded/scenes"

    def said() -> list[str]:
        return [
            log.line for log in db.query(Log).filter_by(frame_id=frame.id).all()
            if "holds at most" in (log.line or "")
        ]

    for _ in range(2):
        response = await no_auth_client.get(url, headers=auth(frame))
        assert response.status_code == 200 and len(response.json()) == 130
    lines = said()
    assert len(lines) == 1, lines
    assert "holds at most 128 scenes, and it was sent 130" in lines[0]
    assert "Remove 2 and push again" in lines[0] and "2026.11.17 and later hold 256" in lines[0]

    # The newest firmware holds them all: nothing to say.
    frame.embedded = {**(frame.embedded or {}), "lastBoot": {"frameosVersion": "2026.11.17"}}
    frame.scenes = scenes(130, " again")
    db.commit()
    response = await no_auth_client.get(url, headers=auth(frame))
    assert response.status_code == 200
    assert len(said()) == 1


def scenes(count: int, name: str = "") -> list[dict]:
    return [{"id": f"s{i}", "name": f"S{i}{name}", "nodes": [], "edges": []} for i in range(count)]


@pytest.mark.asyncio
async def test_a_patch_that_does_not_fit_the_slots_is_the_whole_list(async_client, no_auth_client, db, redis):
    frame = await device_frame(async_client, db)
    frame.scenes = scenes(25)
    db.commit()
    url = f"/api/frames/{frame.id}/embedded/scenes?patch=1"
    first = await no_auth_client.get(url, headers=auth(frame))
    assert isinstance(first.json(), list)
    etag = first.headers["etag"]

    # Every scene but one given a layout: 25 held + 24 put > 32.
    held = [scenes(25)[0], *scenes(25, " laid out")[1:]]
    frame.scenes = held
    db.commit()
    whole = await no_auth_client.get(url, headers={**auth(frame), "If-None-Match": etag})
    assert whole.status_code == 200
    assert isinstance(whole.json(), list) and len(whole.json()) == 25

    # 25 held + 7 put = 32: that still fits, and is a patch.
    etag = whole.headers["etag"]
    frame.scenes = [*held[:18], *scenes(25, " again")[18:]]
    db.commit()
    patch = await no_auth_client.get(url, headers={**auth(frame), "If-None-Match": etag})
    body = patch.json()
    assert body["patch"] is True
    assert len(body["put"]) == 7
    assert len(body["order"]) == 25


@pytest.mark.asyncio
async def test_a_board_with_the_slots_gets_the_same_change_as_a_patch(async_client, no_auth_client, db, redis):
    """2026.11.12 on: 256 slots for the 128 scenes a set holds (512 for 256
    from 2026.11.17), so 25 scenes held and 24 changed are a patch, not the
    whole list."""
    frame = await device_frame(async_client, db)
    frame.embedded = {**(frame.embedded or {}), "lastBoot": {"frameosVersion": "2026.11.12"}}
    frame.scenes = scenes(25)
    db.commit()
    url = f"/api/frames/{frame.id}/embedded/scenes?patch=1"
    first = await no_auth_client.get(url, headers=auth(frame))
    etag = first.headers["etag"]
    frame.scenes = [scenes(25)[0], *scenes(25, " laid out")[1:]]
    db.commit()
    patch = await no_auth_client.get(url, headers={**auth(frame), "If-None-Match": etag})
    body = patch.json()
    assert body["patch"] is True
    assert len(body["put"]) == 24 and len(body["order"]) == 25


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", [1, 24])
async def test_after_a_save_and_a_deploy_the_next_pull_is_a_304(async_client, no_auth_client, db, redis, changed):
    """Save, fast deploy, pull, pull again with the first answer's ETag: a
    304, whether the first answer was a patch (one scene changed) or the
    whole list (24 changed, past the slots). The SenseCAP's second 200 after
    a push (2026-11-15) carried the same ETag as the first: the device asked
    without it (a deploy's forced sync and the link task's poll both
    fetching, fos_scenes_backend_fetch), not a backend whose ETag moved."""
    from unittest.mock import AsyncMock, patch

    frame = await device_frame(async_client, db)
    # Saved as the editor saves (which stamps each scene's settings).
    response = await async_client.post(f"/api/frames/{frame.id}", json={"scenes": scenes(25)})
    assert response.status_code == 200, response.text
    url = f"/api/frames/{frame.id}/embedded/scenes?patch=1"
    held = (await no_auth_client.get(url, headers=auth(frame))).headers["etag"]

    saved = [*scenes(25)[: 25 - changed], *scenes(25, " laid out")[25 - changed :]]
    response = await async_client.post(f"/api/frames/{frame.id}", json={"scenes": saved})
    assert response.status_code == 200, response.text
    with patch("app.tasks.fast_deploy_frame", new_callable=AsyncMock) as fast_deploy:
        response = await async_client.post(f"/api/frames/{frame.id}/fast_deploy")
    assert response.status_code == 200, response.text
    fast_deploy.assert_awaited_once()

    first = await no_auth_client.get(url, headers={**auth(frame), "If-None-Match": held})
    assert first.status_code == 200
    body = first.json()
    if changed == 24:
        assert isinstance(body, list) and len(body) == 25
    else:
        assert body["patch"] is True and len(body["put"]) == 1
    etag = first.headers["etag"]
    assert etag != held

    for _ in range(2):
        again = await no_auth_client.get(url, headers={**auth(frame), "If-None-Match": etag})
        assert again.status_code == 304
        assert again.headers["etag"] == etag
    # One that names nothing gets the same set under the same ETag.
    bare = await no_auth_client.get(url, headers=auth(frame))
    assert bare.status_code == 200 and bare.headers["etag"] == etag
