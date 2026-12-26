import math

from pydantic import BaseModel, ConfigDict, Field, RootModel, field_validator, model_validator
from typing import Any, Dict, List, Literal, Optional

from .common import ImageTokenResponse
from datetime import datetime

from app.utils.events_contract_gen import KEYBOARD_LAYOUTS
from app.utils.render_scale import MAX_RENDER_SCALE


def _validate_input_settings(value: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if value is None:
        return value
    if not isinstance(value, dict):
        raise ValueError('Input settings must be an object')
    layout = value.get('keyboardLayout')
    if layout is not None and layout not in KEYBOARD_LAYOUTS:
        layouts = ', '.join(KEYBOARD_LAYOUTS)
        raise ValueError(f"Unknown keyboard layout {layout!r}; one of: {layouts}")
    grab = value.get('grabKeyboard')
    if grab is not None and not isinstance(grab, bool):
        raise ValueError('grabKeyboard must be true or false')
    return value


class FrameHttpsProxyCerts(BaseModel):
    server: Optional[str] = None
    server_key: Optional[str] = None
    client_ca: Optional[str] = None


class FrameHttpsProxy(BaseModel):
    enable: Optional[bool] = None
    port: Optional[int] = None
    expose_only_port: Optional[bool] = None
    certs: Optional[FrameHttpsProxyCerts] = None
    server_cert_not_valid_after: Optional[datetime] = None
    client_ca_cert_not_valid_after: Optional[datetime] = None


class FrameErrorBehavior(BaseModel):
    mode: Optional[Literal["safe_mode", "show_error_retry", "silent_retry"]] = None
    retry_seconds: Optional[int] = None
    silent_retry_seconds: Optional[int] = None
    silent_retry_forever: Optional[bool] = None
    silent_window_minutes: Optional[int] = None
    show_error_retry_seconds: Optional[int] = None

    @model_validator(mode="before")
    @classmethod
    def migrate_legacy_silent_window(cls, value: Any) -> Any:
        if isinstance(value, dict) and "silent_window_minutes" not in value and "silent_retry_minutes" in value:
            return {**value, "silent_window_minutes": value.get("silent_retry_minutes")}
        return value


class FrameTimezoneUpdater(BaseModel):
    enabled: Optional[bool] = None
    hour: Optional[int] = None
    url: Optional[str] = None

    @field_validator('hour')
    @classmethod
    def validate_hour(cls, value: Optional[int]) -> Optional[int]:
        if value is not None and (value < 0 or value > 23):
            raise ValueError('Timezone update hour must be between 0 and 23')
        return value


class FrameSyncHint(BaseModel):
    has_changes: bool
    checked_at: Optional[str] = None
    current_revision: Optional[str] = None
    deployed_revision: Optional[str] = None
    frame_config_modified_at: Optional[str] = None
    scenes_modified_at: Optional[str] = None
    last_successful_deploy_at: Optional[str] = None


class FrameBase(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    mode: Optional[str] = None
    frame_host: str
    frame_port: int
    frame_access_key: Optional[str]
    frame_access: Optional[str]
    frame_admin_auth: Optional[Dict[str, Any]] = None
    https_proxy: Optional[FrameHttpsProxy] = None
    ssh_user: Optional[str]
    ssh_pass: Optional[str]
    ssh_port: int
    ssh_keys: Optional[List[str]] = None
    server_host: Optional[str]
    server_port: int
    server_scheme: Optional[Literal["http", "https"]] = None
    server_api_key: Optional[str]
    server_send_logs: Optional[bool]
    status: str
    archived: bool = False
    version: Optional[str]
    width: Optional[int]
    height: Optional[int]
    device: Optional[str]
    device_config: Optional[Dict[str, Any]] = None
    color: Optional[str]
    timezone: Optional[str] = None
    timezone_updater: Optional[FrameTimezoneUpdater] = None
    metrics_interval: float
    max_http_response_bytes: Optional[int] = None
    scaling_mode: Optional[str]
    render_scale: float = 0
    frame_settings_on_screen: bool = True
    rotate: Optional[int]
    flip: Optional[str]
    debug: Optional[bool]
    last_log_at: Optional[datetime]
    # The device's own sleep forecast (an ESP32 between renders): when it is
    # back, when the panel next refreshes, why it sleeps. None while awake.
    next_wake_at: Optional[datetime] = None
    next_render_at: Optional[datetime] = None
    sleep_reason: Optional[str] = None
    # The device's last word on its firmware update (app/utils/firmware_update.py)
    # and the contract verbs still queued for it (pending or sent, unexpired):
    # what the shared workspace reads to say "updating firmware 42%" or
    # "update queued" instead of offering the update again.
    firmware_update: Optional[Dict[str, Any]] = None
    # The deploy / update / restart in flight (or the last one), in the
    # vocabulary of docs/deploy-progress-contract.json: the workspace's bar.
    deploy_progress: Optional[Dict[str, Any]] = None
    pending_command_types: Optional[List[str]] = None
    # The scene the frame shows for now without holding it in its saved list
    # ({scene_id, name, source: editor|voice, at}; frame_commands
    # .scene_preview_info): the editor's "Preview on frame", the voice chat's
    # picture. The workspace's preview row.
    scene_preview: Optional[Dict[str, Any]] = None
    log_to_file: Optional[str]
    assets_path: Optional[str]
    save_assets: Any
    upload_fonts: Optional[str]
    reboot: Any
    control_code: Any
    scenes: Optional[List[Dict[str, Any]]]
    schedule: Optional[Dict[str, Any]]
    gpio_buttons: Optional[List[Dict[str, Any]]]
    event_map: Optional[List[Dict[str, Any]]] = None
    network: Optional[Dict[str, Any]]
    agent: Optional[Dict[str, Any]]
    mountpoints: Optional[Dict[str, Any]]
    error_behavior: Optional[FrameErrorBehavior] = None
    input_settings: Optional[Dict[str, Any]] = None
    palette: Optional[Dict[str, Any]]
    colors: Optional[Dict[str, Any]] = None
    dither: Optional[Dict[str, Any]] = None
    service_setting_groups: Optional[List[str]] = None
    buildroot: Optional[Dict[str, Any]] = None
    embedded: Optional[Dict[str, Any]] = None
    # What the frame says of its sound: {outputs, route, at} (docs/audio.md).
    sound: Optional[Dict[str, Any]] = None
    rpios: Optional[Dict[str, Any]] = None
    terminal_history: Optional[List[str]] = None
    last_successful_deploy: Optional[Dict[str, Any]]
    last_successful_deploy_at: Optional[datetime]
    # HMAC fingerprints of the row's current secrets / shipped service
    # settings (app/utils/frame_secrets): the browser pairs them with the
    # secret-free deploy baseline to tell an unchanged secret from a rotated
    # one. Without them here the response model dropped both, so every secret
    # read as "changed since deploy" after a page load.
    secret_fingerprints: Optional[Dict[str, str]] = None
    settings_fingerprints: Optional[Dict[str, str]] = None
    # The rest of to_dict() the response model used to drop: the SSH host
    # key pinned on first connect and its fingerprint (the TOFU value the
    # frame page shows), the project, and the compiled-scene count the
    # legacy-build banner keys on.
    project_id: Optional[int] = None
    ssh_host_key: Optional[str] = None
    ssh_host_key_fingerprint: Optional[str] = None
    nim_scene_count: Optional[int] = None
    active_connections: Optional[int] = None
    active_scene_id: Optional[str] = None
    frame_sync_hint: Optional[FrameSyncHint] = None

class FrameResponse(BaseModel):
    frame: FrameBase

class FramesListResponse(BaseModel):
    frames: List[FrameBase]

class FrameCreateRequest(BaseModel):
    mode: Optional[Literal["rpios", "buildroot", "embedded"]] = None
    name: str
    frame_host: str
    # The typed address ("host", "host:8989", "https://host:8443"); what it
    # says wins over the two fields below, which fill in what it left out.
    server_host: str
    server_port: Optional[int] = None
    server_scheme: Optional[Literal["http", "https"]] = None
    device: Optional[str] = None
    device_config: Optional[Dict[str, Any]] = None
    ssh_pass: Optional[str] = None
    ssh_keys: Optional[List[str]] = None
    platform: Optional[str] = None
    network: Optional[Dict[str, Any]] = None
    gpio_buttons: Optional[List[Dict[str, Any]]] = None
    event_map: Optional[List[Dict[str, Any]]] = None
    agent: Optional[Dict[str, Any]] = None
    embedded: Optional[Dict[str, Any]] = None
    timezone: Optional[str] = None
    input_settings: Optional[Dict[str, Any]] = None

    @field_validator('input_settings')
    @classmethod
    def validate_input_settings(cls, value: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        return _validate_input_settings(value)

class FrameUpdateRequest(BaseModel):
    scenes: Optional[List[Any]] = None
    mode: Optional[Literal["rpios", "buildroot", "embedded"]] = None
    name: Optional[str] = None
    frame_host: Optional[str] = None
    frame_port: Optional[int] = None
    frame_access_key: Optional[str] = None
    frame_access: Optional[str] = None
    frame_admin_auth: Optional[Dict[str, Any]] = None
    https_proxy: Optional[FrameHttpsProxy] = None
    ssh_user: Optional[str] = None
    ssh_pass: Optional[str] = None
    ssh_port: Optional[int] = None
    ssh_keys: Optional[List[str]] = None
    server_host: Optional[str] = None
    server_port: Optional[int] = None
    server_scheme: Optional[Literal["http", "https"]] = None
    server_api_key: Optional[str] = None
    server_send_logs: Optional[bool] = None
    archived: Optional[bool] = None
    width: Optional[int] = None
    height: Optional[int] = None
    rotate: Optional[int] = None
    flip: Optional[str] = None
    color: Optional[str] = None
    timezone: Optional[str] = None
    timezone_updater: Optional[FrameTimezoneUpdater] = None
    metrics_interval: Optional[float] = None
    max_http_response_bytes: Optional[int] = None
    log_to_file: Optional[str] = None
    assets_path: Optional[str] = None
    save_assets: Any = None
    upload_fonts: Optional[str] = None
    scaling_mode: Optional[str] = None
    # 0 = automatic; the contract's rule (docs/cloud-frames-contract.json).
    render_scale: Optional[float] = None
    # The frame page on the frame's own screen; the column is not nullable,
    # so an explicit null is the default, on.
    frame_settings_on_screen: Optional[bool] = None
    device: Optional[str] = None
    device_config: Optional[Dict[str, Any]] = None
    debug: Optional[bool] = None
    reboot: Any = None
    control_code: Any = None
    schedule: Optional[Dict[str, Any]] = None
    gpio_buttons: Optional[List[Dict[str, Any]]] = None
    event_map: Optional[List[Dict[str, Any]]] = None
    network: Optional[Dict[str, Any]] = None
    agent: Optional[Dict[str, Any]] = None
    mountpoints: Optional[Dict[str, Any]] = None
    error_behavior: Optional[FrameErrorBehavior] = None
    input_settings: Optional[Dict[str, Any]] = None
    palette: Optional[Dict[str, Any]] = None
    colors: Optional[Dict[str, Any]] = None
    dither: Optional[Dict[str, Any]] = None
    service_setting_groups: Optional[List[str]] = None
    buildroot: Optional[Dict[str, Any]] = None
    embedded: Optional[Dict[str, Any]] = None
    rpios: Optional[Dict[str, Any]] = None
    terminal_history: Optional[List[str]] = None
    next_action: Optional[str] = None

    @field_validator('max_http_response_bytes')
    @classmethod
    def validate_max_http_response_bytes(cls, value: Optional[int]) -> Optional[int]:
        if value is not None and value < 1024:
            raise ValueError('Maximum HTTP response size must be at least 1024 bytes')
        return value

    @field_validator('input_settings')
    @classmethod
    def validate_input_settings(cls, value: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        return _validate_input_settings(value)

    @field_validator('dither')
    @classmethod
    def validate_dither(cls, value: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        from app.utils.panel_dither import validate_dither

        return validate_dither(value)

    @field_validator('frame_settings_on_screen')
    @classmethod
    def validate_frame_settings_on_screen(cls, value: Optional[bool]) -> bool:
        return True if value is None else value

    @field_validator('render_scale')
    @classmethod
    def validate_render_scale(cls, value: Optional[float]) -> Optional[float]:
        # The column is not nullable: an explicit null is "automatic".
        if value is None:
            return 0.0
        if not math.isfinite(value) or value < 0 or value > MAX_RENDER_SCALE:
            raise ValueError(f'Scale must be 0 (automatic) or a number up to {MAX_RENDER_SCALE:g}')
        return float(value)

    @field_validator('frame_admin_auth')
    @classmethod
    def validate_frame_admin_auth(cls, value: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if not value:
            return value

        auth = dict(value)
        if auth.get('enabled'):
            user = str(auth.get('user', '')).strip()
            password = str(auth.get('pass', '')).strip()
            if not user or not password:
                raise ValueError('Username and password are required when frame admin is enabled')

        return value


class FrameSSHKeysUpdateRequest(BaseModel):
    ssh_keys: List[str]

class FrameLogsResponse(BaseModel):
    logs: List[Dict[str, Any]]

class FrameMetricsResponse(BaseModel):
    metrics: List[Dict[str, Any]]
    reboots: List[Dict[str, Any]] = Field(default_factory=list)
    # How many samples this control plane keeps per frame. The UI explains its
    # own datapoint count with it, and the number differs between the backend
    # and the cloud — so it travels with the data rather than being a constant
    # the SPA hardcodes for whichever plane it was built against.
    retained: Optional[int] = None

class FrameImageLinkResponse(ImageTokenResponse):
    pass

class FrameStateResponse(RootModel):
    # The state is returned as JSON
    pass

class FrameUploadedScenesResponse(BaseModel):
    scenes: List[Dict[str, Any]]


class FrameAssetsCacheResponse(BaseModel):
    cached: bool = False
    refreshing: bool = False
    fetched_at: Optional[float] = None
    refresh_after: Optional[int] = None
    retry_after: Optional[int] = None


class FrameAssetsStorageEntry(BaseModel):
    # "assets" (the assets folder: an ESP32's TF card when one is mounted)
    # or "internal" (an ESP32's own flash storage), named by the device.
    id: Literal["assets", "internal"]
    name: str


class FrameAssetsResponse(BaseModel):
    assets: List[Dict[str, Any]]
    cache: Optional[FrameAssetsCacheResponse] = None
    # None whenever the source does not report it (SSH/agent/virtual frames and
    # ESP32 firmware older than the flag). False means the SD card is missing,
    # so an empty listing is "cannot see the card", not "the card is empty".
    mounted: Optional[bool] = None
    # Which storage this listing is (the `storage` query parameter, "assets"
    # by default), and every storage the frame has: the assets folder alone
    # unless an ESP32 lists its internal storage too.
    storage: Literal["assets", "internal"] = "assets"
    storages: List[FrameAssetsStorageEntry] = Field(
        default_factory=lambda: [FrameAssetsStorageEntry(id="assets", name="Internal storage")]
    )
    # Echoed when the request named one folder (`?folder=`): the listing is
    # then that folder's direct children, not the whole tree.
    folder: Optional[str] = None


class FramePingResponse(BaseModel):
    ok: bool
    mode: Literal["icmp", "http"]
    target: str
    elapsed_ms: Optional[float] = None
    status: Optional[int] = None
    message: str


class FrameBootstrapResponse(BaseModel):
    script_url: str
    command: str
    plain_http: bool = False
    warning: Optional[str] = None


class FrameSetNextSceneRequest(BaseModel):
    sceneId: str
    state: Optional[Dict[str, Any]] = None
    fastDeploy: Optional[bool] = True


class FrameAdoptRequest(BaseModel):
    """Adopt a running standalone frame: read its canonical local API, import
    its config and scenes, and write this backend's server credentials back."""
    frame_host: str
    # None: 8787 (a Pi), and with a code also 80 when 8787 does not answer
    # (an ESP32). A port in `frame_host` wins.
    frame_port: Optional[int] = None
    # The adoption code the frame draws on its panel (Settings → gear →
    # Link to backend). With it the frame hands over what adoption needs
    # (`POST /api/adopt` on the frame) and no admin login is asked for.
    code: Optional[str] = None
    admin_username: Optional[str] = None
    admin_password: Optional[str] = None
    # The address the FRAME will use to reach this backend (logs, deploys) —
    # the browser knows it, the backend behind a proxy may not.
    server_host: str
    server_port: int = 8989
    server_scheme: Optional[Literal["http", "https"]] = None
    name: Optional[str] = None


class FrameSyncApplyRequest(BaseModel):
    frame_json: Optional[Literal["backend", "frame", "ignore"]] = "ignore"
    scenes_json: Optional[Literal["backend", "frame", "ignore"]] = "ignore"
    frame_json_choices: Optional[Dict[str, Literal["backend", "frame", "ignore"]]] = None
    scenes_json_choices: Optional[Dict[str, Literal["backend", "frame", "both", "ignore"]]] = None
