"""Secrets that live on a Frame row and must not ride along with every copy
of it.

``Frame.to_dict()`` is the wire shape for the authenticated API, but the same
dict is also broadcast on every ``update_frame`` websocket event and stored
verbatim as the ``last_successful_deploy`` baseline. Two helpers keep the
secrets out of those two places:

- ``websocket_frame_payload`` for the broadcast. The frontend merges each
  ``update_frame`` payload *shallowly* into its frame object
  (``{...state[id], ...frame}``), so a key that is present replaces the
  client's copy wholesale and a key that is absent leaves it untouched.
  Top-level secrets are therefore popped, and so are the whole objects that
  carry a nested secret (``https_proxy``, ``agent``, ``frame_admin_auth``,
  ``mountpoints``): sending them with the secret leaf removed would blank the
  client's copy of that leaf, which the settings form then saves back as
  empty. Popping the container keeps the client's last GET intact.

- ``deploy_snapshot`` / ``restore_snapshot_secrets`` for the stored baseline.
  The snapshot is a diff baseline ("what changed since the last deploy"), so
  it cannot simply lose the secrets: every consumer would read a missing key
  as a change. The stored copy keeps an HMAC fingerprint per secret instead,
  and ``restore_snapshot_secrets`` fills the *current* value back in wherever
  the fingerprint still matches — so an unchanged secret compares equal and a
  rotated one shows as changed, without the old value ever being kept. Only
  server-side consumers (the deploy planner, frame sync) restore; what
  ``to_dict()`` serves is the stored, secret-free form.

- ``frame_secret_fingerprints`` also rides on ``to_dict()`` itself as
  ``secret_fingerprints`` (the fingerprints of the row's *current* secrets).
  The browser holds the current secrets from its per-frame GET, so it can do
  the same restore locally: a secret whose stored fingerprint equals the
  current one is unchanged since the deploy, any other is a change
  (frontend ``utils/frameSecrets.ts``). That way the nested snapshot inside
  every ``update_frame`` broadcast carries fingerprints, never secrets.
"""
from __future__ import annotations

import copy
import hashlib
import json
import hmac
from typing import Any, Iterator

from app.config import config

# Top-level Frame.to_dict() keys that are secrets outright.
TOP_LEVEL_SECRET_KEYS = ("ssh_pass", "server_api_key", "frame_access_key")

# Secret leaves inside nested objects; "*" iterates a list.
NESTED_SECRET_PATHS = (
    ("https_proxy", "certs", "server_key"),
    ("agent", "agentSharedSecret"),
    ("frame_admin_auth", "pass"),
    ("mountpoints", "items", "*", "password"),
    # The home Wi-Fi passphrase and the setup hotspot's: on the device they
    # are the two most consequential strings in frame.json, and until now
    # neither was fingerprinted for the deploy baseline nor kept off the
    # project-wide socket.
    ("network", "wifiPassword"),
    ("network", "wifiHotspotPassword"),
)

# The top-level objects a nested secret lives in. Popped whole from websocket
# payloads (see the module docstring for why).
SECRET_CONTAINER_KEYS = tuple(dict.fromkeys(path[0] for path in NESTED_SECRET_PATHS))

FINGERPRINTS_KEY = "secret_fingerprints"


def _walk(value: Any, path: tuple[str, ...], prefix: str = "") -> Iterator[tuple[Any, str, str]]:
    """Yield ``(container, key, dotted_path)`` for every leaf that ``path``
    addresses inside ``value``; skips whatever is missing or not a dict/list."""
    head, rest = path[0], path[1:]
    if head == "*":
        if not isinstance(value, list):
            return
        for index, item in enumerate(value):
            yield from _walk(item, rest, f"{prefix}{index}.")
        return
    if not isinstance(value, dict) or head not in value:
        return
    if not rest:
        yield value, head, f"{prefix}{head}"
        return
    yield from _walk(value[head], rest, f"{prefix}{head}.")


def _secret_paths() -> tuple[tuple[str, ...], ...]:
    return tuple((key,) for key in TOP_LEVEL_SECRET_KEYS) + NESTED_SECRET_PATHS


def _copy_touched(frame_dict: dict) -> dict:
    """A copy of ``frame_dict`` that shares nothing with the secret-bearing
    parts, so removing leaves cannot mutate the ORM's JSON columns."""
    result = dict(frame_dict)
    for key in SECRET_CONTAINER_KEYS:
        if key in result:
            result[key] = copy.deepcopy(result[key])
    return result


def redact_scene_secrets(payload: dict, scenes: Any, scene_id: str | None = None) -> dict:
    """An event's payload as the frame log may hold it: the `state` values of
    the fields a scene marks ``secret`` redacted, as a device's dispatcher
    does (frameos/src/frameos/event_log.nim). For a `scene_id` that is not one
    of `scenes`, nobody can say which fields are secret: every value is
    redacted. `payload` is left as it is."""
    state = payload.get("state")
    if not isinstance(state, dict):
        return payload
    held = [scene for scene in (scenes if isinstance(scenes, list) else []) if isinstance(scene, dict)]
    unknown = bool(scene_id) and not any(scene.get("id") == scene_id for scene in held)
    names = {
        str(field.get("name"))
        for scene in held
        for field in (scene.get("fields") or [])
        if isinstance(field, dict) and field.get("secret") is True
    }
    return {
        **payload,
        "state": {
            key: "[redacted]" if (unknown or key in names) and value not in (None, "") else value
            for key, value in state.items()
        },
    }


def redact_frame_secrets(frame_dict: dict) -> dict:
    """``frame_dict`` with every set secret leaf removed (containers kept;
    an empty value is not a secret and stays so shapes round-trip)."""
    result = _copy_touched(frame_dict)
    for path in _secret_paths():
        for container, key, _ in list(_walk(result, path)):
            if container.get(key) not in (None, ""):
                container.pop(key, None)
    return result


def websocket_frame_payload(frame_dict: dict) -> dict:
    """The ``update_frame`` broadcast shape: the top-level secrets are
    omitted (never sent empty), and the objects that carry a secret leaf
    travel with that leaf removed. The browser merges those objects leaf by
    leaf, keeping its own copy of any secret the broadcast left out
    (frontend/src/utils/frameSecrets mergeBroadcastFrame), so the rest of
    the block — ``agent.agentVersion`` after a Remote upgrade, a network
    setting — reaches the workspace without a page reload. Until 2026-09-12
    the whole ``agent`` block was dropped and the drawer kept saying
    "FrameOS Remote 2026.9.3 -> 2026.9.13" after the deploy."""
    payload = redact_frame_secrets(frame_dict)
    for key in TOP_LEVEL_SECRET_KEYS:
        payload.pop(key, None)
    # ``last_successful_deploy`` and ``secret_fingerprints`` stay: both are
    # secret-free (served_deploy_snapshot), and the browser needs the pair to
    # tell an unchanged secret from a rotated one without ever seeing it.
    return payload


def _fingerprint_keys() -> list[str]:
    return [key for key in (config.SECRET_KEY, *config.PREVIOUS_SECRET_KEYS) if key]


def _fingerprint(value: Any, key: str) -> str:
    return hmac.new(key.encode("utf-8"), str(value).encode("utf-8"), hashlib.sha256).hexdigest()


def frame_secret_fingerprints(frame_dict: dict) -> dict[str, str]:
    """``{dotted_path: hmac}`` for every non-empty secret in ``frame_dict``."""
    keys = _fingerprint_keys()
    if not keys:
        return {}
    fingerprints: dict[str, str] = {}
    for path in _secret_paths():
        for container, key, dotted in _walk(frame_dict, path):
            value = container.get(key)
            if value not in (None, ""):
                fingerprints[dotted] = _fingerprint(value, keys[0])
    return fingerprints


SETTINGS_FINGERPRINTS_KEY = "settings_fingerprints"


def shipped_settings_fingerprints(settings: dict) -> dict[str, str]:
    """``{group: hmac}`` for every non-empty service settings group frame.json
    would carry (``shipped_frame_settings``). Values are canonicalised (sorted
    keys) so a re-save in a different key order fingerprints the same. Rides
    on ``to_dict()`` and therefore on every deploy baseline: the frontend
    diffs the two maps to say "service keys changed since the last deploy"
    without ever holding a value."""
    keys = _fingerprint_keys()
    if not keys or not isinstance(settings, dict):
        return {}
    fingerprints: dict[str, str] = {}
    for group, value in settings.items():
        if value in (None, "", {}, []):
            continue
        canonical = json.dumps(value, sort_keys=True, separators=(",", ":"), default=str)
        fingerprints[str(group)] = _fingerprint(canonical, keys[0])
    return fingerprints


def deploy_snapshot(frame_dict: dict) -> dict:
    """What ``last_successful_deploy`` stores: the frame minus its secrets,
    plus their fingerprints so the baseline diff still works."""
    snapshot = redact_frame_secrets(frame_dict)
    snapshot.pop("last_successful_deploy", None)
    snapshot.pop("last_successful_deploy_at", None)
    # Device telemetry, not configuration: a baseline that carried it would
    # read every progress line (or a monitor plugged in) as a change to deploy.
    snapshot.pop("firmware_update", None)
    snapshot.pop("deploy_progress", None)
    snapshot.pop("pending_command_types", None)
    snapshot.pop("sound", None)
    fingerprints = frame_secret_fingerprints(frame_dict)
    if fingerprints:
        snapshot[FINGERPRINTS_KEY] = fingerprints
    return snapshot


def served_deploy_snapshot(snapshot: Any) -> Any:
    """``last_successful_deploy`` as ``to_dict()`` serves it: the stored,
    secret-free form. A snapshot recorded before fingerprints existed still
    holds the secrets it was deployed with, so it is converted on the way out
    (its own secrets fingerprinted, then dropped) rather than served raw."""
    if not isinstance(snapshot, dict) or FINGERPRINTS_KEY in snapshot:
        return snapshot
    return deploy_snapshot(snapshot)


def restore_snapshot_secrets(snapshot: Any, current: dict) -> Any:
    """The stored snapshot as consumers expect it: each secret whose
    fingerprint matches the value in ``current`` is filled back in from
    ``current``; the rest stay absent. Snapshots written before fingerprints
    existed are returned unchanged."""
    if not isinstance(snapshot, dict) or FINGERPRINTS_KEY not in snapshot:
        return snapshot
    fingerprints = snapshot.get(FINGERPRINTS_KEY) or {}
    result = _copy_touched(snapshot)
    result.pop(FINGERPRINTS_KEY, None)
    keys = _fingerprint_keys()
    for path in _secret_paths():
        for container, key, dotted in _walk(current, path):
            value = container.get(key)
            stored = fingerprints.get(dotted)
            if value in (None, "") or not stored:
                continue
            if not any(hmac.compare_digest(stored, _fingerprint(value, k)) for k in keys):
                continue
            target = result
            for part in dotted.split(".")[:-1]:
                if isinstance(target, list):
                    index = int(part)
                    target = target[index] if index < len(target) else None
                else:
                    target = target.get(part) if isinstance(target, dict) else None
                if target is None:
                    break
            if isinstance(target, dict):
                target[key] = value
    return result


def deployed_frame_snapshot(frame: Any) -> Any:
    """``frame.last_successful_deploy`` with matching secrets restored from
    the frame's current columns. Works on ORM rows and on the SimpleNamespace
    stand-ins the deploy tests use."""
    snapshot = getattr(frame, "last_successful_deploy", None)
    if not isinstance(snapshot, dict):
        return snapshot
    current = {
        key: getattr(frame, key, None)
        for key in TOP_LEVEL_SECRET_KEYS + SECRET_CONTAINER_KEYS
    }
    return restore_snapshot_secrets(snapshot, current)
