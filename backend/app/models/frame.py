import copy
import json
import os
import re
from datetime import datetime, timezone
from arq import ArqRedis as Redis
import time
from typing import Any, Optional
from sqlalchemy import JSON
from sqlalchemy import ForeignKey, Integer, String, Double, DateTime, Boolean, Text
from sqlalchemy.orm import Session, mapped_column, object_session
from app.utils.scene_execution import scene_carries_nim
from app.database import Base

from app.drivers.devices import (
    apply_device_config_defaults,
    apply_device_gpio_button_defaults,
    device_config_with_defaults,
    device_dimensions,
    device_gpio_button_defaults,
)
from app.models.apps import get_app_configs
from app.utils.retired_apps import retired_app_config
from app.utils.service_keys import DEFAULT_KEY_REF, app_service_definitions, build_service_keys_wire, is_service_id
from app.models.settings import get_settings_dict
from app.utils.events_contract_gen import BUTTON_ROLES, DEFAULT_KEYBOARD_LAYOUT, KEYBOARD_LAYOUTS
from app.utils.render_scale import normalize_render_scale
from app.utils.cpu_mode import device_config_cpu_mode
from app.utils.epaper_waveform import device_config_epaper_waveform, device_config_epaper_waveform_options
from app.utils.sound import frame_json_sound_config
from app.utils.timezone import frame_timezone, stored_timezone
from app.utils.frame_secrets import (
    deploy_snapshot,
    frame_secret_fingerprints,
    served_deploy_snapshot,
    shipped_settings_fingerprints,
    websocket_frame_payload,
)
from app.utils.ssh_host_keys import host_key_fingerprint
from app.utils.token import secure_token
from app.utils.tls import generate_frame_tls_material, parse_certificate_not_valid_after
from app.utils.versions import get_versions
from app.utils.server_address import default_port_for, join_address, normalize_scheme, scheme_from_port, split_address
from app.websockets import publish_message

DEFAULT_MAX_HTTP_RESPONSE_BYTES = 64 * 1024 * 1024
DEFAULT_TIMEZONE_UPDATE_URL = "https://tz.frameos.net/tzdata.json.gz"
DEFAULT_TIMEZONE_UPDATE_HOUR = 3


def _config_bool(value: Any) -> bool:
    return value is True or str(value).lower() == 'true'


def _optional_config_float(cfg: dict, key: str) -> dict:
    value = cfg.get(key)
    if value in (None, ""):
        return {}
    try:
        return {key: float(value)}
    except (TypeError, ValueError):
        return {}


def _optional_config_int(cfg: dict, key: str) -> dict:
    value = cfg.get(key)
    if value in (None, ""):
        return {}
    try:
        return {key: int(value)}
    except (TypeError, ValueError):
        return {}


def serialize_device_config(cfg: Optional[dict]) -> dict:
    cfg = dict(cfg or {}) if isinstance(cfg, dict) else {}
    pins = cfg.get("pins") if isinstance(cfg.get("pins"), dict) else {}
    serialized_pins = {}
    for key in ("rst", "dc", "cs", "busy", "sclk", "mosi", "pwr"):
        value = pins.get(key)
        if key == "sclk" and value is None:
            value = pins.get("sck")
        if value in (None, ""):
            continue
        try:
            serialized_pins[key] = int(value)
        except (TypeError, ValueError):
            continue
    return {
        **({"vcom": float(cfg.get('vcom', '0'))} if cfg.get('vcom') not in (None, "") else {}),
        "partial": _config_bool(cfg.get('partial', False)),
        **_optional_config_float(cfg, "partialMaxAreaPercent"),
        **_optional_config_int(cfg, "partialMaxRefreshesBeforeFull"),
        **({"pins": serialized_pins} if serialized_pins else {}),
        # The processor speed (app/utils/cpu_mode.py): a Linux frame sets its
        # CPU governor from it (cpu_governor.nim). Present-only: unset is auto.
        **({"cpuMode": cpu_mode} if (cpu_mode := device_config_cpu_mode(cfg)) else {}),
        # The experimental e-paper waveform (app/utils/epaper_waveform.py): the
        # Waveshare driver takes it at init. Present-only: unset is stock.
        **({"epaperWaveform": wave} if (wave := device_config_epaper_waveform(cfg)) else {}),
        # That waveform's options, text the driver reads (the doc's "Options").
        # Present-only: unset or "" is the waveform's own values.
        **({"epaperWaveformOptions": wave_options}
           if (wave_options := device_config_epaper_waveform_options(cfg)) else {}),
        # The frame's volume, its mute and where each kind of sound goes
        # (app/utils/sound.py, docs/audio.md): the runtime applies them live.
        # Present-only: unset is volume 100, not muted, every kind automatic.
        **frame_json_sound_config(cfg),
        **({"uploadUrl": str(cfg.get('uploadUrl'))} if cfg.get('uploadUrl') else {}),
        # A Samsung EMDX display on the network (drivers/samsungEmdx).
        **({"emdxHost": str(cfg.get('emdxHost')).strip()} if cfg.get('emdxHost') else {}),
        **({"emdxPin": str(cfg.get('emdxPin')).strip()} if cfg.get('emdxPin') else {}),
        **({"emdxMac": str(cfg.get('emdxMac')).strip()} if cfg.get('emdxMac') else {}),
        **_optional_config_int(cfg, "emdxServePort"),
        **({"uploadHeaders": [
            {"name": str(h.get('name')).strip(), "value": str(h.get('value', ''))}
            for h in cfg.get('uploadHeaders', [])
            if isinstance(h, dict) and str(h.get('name', '')).strip()
        ]} if cfg.get('uploadHeaders') else {}),
    }


def _to_isoformat(value: Optional[datetime]) -> Optional[str]:
    if not value:
        return None
    return value.replace(tzinfo=timezone.utc).isoformat()


def normalize_https_proxy(https_proxy: Optional[dict]) -> dict:
    proxy = dict(https_proxy or {})
    certs = dict(proxy.get('certs') or {})
    try:
        port = int(proxy.get('port') or 8443)
    except (TypeError, ValueError):
        port = 8443
    if port < 1 or port > 65535:
        port = 8443

    return {
        **proxy,
        'port': port,
        'certs': {
            'server': certs.get('server', ''),
            'server_key': certs.get('server_key', ''),
            'client_ca': certs.get('client_ca', ''),
        },
    }


def _serialize_https_proxy(https_proxy: Optional[dict]) -> dict:
    proxy = normalize_https_proxy(https_proxy)

    def _as_iso(value):
        if isinstance(value, datetime):
            return _to_isoformat(value)
        return value

    return {
        'enable': bool(proxy.get('enable', False)),
        'port': proxy.get('port', 8443),
        'expose_only_port': bool(proxy.get('expose_only_port', True)),
        'certs': {
            'server': proxy.get('certs', {}).get('server', ''),
            'server_key': proxy.get('certs', {}).get('server_key', ''),
            'client_ca': proxy.get('certs', {}).get('client_ca', ''),
        },
        'server_cert_not_valid_after': _as_iso(proxy.get('server_cert_not_valid_after')),
        'client_ca_cert_not_valid_after': _as_iso(proxy.get('client_ca_cert_not_valid_after')),
    }


def nim_scene_count(scenes) -> int:
    """How many of a frame's scenes carry Nim that nothing runs any more."""
    return sum(1 for scene in (scenes or []) if scene_carries_nim(scene))


def normalize_frame_admin_auth(frame_admin_auth: Optional[dict]) -> dict:
    auth = dict(frame_admin_auth or {})
    user = auth.get('user') or ''
    password = auth.get('pass') or ''

    if not isinstance(user, str):
        user = ''
    if not isinstance(password, str):
        password = ''

    return {
        'enabled': bool(auth.get('enabled', False)),
        'user': user.strip(),
        'pass': password,
    }


REBOOT_CRONTAB_MACROS = frozenset({"@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly"})
_REBOOT_CRONTAB_FIELD = re.compile(r"[0-9A-Za-z*/,\-]+")


def reboot_crontab_error(crontab: str) -> str | None:
    """Why `crontab` cannot be the schedule of /etc/cron.d/frameos-reboot, or
    None. The deploy writes the line as "<schedule> root <command>", so a
    sixth field or a newline would put words of the user's choosing into a
    root cron entry."""
    cron = crontab.strip()
    if not cron:
        return "The reboot schedule is empty"
    if any(not ch.isprintable() and ch != "\t" for ch in cron):
        return "The reboot schedule must be a single line of printable characters"
    if cron == "@reboot":
        return "@reboot would reboot the frame on every boot"
    if cron in REBOOT_CRONTAB_MACROS:
        return None
    parts = cron.split()
    if len(parts) != 5:
        return f"The reboot schedule needs five fields (minute hour day month weekday), got {len(parts)}"
    for part in parts:
        if not _REBOOT_CRONTAB_FIELD.fullmatch(part):
            return f"The reboot schedule field {part!r} has characters cron does not take"
    return None


def normalize_reboot_crontab(crontab: Any, default: str = "0 0 * * *") -> str:
    if not isinstance(crontab, str):
        return default

    cron = crontab.strip()
    if not cron:
        return default
    # A schedule the cron line cannot carry safely never reaches the device
    # (the API refuses it on save; this covers rows stored before that).
    if reboot_crontab_error(cron):
        return default

    parts = cron.split()
    if len(parts) == 5:
        minute, hour, day_of_month, month, day_of_week = parts
        if hour == "0" and day_of_month == month == day_of_week == "*":
            try:
                legacy_hour = int(minute)
            except ValueError:
                legacy_hour = -1
            if 1 <= legacy_hour <= 23:
                return f"0 {legacy_hour} * * *"

    return cron


def normalize_reboot_config(reboot: Any) -> Any:
    if not isinstance(reboot, dict):
        return reboot
    return {
        **reboot,
        "crontab": normalize_reboot_crontab(reboot.get("crontab", "0 0 * * *")),
    }


def normalize_mountpoints(mountpoints: Any) -> dict:
    config = mountpoints if isinstance(mountpoints, dict) else {}
    raw_items = config.get("items") if isinstance(config.get("items"), list) else []
    items = []

    for raw_item in raw_items:
        if not isinstance(raw_item, dict):
            continue
        items.append({
            "enabled": bool(raw_item.get("enabled", True)),
            "source": str(raw_item.get("source") or "").strip(),
            "target": str(raw_item.get("target") or "").strip(),
            "username": str(raw_item.get("username") or ""),
            "password": str(raw_item.get("password") or ""),
            "domain": str(raw_item.get("domain") or ""),
            "options": str(raw_item.get("options") or "").strip(),
        })

    return {
        "enabled": bool(config.get("enabled", False)),
        "items": items,
    }


DEFAULT_ERROR_BEHAVIOR = {
    "mode": "show_error_retry",
    "retry_seconds": 60,
    "silent_retry_seconds": 60,
    "silent_retry_forever": False,
    "silent_window_minutes": 10,
    "show_error_retry_seconds": 60,
}

ERROR_BEHAVIOR_MODES = {"safe_mode", "show_error_retry", "silent_retry"}


def _positive_number(value: Any, default: int) -> int:
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        return default
    return number if number > 0 else default


def normalize_error_behavior(error_behavior: Any) -> dict:
    config = error_behavior if isinstance(error_behavior, dict) else {}
    mode = config.get("mode")
    if mode not in ERROR_BEHAVIOR_MODES:
        mode = DEFAULT_ERROR_BEHAVIOR["mode"]
    silent_window_minutes = config.get("silent_window_minutes", config.get("silent_retry_minutes"))

    return {
        "mode": mode,
        "retry_seconds": _positive_number(config.get("retry_seconds"), DEFAULT_ERROR_BEHAVIOR["retry_seconds"]),
        "silent_retry_seconds": _positive_number(
            config.get("silent_retry_seconds"),
            DEFAULT_ERROR_BEHAVIOR["silent_retry_seconds"],
        ),
        "silent_retry_forever": bool(config.get("silent_retry_forever", DEFAULT_ERROR_BEHAVIOR["silent_retry_forever"])),
        "silent_window_minutes": _positive_number(
            silent_window_minutes,
            DEFAULT_ERROR_BEHAVIOR["silent_window_minutes"],
        ),
        "show_error_retry_seconds": _positive_number(
            config.get("show_error_retry_seconds"),
            DEFAULT_ERROR_BEHAVIOR["show_error_retry_seconds"],
        ),
    }


# frame.json `inputSettings` (frameos/src/frameos/types.nim InputSettingsConfig):
# the keyboard layout the evdev driver translates key codes with and whether
# it grabs the keyboard from the console. Layout ids and button roles come
# from docs/events-contract.json via the generated events_contract_gen.
DEFAULT_INPUT_SETTINGS = {
    "keyboardLayout": DEFAULT_KEYBOARD_LAYOUT,
    "grabKeyboard": True,
}


def normalize_input_settings(input_settings: Any) -> dict:
    config = input_settings if isinstance(input_settings, dict) else {}
    layout = config.get("keyboardLayout")
    if not isinstance(layout, str) or layout not in KEYBOARD_LAYOUTS:
        layout = DEFAULT_INPUT_SETTINGS["keyboardLayout"]
    grab = config.get("grabKeyboard", DEFAULT_INPUT_SETTINGS["grabKeyboard"])
    return {
        "keyboardLayout": layout,
        "grabKeyboard": bool(DEFAULT_INPUT_SETTINGS["grabKeyboard"] if grab is None else grab),
    }


def normalize_event_map(value: Any) -> list[dict]:
    """The frame's event map (frame.json `eventMap`, docs/events.md "Event
    map"): the rules a control plane wrote, in order, as the runtime reads them
    — `{event, match?, as?, emit?}`; what is not a rule (no event name, neither
    an `as` object nor an `emit` name) is dropped, never fatal."""
    rules: list[dict] = []
    if not isinstance(value, list):
        return rules
    for item in value:
        if not isinstance(item, dict):
            continue
        event = str(item.get("event") or "").strip()
        emit = str(item.get("emit") or "").strip()
        write = item.get("as")
        if not event or (not isinstance(write, dict) and not emit):
            continue
        rule: dict[str, Any] = {"event": event}
        match = item.get("match")
        if isinstance(match, dict) and match:
            rule["match"] = dict(match)
        if emit:
            rule["emit"] = emit
        rule["as"] = dict(write) if isinstance(write, dict) else {}
        rules.append(rule)
    return rules


def frame_json_gpio_button(button: dict) -> dict:
    """One `gpioButtons[]` entry of frame.json: pin, label and, when the frame
    assigns one, the button's `role` (docs/events-contract.json buttons.roles;
    an unknown role is dropped, the runtime then defaults by label)."""
    pin = int(button.get("pin", 0))
    result = {"pin": pin, "label": str(button.get("label", "Pin " + str(button.get("pin"))))}
    role = str(button.get("role") or "").strip()
    if role in BUTTON_ROLES:
        result["role"] = role
    return result


def normalize_timezone_update_hour(value: Any) -> int:
    try:
        hour = int(value if value is not None else DEFAULT_TIMEZONE_UPDATE_HOUR)
    except (TypeError, ValueError):
        return DEFAULT_TIMEZONE_UPDATE_HOUR
    return hour if 0 <= hour <= 23 else DEFAULT_TIMEZONE_UPDATE_HOUR


def normalize_timezone_update_url(value: Any) -> str:
    url = str(value or DEFAULT_TIMEZONE_UPDATE_URL).strip()
    return url or DEFAULT_TIMEZONE_UPDATE_URL


def resolve_timezone_updater(timezone_updater: Any) -> dict:
    config = timezone_updater if isinstance(timezone_updater, dict) else {}

    return {
        "enabled": bool(config.get("enabled", True)),
        "hour": normalize_timezone_update_hour(config.get("hour")),
        "url": normalize_timezone_update_url(config.get("url")),
    }


def compact_timezone_updater(timezone_updater: Any, include_enabled_default: bool = False) -> dict | None:
    if not isinstance(timezone_updater, dict):
        return {"enabled": True} if include_enabled_default else None

    resolved = resolve_timezone_updater(timezone_updater)
    compact: dict[str, Any] = {}

    if include_enabled_default or resolved["enabled"] is not True:
        compact["enabled"] = resolved["enabled"]
    if "hour" in timezone_updater and resolved["hour"] != DEFAULT_TIMEZONE_UPDATE_HOUR:
        compact["hour"] = resolved["hour"]
    if "url" in timezone_updater and resolved["url"] != DEFAULT_TIMEZONE_UPDATE_URL:
        compact["url"] = resolved["url"]

    return compact or None


# NB! Update frontend/src/types.tsx if you change this
class Frame(Base):
    __tablename__ = 'frame'
    id = mapped_column(Integer, primary_key=True)
    project_id = mapped_column(Integer, ForeignKey("project.id"), nullable=False, index=True)
    name = mapped_column(String(256), nullable=False)
    mode = mapped_column(String(32), nullable=True) # rpios, buildroot, embedded
    # sending commands to frame
    frame_host = mapped_column(String(256), nullable=False)
    frame_port = mapped_column(Integer, default=8787)
    frame_access_key = mapped_column(String(256), nullable=True)
    frame_access = mapped_column(String(50), nullable=True)
    frame_admin_auth = mapped_column(JSON, nullable=True)
    https_proxy = mapped_column(JSON, nullable=True)
    ssh_user = mapped_column(String(50), nullable=True)
    ssh_pass = mapped_column(Text, nullable=True)
    ssh_port = mapped_column(Integer, default=22)
    ssh_keys = mapped_column(JSON, nullable=True)
    # The server host key recorded on the first SSH connect (OpenSSH
    # "<type> <base64>" line); every later connect pins it (utils/ssh_host_keys).
    ssh_host_key = mapped_column(Text, nullable=True)
    # receiving logs, connection from frame to us
    server_host = mapped_column(String(256), nullable=True)
    server_port = mapped_column(Integer, default=8989)
    # "http" | "https": stated, never guessed from the port (the log shipper,
    # FrameOS Remote and ESP32 provisioning all read this). NULL only on rows
    # the migration has not seen; server_scheme_for_frame() covers that.
    server_scheme = mapped_column(String(8), nullable=True)
    server_api_key = mapped_column(String(64), nullable=True, unique=True)
    server_send_logs = mapped_column(Boolean, default=True)
    # frame metadata
    status = mapped_column(String(15), nullable=False)
    archived = mapped_column(Boolean, nullable=False, default=False)
    version = mapped_column(String(128), nullable=True)
    width = mapped_column(Integer, nullable=True)
    height = mapped_column(Integer, nullable=True)
    device = mapped_column(String(256), nullable=True)
    device_config = mapped_column(JSON, nullable=True)
    color = mapped_column(String(256), nullable=True)
    timezone = mapped_column(String(128), nullable=True)
    timezone_updater = mapped_column(JSON, nullable=True)
    metrics_interval = mapped_column(Double, default=60)
    max_http_response_bytes = mapped_column(Integer, default=DEFAULT_MAX_HTTP_RESPONSE_BYTES)
    scaling_mode = mapped_column(String(64), nullable=True)  # contain (default), cover, stretch, center
    # frame.json `renderScale`: what a UI from a .tsx/.jsx app is laid out for,
    # a panel this many times smaller, drawn sharp at full size. 0 = automatic
    # from the panel's size (app/utils/render_scale.py).
    render_scale = mapped_column(Double, nullable=False, default=0)
    # frame.json `frameSettingsOnScreen`: the settings panel on the frame's
    # own screen offers the frame page behind its gear (Wi-Fi, rotation,
    # scale, Restart, Reboot; docs/scene-settings.md "The frame page"). Off
    # leaves the scene's form; an unlock on the device wins over it.
    frame_settings_on_screen = mapped_column(Boolean, nullable=False, default=True)
    rotate = mapped_column(Integer, nullable=True)
    flip = mapped_column(String(32), nullable=True)
    log_to_file = mapped_column(Text, nullable=True)
    assets_path = mapped_column(Text, nullable=True)
    save_assets = mapped_column(JSON, nullable=True)
    debug = mapped_column(Boolean, nullable=True)
    upload_fonts = mapped_column(String(10), nullable=True)
    last_log_at = mapped_column(DateTime, nullable=True)
    # The device's own sleep forecast, from its `sleep` log line (an ESP32
    # deep-sleeping between renders; models/log.py): when it is back to
    # check for commands, when the panel next refreshes, and why it sleeps.
    # Cleared when it reports in (a wake or bootup line, a commands pull).
    # Same three fields as the cloud's frame row, so the workspace can say
    # "asleep, wakes in 5 min" and size a queued command's TTL to the wake.
    next_wake_at = mapped_column(DateTime, nullable=True)
    next_render_at = mapped_column(DateTime, nullable=True)
    sleep_reason = mapped_column(String(32), nullable=True)
    # What the device last said about its firmware update, folded from its
    # `ota:<plane>` (ESP32) / `cloud:upgrade` (Pi) log lines by models/log.py
    # (app/utils/firmware_update.py has the vocabulary). Same row as the
    # cloud's frames.firmware_update, read by the shared workspace's
    # frameFirmwareUpdateProgress: the frames list, the change-status tile,
    # the deploy drawer and the "..." menu say "updating firmware 42%" from
    # it. Cleared by the bootup line that follows a verified install or
    # reports a version the row did not know; a failure stays until then.
    firmware_update = mapped_column(JSON, nullable=True)
    # How far the current (or last) deploy, update, restart or reboot has
    # come, from the click to the first render on the new code — one record
    # in the vocabulary of docs/deploy-progress-contract.json
    # (app/utils/deploy_progress.py folds it; the cloud keeps the same row).
    # The workspace draws its progress bar from this; stale records are the
    # reader's problem, not the writer's (the stage's staleAfterSeconds).
    deploy_progress = mapped_column(JSON, nullable=True)
    reboot = mapped_column(JSON, nullable=True)
    control_code = mapped_column(JSON, nullable=True)
    scenes = mapped_column(JSON, nullable=True, default=list)
    last_successful_deploy = mapped_column(JSON, nullable=True) # contains frame.to_dict() of last successful deploy
    last_successful_deploy_at = mapped_column(DateTime, nullable=True)
    last_cloud_backup_deploy_at = mapped_column(DateTime, nullable=True)
    schedule = mapped_column(JSON, nullable=True)
    gpio_buttons = mapped_column(JSON, nullable=True)
    # The frame's event map (frame.json `eventMap`, docs/events.md "Event
    # map"): what its buttons do whatever scene shows. None = never set (an
    # embedded preset may seed it), [] = the owner cleared it.
    event_map = mapped_column(JSON, nullable=True)
    network = mapped_column(JSON, nullable=True)
    agent = mapped_column(JSON, nullable=True)
    mountpoints = mapped_column(JSON, nullable=True)
    error_behavior = mapped_column(JSON, nullable=True)
    input_settings = mapped_column(JSON, nullable=True)
    palette = mapped_column(JSON, nullable=True)
    # frame.json's `colors`: the automatic fit of drawn images into the
    # panel's range and the frame-wide colour correction
    # (docs/asset-color-profiles.md). NULL = the runtime's defaults.
    colors = mapped_column(JSON, nullable=True)
    # Service-settings groups (openAI, homeAssistant, …) that scenes from the
    # public scene store may read on this frame. A scene the owner authored is
    # granted what its apps declare, as it always was; a store scene is
    # anyone's code, so its declaration is a request the owner grants here
    # (Frame settings → Service settings). NULL/empty = nothing granted. Same
    # field name and meaning as the cloud's per-frame grant.
    service_setting_groups = mapped_column(JSON, nullable=True)
    buildroot = mapped_column(JSON, nullable=True)
    embedded = mapped_column(JSON, nullable=True)
    # What the frame says of its sound (docs/audio.md "Outputs"): the outputs
    # it has and where each kind of sound goes now, {outputs, route, at}, from
    # its `sound:outputs` log line (app/utils/frame_settings_adopt.py). A
    # report, never a setting: no deploy sends it back.
    sound = mapped_column(JSON, nullable=True)
    rpios = mapped_column(JSON, nullable=True)
    terminal_history = mapped_column(JSON, nullable=True, default=list)

    # not used
    apps = mapped_column(JSON, nullable=True)
    image_url = mapped_column(String(256), nullable=True)

    def to_dict(self):
        result = {
            'id': self.id,
            'project_id': self.project_id,
            'name': self.name,
            'mode': self.mode,
            'frame_host': self.frame_host,
            'frame_port': self.frame_port,
            'frame_access_key': self.frame_access_key,
            'frame_access': self.frame_access,
            'frame_admin_auth': normalize_frame_admin_auth(self.frame_admin_auth),
            'https_proxy': _serialize_https_proxy(self.https_proxy),
            'ssh_user': self.ssh_user,
            'ssh_pass': self.ssh_pass,
            'ssh_port': self.ssh_port,
            'ssh_keys': self.ssh_keys,
            'ssh_host_key': self.ssh_host_key,
            'ssh_host_key_fingerprint': host_key_fingerprint(self.ssh_host_key),
            'server_host': self.server_host,
            'server_port': self.server_port,
            'server_scheme': server_scheme_for_frame(self),
            'server_api_key': self.server_api_key,
            'server_send_logs': self.server_send_logs,
            'status': self.status,
            'archived': self.archived,
            'version': self.version,
            'width': self.width,
            'height': self.height,
            'device': self.device,
            'device_config': self.device_config,
            'color': self.color,
            'timezone': self.timezone,
            'timezone_updater': compact_timezone_updater(self.timezone_updater, include_enabled_default=True),
            'metrics_interval': self.metrics_interval,
            'max_http_response_bytes': self.max_http_response_bytes or DEFAULT_MAX_HTTP_RESPONSE_BYTES,
            'scaling_mode': self.scaling_mode,
            'render_scale': normalize_render_scale(self.render_scale),
            'frame_settings_on_screen': self.frame_settings_on_screen is not False,
            'rotate': self.rotate,
            'flip': self.flip,
            'debug': self.debug,
            'scenes': self.scenes,
            # Scenes that still carry Nim render only what the interpreter
            # can (compiled scenes were removed in 2026.12.0); the workspace
            # shows the count so the owner knows which frames have scenes to
            # convert (docs/nim-to-js-conversion.md).
            'nim_scene_count': nim_scene_count(self.scenes),
            'last_log_at': self.last_log_at.replace(tzinfo=timezone.utc).isoformat() if self.last_log_at else None,
            'next_wake_at': self.next_wake_at.replace(tzinfo=timezone.utc).isoformat() if self.next_wake_at else None,
            'next_render_at': self.next_render_at.replace(tzinfo=timezone.utc).isoformat() if self.next_render_at else None,
            'sleep_reason': self.sleep_reason,
            'firmware_update': self.firmware_update,
            'deploy_progress': self.deploy_progress,
            'log_to_file': self.log_to_file,
            'assets_path': self.assets_path,
            'save_assets': self.save_assets,
            'upload_fonts': self.upload_fonts,
            'reboot': normalize_reboot_config(self.reboot),
            'control_code': self.control_code,
            'schedule': self.schedule,
            'gpio_buttons': device_gpio_button_defaults(self.device) or self.gpio_buttons,
            'event_map': self.event_map,
            'network': self.network,
            'agent': self.agent,
            'mountpoints': normalize_mountpoints(self.mountpoints),
            'error_behavior': normalize_error_behavior(self.error_behavior),
            'input_settings': normalize_input_settings(self.input_settings),
            'palette': self.palette,
            'colors': self.colors,
            'service_setting_groups': self.service_setting_groups,
            'buildroot': self.buildroot,
            'embedded': self.embedded,
            'sound': self.sound,
            'rpios': self.rpios,
            'terminal_history': self.terminal_history,
            # Stored without secrets (app/utils/frame_secrets): fingerprints
            # in place of the secret leaves. The browser compares them with
            # the row's own fingerprints below, so the nested snapshot in an
            # update_frame broadcast never carries a secret.
            'last_successful_deploy': served_deploy_baseline(self.last_successful_deploy),
            'last_successful_deploy_at': self.last_successful_deploy_at.replace(tzinfo=timezone.utc).isoformat() if self.last_successful_deploy_at else None,
        }
        result['secret_fingerprints'] = frame_secret_fingerprints(result)
        # Fingerprints of the service keys frame.json would ship right now.
        # Every deploy path snapshots this dict as its baseline, so the
        # workspace can diff "keys shipped at the last deploy" against "keys
        # that would ship now" without ever seeing a value. Best-effort: a
        # detached row (no session) simply carries none.
        try:
            session = object_session(self)
            if session is not None:
                result['settings_fingerprints'] = shipped_settings_fingerprints(
                    shipped_settings_fingerprint_source(
                        self, get_settings_dict(session, project_id=self.project_id), cached_app_configs()
                    )
                )
        except Exception:  # noqa: BLE001 — the baseline must never break serialisation
            pass
        return result

def server_scheme_from_port(port: Optional[int]) -> str:
    """The seed for a row or frame.json that predates `server_scheme`
    (2026.9.13): a port ending in 443 meant TLS (the frame's rule,
    docs/server-address-fixtures.json). Never consulted once a scheme is
    stated."""
    return scheme_from_port(port)


def normalize_server_scheme(value: Any, port: Optional[int] = None) -> str:
    return normalize_scheme(value, port)


def server_scheme_for_frame(frame: "Frame") -> str:
    return normalize_server_scheme(getattr(frame, "server_scheme", None), frame.server_port)


def server_base_url(frame: "Frame") -> Optional[str]:
    """`scheme://host[:port]` as the frame dials this backend (the ESP32's
    `set backend`, the bootstrap script, a share link's origin), the port
    left off when it is the scheme's own. None when the row names no host."""
    host = str(frame.server_host or "").strip()
    if not host:
        return None
    return join_address(server_scheme_for_frame(frame), host, int(frame.server_port or 0))


def served_deploy_baseline(snapshot: Any) -> Any:
    """``last_successful_deploy`` as the browser diffs it against the row: the
    secret-free form, with a field the recording backend did not know yet
    filled in the way that backend's frame.json implied it. `server_scheme`
    (2026.9.13) is the one so far: a baseline from before it has no key, the
    row serves the port-derived guess, and the drawer read that as "Server
    scheme" pending on every frame until its next deploy."""
    served = served_deploy_snapshot(snapshot)
    if not isinstance(served, dict) or "server_scheme" in served:
        return served
    return {**served, "server_scheme": server_scheme_from_port(served.get("server_port"))}


def split_server_address(server_host: str) -> tuple[str, int, Optional[str]]:
    """'https://host:8443' / 'host:8989' / 'host' → (host, port, scheme or None),
    app.utils.server_address.split_address with the port filled in: the
    scheme's own when one was said without a port, 8989 otherwise. A scheme
    prefix decides the scheme; a bare address leaves it to the caller."""
    address = split_address(server_host)
    port = address.port if address.port is not None else default_port_for(address.scheme)
    return address.host, port, (address.scheme or None)


async def new_frame(
    db: Session,
    redis: Redis,
    name: str,
    frame_host: str,
    server_host: str,
    device: Optional[str] = None,
    project_id: Optional[int] = None,
    server_port: Optional[int] = None,
    server_scheme: Optional[str] = None,
) -> Frame:
    """`server_host` is the typed address: what it says (`https://host:8443`)
    wins, then the explicit `server_port` / `server_scheme`, then 8989 and
    the port seed."""
    if '@' in frame_host:
        # rsplit: passwords may contain '@'
        user_pass, frame_host = frame_host.rsplit('@', 1)
    else:
        user_pass, frame_host = 'pi', frame_host

    if ':' in frame_host:
        frame_host, ssh_port_initial = frame_host.split(':')
        ssh_port = int(ssh_port_initial or '22')
        if ssh_port > 65535 or ssh_port < 0:
            raise ValueError("Invalid frame port")
    else:
        ssh_port = 22

    if ':' in user_pass:
        # split once: passwords may contain ':'
        user, password = user_pass.split(':', 1)
    else:
        user, password = user_pass, None

    typed = split_address(server_host)
    server_host = typed.host
    if typed.port is not None:
        server_port = typed.port
    elif not server_port:
        server_port = default_port_for(typed.scheme)
    if typed.said_scheme:
        server_scheme = typed.scheme

    tls_material = generate_frame_tls_material(frame_host)
    dimensions = device_dimensions(device)
    if project_id is None:
        from app.tenancy import ensure_default_project

        project_id = ensure_default_project(db).id

    frame = Frame(
        project_id=project_id,
        name=name,
        mode="rpios",
        ssh_user=user,
        ssh_pass=password,
        ssh_port=ssh_port,
        frame_host=frame_host,
        frame_access_key=secure_token(20),
        frame_access="private",
        https_proxy={
            "enable": True,
            "port": 8443,
            "expose_only_port": True,
            "certs": {
                "server": tls_material["server"],
                "server_key": tls_material["server_key"],
                "client_ca": tls_material["client_ca"],
            },
            "server_cert_not_valid_after": _to_isoformat(parse_certificate_not_valid_after(tls_material["server"])),
            "client_ca_cert_not_valid_after": _to_isoformat(parse_certificate_not_valid_after(tls_material["client_ca"])),
        },
        server_host=server_host,
        server_port=int(server_port),
        server_scheme=normalize_server_scheme(server_scheme, server_port),
        server_api_key=secure_token(32),
        server_send_logs=True,
        width=dimensions[0] if dimensions else None,
        height=dimensions[1] if dimensions else None,
        max_http_response_bytes=DEFAULT_MAX_HTTP_RESPONSE_BYTES,
        status="uninitialized",
        scenes=[],
        apps=[],
        scaling_mode="contain",
        render_scale=0,
        frame_settings_on_screen=True,
        rotate=0,
        device=device or "web_only",
        timezone=None,
        timezone_updater=None,
        log_to_file=None, # spare the SD card from load
        assets_path='/srv/assets',
        save_assets=True,
        upload_fonts='', # all
        network={
            "networkCheck": True,
            "networkCheckTimeoutSeconds": 30,
            "networkCheckUrl": "https://networkcheck.frameos.net/",
            "wifiHotspot": "disabled",
            "wifiHotspotSsid": "",
            "wifiHotspotPassword": "",
            "wifiHotspotTimeoutSeconds": 300,
        },
        agent={
            "agentEnabled": False,
            "agentRunCommands": False,
            "agentSharedSecret": secure_token(32)
        },
        mountpoints={"enabled": False, "items": []},
        error_behavior=DEFAULT_ERROR_BEHAVIOR.copy(),
        input_settings=DEFAULT_INPUT_SETTINGS.copy(),
        control_code={"enabled": "false", "position": "top-right"},
        schedule={"events": []},
        reboot={"enabled": "true", "crontab": "0 4 * * *"}
    )
    apply_device_config_defaults(frame)
    apply_device_gpio_button_defaults(frame)
    db.add(frame)
    db.commit()
    # Every browser tab of the project hears this; secrets stay behind the
    # per-frame GET (app/utils/frame_secrets — the same rule update_frame keeps).
    await publish_message(redis, "new_frame", websocket_frame_payload(frame.to_dict()))

    from app.models import new_log
    await new_log(db, redis, int(frame.id), "welcome", f"The frame \"{frame.name}\" has been created!")

    return frame




def refresh_tls_certificate_validity_dates(frame: Frame):
    https_proxy = normalize_https_proxy(frame.https_proxy)
    certs = https_proxy.get('certs', {})
    https_proxy['server_cert_not_valid_after'] = _to_isoformat(parse_certificate_not_valid_after(certs.get('server', '')))
    https_proxy['client_ca_cert_not_valid_after'] = _to_isoformat(parse_certificate_not_valid_after(certs.get('client_ca', '')))
    frame.https_proxy = https_proxy


async def update_frame(db: Session, redis: Redis, frame: Frame):
    from app.utils.frame_commands import pending_command_types, scene_preview_info

    db.add(frame)
    db.commit()
    db.refresh(frame)
    # The broadcast reaches every browser tab of the project; secrets stay
    # behind the per-frame GET (see app/utils/frame_secrets for the shape).
    payload = websocket_frame_payload(frame.to_dict())
    # Not a column: what the frame's command queue still holds, as the list
    # and detail routes report it, so a tab learns that the queued firmware
    # update was taken (or that one is waiting) without a reload. Same for
    # the preview the frame shows for now (the voice chat's picture).
    payload["pending_command_types"] = pending_command_types(db, frame)
    payload["scene_preview"] = scene_preview_info(db, frame)
    await publish_message(redis, "update_frame", payload)


async def set_deploy_progress(db: Session, redis: Redis, frame: Frame, record: Any) -> bool:
    """Persist a changed deploy_progress record and broadcast the frame.
    None (no change) is a no-op, so callers chain the fold helpers directly:
    `await set_deploy_progress(db, redis, frame, advance(frame.deploy_progress, "building", now=...))`."""
    if record is None or record == frame.deploy_progress:
        return False
    frame.deploy_progress = record
    await update_frame(db, redis, frame)
    return True


ANDROID_FRAME_DEVICE = "android.frame"


def is_android_frame(frame: Any) -> bool:
    """The Android frame (docs/android-frame.md): the runtime inside an app.
    Its frame.json carries no `mode`, so its row says rpios; the display
    device is what tells it apart (the SPA's `isAndroidFrame`)."""
    return getattr(frame, "device", None) == ANDROID_FRAME_DEVICE


def frame_has_shell_access(frame: Any) -> bool:
    """Whether this backend has any way onto the frame besides its admin HTTP
    API. A generic Buildroot card adopted over that API ships no FrameOS
    Remote and accepts root SSH only with keys or a password installed from
    the boot partition — so for it the admin login is THE way in, and the
    SSH/Remote-based deploy cannot even connect (2026-09-07). An Android
    frame never has a shell, whatever keys or Remote flags its row holds: an
    app runs no sshd and no Remote. Any other rpios frame is SSH-managed by
    definition."""
    if is_android_frame(frame):
        return False
    if (getattr(frame, "mode", None) or "rpios") != "buildroot":
        return True
    agent = getattr(frame, "agent", None) or {}
    if agent.get("agentEnabled") and agent.get("agentRunCommands"):
        return True
    if (getattr(frame, "ssh_pass", None) or "").strip():
        return True
    if getattr(frame, "ssh_keys", None):
        return True
    # A card this backend wrote carries its default key even when the row
    # lists none; an adopted card carries nothing of ours.
    return not bool((getattr(frame, "buildroot", None) or {}).get("adopted"))


def remember_device_reported_frameos_version(frame: Frame, version: str) -> bool:
    """Set the deploy baseline's `frameos_version` to what the device says it
    runs, leaving the rest of the baseline (scenes, settings, fingerprints)
    exactly as deployed. For an adopted shell-less card, which upgrades
    itself, this is the only way the row ever learns a new version; a frame
    the backend can deploy to upgrades behind its back too (the device's own
    admin UI, the cloud). Without it the deploy drawer kept showing
    "2026.9.11 -> 2026.9.12" after the frame had upgraded. Returns whether
    anything changed."""
    snapshot = frame.last_successful_deploy if isinstance(frame.last_successful_deploy, dict) else None
    if not snapshot or not version:
        return False
    if snapshot.get("frameos_version") == version:
        return False
    frame.last_successful_deploy = {**snapshot, "frameos_version": version}
    return True


def record_successful_deploy(frame: Frame, frame_dict: dict, deployed_at: Optional[datetime] = None) -> None:
    """Store ``frame_dict`` as the frame's deploy baseline, minus its secrets."""
    frame.last_successful_deploy = deploy_snapshot(frame_dict)
    frame.last_successful_deploy_at = deployed_at or datetime.now(timezone.utc)


async def delete_frame(db: Session, redis: Redis, frame_id: int, project_id: int):
    if frame := db.query(Frame).filter_by(id=frame_id, project_id=project_id).first():
        # delete corresonding log and metric entries first
        from .log import Log
        db.query(Log).filter_by(project_id=project_id, frame_id=frame_id).delete()
        from .metrics import Metrics
        db.query(Metrics).filter_by(project_id=project_id, frame_id=frame_id).delete()
        from .scene_image import SceneImage
        db.query(SceneImage).filter_by(project_id=project_id, frame_id=frame_id).delete()

        cache_key = f'frame:{frame_id}:image'
        await redis.delete(cache_key)

        db.delete(frame)
        db.commit()
        await publish_message(redis, "delete_frame", {"id": frame_id, "project_id": project_id})
        return True
    return False


def get_templates_json() -> dict:
    templates_schema_path = os.path.join("..", "frontend", "schema", "templates.json")
    if os.path.exists(templates_schema_path):
        with open(templates_schema_path, 'r') as file:
            return json.load(file)
    else:
        return {}



_APP_CONFIGS_CACHE: dict[str, Any] = {"at": 0.0, "configs": None}
_APP_CONFIGS_CACHE_SECONDS = 5.0


def cached_app_configs() -> dict[str, dict]:
    """get_app_configs() reads every app's config.json from disk; to_dict runs
    per frame on every list and broadcast, so it reuses one read for a few
    seconds. get_frame_json (the deploy) still reads fresh."""
    now = time.monotonic()
    if _APP_CONFIGS_CACHE["configs"] is None or now - _APP_CONFIGS_CACHE["at"] > _APP_CONFIGS_CACHE_SECONDS:
        _APP_CONFIGS_CACHE["configs"] = get_app_configs()
        _APP_CONFIGS_CACHE["at"] = now
    return _APP_CONFIGS_CACHE["configs"]


def scene_is_from_store(scene: Any) -> bool:
    """A scene read from the public store (origin.storeSceneId, stamped by the
    cloud on every scenes.json and zip it serves): it gets only the service
    keys the owner granted on the frame (``service_setting_groups``)."""
    origin = scene.get('origin') if isinstance(scene, dict) else None
    return isinstance(origin, dict) and bool(origin.get('storeSceneId'))


def scene_declared_setting_groups(scene: Any, app_configs: dict) -> set[str]:
    """The service settings groups a scene's apps declare (`settings` in each
    app's config.json; a built-in or retired keyword's from its config). The
    walk the deploy ships keys by, and the MCP install grants by."""
    declared: set[str] = set()
    if not isinstance(scene, dict):
        return declared
    scene_apps = scene.get('apps', {}) if isinstance(scene.get('apps', {}), dict) else {}
    from app.utils.scene_app import scene_nodes

    for node in scene_nodes(scene):
        if not isinstance(node, dict) or node.get('type', None) != 'app':
            continue
        data = node.get('data', {}) or {}
        sources = data.get('sources', None)
        keyword = data.get('keyword', None)
        scene_app = scene_apps.get(keyword)
        if not sources and isinstance(scene_app, dict):
            sources = scene_app.get('sources', None)
        if sources and len(sources) > 0:
            try:
                config = json.loads(sources.get('config.json', '{}'))
                for key in config.get('settings', []):
                    declared.add(key)
            except:  # noqa: E722
                pass
        elif keyword:
            # A retired Nim keyword (utils/retired_apps.py) still
            # declares what its JS replacement does.
            app_config = app_configs.get(keyword, None) or retired_app_config(keyword)
            if app_config:
                for key in app_config.get('settings', []):
                    declared.add(key)
    return declared


def scene_app_service_definitions(scene: Any) -> dict[str, dict[str, Any]]:
    """The services a scene's own apps define for themselves (config.json
    `services`, docs/service-keys.md "A service the registry does not know"):
    the labels a frame's Keys page and the settings form draw."""
    definitions: dict[str, dict[str, Any]] = {}
    if not isinstance(scene, dict):
        return definitions
    sources_list = []
    for app in (scene.get('apps') or {}).values() if isinstance(scene.get('apps'), dict) else []:
        if isinstance(app, dict) and isinstance(app.get('sources'), dict):
            sources_list.append(app['sources'])
    for node in scene.get('nodes', []) or []:
        data = node.get('data') if isinstance(node, dict) else None
        if isinstance(data, dict) and isinstance(data.get('sources'), dict):
            sources_list.append(data['sources'])
    for sources in sources_list:
        try:
            config = json.loads(sources.get('config.json', '{}'))
        except (TypeError, ValueError):
            continue
        for service_id, definition in app_service_definitions(config).items():
            definitions.setdefault(service_id, definition)
    return definitions


def grant_store_scene_setting_groups(frame: "Frame", scenes: list, app_configs: Optional[dict] = None) -> list[str]:
    """Bind the store-origin scenes among ``scenes`` to the default key of
    each service they declare (their install's `keys`, docs/service-keys.md),
    as installing them from the store does; returns the services newly bound.
    For the scenes an adoption takes over with the frame: the owner adopted
    it, at the frame, with the code it showed, and a scene of the owner's own
    gets what it declares without a binding. A service the install already
    binds (or refuses) is left as it is. Writes the bindings onto the matching
    entries of ``frame.scenes``."""
    app_configs = app_configs if app_configs is not None else cached_app_configs()
    store_ids = {scene.get("id") for scene in scenes or [] if scene_is_from_store(scene)}
    if not store_ids:
        return []
    bound: set[str] = set()
    updated = []
    changed = False
    for entry in frame.scenes or []:
        if not isinstance(entry, dict) or entry.get("id") not in store_ids:
            updated.append(entry)
            continue
        raw_keys = entry.get("keys")
        keys = dict(raw_keys) if isinstance(raw_keys, dict) else {}
        adding = [
            service for service in sorted(scene_declared_setting_groups(entry, app_configs))
            if is_service_id(service) and service not in keys
        ]
        if adding:
            entry = {**entry, "keys": {**keys, **{service: DEFAULT_KEY_REF for service in adding}}}
            bound.update(adding)
            changed = True
        updated.append(entry)
    if changed:
        frame.scenes = updated
    return sorted(bound)


def frame_service_key_scenes(frame: "Frame", app_configs: dict, extra_scenes: Optional[list] = None) -> list[dict]:
    """The scenes `build_service_keys_wire` binds keys for: every scene on the
    frame with its install's `keys` and the older grant (a scene the owner
    made: all it declares; a store scene: the frame's
    `service_setting_groups`), plus ``extra_scenes`` the frame shows without
    holding them (the standing preview), bound by the older rule with no
    `keys` (a store scene gets nothing there)."""
    # getattr: the generic release-image build hands this a Frame stand-in
    # that carries only the columns a generic image needs.
    granted_to_store_scenes = {
        str(group)
        for group in (getattr(frame, "service_setting_groups", None) or [])
        if isinstance(group, str) and group
    }
    result: list[dict] = []
    seen: set = set()
    for scene in list(getattr(frame, "scenes", None) or []):
        if not isinstance(scene, dict) or scene.get("id") in seen:
            continue
        seen.add(scene.get("id"))
        declared = sorted(scene_declared_setting_groups(scene, app_configs))
        legacy = [g for g in declared if g in granted_to_store_scenes] if scene_is_from_store(scene) else declared
        result.append({
            "id": str(scene.get("id")),
            "declared": declared,
            "keys": scene.get("keys"),
            "legacyGranted": legacy,
            "appDefinitions": scene_app_service_definitions(scene),
        })
    for scene in extra_scenes or []:
        if not isinstance(scene, dict) or scene.get("id") in seen:
            continue
        seen.add(scene.get("id"))
        declared = sorted(scene_declared_setting_groups(scene, app_configs))
        result.append({
            "id": str(scene.get("id")),
            "declared": declared,
            "legacyGranted": [] if scene_is_from_store(scene) else declared,
            "appDefinitions": scene_app_service_definitions(scene),
        })
    return result


def shipped_service_keys(
    frame: "Frame", all_settings: dict, app_configs: Optional[dict] = None, extra_scenes: Optional[list] = None
) -> dict:
    """What a frame is sent about keys (docs/service-keys.md "On the wire"):
    ``{"serviceKeys": …, "settings": …}``, `settings` being the older groups
    for runtimes that do not read `serviceKeys`. Every frame-facing path
    (frame.json, the embedded settings pull, a render on this backend, the
    admin-API push) takes it from here."""
    app_configs = app_configs if app_configs is not None else get_app_configs()
    return build_service_keys_wire(frame_service_key_scenes(frame, app_configs, extra_scenes), all_settings)


def shipped_frame_settings(
    frame: "Frame", all_settings: dict, app_configs: Optional[dict] = None, extra_scenes: Optional[list] = None
) -> dict:
    """The older `settings` groups a frame is sent: one set of values per
    service its scenes are bound to (`shipped_service_keys`)."""
    return shipped_service_keys(frame, all_settings, app_configs, extra_scenes)["settings"]


def service_keys_for_frame_json(shipped: dict) -> Optional[dict]:
    """`serviceKeys` as frame.json and the other payloads carry it: absent
    when no scene declares a service (the runtime then reads `settings` as
    before, and a frame that uses no keys is not a pending change)."""
    wire = shipped.get("serviceKeys") if isinstance(shipped, dict) else None
    return wire if isinstance(wire, dict) and wire.get("scenes") else None


def shipped_settings_fingerprint_source(
    frame: "Frame", all_settings: dict, app_configs: Optional[dict] = None, extra_scenes: Optional[list] = None
) -> dict:
    """What the deploy baseline fingerprints (`settings_fingerprints`): the
    older groups plus `serviceKeys` as one entry, so a key added, rotated or
    bound to another scene after a deploy is a pending change."""
    shipped = shipped_service_keys(frame, all_settings, app_configs, extra_scenes)
    source: dict = dict(shipped["settings"])
    wire = service_keys_for_frame_json(shipped)
    if wire is not None:
        source["serviceKeys"] = wire
    return source


def ensure_agent_shared_secret(agent: Any, previous: Any = None) -> dict:
    """``agent`` with a usable ``agentSharedSecret``: the one it carries, else
    the ``previous`` stored one, else a fresh one. The update route writes
    ``agent`` whole, so a caller that posts it without the secret (an API
    client, or anything built from a redacted list or broadcast copy) used
    to drop the stored one, and frame.json then carried a value the Remote
    could never handshake with."""
    result = dict(agent) if isinstance(agent, dict) else {}
    if str(result.get("agentSharedSecret") or "").strip():
        return result
    stored = previous.get("agentSharedSecret") if isinstance(previous, dict) else None
    result["agentSharedSecret"] = str(stored or "").strip() or secure_token(32)
    return result


def schedule_device_payload(schedule: Any) -> dict[str, Any] | None:
    """What a device that does not know the panel's switches runs of a stored
    schedule: nothing when the schedule is off, and only the entries that are
    on, without the `disabled` key. An ESP32's `fos_schedule.c` reads no
    switch, so its settings payload goes through this; the cloud's
    `scheduleDevicePayload` is the same rule, zero events for a schedule
    that is off included. None (no schedule stored) stays None."""
    if not isinstance(schedule, dict):
        return None
    if schedule.get("disabled"):
        return {"events": []}
    events = schedule.get("events")
    return {
        "events": [
            {key: item for key, item in event.items() if key != "disabled"}
            for event in (events if isinstance(events, list) else [])
            if isinstance(event, dict) and not event.get("disabled")
        ]
    }


def get_frame_json(db: Session, frame: Frame) -> dict:
    https_proxy = normalize_https_proxy(frame.https_proxy)
    network = frame.network or {}
    agent = frame.agent or {}
    mountpoints = normalize_mountpoints(frame.mountpoints)
    error_behavior = normalize_error_behavior(frame.error_behavior)
    # getattr: the release-image builder hands in its own frame stub
    # (tools/buildroot-images/buildroot_images.py ReleaseImageFrame), which
    # lists the fields by hand.
    input_settings = normalize_input_settings(getattr(frame, "input_settings", None))
    frameos_version = get_versions().get("frameos")
    all_settings = get_settings_dict(db, project_id=frame.project_id)
    defaults = all_settings.get("defaults") or {}
    default_timezone = defaults.get("timezone")
    explicit_timezone = stored_timezone(frame.timezone)
    timezone_updater = resolve_timezone_updater(frame.timezone_updater)
    fallback_dimensions = device_dimensions(frame.device)
    device_config = device_config_with_defaults(frame.device, frame.device_config)
    gpio_buttons = device_gpio_button_defaults(frame.device) or frame.gpio_buttons or []
    frame_json: dict = {
        **({"frameosVersion": frameos_version} if isinstance(frameos_version, str) and frameos_version else {}),
        "name": frame.name,
        "mode": frame.mode or 'rpios',
        "frameHost": frame.frame_host or "localhost",
        "framePort": frame.frame_port or 8787,
        "frameAccessKey": frame.frame_access_key,
        "frameAccess": frame.frame_access,
        "httpsProxy": {
            "enable": bool(https_proxy.get("enable", False)),
            "port": https_proxy.get("port", 8443),
            "exposeOnlyPort": bool(https_proxy.get("expose_only_port", True)),
            "serverCert": https_proxy.get("certs", {}).get("server", ""),
            "serverKey": https_proxy.get("certs", {}).get("server_key", ""),
        },
        # An explicitly empty server_host means "no backend controls this
        # frame" (generic release SD images): it must survive as "" so the
        # frame stays free to enroll with FrameOS Cloud. Only None falls back.
        "serverHost": frame.server_host if frame.server_host is not None else "localhost",
        "serverPort": frame.server_port or 8989,
        "serverScheme": server_scheme_for_frame(frame),
        "serverApiKey": frame.server_api_key,
        "serverSendLogs": bool(frame.server_send_logs if frame.server_send_logs is not None else True),
        "width": frame.width or (fallback_dimensions[0] if fallback_dimensions else 0),
        "height": frame.height or (fallback_dimensions[1] if fallback_dimensions else 0),
        "device": frame.device or "web_only",
        "deviceConfig": serialize_device_config(device_config),
        # 0 is the documented "disabled" value (frameos/src/frameos/metrics.nim);
        # only an unset column falls back to the 60s default.
        "metricsInterval": 60.0 if frame.metrics_interval is None else frame.metrics_interval,
        "maxHttpResponseBytes": frame.max_http_response_bytes or DEFAULT_MAX_HTTP_RESPONSE_BYTES,
        "debug": frame.debug or False,
        "scalingMode": frame.scaling_mode or "contain",
        # 0 = automatic from the panel's size; a scene's own setting wins.
        "renderScale": normalize_render_scale(frame.render_scale),
        "frameSettingsOnScreen": frame.frame_settings_on_screen is not False,
        "rotate": frame.rotate or 0,
        "flip": frame.flip,
        "logToFile": frame.log_to_file,
        "assetsPath": frame.assets_path,
        "saveAssets": frame.save_assets,
        "schedule": frame.schedule,
        "gpioButtons": [
            frame_json_gpio_button(button)
            for button in gpio_buttons
            if int(button.get("pin", 0)) > 0
        ],
        "palette": frame.palette or {},
        "colors": frame.colors or {},
        # "nix": frame.nix or {}, # We don't need this in the json. It's only used for building the system.
        "controlCode": {
            "enabled": frame.control_code.get('enabled', 'false') == 'true',
            "position": frame.control_code.get('position', 'top-right'),
            "size": float(frame.control_code.get('size', '2')),
            "padding": int(frame.control_code.get('padding', '1')),
            "offsetX": int(frame.control_code.get('offsetX', '0')),
            "offsetY": int(frame.control_code.get('offsetY', '0')),
            "qrCodeColor": frame.control_code.get('qrCodeColor', '#000000'),
            "backgroundColor": frame.control_code.get('backgroundColor', '#ffffff'),
        } if frame.control_code else {"enabled": False},
        "network": {
            "networkCheck": network.get('networkCheck', True),
            "networkCheckTimeoutSeconds": int(network.get('networkCheckTimeoutSeconds', 30)),
            "networkCheckUrl": network.get('networkCheckUrl', "https://networkcheck.frameos.net/"),
            # A touch screen draws first and checks behind its scene unless
            # this says to wait (frameos/src/frameos/boot_network.nim).
            "networkCheckOnTouch": bool(network.get('networkCheckOnTouch', False)),
            "wifiHotspot": network.get('wifiHotspot', "disabled"),
            # Blank: the frame makes up its own (hotspot_credentials.nim).
            # A row from before blank was the default keeps the old pair.
            "wifiHotspotSsid": network.get('wifiHotspotSsid', "FrameOS-Setup"),
            "wifiHotspotPassword": network.get('wifiHotspotPassword', "frame1234"),
            "wifiHotspotTimeoutSeconds": int(network.get('wifiHotspotTimeoutSeconds', 300)),
            # Regulatory domain for the radio (ISO 3166-1 alpha-2); "" keeps
            # the kernel's world domain, where channels 12/13 cannot be joined.
            "wifiCountry": str(network.get('wifiCountry') or "").strip().upper()[:2],
        },
        "agent": {
            "agentEnabled": bool(agent.get('agentEnabled', False)),
            "agentRunCommands": bool(agent.get('agentRunCommands', False)),
            # The stored secret or nothing. Minting one here (it used to be
            # `agent.get(..., secure_token(32))`) handed a frame with no stored
            # secret a random value the backend never saw, so its Remote could
            # never pass the handshake; the places that turn Remote on persist
            # a secret first (ensure_agent_shared_secret).
            "agentSharedSecret": str(agent.get('agentSharedSecret') or ""),
        },
        "mountpoints": mountpoints,
        "errorBehavior": {
            "mode": error_behavior["mode"],
            "retrySeconds": error_behavior["retry_seconds"],
            "silentRetrySeconds": error_behavior["silent_retry_seconds"],
            "silentRetryForever": error_behavior["silent_retry_forever"],
            "silentWindowMinutes": error_behavior["silent_window_minutes"],
            "showErrorRetrySeconds": error_behavior["show_error_retry_seconds"],
        },
        "inputSettings": {
            "keyboardLayout": input_settings["keyboardLayout"],
            "grabKeyboard": input_settings["grabKeyboard"],
        },
        "timeZoneUpdates": {
            "enabled": timezone_updater["enabled"],
            "hour": timezone_updater["hour"],
            "url": timezone_updater["url"],
        },
    }
    if explicit_timezone:
        frame_json["timeZone"] = explicit_timezone
    elif (frame.mode or "rpios") == "buildroot":
        frame_json["timeZone"] = frame_timezone(frame.timezone, default_timezone)

    schedule = frame.schedule
    if schedule is not None:
        schedule = copy.deepcopy(schedule)
        if schedule.get('disabled', None):
            schedule = None
        else:
            events = []
            for event in schedule.get('events', []):
                if event.get('disabled', None):
                    continue
                events.append(event)
            schedule['events'] = events
    frame_json["schedule"] = schedule

    shipped_keys = shipped_service_keys(frame, all_settings)
    final_settings = shipped_keys["settings"]

    frame_admin_auth = normalize_frame_admin_auth(frame.frame_admin_auth)

    frame_json['frameAdminAuth'] = {
        'enabled': frame_admin_auth['enabled'],
        **({'user': frame_admin_auth['user']} if frame_admin_auth['user'] else {}),
        **({'pass': frame_admin_auth['pass']} if frame_admin_auth['pass'] else {}),
    }

    frame_sync_deploy_revision = getattr(frame, "_frame_sync_deploy_revision", None)
    if isinstance(frame_sync_deploy_revision, str) and frame_sync_deploy_revision:
        frame_json["frameApi"] = {
            "frame_sync_current_revision": frame_sync_deploy_revision,
            "frame_sync_deployed_revision": frame_sync_deploy_revision,
        }

    # The frame's event map, when it has one. A frame never given one (None)
    # leaves it out, so the runtime takes its device's own
    # (frameos/device_event_map.nim: a HyperPixel's edge swipes), as the
    # embedded settings route leaves it to the firmware's board map. An empty
    # list is somebody's choice and is sent as it is.
    event_map = getattr(frame, "event_map", None)
    if event_map is not None:
        frame_json["eventMap"] = normalize_event_map(event_map)

    frame_json['settings'] = final_settings
    # Each scene's own keys (docs/service-keys.md "On the wire").
    service_keys = service_keys_for_frame_json(shipped_keys)
    if service_keys is not None:
        frame_json['serviceKeys'] = service_keys
    return frame_json

def get_interpreted_scenes_json(frame: Frame, runtime_version: str | None = None) -> list[dict]:
    """The frame's scenes as a runtime of `runtime_version` (None: the
    release this backend carries) must receive them: one that predates a
    retired Nim app's replacement gets the Nim keyword back
    (utils/retired_apps.py). Every scene is interpreted (compiled scenes were
    removed in 2026.12.0)."""
    from app.utils.retired_apps import scenes_for_frame

    return scenes_for_frame(
        [scene for scene in (frame.scenes or []) if isinstance(scene, dict)],
        runtime_version,
    )
