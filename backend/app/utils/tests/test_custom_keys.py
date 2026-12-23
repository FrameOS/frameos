import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.models.frame import shipped_frame_settings, with_setting_grants
from app.utils.custom_keys import MAX_CUSTOM_KEYS_BYTES, clean_custom_keys, custom_key_name
from app.utils.settings_secrets import mask_settings, resolve_masked_settings

FIXTURES = json.loads((Path(__file__).resolve().parents[4] / "docs/custom-key-fixtures.json").read_text())


@pytest.mark.parametrize("case", FIXTURES["names"], ids=lambda case: case["name"])
def test_names(case):
    assert custom_key_name(case["name"]) == ((case["service"], case["field"]) if case["service"] else None)


def test_clean():
    assert clean_custom_keys({"todoist": {"token": " td ", "empty": ""}, "plex": {}}) == {"todoist": {"token": "td"}}
    for bad in (
        [], {"openAI": {"apiKey": "x"}}, {"todoist": "td"}, {"todoist": {"token": 1}}, {"todoist": {"a b": "x"}},
        {"todoist": {f"k{index}": "x" for index in range(33)}}, {"todoist": {"token": "x" * (MAX_CUSTOM_KEYS_BYTES + 1)}},
    ):
        with pytest.raises(ValueError):
            clean_custom_keys(bad)


def test_masks():
    stored = {"custom": {"todoist": {"token": "td-secret-1234"}, "plex": {"token": "px-secret-1234"}}}
    masked = mask_settings(stored)["custom"]
    assert "secret" not in json.dumps(masked)
    # One kept, one replaced, one gone, and a mask of nothing is no value.
    posted = {"custom": {"todoist": {"token": masked["todoist"]["token"], "other": "new"}, "hue": {"key": "••••••••"}}}
    assert resolve_masked_settings(posted, stored)["custom"] == {"todoist": {"token": "td-secret-1234", "other": "new"}}


def scene(settings, origin=None):
    return {
        "id": "s", "app": "a", **({"origin": origin} if origin else {}),
        "apps": {"a": {"sources": {"app.ts": "", "config.json": json.dumps({"settings": settings})}}},
    }


def test_a_frame_is_sent_the_services_its_scenes_were_granted():
    keys = {"custom": {"todoist": {"token": "td"}, "plex": {"token": "px"}}, "openAI": {"apiKey": "sk"}}
    store = {"storeSceneId": "x"}

    def shipped(scenes, granted=None):
        return shipped_frame_settings(SimpleNamespace(scenes=scenes, service_setting_groups=granted), keys, {})

    assert shipped([scene(["todoist", "openAI"])]) == {"custom": {"todoist": {"token": "td"}}, "openAI": {"apiKey": "sk"}}
    assert shipped([scene(["todoist"], store)]) == {}
    assert shipped([scene(["todoist"], store)], ["todoist"]) == {"custom": {"todoist": {"token": "td"}}}
    # Nobody asks for all of them, and one that is not saved is not there.
    assert shipped([scene(["custom", "hue"])], ["custom"]) == {}
    frame = SimpleNamespace(service_setting_groups=["todoist"])
    assert with_setting_grants(frame, [scene(["todoist"], store)])[0]["origin"]["settings"] == ["todoist"]


@pytest.mark.asyncio
async def test_settings_api(async_client):
    path = "/api/projects/1/settings"
    response = await async_client.post(path, json={"custom": {"todoist": {"token": "td-secret-1234"}}})
    assert response.status_code == 200, response.text
    masked = response.json()["custom"]["todoist"]["token"]
    assert masked.endswith("1234") and "secret" not in masked
    # The mask posted back keeps it, and another group's save leaves it alone.
    await async_client.post(path, json={"custom": {"todoist": {"token": masked}, "plex": {"token": "px"}}})
    await async_client.post(path, json={"unsplash": {"accessKey": "u"}})
    revealed = (await async_client.get(f"{path}?reveal=1")).json()
    assert revealed["custom"] == {"todoist": {"token": "td-secret-1234"}, "plex": {"token": "px"}}
    assert (await async_client.post(path, json={"custom": {"openAI": {"apiKey": "x"}}})).status_code == 422
    await async_client.post(path, json={"custom": {}})
    assert (await async_client.get(path)).json()["custom"] == {}
