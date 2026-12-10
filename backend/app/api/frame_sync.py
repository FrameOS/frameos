from __future__ import annotations

import asyncio
import logging
import copy
import hashlib
from datetime import datetime, timezone
from http import HTTPStatus
import json
import re
import time
import uuid
from typing import Any, Awaitable, Callable

from arq import ArqRedis as Redis
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.utils.frame_secrets import SETTINGS_FINGERPRINTS_KEY, deployed_frame_snapshot
from app.utils.frame_settings_adopt import ROTATIONS
from app.models.frame import (
    ANDROID_FRAME_DEVICE,
    frame_has_shell_access,  # noqa: F401 — re-exported for app.api.frames
    Frame,
    cached_app_configs,
    compact_timezone_updater,
    delete_frame,
    grant_store_scene_setting_groups,
    new_frame,
    normalize_frame_admin_auth,
    normalize_error_behavior,
    normalize_event_map,
    normalize_input_settings,
    normalize_https_proxy,
    refresh_tls_certificate_validity_dates,
    record_successful_deploy,
    server_scheme_for_frame,
    shipped_frame_settings,
    update_frame,
)
from app.models.log import new_log
from app.models.settings import get_settings_dict
from app.schemas.frames import FrameAdoptRequest, FrameSyncApplyRequest, FrameUpdateRequest
from app.tasks.buildroot_image import (
    buildroot_sd_image_config_fingerprint,
    clear_buildroot_sd_image,
    ensure_buildroot_frame_defaults,
)
from app.tasks.embedded_firmware import (
    EMBEDDED_HARDWARE_PRESETS,
    EMBEDDED_PLATFORMS,
    embedded_backend_url_for_frame,
    embedded_device_for_panel,
    ensure_embedded_frame_defaults,
    normalize_embedded_hardware_preset,
    normalize_embedded_platform,
)
from app.utils.embedded_scene_import import (
    IMPORT_RETRY_SECONDS,
    SCENE_IMPORT_KEY,
    SCENE_IMPORT_PENDING,
    SceneImportError,
    claim_scene_import,
    import_embedded_frame_scenes,
    release_scene_import,
)
from app.utils.legacy_app_migration import migrate_legacy_apps_in_scenes
from app.utils.network import device_server_host_error, is_safe_host
from app.utils.server_address import split_address
from app.utils.render_scale import normalize_render_scale
from app.utils.graph_to_app import written_from, written_stamps
from app.utils.retired_apps import frame_runtime_version, retire_apps_in_scenes, scenes_for_frame
from app.utils.scene_execution import retire_compiled_scenes
from app.utils.timezone import frame_timezone, stored_timezone
from app.utils.versions import current_frameos_version, version_tuple
from app.utils.scene_app import scene_edges, scene_nodes

FrameFetch = Callable[..., Awaitable[tuple[int, bytes, dict[str, Any]]]]

FRAME_SYNC_IMAGE_HEADER_NAMES = (
    "X-FrameOS-Sync-Changed",
    "X-FrameOS-Sync-Revision",
    "X-FrameOS-Deployed-Revision",
    "X-FrameOS-Frame-Config-Modified-At",
    "X-FrameOS-Scenes-Modified-At",
    "X-FrameOS-Last-Successful-Deploy-At",
    "X-FrameOS-Sync-Checked-At",
)
FRAME_SYNC_HINT_CACHE_TTL_SECONDS = 86400 * 30


def _bad_request(detail: str) -> None:
    raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=detail)


def _decode_bytes(body: bytes) -> str:
    return body.decode("utf-8", errors="replace")


def _serialize_datetime(value: datetime | None) -> str | None:
    if not value:
        return None
    return value.replace(tzinfo=timezone.utc).isoformat()


def _frame_sync_hint_cache_key(frame_id: int) -> str:
    return f"frame:{frame_id}:sync_hint"


def _header_value(headers: dict[str, Any], name: str) -> str:
    value = headers.get(name) or headers.get(name.lower())
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="ignore")
    return str(value or "")


def _sync_hint_headers_from_payload(payload: dict[str, Any] | None) -> dict[str, str]:
    if not payload:
        return {}
    headers = {
        name: str(payload.get(name) or "")
        for name in FRAME_SYNC_IMAGE_HEADER_NAMES
        if payload.get(name) not in (None, "")
    }
    if headers:
        headers["Access-Control-Expose-Headers"] = ", ".join(FRAME_SYNC_IMAGE_HEADER_NAMES)
    return headers


async def read_frame_sync_hint_headers(redis: Redis, frame_id: int) -> dict[str, str]:
    cached = await redis.get(_frame_sync_hint_cache_key(frame_id))
    if not cached:
        return {}
    try:
        payload = json.loads(cached.decode() if isinstance(cached, bytes) else cached)
    except (TypeError, ValueError, json.JSONDecodeError):
        return {}
    if not isinstance(payload, dict):
        return {}
    return _sync_hint_headers_from_payload(payload)


async def store_frame_sync_hint_headers(redis: Redis, frame_id: int, frame_headers: dict[str, Any]) -> dict[str, str]:
    changed = _header_value(frame_headers, "x-frameos-sync-changed")
    if changed not in ("0", "1"):
        return await read_frame_sync_hint_headers(redis, frame_id)

    payload = {
        "X-FrameOS-Sync-Changed": changed,
        "X-FrameOS-Sync-Checked-At": datetime.now(timezone.utc).isoformat(),
    }
    for name in FRAME_SYNC_IMAGE_HEADER_NAMES:
        if name in ("X-FrameOS-Sync-Changed", "X-FrameOS-Sync-Checked-At"):
            continue
        value = _header_value(frame_headers, name.lower())
        if value:
            payload[name] = value

    await redis.set(_frame_sync_hint_cache_key(frame_id), json.dumps(payload), ex=FRAME_SYNC_HINT_CACHE_TTL_SECONDS)
    return _sync_hint_headers_from_payload(payload)


# Backend-owned: the device holds a copy of these only because the backend
# wrote it there, and importing the device's view back would let a
# compromised (or merely stale) frame rewrite how the backend reaches and
# runs it — which control mode it is in, whether FrameOS Remote may run
# commands and with what shared secret, and the admin login the backend uses
# against it. They never appear in the sync diff (docs/security-todo.md).
# `service_setting_groups` is the owner's GRANT of the account's API keys to
# this frame: a device that reported `["openAI", …]` would have had those keys
# shipped to it on the next deploy, and an adopted card imports the device's
# payload wholesale — so the grant is decided here, never read back.
# The four `server_*` keys are how the frame reaches THIS backend, written by
# this backend and only ever read back as noise. A frame that drops them is
# leaving (it says so with a `server:detached` log line, api.nim
# backendChangeNotice), and a frame pointed at a second backend has already
# left; neither is an edit to merge. Before this they rode the diff, so
# clearing the server URL on the device produced a "Server Host — Backend:
# 10.4.0.47 / Frame: Not set" conflict with two equally wrong answers
# (2026-09-13). The admin-API deploy still carries them: see
# FRAME_PUSH_EXTRA_KEYS.
FRAME_SYNC_BACKEND_OWNED_KEYS = frozenset(
    {
        "mode",
        "agent",
        "frame_admin_auth",
        "service_setting_groups",
        "server_host",
        "server_port",
        "server_scheme",
        "server_send_logs",
    }
)

FRAME_SYNC_FRAME_KEYS = tuple(
    key
    for key in FrameUpdateRequest.model_fields.keys()
    if key not in FRAME_SYNC_BACKEND_OWNED_KEYS
    and key
    not in {
        "archived",
        "buildroot",
        "embedded",
        "frame_access",
        "frame_access_key",
        "frame_host",
        "frame_port",
        "log_to_file",
        "next_action",
        "rpios",
        "scenes",
        "server_api_key",
        "ssh_keys",
        "ssh_pass",
        "ssh_port",
        "ssh_user",
        "terminal_history",
        "timezone_updater",
    }
)
FRAME_SYNC_NETWORK_KEYS = {
    "networkCheck",
    "networkCheckTimeoutSeconds",
    "networkCheckUrl",
    "networkCheckOnTouch",
    "wifiHotspot",
    "wifiHotspotSsid",
    "wifiHotspotPassword",
    "wifiHotspotTimeoutSeconds",
    "wifiCountry",
}
FRAME_SYNC_AGENT_KEYS = {
    "agentEnabled",
    "agentRunCommands",
    "agentSharedSecret",
}
FRAME_SYNC_SECRET_KEYS = {
    "frame_access_key",
    "server_api_key",
    "ssh_pass",
}
FRAME_SYNC_SECRET_PATH_PARTS = {
    "pass",
    "password",
    "server_key",
    "serverKey",
    "client_ca",
    "wifiPassword",
    "clientCa",
    "private_key",
    "privateKey",
}
FRAME_SYNC_LABELS = {
    "frame_json": "frame.json",
    "scenes_json": "scenes.json",
    "frame_admin_auth": "Frame admin auth",
    "https_proxy": "HTTPS",
    "server_send_logs": "Send logs to backend",
    "device_config": "Device config",
    "timezone_updater": "Timezone updater",
    "metrics_interval": "Metrics interval",
    "max_http_response_bytes": "HTTP response limit",
    "scaling_mode": "Scaling mode",
    "render_scale": "Scale",
    "frame_settings_on_screen": "Frame settings on the screen",
    "log_to_file": "Log file",
    "assets_path": "Assets path",
    "save_assets": "Save assets",
    "upload_fonts": "Upload fonts",
    "control_code": "Control code",
    "gpio_buttons": "GPIO buttons",
    "event_map": "Button actions",
    "error_behavior": "Error behavior",
    "input_settings": "Input",
}


def _sync_label(key: str) -> str:
    return FRAME_SYNC_LABELS.get(key, key.replace("_", " ").replace("-", " ").title())


def _sync_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        normalized = value.strip().lower()
        if normalized in {"true", "1", "yes", "on", "enabled"}:
            return True
        if normalized in {"false", "0", "no", "off", "disabled", ""}:
            return False
    if value is None:
        return default
    return bool(value)


def _sync_number(value: Any) -> Any:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value
    if isinstance(value, str):
        candidate = value.strip()
        if re.fullmatch(r"-?\d+", candidate):
            try:
                return int(candidate)
            except ValueError:
                return value
        if re.fullmatch(r"-?\d+\.\d+", candidate):
            try:
                return float(candidate)
            except ValueError:
                return value
    return value


def _sync_prune_empty(value: Any) -> Any:
    value = _jsonable(value)
    if isinstance(value, dict):
        compact = {
            str(key): _sync_prune_empty(item)
            for key, item in value.items()
        }
        return {key: item for key, item in compact.items() if item not in (None, "", [], {})}
    if isinstance(value, list):
        compact = [_sync_prune_empty(item) for item in value]
        return [item for item in compact if item not in (None, "", [], {})]
    if value in (None, ""):
        return None
    return _sync_number(value)


def _sync_compact_mapping(value: Any, allowed_keys: set[str] | None = None) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    source = {
        str(key): item
        for key, item in value.items()
        if allowed_keys is None or str(key) in allowed_keys
    }
    compact = _sync_prune_empty(source)
    return compact if isinstance(compact, dict) and compact else None


def _sync_https_proxy(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    if not _sync_bool(value.get("enable"), False):
        return None
    # No certs: the backend mints the frame's TLS pair and pushes it, so the
    # device's copy is never the source of truth — and importing a certificate
    # without its (write-only, blanked) key would leave a mismatched pair.
    proxy = {
        "enable": True,
        "port": _sync_number(value.get("port") or 8443),
        "expose_only_port": _sync_bool(value.get("expose_only_port"), True),
    }
    return _sync_prune_empty(proxy)


def _sync_agent(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict) or not _sync_bool(value.get("agentEnabled"), False):
        return None
    return _sync_compact_mapping(value, FRAME_SYNC_AGENT_KEYS)


def _sync_device_config(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    config = dict(value)
    for key in ("queryParam", "uploadMethod"):
        config.pop(key, None)
    for key in ("partial",):
        if _sync_bool(config.get(key), False) is False:
            config.pop(key, None)
    for key in ("partialMaxAreaPercent", "partialMaxRefreshesBeforeFull", "vcom"):
        if _sync_number(config.get(key)) in (None, "", 0, 0.0):
            config.pop(key, None)
    return _sync_compact_mapping(config)


def _sync_reboot(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    if not _sync_bool(value.get("enabled"), False):
        return None
    return _sync_compact_mapping(value)


def _sync_control_code(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict) or not _sync_bool(value.get("enabled"), False):
        return None
    return _sync_compact_mapping(value)


def _sync_schedule(value: Any) -> dict[str, Any] | None:
    """The schedule as the frame keeps it, the panel's switches included:
    `disabled` on the whole schedule and on each entry. The admin-API push
    sends this, and the runtime's scheduler is what keeps an entry that is
    off from firing; dropping the whole switch here pushed every entry of a
    schedule turned off. A switch that is on is left out, so a frame.json
    written with `"disabled": false` compares equal to one without it."""
    if not isinstance(value, dict):
        return None
    events = value.get("events")
    if not isinstance(events, list) or not events:
        return None
    events = [
        {key: item for key, item in event.items() if key != "disabled" or _sync_bool(item)}
        if isinstance(event, dict) else event
        for event in events
    ]
    schedule: dict[str, Any] = {"events": events}
    if _sync_bool(value.get("disabled")):
        schedule["disabled"] = True
    return _sync_compact_mapping(schedule)


def _sync_gpio_buttons(value: Any) -> list[dict[str, Any]] | None:
    if not isinstance(value, list):
        return None
    buttons: list[dict[str, Any]] = []
    for raw_button in value:
        if not isinstance(raw_button, dict):
            continue
        pin = _sync_number(raw_button.get("pin"))
        if not isinstance(pin, int) or pin <= 0:
            continue
        button: dict[str, Any] = {"pin": pin}
        label = str(raw_button.get("label") or "").strip()
        if label and label != f"Pin {pin}":
            button["label"] = label
        role = str(raw_button.get("role") or "").strip()
        if role:
            button["role"] = role
        buttons.append(button)
    return buttons or None


def _sync_mountpoints(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict) or not _sync_bool(value.get("enabled"), False):
        return None
    return _sync_compact_mapping(value)


def _sync_error_behavior(value: Any) -> dict[str, Any] | None:
    normalized = normalize_error_behavior(value)
    default = normalize_error_behavior(None)
    return None if _sync_values_equal(normalized, default) else normalized


def _sync_input_settings(value: Any) -> dict[str, Any] | None:
    normalized = normalize_input_settings(value)
    default = normalize_input_settings(None)
    return None if _sync_values_equal(normalized, default) else normalized


def _sync_frame_value(key: str, value: Any) -> Any:
    if key == "https_proxy":
        return _sync_https_proxy(value)
    if key == "network":
        return _sync_compact_mapping(value, FRAME_SYNC_NETWORK_KEYS)
    if key == "agent":
        return _sync_agent(value)
    if key == "device_config":
        return _sync_device_config(value)
    if key == "reboot":
        return _sync_reboot(value)
    if key == "control_code":
        return _sync_control_code(value)
    if key == "schedule":
        return _sync_schedule(value)
    if key == "gpio_buttons":
        return _sync_gpio_buttons(value)
    if key == "event_map":
        return normalize_event_map(value) or None
    if key == "mountpoints":
        return _sync_mountpoints(value)
    if key == "error_behavior":
        return _sync_error_behavior(value)
    if key == "input_settings":
        return _sync_input_settings(value)
    if key in ("palette", "colors"):
        return _sync_compact_mapping(value)
    if key == "render_scale":
        # Always a number, 0 = automatic: a runtime from before the key
        # reports none, which is the same as the backend's default.
        return normalize_render_scale(value)
    if key == "frame_settings_on_screen":
        # On unless turned off: a runtime from before the key reports none.
        return _sync_bool(value, default=True)
    if key == "frame_admin_auth":
        return _sync_prune_empty(normalize_frame_admin_auth(value))
    return _sync_prune_empty(value)


def _jsonable(value: Any) -> Any:
    if isinstance(value, datetime):
        return _serialize_datetime(value)
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    return value


def _sync_compare_value(value: Any) -> Any:
    return json.loads(json.dumps(_jsonable(value), sort_keys=True, separators=(",", ":"), default=str))


def _sync_values_equal(first: Any, second: Any) -> bool:
    return _sync_compare_value(first) == _sync_compare_value(second)


def _sync_path_is_secret(path: str) -> bool:
    parts = {part for part in re.split(r"[.\[\]]+", path) if part}
    return bool(parts & FRAME_SYNC_SECRET_PATH_PARTS)


def _sync_summary(value: Any, *, path: str = "") -> str:
    if path in FRAME_SYNC_SECRET_KEYS or _sync_path_is_secret(path):
        return "Configured" if value not in (None, "", [], {}) else "Not set"
    if value is None:
        return "Not set"
    if value == "":
        return "Empty"
    if isinstance(value, bool):
        return "Enabled" if value else "Disabled"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str):
        return value if len(value) <= 180 else f"{value[:177]}..."
    if isinstance(value, list):
        return f"{len(value)} item{'s' if len(value) != 1 else ''}"
    if isinstance(value, dict):
        return f"{len(value)} field{'s' if len(value) != 1 else ''}"
    return str(value)


def _scene_title(scene: Any) -> str:
    if not isinstance(scene, dict):
        return "Unknown scene"
    return str(scene.get("name") or scene.get("id") or "Untitled scene")


def _scene_summary(scene: Any) -> str:
    if not isinstance(scene, dict):
        return _sync_summary(scene)
    nodes = scene_nodes(scene)
    edges = scene_edges(scene)
    node_count = len(nodes) if isinstance(nodes, list) else 0
    edge_count = len(edges) if isinstance(edges, list) else 0
    return f"{_scene_title(scene)} ({node_count} nodes, {edge_count} edges)"


def _scene_node_label(node: Any) -> str:
    if not isinstance(node, dict):
        return "Unknown node"
    data = node.get("data") if isinstance(node.get("data"), dict) else {}
    return str(data.get("keyword") or data.get("label") or node.get("type") or node.get("id") or "Unknown node")


def _scene_node_compare_value(node: Any) -> dict[str, Any]:
    if not isinstance(node, dict):
        return {}
    return _sync_prune_empty(
        {
            "type": node.get("type"),
            "data": node.get("data"),
        }
    ) or {}


def _scene_nodes_by_id(scene: Any) -> dict[str, Any]:
    if not isinstance(scene, dict):
        return {}
    nodes: dict[str, Any] = {}
    for index, node in enumerate(scene_nodes(scene)):
        if isinstance(node, dict):
            nodes[str(node.get("id") or f"index:{index}")] = node
    return nodes


def _scene_edge_key(edge: Any, index: int) -> str:
    if not isinstance(edge, dict):
        return f"index:{index}"
    parts = [
        str(edge.get("source") or ""),
        str(edge.get("sourceHandle") or ""),
        str(edge.get("target") or ""),
        str(edge.get("targetHandle") or ""),
        str(edge.get("type") or ""),
    ]
    return "|".join(parts) or str(edge.get("id") or f"index:{index}")


def _scene_edge_summary(edge: Any) -> str:
    if not isinstance(edge, dict):
        return "Unknown connection"
    source = str(edge.get("source") or "?")
    target = str(edge.get("target") or "?")
    source_handle = str(edge.get("sourceHandle") or "")
    target_handle = str(edge.get("targetHandle") or "")
    return f"{source}{':' + source_handle if source_handle else ''} -> {target}{':' + target_handle if target_handle else ''}"


def _scene_edge_compare_value(edge: Any) -> dict[str, Any]:
    if not isinstance(edge, dict):
        return {}
    return _sync_prune_empty(
        {
            "source": edge.get("source"),
            "sourceHandle": edge.get("sourceHandle"),
            "target": edge.get("target"),
            "targetHandle": edge.get("targetHandle"),
            "type": edge.get("type"),
            "data": edge.get("data"),
        }
    ) or {}


def _scene_clean_node_detail_path(path: str, label: str) -> str:
    prefix = f"Node {label}."
    if path.startswith(f"{prefix}data.config."):
        return f"Node {label} config.{path[len(f'{prefix}data.config.'):]}"
    if path.startswith(f"{prefix}data."):
        return f"Node {label} {path[len(f'{prefix}data.'):]}"
    return path


def _scene_edges_by_key(scene: Any) -> dict[str, Any]:
    if not isinstance(scene, dict):
        return {}
    return {
        _scene_edge_key(edge, index): edge
        for index, edge in enumerate(scene_edges(scene))
    }


def _scene_compare_settings(settings: Any) -> dict[str, Any]:
    # Every scene is interpreted (app/utils/scene_execution.py), so a stamped
    # backend copy and an unstamped device copy of the same scene must not
    # count as a change - otherwise a frame whose scenes predate the stamp
    # would show as out of sync until its next deploy.
    pruned = _sync_prune_empty(settings)
    result = dict(pruned) if isinstance(pruned, dict) else {}
    result.pop("execution", None)
    return result


def _scene_compare_value(scene: Any) -> dict[str, Any]:
    if not isinstance(scene, dict):
        return {}
    return {
        "name": _sync_prune_empty(scene.get("name")),
        "settings": _scene_compare_settings(scene.get("settings")),
        "fields": _sync_prune_empty(scene.get("fields")) or [],
        "customEvents": _sync_prune_empty(scene.get("customEvents")) or [],
        # The installed copy's button map (docs/events.md "Event map"): beside
        # the scene, so a frame still running without it is out of sync.
        "eventMap": _sync_prune_empty(scene.get("eventMap")) or [],
        # The layout this install wears (docs/scene-layouts.md), the same way.
        "layout": _sync_prune_empty(scene.get("layout")) or {},
        "apps": _sync_prune_empty(scene.get("apps")) or {},
        "nodes": {
            key: _scene_node_compare_value(node)
            for key, node in _scene_nodes_by_id(scene).items()
        },
        "edges": {
            key: _scene_edge_compare_value(edge)
            for key, edge in _scene_edges_by_key(scene).items()
        },
    }


def _scene_diff_details(backend_scene: Any, frame_scene: Any, *, limit: int = 12) -> list[dict[str, Any]]:
    if limit <= 0:
        return []

    backend_compare = _scene_compare_value(backend_scene)
    frame_compare = _scene_compare_value(frame_scene)
    if _sync_values_equal(backend_compare, frame_compare):
        return []

    details: list[dict[str, Any]] = []

    for key, label in (
        ("name", "Name"),
        ("settings", "Settings"),
        ("fields", "Fields"),
        ("customEvents", "Custom events"),
        ("eventMap", "Button map"),
        ("layout", "Layout"),
        ("apps", "Apps"),
    ):
        if len(details) >= limit:
            return details
        if _sync_values_equal(backend_compare.get(key), frame_compare.get(key)):
            continue
        details.extend(
            _json_diff_details(
                backend_compare.get(key),
                frame_compare.get(key),
                path=label,
                limit=limit - len(details),
            )
        )

    backend_nodes = _scene_nodes_by_id(backend_scene)
    frame_nodes = _scene_nodes_by_id(frame_scene)
    for node_id in sorted(set(backend_nodes.keys()) | set(frame_nodes.keys())):
        if len(details) >= limit:
            return details
        backend_node = backend_nodes.get(node_id)
        frame_node = frame_nodes.get(node_id)
        label = _scene_node_label(frame_node or backend_node)
        if backend_node is None:
            details.append(
                {
                    "path": f"Node added: {label}",
                    "backend": "Missing",
                    "frame": _sync_summary(_scene_node_compare_value(frame_node)),
                }
            )
            continue
        if frame_node is None:
            details.append(
                {
                    "path": f"Node removed: {label}",
                    "backend": _sync_summary(_scene_node_compare_value(backend_node)),
                    "frame": "Missing",
                }
            )
            continue
        backend_node_value = _scene_node_compare_value(backend_node)
        frame_node_value = _scene_node_compare_value(frame_node)
        if _sync_values_equal(backend_node_value, frame_node_value):
            continue
        node_details = _json_diff_details(
            backend_node_value,
            frame_node_value,
            path=f"Node {label}",
            limit=limit - len(details),
        )
        details.extend({**detail, "path": _scene_clean_node_detail_path(detail["path"], label)} for detail in node_details)

    backend_edges = _scene_edges_by_key(backend_scene)
    frame_edges = _scene_edges_by_key(frame_scene)
    for edge_key in sorted(set(backend_edges.keys()) | set(frame_edges.keys())):
        if len(details) >= limit:
            return details
        backend_edge = backend_edges.get(edge_key)
        frame_edge = frame_edges.get(edge_key)
        label = _scene_edge_summary(frame_edge or backend_edge)
        if backend_edge is None:
            details.append(
                {
                    "path": f"Connection added: {label}",
                    "backend": "Missing",
                    "frame": _sync_summary(_scene_edge_compare_value(frame_edge)),
                }
            )
            continue
        if frame_edge is None:
            details.append(
                {
                    "path": f"Connection removed: {label}",
                    "backend": _sync_summary(_scene_edge_compare_value(backend_edge)),
                    "frame": "Missing",
                }
            )
            continue
        backend_edge_value = _scene_edge_compare_value(backend_edge)
        frame_edge_value = _scene_edge_compare_value(frame_edge)
        if _sync_values_equal(backend_edge_value, frame_edge_value):
            continue
        details.extend(
            _json_diff_details(
                backend_edge_value,
                frame_edge_value,
                path=f"Connection {label}",
                limit=limit - len(details),
            )
        )

    return details


def _sync_detail_path(base: str, part: str) -> str:
    if not base:
        return part
    if part.startswith("["):
        return f"{base}{part}"
    return f"{base}.{part}"


def _json_diff_details(
    backend_value: Any,
    frame_value: Any,
    *,
    path: str = "",
    limit: int = 16,
) -> list[dict[str, Any]]:
    if limit <= 0 or _sync_values_equal(backend_value, frame_value):
        return []

    details: list[dict[str, Any]] = []
    if isinstance(backend_value, dict) and isinstance(frame_value, dict):
        for key in sorted(set(backend_value.keys()) | set(frame_value.keys()), key=str):
            child_path = _sync_detail_path(path, str(key))
            details.extend(
                _json_diff_details(
                    backend_value.get(key),
                    frame_value.get(key),
                    path=child_path,
                    limit=limit - len(details),
                )
            )
            if len(details) >= limit:
                break
        return details

    if isinstance(backend_value, list) and isinstance(frame_value, list):
        max_len = max(len(backend_value), len(frame_value))
        for index in range(max_len):
            child_path = _sync_detail_path(path, f"[{index}]")
            left = backend_value[index] if index < len(backend_value) else None
            right = frame_value[index] if index < len(frame_value) else None
            details.extend(
                _json_diff_details(left, right, path=child_path, limit=limit - len(details))
            )
            if len(details) >= limit:
                break
        return details

    details.append(
        {
            "path": path or "value",
            "backend": _sync_summary(backend_value, path=path),
            "frame": _sync_summary(frame_value, path=path),
        }
    )
    return details


def _frame_sync_snapshot(frame: Frame) -> dict[str, Any]:
    snapshot = frame.to_dict()
    snapshot.pop("last_successful_deploy", None)
    snapshot.pop("last_successful_deploy_at", None)
    frameos_version = current_frameos_version()
    previous = frame.last_successful_deploy if isinstance(frame.last_successful_deploy, dict) else {}
    device_reported = previous.get("frameos_version")
    if isinstance(device_reported, str) and device_reported:
        # A sync over the admin API installs no FrameOS: the baseline keeps
        # the version it has — what the device last reported (upgrade status,
        # bootup line) or the last full deploy put there — rather than
        # claiming the backend's own, the same rule as the SSH fast deploy
        # (frame_deploy_workflow._plan_fast). After one fast deploy a
        # 2026.9.11 card read as 2026.9.12 here.
        snapshot["frameos_version"] = device_reported
    elif isinstance(frameos_version, str) and frameos_version:
        snapshot["frameos_version"] = frameos_version
    return snapshot


def _mark_frame_sync_baseline(frame: Frame, synced_at: datetime | None = None) -> None:
    record_successful_deploy(frame, _frame_sync_snapshot(frame), synced_at)


def _frame_sync_baseline_missing_version(frame: Frame) -> bool:
    snapshot = frame.last_successful_deploy
    return isinstance(snapshot, dict) and not isinstance(snapshot.get("frameos_version"), str)


def _extract_remote_frame_payload(payload: Any) -> dict[str, Any]:
    if isinstance(payload, dict) and isinstance(payload.get("frame"), dict):
        return payload["frame"]
    if isinstance(payload, dict) and isinstance(payload.get("frames"), list) and payload["frames"]:
        first = payload["frames"][0]
        if isinstance(first, dict):
            return first
    if isinstance(payload, dict):
        return payload
    raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail="Frame returned an invalid sync payload")


def _restore_write_only_secrets(remote_frame: dict[str, Any], backend_frame: Frame | dict[str, Any]) -> dict[str, Any]:
    """Fill secrets the device blanked with the backend's own copy.

    The ESP32 serves "" for its admin password, TLS private key, backend API
    key and Wi-Fi passphrase (embedded/esp32/main/fos_http.c: write-only, the
    backend↔frame hop is plain HTTP by default). Read literally, every sync
    would show those as "changed on the frame" and a "take the frame's
    value" choice would blank the row, which the next deploy pushes back to
    the device. So a blank secret leaf means "unchanged": it takes the value
    the backend already holds, and only a secret the device does report
    replaces it. Non-secret leaves are untouched; shapes that do not match
    (a section missing on either side, a non-dict where a dict is expected)
    are left as the device sent them.
    """
    if not isinstance(remote_frame, dict):
        return remote_frame

    def backend_value(key: str) -> Any:
        if isinstance(backend_frame, dict):
            return backend_frame.get(key)
        return getattr(backend_frame, key, None)

    def restore(remote: dict[str, Any], backend: dict[str, Any], *, top: bool) -> dict[str, Any]:
        restored: dict[str, Any] = {}
        for key, value in remote.items():
            other = backend.get(key)
            is_secret = key in FRAME_SYNC_SECRET_PATH_PARTS or (top and key in FRAME_SYNC_SECRET_KEYS)
            if is_secret and value in (None, "") and isinstance(other, str) and other:
                restored[key] = other
            elif isinstance(value, dict) and isinstance(other, dict):
                restored[key] = restore(value, other, top=False)
            else:
                restored[key] = value
        return restored

    backend_view = {key: backend_value(key) for key in remote_frame.keys()}
    return restore(remote_frame, backend_view, top=True)


def _scene_values_but_its_code(scene: Any) -> dict[str, Any]:
    """What sync compares of a scene, without its graph and its apps: what
    is left to compare of a graph and the app written from it."""
    value = _scene_compare_value(scene)
    for key in ("apps", "nodes", "edges"):
        value.pop(key, None)
    return value


def _scenes_as_stored(remote_scenes: list[Any], frame: Frame) -> None:
    """A frame holds each scene in the form its runtime is sent
    (`scenes_for_frame`: a graph written as an app for a runtime that reads
    the calls, docs/graph-to-app.md; a scene that is one app as its graph for
    an older one). A scene it holds as this backend sent it is the backend's
    scene: that one takes its place here, in place, so the form is no change
    to sync and no merge stores a written app over the graph its owner draws.

    "As this backend sent it" is the stored scene, or the one last deployed
    (a graph edited here since is a change of the backend's alone), and it
    is found two ways: the frame's scene is exactly what this backend sends
    that runtime now, or it is a written app nobody touched since (its files
    are the ones written) that says it was written from that graph, whichever
    version of the converter wrote it (`written_stamps`)."""

    def by_id(scenes: Any) -> dict[Any, dict[str, Any]]:
        return {
            scene.get("id"): scene
            for scene in (scenes if isinstance(scenes, list) else [])
            if isinstance(scene, dict) and scene.get("id")
        }

    stored = by_id(frame.scenes)
    deployed = by_id(
        frame.last_successful_deploy.get("scenes") if isinstance(frame.last_successful_deploy, dict) else None
    )
    # As the runtime the backend knows of is sent it, and as the current one
    # is: the frame may have been updated since it last said its version.
    versions: list[str | None] = [frame_runtime_version(frame)]
    if versions[0] is not None:
        versions.append(None)

    # (the frame's scene, a scene of ours it may be), ours first.
    pairs: list[tuple[int, dict[str, Any]]] = []
    for index, remote in enumerate(remote_scenes):
        if not isinstance(remote, dict):
            continue
        candidates = [scene for scene in (stored.get(remote.get("id")), deployed.get(remote.get("id"))) if scene]
        if not candidates or any(_scene_sync_values_equal(scene, remote) for scene in candidates):
            continue
        pairs.extend(
            (index, scene) for position, scene in enumerate(candidates) if scene not in candidates[:position]
        )
    if not pairs:
        return
    settled: set[int] = set()
    asked = sorted({index for index, _ in pairs})
    stamps = dict(zip(asked, written_stamps([remote_scenes[index] for index in asked])))
    for version in versions:
        # All of them at once: a graph not converted yet is a node process.
        sent = scenes_for_frame([scene for _, scene in pairs], version)
        if not isinstance(sent, list) or len(sent) != len(pairs):
            continue
        for (index, mine), as_sent in zip(pairs, sent):
            if index in settled or not isinstance(as_sent, dict):
                continue
            remote = remote_scenes[index]
            stamp = stamps.get(index)
            exact = as_sent.get("app") == remote.get("app") and _scene_sync_values_equal(as_sent, remote)
            written = (
                stamp is not None
                and stamp["untouched"]
                and stamp["from"] == written_from(as_sent)
                and _scene_values_but_its_code(as_sent) == _scene_values_but_its_code(remote)
            )
            if exact or written:
                remote_scenes[index] = copy.deepcopy(mine)
                settled.add(index)


async def _load_live_frame_api_payload(
    frame: Frame, redis: Redis, fetch_frame_http_bytes: FrameFetch
) -> dict[str, Any]:
    last_status = 0
    last_body = b""
    for path in ("/api/frames/1", f"/api/frames/{frame.id}", "/api/frames"):
        status, body, _headers = await _frame_admin_request(frame, redis, fetch_frame_http_bytes, path=path)
        last_status = status
        last_body = body
        if status != 200:
            continue
        try:
            remote_frame = _extract_remote_frame_payload(json.loads(body.decode("utf-8")))
        except json.JSONDecodeError as exc:
            raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail=f"Frame returned invalid JSON: {exc}")
        # A runtime that predates a retired Nim app's replacement holds the
        # Nim keyword (it is sent it: utils/retired_apps.py). Compare and merge
        # in the form the backend stores, so that is not a change to sync.
        if isinstance(remote_frame, dict) and isinstance(remote_frame.get("scenes"), list):
            retire_apps_in_scenes(remote_frame["scenes"])
            _scenes_as_stored(remote_frame["scenes"], frame)
        return _restore_write_only_secrets(remote_frame, frame)
    # Whatever answered on that address does not get its body relayed to the
    # browser; a structured `detail`/`error` from a FrameOS runtime does.
    raise HTTPException(
        status_code=HTTPStatus.BAD_GATEWAY,
        detail=f"Frame sync load failed: HTTP {last_status} {_frame_error_detail(last_body)}".rstrip(),
    )


def _frame_error_detail(body: bytes) -> str:
    try:
        payload = json.loads(body.decode("utf-8")) if body else None
    except (ValueError, UnicodeDecodeError):
        return ""
    if not isinstance(payload, dict):
        return ""
    for key in ("detail", "error", "message"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()[:200]
    return ""


# A device admin session lives a day (frameos/server/auth.nim
# ADMIN_SESSION_TTL_SECONDS); the cached cookie is kept well under that and
# dropped the moment the device answers 401/403 (a rotated password, a
# restarted device with a new session key), see _frame_admin_request.
FRAME_ADMIN_SESSION_CACHE_TTL_SECONDS = 6 * 60 * 60


def _frame_admin_session_cache_key(frame: Frame) -> str:
    auth = normalize_frame_admin_auth(frame.frame_admin_auth)
    # The credentials are part of the key so a changed login never reuses the
    # session the old one opened.
    fingerprint = hashlib.sha256(
        json.dumps([frame.frame_host, frame.frame_port, auth.get("user"), auth.get("pass")], default=str).encode()
    ).hexdigest()[:16]
    return f"frame:{frame.id}:admin_session:{fingerprint}"


async def _frame_admin_session_headers(
    frame: Frame, redis: Redis, fetch_frame_http_bytes: FrameFetch, *, fresh: bool = False
) -> dict[str, str]:
    """The Cookie header for the frame's admin API. One login opens a
    session the device honours for a day, so the cookie is cached: the deploy
    drawer polls an upgrade every few seconds, the device allows ten logins
    per five minutes per client address, and logging in on every poll ran
    into that limiter ("Frame admin login failed: 429 Too many login
    attempts") about a minute into every upgrade. `fresh` skips the cache."""
    auth = normalize_frame_admin_auth(frame.frame_admin_auth)
    username = str(auth.get("user") or "").strip()
    password = str(auth.get("pass") or "").strip()
    if not auth.get("enabled") or not username or not password:
        raise HTTPException(
            status_code=HTTPStatus.BAD_REQUEST,
            detail="Frame admin credentials are required before syncing from the backend",
        )
    cache_key = _frame_admin_session_cache_key(frame)
    if not fresh:
        try:
            cached = await redis.get(cache_key)
        except Exception:  # noqa: BLE001 - the cache is an optimisation
            cached = None
        if isinstance(cached, (bytes, str)) and cached:
            cookie = cached.decode("utf-8") if isinstance(cached, bytes) else cached
            return {"Cookie": cookie}
    status, body, headers = await fetch_frame_http_bytes(
        frame,
        redis,
        path="/api/admin/login",
        method="POST",
        body=json.dumps({"username": username, "password": password}),
        headers={"Content-Type": "application/json"},
    )
    if status != 200:
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY,
            detail=f"Frame admin login failed: {status} {_decode_bytes(body)}",
        )
    set_cookie = headers.get("set-cookie") or headers.get("Set-Cookie")
    if not set_cookie:
        raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail="Frame admin login did not return a session")
    cookie = set_cookie.split(";", 1)[0]
    try:
        await redis.set(cache_key, cookie, ex=FRAME_ADMIN_SESSION_CACHE_TTL_SECONDS)
    except Exception:  # noqa: BLE001 - the cache is an optimisation
        pass
    return {"Cookie": cookie}


async def _forget_frame_admin_session(frame: Frame, redis: Redis) -> None:
    try:
        await redis.delete(_frame_admin_session_cache_key(frame))
    except Exception:  # noqa: BLE001
        pass


async def _frame_admin_request(
    frame: Frame,
    redis: Redis,
    fetch_frame_http_bytes: FrameFetch,
    *,
    path: str,
    method: str = "GET",
    body: bytes | str | None = None,
    headers: dict[str, str] | None = None,
    timeout: Any = None,
) -> tuple[int, bytes, dict[str, str]]:
    """One request against the frame's admin API with the cached session; a
    401/403 drops the cached cookie, logs in again and retries once.
    `timeout` (an httpx.Timeout) is passed on only when given, so a fetch
    that takes no such argument — the test doubles — keeps working."""
    extra: dict[str, Any] = {"timeout": timeout} if timeout is not None else {}
    auth_headers = await _frame_admin_session_headers(frame, redis, fetch_frame_http_bytes)
    status, response_body, response_headers = await fetch_frame_http_bytes(
        frame, redis, path=path, method=method, body=body, headers={**(headers or {}), **auth_headers}, **extra
    )
    if status in (401, 403):
        await _forget_frame_admin_session(frame, redis)
        auth_headers = await _frame_admin_session_headers(frame, redis, fetch_frame_http_bytes, fresh=True)
        status, response_body, response_headers = await fetch_frame_http_bytes(
            frame, redis, path=path, method=method, body=body, headers={**(headers or {}), **auth_headers}, **extra
        )
    return status, response_body, response_headers


def _frame_sync_baseline(frame: Frame, backend_frame: dict[str, Any]) -> dict[str, Any]:
    if isinstance(frame.last_successful_deploy, dict):
        # Secrets are not stored in the baseline; the ones that still match
        # the row come back so an untouched device does not read as changed.
        return deployed_frame_snapshot(frame)
    return backend_frame


def _frame_written_sync_keys(device: Any) -> frozenset[str]:
    """The sync keys the frame alone writes. The Android app (docs/android-frame.md
    "The panel's own settings") saves `rotate` as the device turns, or as its
    settings sheet says, and sends it once: a deploy that put the row's older
    angle back would leave the picture on its side until the device is turned
    again. Such a key is never pushed and never a conflict to resolve; the row
    takes the frame's (`_adopt_frame_written_keys`)."""
    return frozenset({"rotate"}) if device == ANDROID_FRAME_DEVICE else frozenset()


def _adopt_frame_written_keys(frame: Frame, remote_frame: dict[str, Any]) -> bool:
    """Take the keys only the frame writes into the row and its deploy
    baseline, so nothing offers to deploy what the frame already has.
    Returns whether anything changed."""
    if "rotate" not in _frame_written_sync_keys(frame.device):
        return False
    rotate = remote_frame.get("rotate")
    if rotate not in ROTATIONS:
        return False
    rotate = int(rotate)
    changed = False
    if (frame.rotate or 0) != rotate:
        frame.rotate = rotate
        changed = True
    snapshot = frame.last_successful_deploy if isinstance(frame.last_successful_deploy, dict) else None
    if snapshot and (snapshot.get("rotate") or 0) != rotate:
        frame.last_successful_deploy = {**snapshot, "rotate": rotate}
        changed = True
    return changed


def _build_frame_sync_section(
    backend_frame: dict[str, Any],
    remote_frame: dict[str, Any],
    baseline_frame: dict[str, Any] | None = None,
) -> dict[str, Any]:
    baseline_frame = baseline_frame or backend_frame
    changes: list[dict[str, Any]] = []
    frame_written_keys = _frame_written_sync_keys(backend_frame.get("device"))
    for key in FRAME_SYNC_FRAME_KEYS:
        if key in frame_written_keys:
            continue
        backend_value = _sync_frame_value(key, backend_frame.get(key))
        frame_value = _sync_frame_value(key, remote_frame.get(key))
        baseline_value = _sync_frame_value(key, baseline_frame.get(key))
        if _sync_values_equal(frame_value, baseline_value):
            continue
        if _sync_values_equal(backend_value, frame_value):
            continue
        changes.append(
            {
                "path": key,
                "choice_key": key,
                "label": _sync_label(key),
                "kind": "changed",
                "backend": _sync_summary(backend_value, path=key),
                "frame": _sync_summary(frame_value, path=key),
                "details": _json_diff_details(backend_value, frame_value, path=key, limit=8),
            }
        )
    return {
        "id": "frame_json",
        "label": "frame.json",
        "filename": "frame.json",
        "has_changes": len(changes) > 0,
        "changes": changes,
    }


def _scene_choice_key(scene: Any, index: int) -> str:
    if isinstance(scene, dict):
        return str(scene.get("id") or f"index:{index}")
    return f"index:{index}"


def _scenes_by_id(scenes: Any) -> dict[str, Any]:
    result: dict[str, Any] = {}
    if not isinstance(scenes, list):
        return result
    for index, scene in enumerate(scenes):
        result[_scene_choice_key(scene, index)] = scene
    return result


def _scene_sync_values_equal(first: Any, second: Any) -> bool:
    return _sync_values_equal(_scene_compare_value(first), _scene_compare_value(second))


def _build_scene_sync_section(
    backend_frame: dict[str, Any],
    remote_frame: dict[str, Any],
    baseline_frame: dict[str, Any] | None = None,
) -> dict[str, Any]:
    backend_scenes = _scenes_by_id(backend_frame.get("scenes"))
    frame_scenes = _scenes_by_id(remote_frame.get("scenes"))
    baseline_scenes = _scenes_by_id((baseline_frame or backend_frame).get("scenes"))
    changes: list[dict[str, Any]] = []
    for scene_id in sorted(set(backend_scenes.keys()) | set(frame_scenes.keys()) | set(baseline_scenes.keys())):
        backend_scene = backend_scenes.get(scene_id)
        frame_scene = frame_scenes.get(scene_id)
        baseline_scene = baseline_scenes.get(scene_id)
        if _scene_sync_values_equal(frame_scene, baseline_scene):
            continue
        if _scene_sync_values_equal(frame_scene, backend_scene):
            continue
        if backend_scene is None:
            changes.append(
                {
                    "path": f"scenes.{scene_id}",
                    "choice_key": scene_id,
                    "label": f"Scene added on frame: {_scene_title(frame_scene)}",
                    "kind": "added",
                    "backend": "Missing",
                    "frame": _scene_summary(frame_scene),
                    "details": [],
                }
            )
        elif frame_scene is None:
            changes.append(
                {
                    "path": f"scenes.{scene_id}",
                    "choice_key": scene_id,
                    "label": f"Scene only in backend: {_scene_title(backend_scene)}",
                    "kind": "removed",
                    "backend": _scene_summary(backend_scene),
                    "frame": "Missing",
                    "details": [],
                }
            )
        else:
            details = _scene_diff_details(backend_scene, frame_scene, limit=12)
            if not details:
                continue
            scene_title = _scene_title(frame_scene) or _scene_title(backend_scene)
            changes.append(
                {
                    "path": f"scenes.{scene_id}",
                    "choice_key": scene_id,
                    "label": f"Scene changed: {scene_title}",
                    "kind": "changed",
                    "backend": _scene_summary(backend_scene),
                    "frame": _scene_summary(frame_scene),
                    "backend_json": _jsonable(backend_scene),
                    "frame_json": _jsonable(frame_scene),
                    "details": details,
                }
            )
    return {
        "id": "scenes_json",
        "label": "scenes.json",
        "filename": "scenes.json",
        "has_changes": len(changes) > 0,
        "changes": changes,
    }


def _changed_frame_sync_keys(
    backend_frame: dict[str, Any],
    remote_frame: dict[str, Any],
    baseline_frame: dict[str, Any] | None = None,
) -> set[str]:
    return {
        str(change["choice_key"])
        for change in _build_frame_sync_section(backend_frame, remote_frame, baseline_frame)["changes"]
        if change.get("choice_key")
    }


def _changed_scene_sync_keys(
    backend_frame: dict[str, Any],
    remote_frame: dict[str, Any],
    baseline_frame: dict[str, Any] | None = None,
) -> set[str]:
    return {
        str(change["choice_key"])
        for change in _build_scene_sync_section(backend_frame, remote_frame, baseline_frame)["changes"]
        if change.get("choice_key")
    }


def _sync_item_choices(
    item_choices: dict[str, str] | None,
    section_choice: str,
    changed_keys: set[str],
) -> dict[str, str]:
    if item_choices is None:
        return {key: section_choice for key in changed_keys if section_choice != "ignore"}
    return {
        str(key): choice
        for key, choice in item_choices.items()
        if str(key) in changed_keys and choice != "ignore"
    }


def _scene_list(value: Any) -> list[Any]:
    if isinstance(value, list):
        return copy.deepcopy(value)
    return []


def _replace_scene_by_key(scenes: list[Any], scene_key: str, scene: Any | None) -> list[Any]:
    result = copy.deepcopy(scenes)
    for index, existing_scene in enumerate(result):
        if _scene_choice_key(existing_scene, index) != scene_key:
            continue
        if scene is None:
            return result[:index] + result[index + 1 :]
        result[index] = copy.deepcopy(scene)
        return result
    if scene is not None:
        result.append(copy.deepcopy(scene))
    return result


def _scene_field_values(scenes: list[Any], field: str) -> set[str]:
    values: set[str] = set()
    for scene in scenes:
        if isinstance(scene, dict) and scene.get(field):
            values.add(str(scene[field]))
    return values


def _scene_copy_name(scene: Any, existing_names: set[str]) -> str:
    base_name = _scene_title(scene)
    candidate = f"{base_name} (frame copy)"
    if candidate not in existing_names:
        return candidate
    suffix = 2
    while f"{base_name} (frame copy {suffix})" in existing_names:
        suffix += 1
    return f"{base_name} (frame copy {suffix})"


def _copy_frame_scene_variant(scene: Any, existing_scenes: list[Any]) -> Any:
    copied_scene = copy.deepcopy(scene)
    if not isinstance(copied_scene, dict):
        return copied_scene
    existing_ids = _scene_field_values(existing_scenes, "id")
    scene_id = str(uuid.uuid4())
    while scene_id in existing_ids:
        scene_id = str(uuid.uuid4())
    copied_scene["id"] = scene_id
    copied_scene["name"] = _scene_copy_name(copied_scene, _scene_field_values(existing_scenes, "name"))
    return copied_scene


def _apply_scene_sync_choices(
    backend_scenes_value: Any,
    frame_scenes_value: Any,
    choices: dict[str, str],
) -> tuple[list[Any], list[Any]]:
    backend_scenes = _scene_list(backend_scenes_value)
    frame_scenes = _scene_list(frame_scenes_value)
    backend_by_id = _scenes_by_id(backend_scenes_value)
    frame_by_id = _scenes_by_id(frame_scenes_value)

    for scene_key, choice in choices.items():
        backend_scene = backend_by_id.get(scene_key)
        frame_scene = frame_by_id.get(scene_key)
        if choice == "backend":
            backend_scenes = _replace_scene_by_key(backend_scenes, scene_key, backend_scene)
            frame_scenes = _replace_scene_by_key(frame_scenes, scene_key, backend_scene)
        elif choice == "frame":
            backend_scenes = _replace_scene_by_key(backend_scenes, scene_key, frame_scene)
            frame_scenes = _replace_scene_by_key(frame_scenes, scene_key, frame_scene)
        elif choice == "both":
            if backend_scene is None:
                backend_scenes = _replace_scene_by_key(backend_scenes, scene_key, frame_scene)
                frame_scenes = _replace_scene_by_key(frame_scenes, scene_key, frame_scene)
            elif frame_scene is None:
                backend_scenes = _replace_scene_by_key(backend_scenes, scene_key, backend_scene)
                frame_scenes = _replace_scene_by_key(frame_scenes, scene_key, backend_scene)
            else:
                backend_scenes = _replace_scene_by_key(backend_scenes, scene_key, backend_scene)
                frame_scenes = _replace_scene_by_key(frame_scenes, scene_key, backend_scene)
                frame_copy = _copy_frame_scene_variant(frame_scene, backend_scenes + frame_scenes)
                backend_scenes.append(copy.deepcopy(frame_copy))
                frame_scenes.append(copy.deepcopy(frame_copy))

    return backend_scenes, frame_scenes


def _build_frame_sync_status(frame: Frame, remote_frame: dict[str, Any]) -> dict[str, Any]:
    backend_frame = frame.to_dict()
    baseline_frame = _frame_sync_baseline(frame, backend_frame)
    remote_meta = remote_frame.get("frame_sync") if isinstance(remote_frame.get("frame_sync"), dict) else {}
    frame_section = _build_frame_sync_section(backend_frame, remote_frame, baseline_frame)
    scenes_section = _build_scene_sync_section(backend_frame, remote_frame, baseline_frame)
    frame_section["backend_updated_at"] = None
    frame_section["frame_updated_at"] = remote_meta.get("frame_config_modified_at")
    scenes_section["backend_updated_at"] = None
    scenes_section["frame_updated_at"] = remote_meta.get("scenes_modified_at")
    sections = [frame_section, scenes_section]
    return {
        "status": "ok",
        "has_changes": any(section["has_changes"] for section in sections),
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "last_in_sync_at": _serialize_datetime(frame.last_successful_deploy_at),
        "backend": {
            "last_successful_deploy_at": _serialize_datetime(frame.last_successful_deploy_at),
            "updated_at": None,
        },
        "frame": {
            "id": remote_frame.get("id"),
            "name": remote_frame.get("name"),
            "current_revision": remote_meta.get("current_revision") or remote_frame.get("frame_sync_current_revision"),
            "deployed_revision": remote_meta.get("deployed_revision") or remote_frame.get("frame_sync_deployed_revision"),
            "frame_config_modified_at": remote_meta.get("frame_config_modified_at"),
            "scenes_modified_at": remote_meta.get("scenes_modified_at"),
            "last_successful_deploy_at": remote_frame.get("last_successful_deploy_at"),
        },
        "sections": sections,
    }


def _sync_frame_json_payload(source: dict[str, Any]) -> dict[str, Any]:
    return {
        key: value
        for key in FRAME_SYNC_FRAME_KEYS
        if key in source
        for value in [_sync_frame_value(key, source.get(key))]
        if value not in (None, "", [], {})
    }


def _apply_sync_frame_update(frame: Frame, update_data: dict[str, Any]) -> None:
    previous_buildroot_sd_image_fingerprint = (
        buildroot_sd_image_config_fingerprint(frame)
        if (frame.mode or "rpios") == "buildroot"
        else ""
    )
    old_mode = frame.mode
    for field, value in update_data.items():
        if field in FRAME_SYNC_FRAME_KEYS:
            setattr(frame, field, value)

    if "timezone" in update_data:
        frame.timezone = stored_timezone(frame.timezone) or None
    if "timezone_updater" in update_data:
        frame.timezone_updater = compact_timezone_updater(frame.timezone_updater)

    if "https_proxy" in update_data:
        frame.https_proxy = normalize_https_proxy(frame.https_proxy)
        refresh_tls_certificate_validity_dates(frame)
    if "error_behavior" in update_data:
        frame.error_behavior = normalize_error_behavior(frame.error_behavior)
    if "input_settings" in update_data:
        frame.input_settings = normalize_input_settings(frame.input_settings)

    if frame.mode == "buildroot" or ((frame.mode or "rpios") == "buildroot" and "buildroot" in update_data):
        ensure_buildroot_frame_defaults(frame, (frame.buildroot or {}).get("platform"))
    elif frame.mode == "embedded" or (frame.mode or "rpios") == "embedded":
        ensure_embedded_frame_defaults(frame, (frame.embedded or {}).get("platform"))
    elif frame.mode == "rpios" and old_mode == "buildroot" and frame.ssh_user == "root":
        frame.ssh_user = "pi"

    if (
        (frame.mode or "rpios") == "buildroot"
        and previous_buildroot_sd_image_fingerprint
        and buildroot_sd_image_config_fingerprint(frame) != previous_buildroot_sd_image_fingerprint
    ):
        clear_buildroot_sd_image(frame)


async def _push_frame_sync_payload(
    frame: Frame,
    redis: Redis,
    payload: dict[str, Any],
    fetch_frame_http_bytes: FrameFetch,
    *,
    reload_runtime: bool,
) -> dict[str, Any]:
    """POST the payload to the frame's canonical config API. Returns the
    device's answer (its `apply` block says whether the runtime reloads,
    restarts, or neither)."""
    body = json.dumps(
        {
            **payload,
            **({"skip_runtime_reload": True} if not reload_runtime else {}),
        }
    )
    status, response_body, _headers = await _frame_admin_request(
        frame,
        redis,
        fetch_frame_http_bytes,
        path="/api/frames/1",
        method="POST",
        body=body,
        headers={"Content-Type": "application/json"},
    )
    if status != 200:
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY,
            detail=f"Frame sync write failed: {status} {_decode_bytes(response_body)}",
        )
    try:
        answer = json.loads(response_body) if response_body else {}
    except ValueError:
        answer = {}
    return answer if isinstance(answer, dict) else {}


def _device_deploy_baseline(frame: Frame) -> dict[str, Any]:
    """The deploy baseline as the device keeps it (frame.json
    `frameApi.last_successful_deploy`): the backend's, without the scene set.
    Nothing on the device reads the baseline's scenes (its own admin page
    never diffs against it, `isFrameAdminMode`), the device holds them in
    scenes.json already, and frame.json is parsed again on every config read:
    20 scenes made it ~800 KB on a Pi Zero (2026-11-24 bench). The backend's
    own baseline (`frame.last_successful_deploy`) keeps them."""
    snapshot = _frame_sync_snapshot(frame)
    snapshot.pop("scenes", None)
    return snapshot


async def _push_frame_sync_metadata(
    frame: Frame, redis: Redis, fetch_frame_http_bytes: FrameFetch
) -> None:
    await _push_frame_sync_payload(
        frame,
        redis,
        {
            "last_successful_deploy": _device_deploy_baseline(frame),
            "last_successful_deploy_at": _serialize_datetime(frame.last_successful_deploy_at),
            "frame_sync_mark_deployed": True,
        },
        fetch_frame_http_bytes,
        reload_runtime=False,
    )


# Keys _sync_frame_json_payload would import from the device but adoption must
# not: the backend just minted the server credentials it is about to write TO
# the device, and the device's own view of them (empty, or a previous
# backend's) must not clobber that. Now also backend-owned everywhere else
# (FRAME_SYNC_BACKEND_OWNED_KEYS), so this is belt and braces — kept because
# it is the one place that states the adoption-specific reason.
ADOPT_SKIPPED_SYNC_KEYS = ("server_host", "server_port", "server_scheme", "server_send_logs")
# A Buildroot device that predates reporting its board (< 2026.9.11) is most
# likely the common 64-bit image; the platform is editable in frame settings.
ADOPT_DEFAULT_BUILDROOT_PLATFORM = "raspberry-pi-64"

logger = logging.getLogger(__name__)


# Keys the sync DIFF leaves alone (they are how the backend reaches the frame,
# or host-side settings the SSH deploy writes into frame.json wholesale) but
# the admin-API deploy must still carry, because for such a frame this push
# is the only way any of them ever reach the device: the viewer access mode
# and key (the backend's image fetch uses the key), the server API key (the
# device's log shipper and the backend's control verbs share it), the log
# file path and the timezone updater (both applied by the runtime itself).
FRAME_PUSH_EXTRA_KEYS = (
    "frame_access",
    "frame_access_key",
    "server_api_key",
    "log_to_file",
    "timezone_updater",
    # Backend-owned (FRAME_SYNC_BACKEND_OWNED_KEYS), so out of the diff — but
    # this push is how an adopted card learns where to send its logs at all.
    "server_host",
    "server_port",
    "server_scheme",
    "server_send_logs",
)


def _sync_frame_push_off_value(key: str, value: Any) -> Any:
    """The explicit "off" form of a key whose sync serializer collapses to
    None. The serializers exist for the DIFF, where "nothing set" on both
    sides must compare equal; on a push, leaving the key out tells the device
    "keep what you have", so clearing the schedule, the GPIO buttons, the
    reboot cron or the control code never landed. These forms are what the
    on-device admin page's Save sends for the same edits."""
    if key == "schedule":
        return {"events": []}
    if key in ("gpio_buttons", "event_map"):
        return []
    if key in ("reboot", "control_code", "mountpoints"):
        return {"enabled": False}
    if key == "error_behavior":
        return normalize_error_behavior(value)
    if key == "input_settings":
        return normalize_input_settings(value)
    if key in ("palette", "colors"):
        return {}
    return None


# The service-key fields the runtime's POST /api/settings accepts (api.nim
# frameAdminEditableSettingsFields). Anything else in a settings group has
# no admin route and can only reach a device through an SSH frame.json write.
FRAME_ADMIN_EDITABLE_SETTINGS_FIELDS: tuple[tuple[str, str], ...] = (
    ("frameOS", "apiKey"),
    ("openAI", "apiKey"),
    ("homeAssistant", "url"),
    ("homeAssistant", "accessToken"),
    ("github", "api_key"),
    ("immich", "url"),
    ("immich", "apiKey"),
    ("unsplash", "accessKey"),
)


def service_settings_push_payload(frame: Frame, db: Session) -> dict[str, dict[str, Any]]:
    """What `POST /api/settings` on the device should receive so its service
    keys match what an SSH deploy would have written into frame.json: every
    editable field of a group the frame's scenes are granted
    (`shipped_frame_settings`), and a blank for each field of a group the
    last deploy shipped but this one does not — the owner revoked the grant,
    or the scene that declared it is gone — so the key leaves the device.
    Groups the device may hold that this backend never shipped are left
    alone; the device merges field by field."""
    shipped = shipped_frame_settings(frame, get_settings_dict(db, project_id=frame.project_id), cached_app_configs())
    baseline = frame.last_successful_deploy
    previous: dict[str, Any] = baseline if isinstance(baseline, dict) else {}
    fingerprints = previous.get("settings_fingerprints")
    previously_shipped = set(fingerprints.keys()) if isinstance(fingerprints, dict) else set()
    payload: dict[str, dict[str, Any]] = {}
    for section, field in FRAME_ADMIN_EDITABLE_SETTINGS_FIELDS:
        group = shipped.get(section)
        if isinstance(group, dict) and group.get(field) not in (None, ""):
            payload.setdefault(section, {})[field] = group[field]
        elif section in previously_shipped and not (isinstance(group, dict) and group):
            payload.setdefault(section, {})[field] = ""
    return payload


async def push_service_settings_to_device(
    frame: Frame, db: Session, redis: Redis, fetch_frame_http_bytes: FrameFetch
) -> dict[str, dict[str, Any]]:
    """Write the frame's service keys through the device's settings route.
    Returns what was sent (empty when there was nothing to send)."""
    payload = service_settings_push_payload(frame, db)
    if not payload:
        return payload
    status, response_body, _headers = await _frame_admin_request(
        frame,
        redis,
        fetch_frame_http_bytes,
        path="/api/settings",
        method="POST",
        body=json.dumps(payload),
        headers={"Content-Type": "application/json"},
    )
    if status != 200:
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY,
            detail=f"Frame settings write failed: {status} {_decode_bytes(response_body)}",
        )
    return payload


def backend_state_push_payload(frame: Frame) -> dict[str, Any]:
    """The body of the admin-API deploy's `POST /api/frames/1`: the sync keys
    (explicit "off" forms included), the extra keys only this transport
    carries, the scenes and the admin login."""
    backend_frame = frame.to_dict()
    payload: dict[str, Any] = {}
    frame_written_keys = _frame_written_sync_keys(frame.device)
    for key in FRAME_SYNC_FRAME_KEYS:
        if key in frame_written_keys:
            continue
        raw = backend_frame.get(key)
        value = _sync_frame_value(key, raw)
        if value in (None, "", [], {}):
            if key == "event_map" and raw is None:
                # A frame never given a map gets `null`, which takes the key
                # out of its frame.json (api.nim `putJsonIfPresent`), so it
                # runs its device's own (a HyperPixel's edge swipes,
                # frameos/device_event_map.nim), as an SSH deploy's frame.json
                # without the key does. The "off" form `[]` is the owner's
                # choice of no map: sent for a frame that never had one, it
                # turned a HyperPixel's swipes off (cloud-w, 2026-11-25).
                payload[key] = None
                continue
            value = _sync_frame_push_off_value(key, raw)
        if value is not None:
            payload[key] = value
    for key in FRAME_PUSH_EXTRA_KEYS:
        value = _jsonable(backend_frame.get(key))
        if value not in (None, ""):
            payload[key] = value
    scenes = copy.deepcopy(frame.scenes) if isinstance(frame.scenes, list) else []
    retire_compiled_scenes(scenes)
    payload["scenes"] = scenes
    auth = normalize_frame_admin_auth(frame.frame_admin_auth)
    if auth["enabled"] and auth["user"] and auth["pass"]:
        payload["frame_admin_auth"] = auth
    return payload


RUNTIME_RETURN_POLL_SECONDS = 2.0
RUNTIME_RETURN_TIMEOUT_SECONDS = 60.0


async def wait_for_runtime_over_admin_api(
    frame: Frame,
    redis: Redis,
    fetch_frame_http_bytes: FrameFetch,
    *,
    timeout: float | None = None,
    poll: float | None = None,
) -> bool:
    """Wait for the runtime to answer its admin ping again after a save that
    restarted it. Returns whether it came back within `timeout`."""
    timeout = RUNTIME_RETURN_TIMEOUT_SECONDS if timeout is None else timeout
    poll = RUNTIME_RETURN_POLL_SECONDS if poll is None else poll
    deadline = asyncio.get_running_loop().time() + timeout
    while True:
        try:
            status, _body, _headers = await _frame_admin_request(
                frame, redis, fetch_frame_http_bytes, path="/api/frames/1/ping"
            )
            if status == 200:
                return True
        except Exception:  # noqa: BLE001 - connection refused while it restarts
            pass
        if asyncio.get_running_loop().time() >= deadline:
            return False
        await asyncio.sleep(poll)


async def activate_scene_over_admin_api(
    frame: Frame,
    redis: Redis,
    fetch_frame_http_bytes: FrameFetch,
    scene_id: str,
    state: dict[str, Any] | None,
) -> None:
    """`setCurrentScene` through the admin event route. Queued behind the
    save's `reload` in the runner's event queue, so the scenes the push just
    persisted are what it switches to."""
    body: dict[str, Any] = {"sceneId": scene_id}
    if isinstance(state, dict) and state:
        body["state"] = state
    status, response_body, _headers = await _frame_admin_request(
        frame,
        redis,
        fetch_frame_http_bytes,
        path="/api/frames/1/event/setCurrentScene",
        method="POST",
        body=json.dumps(body),
        headers={"Content-Type": "application/json"},
    )
    if status != 200:
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY,
            detail=f"Frame refused the scene activation: {status} {_decode_bytes(response_body)}",
        )


async def push_backend_state_to_device(
    frame: Frame,
    db: Session,
    redis: Redis,
    fetch_frame_http_bytes: FrameFetch,
    *,
    activate_scene: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """The deploy for a frame the backend only reaches over its admin API:
    the service keys through `POST /api/settings`, then everything else the
    device accepts from the backend's record (the sync keys, the scenes, the
    admin login) in one `POST /api/frames/1` with a runtime reload, then the
    deploy baseline so the drawer reads clean. The device applies it exactly
    as the local admin page's Save would. With `activate_scene`
    (`{"sceneId", "state"}`) the scene is switched to once the save has
    landed — after the runtime is back, when the save restarted it.
    Returns the payload that was pushed."""
    if _frame_written_sync_keys(frame.device):
        _adopt_frame_written_keys(frame, await _load_live_frame_api_payload(frame, redis, fetch_frame_http_bytes))
    settings_payload = await push_service_settings_to_device(frame, db, redis, fetch_frame_http_bytes)
    payload = backend_state_push_payload(frame)
    answer = await _push_frame_sync_payload(frame, redis, payload, fetch_frame_http_bytes, reload_runtime=True)
    apply_block = answer.get("apply")
    apply: dict[str, Any] = apply_block if isinstance(apply_block, dict) else {}
    _mark_frame_sync_baseline(frame)
    frame.status = "ready"
    # The deploy's bar: the save restarts the runtime (wait for its bootup),
    # reloads it (wait for the render), or changed nothing visible (over).
    from datetime import datetime, timezone

    from app.utils import deploy_progress

    runtime_action = apply.get("runtime")
    now = datetime.now(timezone.utc)
    record = frame.deploy_progress
    if runtime_action == "restart":
        moved = deploy_progress.advance(record, "booting", now=now, kind="admin_push",
                                        detail="the frame restarts its runtime")
    elif runtime_action == "reload":
        moved = deploy_progress.advance(record, "rendering", now=now, kind="admin_push")
    elif isinstance(record, dict) and record.get("kind") == "admin_push":
        moved = deploy_progress.finish(record, now=now, detail="nothing to reload")
    else:
        moved = None
    if moved is not None:
        frame.deploy_progress = moved
    await update_frame(db, redis, frame)
    db.refresh(frame)
    if settings_payload:
        await new_log(
            db, redis, frame.id, "stdout",
            "Service keys written to the frame: " + ", ".join(sorted(settings_payload.keys())),
        )
    if activate_scene and activate_scene.get("sceneId"):
        scene_id = str(activate_scene["sceneId"])
        if apply.get("runtime") == "restart":
            await new_log(db, redis, frame.id, "stdout", "The save restarts the runtime; waiting for it before activating the scene")
            if not await wait_for_runtime_over_admin_api(frame, redis, fetch_frame_http_bytes):
                raise HTTPException(
                    status_code=HTTPStatus.BAD_GATEWAY,
                    detail="The runtime did not come back in time; activate the scene once the frame is up",
                )
        await activate_scene_over_admin_api(
            frame, redis, fetch_frame_http_bytes, scene_id, activate_scene.get("state")
        )
        await new_log(db, redis, frame.id, "stdout", f"Activated scene {scene_id} on the frame")
    try:
        await _push_frame_sync_metadata(frame, redis, fetch_frame_http_bytes)
    except Exception:  # noqa: BLE001 - best effort, the deploy itself landed
        logger.warning("fast deploy over HTTP: metadata echo to %s failed", frame.frame_host, exc_info=True)
    return payload


# What the release image ships as `name` until something renames the card
# (frameos/src/frameos/cloud/enrollment.nim ImagePlaceholderNames).
ADOPT_PLACEHOLDER_NAMES = ("FrameOS Setup", "FrameOS frame")


def _adopted_frame_name(remote_frame: dict[str, Any]) -> str:
    """The device's name unless it is still the image placeholder, then the
    hostname first boot gave the card (frame_host minus .local)."""
    name = str(remote_frame.get("name") or "").strip()
    if name and name not in ADOPT_PLACEHOLDER_NAMES:
        return name
    frame_host = str(remote_frame.get("frame_host") or "").strip()
    if frame_host.endswith(".local"):
        frame_host = frame_host[: -len(".local")]
    return frame_host


# A Pi's web port; an ESP32 serves on 80 (what an adoption by code tries
# next when nobody typed a port and 8787 does not answer).
ADOPT_DEFAULT_FRAME_PORT = 8787
ADOPT_EMBEDDED_FRAME_PORT = 80
ADOPT_CODE_DIGITS = 6
ADOPT_NO_CODE_SHOWING = (
    "No adoption code is showing on the frame. On the frame, open Settings → the gear → Link to backend."
)
# The frame's refusals of POST /api/adopt (the LAN access ceremony's tokens,
# docs/scene-settings.md "The frame page"), as the form shows them.
ADOPT_REFUSALS = {
    "code_required": "Enter the six-digit code the frame shows.",
    "invalid_code": "That is not the code the frame shows. Check it and try again.",
    "too_many_attempts": (
        "Too many wrong codes: the frame no longer takes this one. On the frame, open Settings → the gear → "
        "Link to backend for a new code."
    ),
    "code_expired": (
        "The code ran out, or the frame is not showing one any more. On the frame, open Settings → the gear → "
        "Link to backend for a new code."
    ),
    "rate_limited": "The frame is taking no more tries for a moment. Wait a minute and try again.",
    "managed": (
        "The frame is already managed by FrameOS Cloud or a backend, so it cannot be adopted here. "
        "Unlink it there first."
    ),
}


def _adoption_code(value: str | None) -> str | None:
    """The code as the frame compares it: digits only (people type "123 456"
    or "123-456"). None when no code was given: the admin login flow."""
    if value is None:
        return None
    code = re.sub(r"[\s-]", "", value)
    if not code:
        _bad_request(ADOPT_REFUSALS["code_required"])
    if len(code) != ADOPT_CODE_DIGITS or not code.isdigit():
        _bad_request("The adoption code is the six digits the frame shows.")
    return code


def _adoption_target(host: str, port: int) -> Frame:
    """A transient (never persisted) Frame for the adoption routes: no access
    key, so no `?k=` and no Authorization header go out (the code is the
    only credential), plain HTTP on the given port."""
    return Frame(
        frame_host=host,
        frame_port=port,
        frame_access="private",
        frame_access_key="",
        mode="rpios",
    )


def _frame_json(body: bytes) -> dict[str, Any]:
    try:
        parsed = json.loads(_decode_bytes(body) or "{}")
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


async def _adoption_probe(
    host: str, typed_port: int | None, redis: Redis, fetch_frame_http_bytes: FrameFetch
) -> tuple[int, dict[str, Any]]:
    """GET /api/adopt on the frame: the port that answered and what the frame
    said, refused unless an adoption code is showing. The typed port alone
    when there is one, else 8787 and then 80."""
    ports = [int(typed_port)] if typed_port else [ADOPT_DEFAULT_FRAME_PORT, ADOPT_EMBEDDED_FRAME_PORT]
    unreachable: list[str] = []
    for port in ports:
        try:
            # One try: a frame that does not answer on 8787 may well be an
            # ESP32 on 80, and the form is waiting.
            status, body, _headers = await fetch_frame_http_bytes(
                _adoption_target(host, port), redis, path="/api/adopt", attempts=1
            )
        except HTTPException as exc:
            if exc.status_code in (HTTPStatus.BAD_REQUEST, HTTPStatus.FORBIDDEN):
                raise  # the address itself was refused (app/utils/network.py)
            unreachable.append(f"{host}:{port} ({exc.detail})")
            continue
        except Exception as exc:  # noqa: BLE001 - the cause is the answer here
            unreachable.append(f"{host}:{port} ({exc})")
            continue
        if status == HTTPStatus.NOT_FOUND:
            _bad_request(
                f"The frame at {host}:{port} does not offer adoption by code. Update its FrameOS, "
                "or adopt it with its admin login."
            )
        if status >= 300:
            _bad_request(f"The frame at {host}:{port} answered HTTP {status} when asked about adoption.")
        adoption = _frame_json(body)
        if adoption.get("adopting") is not True:
            _bad_request(ADOPT_NO_CODE_SHOWING)
        return port, adoption
    raise HTTPException(
        status_code=HTTPStatus.BAD_GATEWAY,
        detail="Could not reach the frame at " + " or ".join(unreachable),
    )


async def _adoption_claim(
    host: str, port: int, body: dict[str, Any], redis: Redis, fetch_frame_http_bytes: FrameFetch
) -> dict[str, Any]:
    """POST /api/adopt on the frame with the code: what it answered, its
    refusals as readable 400s. One try only: every wrong code is spent from
    the frame's budget, so a timeout is never resent."""
    try:
        status, raw, _headers = await fetch_frame_http_bytes(
            _adoption_target(host, port),
            redis,
            path="/api/adopt",
            method="POST",
            body=json.dumps(body),
            headers={"Content-Type": "application/json"},
            attempts=1,
        )
    except HTTPException as exc:
        if exc.status_code in (HTTPStatus.BAD_REQUEST, HTTPStatus.FORBIDDEN):
            raise
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY,
            detail=f"Could not reach the frame at {host}:{port} ({exc.detail})",
        ) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY,
            detail=f"Could not reach the frame at {host}:{port} ({exc})",
        ) from exc
    answer = _frame_json(raw)
    if status < 300:
        return answer
    token = str(answer.get("error") or "")
    if token in ADOPT_REFUSALS:
        _bad_request(ADOPT_REFUSALS[token])
    detail = str(answer.get("detail") or answer.get("error") or _decode_bytes(raw)).strip()
    _bad_request(f"The frame refused the adoption (HTTP {status}){': ' + detail if detail else ''}")
    return {}  # unreachable: _bad_request raises


def _reported_dimension(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = int(value)
    return number if 0 < number <= 10000 else None


async def _adopt_embedded_frame(
    db: Session,
    redis: Redis,
    data: FrameAdoptRequest,
    fetch_frame_http_bytes: FrameFetch,
    *,
    project_id: int | None,
    host: str,
    frame_port: int,
    code: str,
    adoption: dict[str, Any],
    server_host: str,
    server_port: int,
    server_scheme: str | None,
) -> Frame:
    """Adopt an ESP32 that shows an adoption code.

    It has no admin login to hand over: the row is created first, the way an
    embedded frame is created (mode, platform, hardware preset, the panel as
    the device, a fresh server API key), then the board is told this backend
    (`backend`, `apiKey`, `frameId`), writes them, and restarts as a board
    provisioned over USB would. Any failure deletes the row again: adoption
    completes or leaves nothing behind."""
    raw_platform = str(adoption.get("platform") or "").strip()
    try:
        platform = normalize_embedded_platform(raw_platform)
    except ValueError:
        _bad_request(
            f"This backend does not know the frame's board ({raw_platform or 'not said'}): "
            "update the backend and try again"
        )
    if EMBEDDED_PLATFORMS[platform]["family"] == "virtual":
        _bad_request("A virtual frame cannot be adopted")
    try:
        preset = normalize_embedded_hardware_preset(adoption.get("hardwarePreset"))
    except ValueError:
        # A board from a newer release: its own panel name still says what it is.
        logger.warning("adopt: %s reports unknown hardware preset %r", host, adoption.get("hardwarePreset"))
        preset = ""
    panel = str(adoption.get("panel") or "").strip()
    device = embedded_device_for_panel(panel)
    if preset and not device:
        device = EMBEDDED_HARDWARE_PRESETS[preset]["device"]
    if not device:
        _bad_request(
            f"This backend has no driver for the frame's panel ({panel or 'not said'}): "
            "update the backend and try again"
        )
    rotate = adoption.get("rotate")

    frame = await new_frame(
        db,
        redis,
        data.name or _adopted_frame_name(adoption) or host,
        host,
        server_host,
        device=device,
        project_id=project_id,
        server_port=server_port,
        server_scheme=server_scheme,
    )
    try:
        frame.frame_port = frame_port
        # Its scenes are its own until they are read: no set may reach it
        # before (app/utils/embedded_scene_import.py), so the mark is on the
        # row before the board learns this backend.
        embedded: dict[str, Any] = {"platform": platform, SCENE_IMPORT_KEY: SCENE_IMPORT_PENDING}
        if preset:
            embedded["hardwarePreset"] = preset
        frame.embedded = embedded
        # What the board said, else empty: its bootup fills them in
        # (app/models/log.py), never a guess from the device table.
        frame.width = _reported_dimension(adoption.get("width"))
        frame.height = _reported_dimension(adoption.get("height"))
        if isinstance(rotate, int) and not isinstance(rotate, bool) and rotate in (0, 90, 180, 270):
            frame.rotate = rotate
        settings = get_settings_dict(db, project_id=frame.project_id)
        frame.timezone = frame_timezone(None, (settings.get("defaults") or {}).get("timezone"))
        ensure_embedded_frame_defaults(frame, platform)
        # new_frame mints a TLS pair and turns the proxy on; this board was
        # never given that pair (only USB provisioning carries it), so the
        # backend talks plain HTTP to it as it answered here.
        frame.https_proxy = {**normalize_https_proxy(frame.https_proxy), "enable": False}
        await update_frame(db, redis, frame)

        answer = await _adoption_claim(
            host,
            frame_port,
            {
                "code": code,
                "backend": embedded_backend_url_for_frame(frame),
                "apiKey": frame.server_api_key,
                "frameId": frame.id,
                # As USB provisioning's `set server_send_logs`: a board that
                # had them off would otherwise stay silent here, since its
                # settings pull never carries the switch (fos_http.c adopt_post).
                "sendLogs": frame.server_send_logs is not False,
            },
            redis,
            fetch_frame_http_bytes,
        )
        if answer.get("ok") is not True:
            raise HTTPException(
                status_code=HTTPStatus.BAD_GATEWAY,
                detail=f"The frame at {host}:{frame_port} did not confirm the adoption",
            )

        # The board runs the release it reported and restarts onto this
        # backend: the same baseline a finished USB provisioning records
        # (api_frame_embedded_usb_deploy_complete), so the workspace does not
        # ask for a first flash.
        snapshot = frame.to_dict()
        snapshot.pop("last_successful_deploy", None)
        snapshot.pop("last_successful_deploy_at", None)
        reported_version = adoption.get("version")
        frameos_version = (
            reported_version if isinstance(reported_version, str) and reported_version else current_frameos_version()
        )
        if isinstance(frameos_version, str) and frameos_version:
            snapshot["frameos_version"] = frameos_version
        record_successful_deploy(frame, snapshot)
        frame.status = "starting"
        await update_frame(db, redis, frame)
        db.refresh(frame)
    except HTTPException:
        await delete_frame(db, redis, frame.id, frame.project_id)
        raise
    except Exception as exc:  # noqa: BLE001 - same rollback, and the cause reaches the caller
        logger.exception("adopt: embedded %s failed after the frame row was created", host)
        await delete_frame(db, redis, frame.id, frame.project_id)
        raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail=f"Adoption failed: {exc}") from exc

    # The adoption is complete from here on, whatever the import does: the
    # board holds this backend's key and comes back with the scenes it had.
    imported = await _import_adopted_board_scenes(db, redis, frame, fetch_frame_http_bytes)
    try:
        await new_log(
            db, redis, frame.id, "stdout",
            "Adopted: the frame restarted and reports to this backend"
            if imported
            else "Adopted: the frame restarts and reports to this backend; its scenes are read when it checks in",
        )
    except Exception:  # noqa: BLE001 - the adoption is complete
        logger.warning("adopt: could not log the adoption of %s", frame.id, exc_info=True)
    return frame


# How long an adoption waits for the board to come back on its new key and
# read its scenes, trying every few seconds (it restarts 750 ms after the
# claim, then joins its network). Past it the adoption still succeeds and the
# board's first check-in reads them (embedded_scene_import.start_scene_import).
ADOPT_SCENE_IMPORT_WAIT_SECONDS = 45.0
ADOPT_SCENE_IMPORT_RETRY_SECONDS = 2.0


async def _import_adopted_board_scenes(
    db: Session, redis: Redis, frame: Frame, fetch_frame_http_bytes: FrameFetch
) -> bool:
    """Read an adopted board's own scenes into its row as soon as it answers
    again; False when it did not in time (the row keeps its mark, so the
    board is sent no scenes until they are read)."""
    frame_id = int(frame.id)
    # Held while waiting: the board's first check-in starts no second import.
    await claim_scene_import(redis, frame_id, int(ADOPT_SCENE_IMPORT_WAIT_SECONDS) + IMPORT_RETRY_SECONDS)
    deadline = time.monotonic() + ADOPT_SCENE_IMPORT_WAIT_SECONDS
    reason = ""
    try:
        while True:
            await asyncio.sleep(ADOPT_SCENE_IMPORT_RETRY_SECONDS)
            try:
                await import_embedded_frame_scenes(db, redis, frame, fetch_frame_http_bytes, attempts=1)
                return True
            except (SceneImportError, HTTPException) as exc:
                reason = str(getattr(exc, "detail", None) or exc)
            except Exception as exc:  # noqa: BLE001 - a restarting board fails in many ways
                reason = str(exc) or type(exc).__name__
            if time.monotonic() >= deadline:
                break
    finally:
        await release_scene_import(redis, frame_id)
    logger.info("adopt: the scenes of frame %s are not read yet: %s", frame_id, reason)
    return False


async def adopt_standalone_frame(
    db: Session,
    redis: Redis,
    data: FrameAdoptRequest,
    fetch_frame_http_bytes: FrameFetch,
    project_id: int | None = None,
) -> Frame:
    """Adopt a running standalone frame into this backend.

    docs/api-triality.md: "backend should discover/read local GET /api/frames
    and GET /api/frames/:id, import scenes/config, then write backend server
    credentials back to the local frame through POST /api/frames/:id".

    The read goes through the same admin-session + canonical-payload helpers
    frame sync uses, against a transient Frame carrying only the caller's
    host/port/credentials — so a wrong password or unreachable host fails
    before anything is created. Only after the payload is in hand does a row
    exist, and a failed credential write-back deletes it again: adoption
    either completes or leaves nothing behind.
    """
    code = _adoption_code(data.code)
    admin_auth: dict[str, Any] = {}
    if code is None:
        admin_auth = {
            "enabled": True,
            "user": (data.admin_username or "").strip(),
            "pass": data.admin_password or "",
        }
        if not admin_auth["user"] or not admin_auth["pass"]:
            _bad_request("The frame's admin username and password are required to adopt it")

    # The frame's own address the same way ("frame.local", "10.0.0.7:8787",
    # "http://frame.local:8787/", "[::1]:8787"); its IPv6 brackets come off.
    typed_frame = split_address(data.frame_host)
    host = typed_frame.host.strip("[]")
    typed_frame_port = typed_frame.port if typed_frame.port is not None else data.frame_port
    frame_port = int(typed_frame_port or ADOPT_DEFAULT_FRAME_PORT)
    if not host:
        _bad_request("A frame host is required")
    # Both addresses end up persisted and one of them inside the device: the
    # adoption target as the row's frame_host (the probe below re-checks it
    # resolves somewhere the backend may reach), the server address as the
    # device's serverHost. Neither may smuggle a scheme, path, userinfo or a
    # control character past the form.
    if not is_safe_host(host.strip("[]")):
        _bad_request(f"Not a valid frame host name or address: {host!r}")
    # "10.0.0.5", "10.0.0.5:9000", "https://backend:8443/" or "[::1]:8787":
    # people type what their browser shows them (docs/server-address-fixtures.json).
    # What the address says wins, then the form's own port and scheme fields;
    # a scheme nobody said is seeded from the port by new_frame.
    typed = split_address(data.server_host)
    server_host = typed.host
    server_port = typed.port if typed.port is not None else int(data.server_port or 8989)
    server_scheme = typed.scheme or data.server_scheme
    if not server_host:
        _bad_request("A server host is required (the address the frame will reach this backend on)")
    if server_host.lower() in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
        _bad_request(
            f"The frame cannot reach this backend at {server_host}: enter this machine's address "
            "on the network the frame is on (for example 10.0.0.5:8989)"
        )
    server_host_error = device_server_host_error(server_host, allow_loopback=False)
    if server_host_error:
        _bad_request(f"The frame cannot reach this backend at {server_host}: {server_host_error}")

    if code is not None:
        # The frame says what it is (GET /api/adopt) and the code buys what
        # adoption needs: a Pi's admin login, which the password flow below
        # then uses as if it had been typed; an ESP32 has no admin login and
        # is told this backend instead (_adopt_embedded_frame).
        frame_port, adoption = await _adoption_probe(host, typed_frame_port, redis, fetch_frame_http_bytes)
        kind = adoption.get("kind")
        if kind == "embedded":
            return await _adopt_embedded_frame(
                db,
                redis,
                data,
                fetch_frame_http_bytes,
                project_id=project_id,
                host=host,
                frame_port=frame_port,
                code=code,
                adoption=adoption,
                server_host=server_host,
                server_port=server_port,
                server_scheme=server_scheme,
            )
        if kind != "linux":
            _bad_request(
                f"The frame at {host}:{frame_port} is a kind of frame this backend cannot adopt "
                f"({kind or 'not said'}): update the backend and try again"
            )
        login = await _adoption_claim(host, frame_port, {"code": code}, redis, fetch_frame_http_bytes)
        user = login.get("username")
        password = login.get("password")
        if not isinstance(user, str) or not user.strip() or not isinstance(password, str) or not password:
            raise HTTPException(
                status_code=HTTPStatus.BAD_GATEWAY,
                detail=f"The frame at {host}:{frame_port} took the code but sent no admin login back",
            )
        admin_auth = {"enabled": True, "user": user.strip(), "pass": password}

    # Probe first, create later: _fetch_frame_http_bytes only needs host,
    # port, access mode and the admin credentials, so a transient (never
    # persisted) Frame is enough to log in and read the canonical payload.
    probe = Frame(
        frame_host=host,
        frame_port=frame_port,
        frame_access="private",
        frame_access_key="",
        frame_admin_auth=admin_auth,
        mode="rpios",
    )
    try:
        remote_frame = await _load_live_frame_api_payload(probe, redis, fetch_frame_http_bytes)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - the cause is the answer here, not a bare 500
        logger.exception("adopt: reading %s:%s failed", host, frame_port)
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY,
            detail=f"Could not read the frame at {host}:{frame_port}: {exc}",
        ) from exc

    # new_frame reads "host:port" as an SSH port; the web port is its own column.
    frame = await new_frame(
        db,
        redis,
        data.name or _adopted_frame_name(remote_frame) or host,
        host,
        server_host,
        device=remote_frame.get("device"),
        project_id=project_id,
        server_port=server_port,
        server_scheme=server_scheme,
    )
    frame.frame_port = frame_port

    try:
        frame_import = _sync_frame_json_payload(remote_frame)
        for key in ADOPT_SKIPPED_SYNC_KEYS:
            frame_import.pop(key, None)
        # The name was decided above (the caller's, else the device's unless
        # that is still the image placeholder): the sync import must not put
        # the device's back.
        frame_import.pop("name", None)
        try:
            _apply_sync_frame_update(frame, frame_import)
        except ValueError as exc:
            _bad_request(str(exc))

        # `mode` is backend-owned in a sync, so the row was created as rpios;
        # an adopted device says what it really is. A Buildroot card names its
        # board (2026.9.11+); without it the common 64-bit image is assumed.
        remote_mode = remote_frame.get("mode")
        if remote_mode == "buildroot":
            platform = str((remote_frame.get("buildroot") or {}).get("platform") or "").strip()
            try:
                ensure_buildroot_frame_defaults(frame, platform or ADOPT_DEFAULT_BUILDROOT_PLATFORM)
            except ValueError:
                logger.warning("adopt: %s reports unknown Buildroot platform %r, assuming %s",
                               host, platform, ADOPT_DEFAULT_BUILDROOT_PLATFORM)
                ensure_buildroot_frame_defaults(frame, ADOPT_DEFAULT_BUILDROOT_PLATFORM)
            # This backend never wrote this card: nothing of ours (no key, no
            # Remote) is on it until someone puts it there. frame_has_shell_access
            # reads this; explicit SSH credentials or the Remote override it.
            frame.buildroot = {**(frame.buildroot or {}), "adopted": True}
        elif remote_mode == "rpios":
            frame.mode = "rpios"

        # The device says whether it serves TLS. new_frame mints a pair and
        # enables the proxy on every new row, and a sync never imports
        # "disabled" (the backend owns the pair) — so a standalone frame on
        # plain HTTP got its credentials pushed to https://host:8443 and every
        # adoption from a fresh backend died there (2026-09-07, HA add-on).
        # The minted pair stays on the row for the day the proxy is enabled.
        device_https = remote_frame.get("https_proxy")
        device_https = device_https if isinstance(device_https, dict) else {}
        https_proxy = normalize_https_proxy(frame.https_proxy)
        https_proxy["enable"] = bool(device_https.get("enable"))
        if https_proxy["enable"] and device_https.get("port"):
            https_proxy["port"] = int(device_https["port"])
        frame.https_proxy = https_proxy

        # Beyond the sync pull list, adoption takes over the device's web
        # access key (an admin session reads it unredacted, so the backend
        # keeps working against links already in the wild) and its scenes.
        if isinstance(remote_frame.get("frame_access"), str) and remote_frame["frame_access"]:
            frame.frame_access = remote_frame["frame_access"]
        device_access_key_missing = True
        if isinstance(remote_frame.get("frame_access_key"), str) and remote_frame["frame_access_key"]:
            frame.frame_access_key = remote_frame["frame_access_key"]
            device_access_key_missing = False
        remote_scenes = remote_frame.get("scenes")
        if isinstance(remote_scenes, list) and remote_scenes:
            # Scenes pulled from a device may predate the removal of the
            # legacy/* apps, and an older device holds data/immich (it is
            # sent the retired keyword: utils/retired_apps.py).
            migrate_legacy_apps_in_scenes(remote_scenes)
            retire_apps_in_scenes(remote_scenes)
            retire_compiled_scenes(remote_scenes)
            frame.scenes = remote_scenes
            # The service keys its store scenes use come with them, as a
            # store install grants what its scene declares (an adopted
            # ESP32's the same: app/utils/embedded_scene_import.py).
            grant_store_scene_setting_groups(frame, remote_scenes)
        frame.frame_admin_auth = admin_auth
        # The frame is demonstrably running FrameOS — it just answered.
        frame.status = "ready"
        await update_frame(db, redis, frame)
        db.refresh(frame)

        # The keys this backend ships for those scenes go to the device now,
        # before the write-back reloads it: the baseline recorded below says
        # they are there, so nothing would offer a deploy for them, and its
        # scenes would ask for a key the backend holds. The route merges field
        # by field: a key of the device's own that this backend does not ship
        # stays (service_settings_push_payload).
        service_keys_written = await _write_adopted_frame_service_keys(frame, db, redis, fetch_frame_http_bytes)

        # The write-back is what makes this an adoption: a non-empty
        # serverHost marks the device backend-managed (and blocks cloud
        # enrollment). The device reloads its config; the runtime is asked
        # to restart below so the log shipper (which binds its target at
        # process start) picks the backend up.
        write_back: dict[str, Any] = {
            "server_host": frame.server_host,
            "server_port": frame.server_port,
            "server_scheme": server_scheme_for_frame(frame),
            "server_api_key": frame.server_api_key,
            "server_send_logs": True,
        }
        if device_access_key_missing and frame.frame_access_key:
            # A fresh card on a runtime up to 2026.11.16 is `private` with no
            # web access key at all (a newer one mints its own at first start,
            # frameos/src/frameos/frame_access_key.nim, and is taken over
            # above), so its /image answers 401 to everyone
            # but the admin session — including the backend's GET /image?k=
            # with the key new_frame minted, which the device never saw
            # (2026-09-08 bench: "Unable to fetch image", no snapshots). Hand
            # the device the backend's key so both sides hold the same one.
            write_back["frame_access_key"] = frame.frame_access_key
        await _push_frame_sync_payload(frame, redis, write_back, fetch_frame_http_bytes, reload_runtime=True)
    except HTTPException:
        # Adoption failed after the row was created: leave nothing behind, so
        # a retry does not pile up half-adopted frames.
        await delete_frame(db, redis, frame.id, frame.project_id)
        raise
    except Exception as exc:  # noqa: BLE001 - same rollback, and the cause reaches the caller
        logger.exception("adopt: %s failed after the frame row was created", host)
        await delete_frame(db, redis, frame.id, frame.project_id)
        raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail=f"Adoption failed: {exc}") from exc

    # The device now matches the backend by construction; record the baseline
    # so the sync panel opens clean. The metadata echo to the device is best
    # effort — the adoption itself is already complete.
    _mark_frame_sync_baseline(frame)
    if not service_keys_written and isinstance(frame.last_successful_deploy, dict):
        # Not on the device: the workspace offers them as a change to deploy.
        frame.last_successful_deploy = {**frame.last_successful_deploy, SETTINGS_FINGERPRINTS_KEY: {}}
    await update_frame(db, redis, frame)
    db.refresh(frame)
    try:
        await _push_frame_sync_metadata(frame, redis, fetch_frame_http_bytes)
    except Exception:  # noqa: BLE001 - best effort, the adoption is complete
        logger.warning("adopt: metadata echo to %s failed", host, exc_info=True)
    await _restart_adopted_runtime(frame, db, redis, fetch_frame_http_bytes, remote_frame.get("version"))
    return frame


async def _write_adopted_frame_service_keys(
    frame: Frame, db: Session, redis: Redis, fetch_frame_http_bytes: FrameFetch
) -> bool:
    """The service keys this backend ships for an adopted Pi's scenes,
    through its settings route, as the admin-API deploy writes them. Best
    effort: False when they could not be written (the adoption goes on, and
    the frame's log says to deploy); True when they were, or there were none."""
    try:
        written = await push_service_settings_to_device(frame, db, redis, fetch_frame_http_bytes)
    except Exception as exc:  # noqa: BLE001 - the adoption does not hang on its keys
        logger.warning("adopt: service keys for %s not written", frame.frame_host, exc_info=True)
        detail = str(getattr(exc, "detail", None) or exc)
        try:
            await new_log(
                db, redis, frame.id, "stderr",
                f"Adopted, but this backend's service keys could not be written to the frame ({detail}). "
                "Deploy the frame to send them.",
            )
        except Exception:  # noqa: BLE001
            logger.warning("adopt: could not log the key failure for %s", frame.id, exc_info=True)
        return False
    if written:
        try:
            await new_log(
                db, redis, frame.id, "stdout",
                "Service keys written to the frame: " + ", ".join(sorted(written.keys())),
            )
        except Exception:  # noqa: BLE001
            logger.warning("adopt: could not log the keys written to %s", frame.id, exc_info=True)
    return True


# From this release on the runtime's log shipper takes a reloaded config's
# server (logger.nim, applyLoggerSettings): the write-back's reload is enough.
LOGGER_FOLLOWS_RELOAD_VERSION = (2026, 9, 13)


async def _restart_adopted_runtime(
    frame: Frame,
    db: Session,
    redis: Redis,
    fetch_frame_http_bytes: FrameFetch,
    device_version: Any = None,
) -> None:
    """Ask the freshly adopted runtime to restart so its logs reach us.

    The device reloaded its config with the write-back, but before
    2026.9.13 the logger thread kept the serverHost it started with — empty
    on a standalone card — so nothing arrived here until someone restarted
    FrameOS by hand (2026-09-08 bench). `restart` is a control verb the
    runtime takes with the serverApiKey bearer it just received; systemd
    starts it again a few seconds later. Best effort: the adoption is
    complete either way, and the frame's log says what to do if this did not
    work.

    A newer runtime is left alone: its logs come here from the reload, and
    the restart only raced it. The reload waits for the render pass in
    progress (most of a second on a Pi Zero), so the restart arrived with a
    key the runtime did not hold yet and got a 401 (2026-11-24 bench).
    """
    version = version_tuple(device_version if isinstance(device_version, str) else None)
    if version is not None and version >= LOGGER_FOLLOWS_RELOAD_VERSION:
        return
    try:
        status, body, _headers = await fetch_frame_http_bytes(
            frame,
            redis,
            path="/event/restart",
            method="POST",
            body="{}",
            headers={"Content-Type": "application/json"},
        )
        if status >= 300:
            raise RuntimeError(f"HTTP {status} {_decode_bytes(body)}".strip())
        await new_log(
            db, redis, frame.id, "stdout",
            "Adopted: restarting FrameOS on the device so its logs reach this backend",
        )
    except Exception as exc:  # noqa: BLE001 - reported on the frame, never fatal
        logger.warning("adopt: restart of %s failed", frame.frame_host, exc_info=True)
        try:
            await new_log(
                db, redis, frame.id, "stderr",
                f"Adopted, but FrameOS could not be restarted ({exc}). Its logs reach this backend "
                "after the next restart: use \"Restart FrameOS\" here, or the device's own admin panel.",
            )
        except Exception:  # noqa: BLE001
            logger.warning("adopt: could not log the restart failure for %s", frame.id, exc_info=True)


async def get_frame_sync_status(
    frame: Frame,
    db: Session,
    redis: Redis,
    fetch_frame_http_bytes: FrameFetch,
) -> dict[str, Any]:
    remote_frame = await _load_live_frame_api_payload(frame, redis, fetch_frame_http_bytes)
    adopted = _adopt_frame_written_keys(frame, remote_frame)
    if adopted:
        await update_frame(db, redis, frame)
        db.refresh(frame)
    sync_status = _build_frame_sync_status(frame, remote_frame)
    repaired_baseline = False
    if (
        not sync_status["has_changes"]
        and _frame_sync_baseline_missing_version(frame)
        and remote_frame.get("last_successful_deploy_at")
        and current_frameos_version()
    ):
        _mark_frame_sync_baseline(frame, frame.last_successful_deploy_at)
        await update_frame(db, redis, frame)
        db.refresh(frame)
        sync_status = _build_frame_sync_status(frame, remote_frame)
        repaired_baseline = True
    response: dict[str, Any] = {"sync": sync_status}
    if adopted or repaired_baseline:
        response["frame"] = frame.to_dict()
    return response


async def apply_frame_sync(
    frame: Frame,
    data: FrameSyncApplyRequest,
    db: Session,
    redis: Redis,
    fetch_frame_http_bytes: FrameFetch,
) -> dict[str, Any]:
    remote_frame = await _load_live_frame_api_payload(frame, redis, fetch_frame_http_bytes)
    backend_frame = frame.to_dict()
    baseline_frame = _frame_sync_baseline(frame, backend_frame)
    frame_json_choices = _sync_item_choices(
        data.frame_json_choices,
        data.frame_json or "ignore",
        _changed_frame_sync_keys(backend_frame, remote_frame, baseline_frame),
    )
    scenes_json_choices = _sync_item_choices(
        data.scenes_json_choices,
        data.scenes_json or "ignore",
        _changed_scene_sync_keys(backend_frame, remote_frame, baseline_frame),
    )
    if not frame_json_choices and not scenes_json_choices:
        _bad_request("Choose at least one change to sync")

    backend_push_payload: dict[str, Any] = {}
    database_changed = False

    frame_import = {
        key: _sync_frame_value(key, remote_frame.get(key))
        for key, choice in frame_json_choices.items()
        if choice == "frame" and key in FRAME_SYNC_FRAME_KEYS
    }
    if frame_import:
        for key in FRAME_SYNC_SECRET_KEYS:
            if frame_import.get(key) in (None, "") and getattr(frame, key, None):
                frame_import.pop(key, None)
        try:
            _apply_sync_frame_update(frame, frame_import)
        except ValueError as exc:
            _bad_request(str(exc))
        database_changed = True

    for key, choice in frame_json_choices.items():
        if choice == "backend" and key in FRAME_SYNC_FRAME_KEYS:
            backend_push_payload[key] = _sync_frame_value(key, backend_frame.get(key))

    if scenes_json_choices:
        remote_scenes = remote_frame.get("scenes")
        if not isinstance(remote_scenes, list):
            _bad_request("Frame scenes payload is invalid")
        backend_scenes, frame_scenes = _apply_scene_sync_choices(
            backend_frame.get("scenes"),
            remote_scenes,
            scenes_json_choices,
        )
        if not _sync_values_equal(backend_scenes, backend_frame.get("scenes")):
            if isinstance(backend_scenes, list):
                # Scenes pulled from a device may predate the removal of the
                # legacy/* apps, or hold data/immich (utils/retired_apps.py)
                migrate_legacy_apps_in_scenes(backend_scenes)
                retire_apps_in_scenes(backend_scenes)
                retire_compiled_scenes(backend_scenes)
            frame.scenes = backend_scenes
            database_changed = True
        if not _sync_values_equal(frame_scenes, remote_scenes):
            # Same stamp the stored copy gets, so device and backend agree.
            retire_compiled_scenes(frame_scenes)
            # ...and in the form its runtime reads (utils/retired_apps.py).
            backend_push_payload["scenes"] = scenes_for_frame(frame_scenes, frame_runtime_version(frame))

    if database_changed:
        await update_frame(db, redis, frame)
        db.refresh(frame)

    if backend_push_payload:
        await _push_frame_sync_payload(
            frame, redis, backend_push_payload, fetch_frame_http_bytes, reload_runtime=True
        )

    remote_after = await _load_live_frame_api_payload(frame, redis, fetch_frame_http_bytes)
    sync_status = _build_frame_sync_status(frame, remote_after)
    if not sync_status["has_changes"]:
        _mark_frame_sync_baseline(frame)
        await update_frame(db, redis, frame)
        db.refresh(frame)
        await _push_frame_sync_metadata(frame, redis, fetch_frame_http_bytes)
        remote_after["last_successful_deploy_at"] = _serialize_datetime(frame.last_successful_deploy_at)
        remote_after["last_successful_deploy"] = frame.last_successful_deploy
        sync_status = _build_frame_sync_status(frame, remote_after)

    return sync_status
