import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.models.frame import shipped_frame_settings, with_setting_grants
from app.utils.services import (
    MAX_OWN_KEYS_BYTES,
    check_own_keys_fit,
    clean_own_service,
    is_service,
    own_key_name,
    own_services,
)
from app.utils.settings_secrets import mask_settings, resolve_masked_settings

ROOT = Path(__file__).resolve().parents[4]
FIXTURES = json.loads((ROOT / "docs/service-key-fixtures.json").read_text())


def test_generated_copies_are_current():
    done = subprocess.run(
        [sys.executable, str(ROOT / "frameos/tools/generate_services.py"), "--check"], capture_output=True, text=True
    )
    assert done.returncode == 0, done.stderr


@pytest.mark.parametrize("case", FIXTURES["names"], ids=lambda case: case["name"])
def test_names(case):
    assert own_key_name(case["name"]) == ((case["service"], case["field"]) if case["service"] else None)


def test_every_service_is_one_group():
    assert is_service("openAI") and is_service("todoist")
    assert not is_service("openai") and not is_service("ssh_keys") and not is_service("@system/x")
    assert clean_own_service("todoist", {"token": " td ", "empty": ""}) == {"token": "td"}
    for service, fields in (("openAI", {}), ("todoist", "td"), ("todoist", {"token": 1}), ("todoist", {"a b": "x"})):
        with pytest.raises(ValueError):
            clean_own_service(service, fields)
    assert own_services({"todoist": {"token": "td"}, "plex": {}, "old": "x", "openAI": {"apiKey": "sk"}}) == {
        "todoist": {"token": "td"}
    }
    for own in ({"todoist": {f"k{n}": "x" for n in range(33)}}, {"a": {"b": "x" * MAX_OWN_KEYS_BYTES}, "c": {"d": "x"}}):
        with pytest.raises(ValueError):
            check_own_keys_fit(own)


def test_masks():
    stored = {"todoist": {"token": "td-secret-1234"}, "openAI": {"apiKey": "sk-secret-1234", "chatModel": "gpt"}}
    masked = mask_settings(stored)
    assert "secret" not in json.dumps(masked) and masked["openAI"]["chatModel"] == "gpt"
    # One kept, one new, and a mask of nothing is no value.
    posted = {"todoist": {"token": masked["todoist"]["token"], "other": "new"}, "hue": {"key": "••••••••"}}
    assert resolve_masked_settings(posted, stored) == {"todoist": {"token": "td-secret-1234", "other": "new"}, "hue": {}}


def scene(settings, origin=None):
    return {
        "id": "s", "app": "a", **({"origin": origin} if origin else {}),
        "apps": {"a": {"sources": {"app.ts": "", "config.json": json.dumps({"settings": settings})}}},
    }


def test_a_frame_is_sent_the_services_its_scenes_were_granted():
    keys = {
        "todoist": {"token": "td"}, "plex": {"token": "px"}, "ssh_keys": {"keys": []}, "posthog": {"backendApiKey": "ph"},
        "openAI": {"apiKey": "sk", "backendApiKey": "the backend's own", "chatModel": "gpt"},
        "homeAssistant": {"url": "http://ha", "accessToken": "ha", "mqttPassword": "mq"},
    }
    store = {"storeSceneId": "x"}

    def shipped(scenes, granted=None):
        return shipped_frame_settings(SimpleNamespace(scenes=scenes, service_setting_groups=granted), keys, {})

    assert shipped([scene(["todoist", "openAI", "homeAssistant"])]) == {
        "todoist": {"token": "td"}, "openAI": {"apiKey": "sk"}, "homeAssistant": {"url": "http://ha", "accessToken": "ha"},
    }
    assert shipped([scene(["todoist"], store)]) == {}
    assert shipped([scene(["todoist"], store)], ["todoist"]) == {"todoist": {"token": "td"}}
    # What is no service goes nowhere, whoever wrote the scene.
    assert shipped([scene(["ssh_keys", "posthog", "defaults"])], ["ssh_keys"]) == {}
    frame = SimpleNamespace(service_setting_groups=["todoist"])
    assert with_setting_grants(frame, [scene(["todoist"], store)])[0]["origin"]["settings"] == ["todoist"]


@pytest.mark.asyncio
async def test_settings_api(async_client):
    path = "/api/projects/1/settings"
    response = await async_client.post(path, json={"todoist": {"token": "td-secret-1234"}})
    assert response.status_code == 200, response.text
    masked = response.json()["todoist"]["token"]
    assert masked.endswith("1234") and "secret" not in masked
    # The mask posted back keeps it, and another group's save leaves it alone.
    await async_client.post(path, json={"todoist": {"token": masked}, "plex": {"token": "px"}})
    await async_client.post(path, json={"unsplash": {"accessKey": "u"}})
    revealed = (await async_client.get(f"{path}?reveal=1")).json()
    assert (revealed["todoist"], revealed["plex"]) == ({"token": "td-secret-1234"}, {"token": "px"})
    for refused in ({"openai": {"apiKey": "x"}}, {"todoist": "x"}, {"a b": {"c": "x"}}):
        assert (await async_client.post(path, json=refused)).status_code == 422
    assert (await async_client.post(path, json={"big": {"key": "x" * 9000}})).status_code == 400
    await async_client.post(path, json={"todoist": {"token": ""}, "plex": {}})
    left = (await async_client.get(path)).json()
    assert "todoist" not in left and "plex" not in left and "unsplash" in left
