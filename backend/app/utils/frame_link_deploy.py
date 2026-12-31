"""What a linked frame is deployed: the cloud's verbs, from the backend's row.

`set_settings` carries the contract's live settings
(docs/cloud-frames-contract.json), only the ones that differ from what the
frame last acked, because a push that names a key read at start restarts the
runtime. `set_schedule` goes when the schedule changed. `set_scenes` always
goes: its checksum makes the same set a no-op on the frame. Service keys are
in none of them; `refresh_service_settings` tells the frame to pull them
(GET /api/frames/{id}/service-settings).
"""
from __future__ import annotations

import copy
import hashlib
import json
from typing import Any
from uuid import uuid4

from arq import ArqRedis as Redis
from sqlalchemy.orm import Session

from app.models.frame import (
    Frame,
    frame_json_gpio_button,
    normalize_error_behavior,
    normalize_event_map,
    normalize_input_settings,
    schedule_device_payload,
    serialize_device_config,
    with_setting_grants,
)
from app.models.frame_command import FrameCommand
from app.models.frame_link import FrameLink
from app.models.log import new_log
from app.utils.cloud_frames_contract import LINUX_PROFILE, supports_setting, validate_contract_setting
from app.utils.frame_commands import (
    carried_preview,
    enqueue_frame_command,
    merged_preview_scenes,
    retire_deploy_rows,
)
from app.utils.frame_link_queue import wake_link

# hub_client.nim HubMaxInboundBytes, less room for the envelope.
MAX_SET_SCENES_BYTES = 4 * 1024 * 1024 - 4096


class LinkDeployError(ValueError):
    pass


def _compact(value: Any) -> bytes:
    return json.dumps(value, separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode("utf-8")


def _number(value: Any) -> Any:
    """The settings form keeps numbers as text in places; the wire has numbers."""
    if isinstance(value, str):
        try:
            number = float(value)
        except ValueError:
            return value
        return int(number) if number.is_integer() else number
    return value


def _control_code(value: dict[str, Any]) -> dict[str, Any]:
    code: dict[str, Any] = {"enabled": value.get("enabled") in (True, "true")}
    for key in ("position", "qrCodeColor", "backgroundColor"):
        if value.get(key):
            code[key] = value[key]
    for key in ("size", "padding", "offsetX", "offsetY"):
        if value.get(key) not in (None, ""):
            code[key] = _number(value[key])
    return code


def _row_settings(frame: Frame) -> dict[str, Any]:
    device_config = frame.device_config if isinstance(frame.device_config, dict) else {}
    # The camelCase, typed form of the row's device_config: one reader of it.
    config = serialize_device_config(device_config)
    partial = {
        key: config[key]
        for key in ("partial", "partialMaxAreaPercent", "partialMaxRefreshesBeforeFull")
        if key in config and key in device_config
    }
    updater = frame.timezone_updater if isinstance(frame.timezone_updater, dict) else None
    palette = frame.palette if isinstance(frame.palette, dict) and isinstance(frame.palette.get("colors"), list) else None
    return {
        "name": frame.name,
        "rotate": frame.rotate,
        "flip": frame.flip,
        "scaling_mode": frame.scaling_mode,
        "render_scale": frame.render_scale,
        "frame_settings_on_screen": frame.frame_settings_on_screen,
        "timezone": frame.timezone or None,
        "timezone_updater": {key: updater[key] for key in ("enabled", "hour") if key in updater} if updater else None,
        "debug": frame.debug,
        "metrics_interval": frame.metrics_interval,
        "max_http_response_bytes": frame.max_http_response_bytes,
        "save_assets": frame.save_assets,
        "error_behavior": normalize_error_behavior(frame.error_behavior) if frame.error_behavior else None,
        "control_code": _control_code(frame.control_code) if isinstance(frame.control_code, dict) else None,
        "palette": {key: palette[key] for key in ("name", "colors", "colorNames") if palette.get(key) is not None}
        if palette
        else None,
        "colors": frame.colors,
        "gpio_buttons": [
            frame_json_gpio_button(button)
            for button in frame.gpio_buttons
            if isinstance(button, dict) and int(button.get("pin") or 0) > 0
        ]
        if isinstance(frame.gpio_buttons, list)
        else None,
        "event_map": normalize_event_map(frame.event_map) if frame.event_map is not None else None,
        "input_settings": normalize_input_settings(frame.input_settings) if frame.input_settings else None,
        "device": frame.device or None,
        "device_config": partial or None,
        "cpu_mode": config.get("cpuMode"),
        "epaper_waveform": config.get("epaperWaveform"),
        "epaper_waveform_options": config.get("epaperWaveformOptions"),
        "volume": config.get("volume"),
        "muted": config.get("muted"),
        "sound_route": config.get("soundRoute"),
        "microphone_off": config.get("microphoneOff"),
        "input_gain": config.get("inputGain"),
    }


def link_settings(frame: Frame, frameos_version: str | None) -> tuple[dict[str, Any], list[str]]:
    """The settings this frame's FrameOS takes, and the keys held back because
    their value is none the contract allows (the frame would refuse the whole
    push for one). Unset is the frame's own, and never sent."""
    settings: dict[str, Any] = {}
    refused: list[str] = []
    for key, value in _row_settings(frame).items():
        if value is None or not supports_setting(LINUX_PROFILE, key, frameos_version):
            continue
        if validate_contract_setting(LINUX_PROFILE, key, value):
            settings[key] = value
        else:
            refused.append(key)
    # The waveform's options mean nothing without the waveform they belong to.
    if "epaper_waveform" not in settings:
        settings.pop("epaper_waveform_options", None)
    return settings, refused


def _live_values(db: Session, frame: Frame, command_type: str) -> list[FrameCommand]:
    return (
        db.query(FrameCommand)
        .filter_by(frame_id=int(frame.id), type=command_type, status="sent")
        .all()
    )


def changed_link_settings(db: Session, frame: Frame, link: FrameLink, settings: dict[str, Any]) -> dict[str, Any]:
    acked = dict(link.acked_settings) if isinstance(link.acked_settings, dict) else {}
    # Written to the frame but not answered: it may hold those values or the
    # ones before, so they are said again.
    for row in _live_values(db, frame, "set_settings"):
        sent = (row.payload or {}).get("settings")
        for key in sent if isinstance(sent, dict) else ():
            acked.pop(key, None)
    changed = {key: value for key, value in settings.items() if key not in acked or acked[key] != value}
    # `companion` keys of the contract travel together.
    if "epaper_waveform_options" in changed:
        changed["epaper_waveform"] = settings["epaper_waveform"]
    return changed


def link_scenes_payload(
    frame: Frame, link: FrameLink, preview: dict[str, Any] | None = None, *, scene_id: str | None = None,
    state: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """The `set_scenes` fields: the saved scenes (with the previewed ones in
    them) as this frame's runtime reads them, frozen now, so an edit made
    while the frame is away waits for its own deploy."""
    from app.utils.retired_apps import scenes_for_frame

    scenes = merged_preview_scenes(frame, preview) if preview else [s for s in (frame.scenes or []) if isinstance(s, dict)]
    wire = scenes_for_frame(with_setting_grants(frame, copy.deepcopy(scenes)), link.frameos_version)
    body = _compact(wire)
    if len(body) > MAX_SET_SCENES_BYTES:
        raise LinkDeployError(
            f"The frame's scenes are {len(body) / 1048576:.1f} MB together; a frame on this connection takes 4 MB"
        )
    payload: dict[str, Any] = {"scenes": wire, "checksum": hashlib.sha256(body).hexdigest()}
    if scene_id:
        payload["scene_id"] = scene_id
    if state:
        payload["state"] = state
    return payload


def _count(scenes: list[Any]) -> str:
    return f"{len(scenes)} scene{'' if len(scenes) == 1 else 's'}"


async def queue_link_deploy(
    db: Session,
    redis: Redis,
    frame: Frame,
    link: FrameLink,
    *,
    activate_scene: dict[str, Any] | None = None,
) -> str:
    """Queue everything this deploy changes. The rows share the returned
    deploy id; once the frame acked them all, the snapshot is its baseline
    (frame_hub)."""
    settings, refused = link_settings(frame, link.frameos_version)
    changed = changed_link_settings(db, frame, link, settings)
    schedule = schedule_device_payload(frame.schedule)
    schedule_in_doubt = bool(_live_values(db, frame, "set_schedule"))
    preview = carried_preview(db, frame)
    activate = activate_scene or {}
    scenes = link_scenes_payload(
        frame, link, preview,
        scene_id=str(activate["sceneId"]) if activate.get("sceneId") else None,
        state=activate.get("state") if isinstance(activate.get("state"), dict) else None,
    )

    deploy_id = uuid4().hex
    snapshot = frame.to_dict()
    snapshot.pop("last_successful_deploy", None)
    snapshot.pop("last_successful_deploy_at", None)
    if link.frameos_version:
        snapshot["frameos_version"] = link.frameos_version

    # An older deploy still waiting is this one's past, whichever verbs it had.
    retire_deploy_rows(db, frame)
    if "settings:services" in link.scope.split():
        enqueue_frame_command(db, frame, "refresh_service_settings")
    if changed:
        enqueue_frame_command(
            db, frame, "set_settings", {"settings": changed, "_deploy": {"id": deploy_id}},
            detail=", ".join(sorted(changed)),
        )
    if schedule is not None and (schedule_in_doubt or schedule != link.acked_schedule):
        enqueue_frame_command(db, frame, "set_schedule", {"schedule": schedule, "_deploy": {"id": deploy_id}})
    enqueue_frame_command(
        db, frame, "set_scenes",
        {**scenes, "_preview": preview, "_deploy": {"id": deploy_id, "snapshot": snapshot}},
        detail=_count(scenes["scenes"]),
    )
    if refused:
        await new_log(
            db, redis, int(frame.id), "stderr",
            f"Not sent, the frame would refuse the value: {', '.join(sorted(refused))}",
        )
    await wake_link(redis, int(frame.id))
    return deploy_id


def queue_link_preview(
    db: Session,
    frame: Frame,
    link: FrameLink,
    scenes: list[Any],
    scene_id: str | None,
    state: dict[str, Any] | None = None,
    *,
    source: str = "editor",
) -> FrameCommand:
    """"Preview on frame": the saved scenes with the previewed ones in them,
    and the switch, in one push. The caller wakes the session."""
    shown = next((s for s in scenes if isinstance(s, dict) and s.get("id") == scene_id), None) if scene_id else None
    name = (shown.get("name") or scene_id) if shown else _count(scenes)
    preview = {"scenes": scenes, "scene_id": scene_id, "name": name, "source": source}
    payload = link_scenes_payload(frame, link, preview, scene_id=scene_id, state=state)
    return enqueue_frame_command(
        db, frame, "set_scenes", {**payload, "_preview": preview}, detail=f"preview of {name}"
    )


def requeue_link_scenes(db: Session, frame: Frame) -> FrameCommand | None:
    """The scenes the frame acked last, once more: its store came up empty (a
    new card, a wiped state folder). What it was given, not what the row holds
    now: an edit nobody deployed stays undeployed."""
    row = (
        db.query(FrameCommand)
        .filter_by(frame_id=int(frame.id), type="set_scenes", status="acked")
        .order_by(FrameCommand.created_at.desc(), FrameCommand.id.desc())
        .first()
    )
    payload = row.payload if row is not None and isinstance(row.payload, dict) else {}
    if not isinstance(payload.get("scenes"), list):
        return None
    again = {key: payload[key] for key in ("scenes", "checksum", "scene_id") if key in payload}
    return enqueue_frame_command(
        db, frame, "set_scenes", {**again, "_preview": payload.get("_preview")}, detail=_count(payload["scenes"])
    )
