from __future__ import annotations

# stdlib ---------------------------------------------------------------------
import asyncio
from dataclasses import dataclass, field as dataclass_field
import base64
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
import contextlib
import aiofiles
import asyncssh
import gzip
import hashlib
import io
import json
import mimetypes
import os
import re
from pathlib import Path
import shlex
import shutil
import sys
import tempfile
import time
import zipfile
from tempfile import NamedTemporaryFile
from typing import Any, Awaitable, Optional, Tuple
from types import SimpleNamespace
from urllib.parse import quote

# third-party ---------------------------------------------------------------
import httpx
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from fastapi import (
    Depends,
    File,
    Form,
    HTTPException,
    Header,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import FileResponse, Response, StreamingResponse
from sqlalchemy import func
from sqlalchemy.orm import Session

# local ---------------------------------------------------------------------
from app.database import SessionLocal, get_db
from arq import ArqRedis as Redis
from app.models.frame import (
    ensure_agent_shared_secret,
    normalize_frame_admin_auth,
    Frame,
    compact_timezone_updater,
    get_frame_json,
    new_frame,
    delete_frame,
    normalize_error_behavior,
    normalize_input_settings,
    normalize_https_proxy,
    refresh_tls_certificate_validity_dates,
    record_successful_deploy,
    reboot_crontab_error,
    remember_device_reported_frameos_version,
    update_frame,
)
from app.models.log import FRAME_ACTIVITY_LOG_TYPES, LOG_LIMIT_PER_FRAME, Log, new_log as log
from app.models.metrics import METRICS_RETAINED_PER_FRAME, Metrics
from app.codegen.scene_nim import write_scene_nim
from app.utils.ssh_utils import (
    get_ssh_connection,
    exec_command,
    remove_ssh_connection,
)
from app.utils.image import (
    THUMBNAIL_CONTENT_TYPE,
    THUMBNAIL_FILE_SUFFIX,
    render_line_of_text_png,
    render_thumbnail_png,
)
from app.schemas.frames import (
    FramesListResponse,
    FrameResponse,
    FrameLogsResponse,
    FrameMetricsResponse,
    FrameStateResponse,
    FrameUploadedScenesResponse,
    FrameAssetsResponse,
    FrameCreateRequest,
    FrameUpdateRequest,
    FramePingResponse,
    FrameSSHKeysUpdateRequest,
    FrameSetNextSceneRequest,
    FrameSyncApplyRequest,
    FrameAdoptRequest,
)
from app.api.auth import (
    get_current_user_from_request,
    refuse_read_only_token,
    request_token_is_read_only,
    require_session_credential,
)
from app.config import config
from app.utils.server_address import split_address as split_typed_address
from app.utils.network import (
    TargetBlocked,
    assert_target_allowed,
    check_target_host,
    device_server_host_error,
    is_safe_host,
)
from app.utils.embedded_render import NETWORK_POLICY_PUBLIC, RenderQueueFull, preview_network_policy
from app.utils.asset_headers import INERT_ASSET_CSP, inert_asset_headers
from app.utils.embedded_scene_import import SCENE_IMPORT_KEY, SceneImportError, read_board_scene
from app.utils.frame_secrets import TOP_LEVEL_SECRET_KEYS, redact_frame_secrets
from app.utils.settings_secrets import is_masked_setting_value, resolve_masked_secret
from app.utils.upload_limits import (
    MAX_ASSET_UPLOAD_BYTES,
    read_body_limited,
    read_upload_limited,
    reject_oversized_content_length,
)
from app.utils.scene_execution import normalize_scenes_execution
from app.utils.remote_exec import (
    RemoteTransport,
    normalize_remote_transport,
    upload_file,
    delete_path,
    rename_path,
    make_dir,
    run_command,
    _use_remote,
)
from app.utils.embedded_commands import (
    is_queued_embedded_frame,
    queue_embedded_command,
)
from app.utils.events_contract_gen import CLOUD_EVENT_ROUTE_VERBS, CONTRACT_EVENTS
from app.utils.app_config import bad_app_configs_message
from app.utils.scene_layouts import bad_layouts_message
from app.utils.frame_commands import (
    cancel_frame_command,
    frame_is_asleep,
    list_pending_frame_commands,
)
from app.utils.frame_http import (
    _fetch_frame_http_bytes,
    _frame_scheme_port,
    _is_embedded_frame,
)
from app.utils import admin_api_assets, embedded_assets, virtual_assets
from app.api.frame_sync import (
    _frame_admin_request,
    frame_has_shell_access,
    adopt_standalone_frame,
    apply_frame_sync,
    get_frame_sync_status,
    read_frame_sync_hint_headers,
    store_frame_sync_hint_headers,
)
from app.tasks.utils import JobAlreadyQueuedError, find_nim_v2
from app.tasks._frame_deployer import FrameDeployer
from app.tasks.frame_deploy_workflow import FrameDeployWorkflow
from app.redis import close_redis_connection, create_redis_connection, get_redis
from app.websockets import publish_message
from app.ws.remote_ws import (
    number_of_connections_for_frame,
    file_md5_on_frame,
    file_read_on_frame,
    assets_list_on_frame,
    exec_shell_on_frame,
)
from app.models.assets import copy_custom_fonts_to_local_source_folder
from app.models.settings import get_settings_dict
from app.utils.build_environment import selected_build_environment_provider
from app.utils.build_host import get_build_executor_config
from app.utils.build_executor import build_environment_requires_executor_config
from app.utils.ssh_key_utils import default_ssh_key_ids
from app.utils.timezone import frame_timezone, normalize_timezone, stored_timezone
from app.utils.tls import generate_frame_tls_material, parse_certificate_not_valid_after
from app.utils.versions import current_frameos_version
from app.utils.ssh_authorized_keys import _install_authorized_keys, resolve_authorized_keys_update
from app.tasks.binary_builder import FrameBinaryBuilder
from app.tasks.embedded_firmware import (
    embedded_firmware_layout_for_frame,
    normalize_embedded_platform,
    embedded_provisioning_plan,
    ensure_embedded_frame_defaults,
    seed_embedded_preset_rotation,
    is_thin_client_frame,
    is_virtual_frame,
    request_embedded_firmware_update,
)
from app.tasks.buildroot_image import (
    buildroot_artifact_dir,
    buildroot_agent_defaults,
    buildroot_sd_image_no_build_environment_message,
    buildroot_sd_image_config_fingerprint,
    can_use_precompiled_buildroot_sd_image,
    clear_buildroot_sd_image,
    ensure_buildroot_frame_defaults,
    latest_buildroot_sd_image,
    normalize_buildroot_platform,
    refresh_buildroot_sd_image_status,
    resolve_buildroot_base_entry,
    start_buildroot_sd_image,
    validate_buildroot_network,
    validate_buildroot_wifi_credentials,
)
from app.codegen.drivers_nim import frame_compilation_mode
from app.drivers.devices import apply_device_config_defaults, apply_device_gpio_button_defaults
from app.api.project_scope import project_get_or_404
from app.api.firmware_release import latest_published_provisioning_assets
from app.tenancy import current_project_id, get_user_project
from . import api_project, api_open, api_public

REMOTE_TASK_TRANSPORTS = {"auto", "remote", "agent", "ssh"}


def _remote_task_transport(transport: str) -> RemoteTransport:
    if transport not in REMOTE_TASK_TRANSPORTS:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail="Invalid remote task transport")
    return normalize_remote_transport(transport)

FRAME_ASSETS_CACHE_REFRESH_AFTER_SECONDS = 20
FRAME_ASSETS_CACHE_RETRY_AFTER_SECONDS = 2
FRAME_ASSETS_CACHE_LOCK_SECONDS = 60
FRAME_ASSETS_CACHE_TTL_SECONDS = 86400 * 30
FRAME_STATES_CACHE_REFRESH_AFTER_SECONDS = 5
FRAME_STATES_CACHE_RETRY_AFTER_SECONDS = 5
FRAME_STATES_CACHE_FAILURE_RETRY_AFTER_SECONDS = 60
FRAME_STATES_CACHE_LOCK_SECONDS = 30
FRAME_STATES_CACHE_TTL_SECONDS = 86400 * 30
FRAME_IMAGE_REFRESH_LOCK_SECONDS = 65
FRAME_IMAGE_REFRESH_WAIT_SECONDS = 2.0
FRAME_IMAGE_PLACEHOLDER_HEADERS = {"X-FrameOS-Image-State": "placeholder"}
def _not_found():
    raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")


def _project_frame(db: Session, frame_id: int) -> Frame:
    return project_get_or_404(db, Frame, frame_id, detail="Frame not found")


async def _public_project_frame(
    *,
    project_id: int,
    frame_id: int,
    request: Request,
    db: Session,
    authorization: str | None = None,
) -> Frame:
    if config.HASSIO_RUN_MODE != "ingress":
        user = await get_current_user_from_request(request, db, authorization)
        if user is None or get_user_project(db, user, project_id) is None:
            raise HTTPException(status_code=HTTPStatus.UNAUTHORIZED, detail="Unauthorized")

    frame = db.query(Frame).filter_by(project_id=project_id, id=frame_id).first()
    if frame is None:
        _not_found()
    return frame


def _require_artifact_path(path: str, artifact_dir) -> None:
    """Refuse to serve a build artifact that does not live under its directory.

    Artifact paths are persisted on the frame row, and several client-facing
    writes (frame update/import, backup restore) can set them; without this
    check a crafted path turned the download routes into an arbitrary file
    read on the backend host.
    """
    try:
        resolved = Path(path).resolve(strict=True)
        root = Path(artifact_dir).resolve()
    except (OSError, RuntimeError, ValueError):
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Artifact not found")
    if resolved == root or root not in resolved.parents:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Artifact not found")


def _bad_request(msg: str):
    raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=msg)


async def _begin_deploy_progress_for(db: Session, redis: Redis, frame: Frame, mode: str, task_id: str | None) -> None:
    """The bar appears with the click: the record starts as `queued` here,
    before the worker picks the job up, in the kind the worker will run."""
    from app.tasks.utils import begin_deploy_progress, deploy_progress_kind_for_frame

    await begin_deploy_progress(
        db, redis, frame, deploy_progress_kind_for_frame(frame, mode), deploy_id=task_id,
    )


async def _fail_deploy_progress_for(db: Session, redis: Redis, frame: Frame, error: str) -> None:
    """The verb was refused before a worker ever saw it: the bar says why
    instead of sitting on `queued` until the stage goes stale."""
    from datetime import datetime, timezone

    from app.models.frame import set_deploy_progress
    from app.utils.deploy_progress import fail

    await set_deploy_progress(db, redis, frame, fail(frame.deploy_progress, error, now=datetime.now(timezone.utc)))


async def _begin_control_progress_for(db: Session, redis: Redis, frame: Frame, kind: str) -> None:
    """A restart / reboot verb was accepted: its record starts as `queued`."""
    from app.tasks.utils import begin_deploy_progress

    if is_virtual_frame(frame):
        return
    await begin_deploy_progress(db, redis, frame, kind)


def _task_id_param(task_id: str | None) -> str | None:
    if task_id is None:
        return None
    value = task_id.strip()
    if not value:
        return None
    if len(value) > 120 or not re.fullmatch(r"[A-Za-z0-9_.:-]+", value):
        _bad_request("Invalid task_id")
    return value


def _frame_assets_cache_key(
    frame_id: int, assets_path: str, storage: str = embedded_assets.ASSETS_STORAGE
) -> str:
    """One cached listing per frame, assets root and storage. The assets
    folder keeps the key it always had; another storage (an ESP32's internal
    flash) gets one of its own."""
    path_hash = hashlib.sha1(assets_path.encode()).hexdigest()
    if storage == embedded_assets.ASSETS_STORAGE:
        return f"frame:{frame_id}:assets:list:{path_hash}"
    return f"frame:{frame_id}:assets:{storage}:list:{path_hash}"


def _frame_assets_cache_lock_key(
    frame_id: int, assets_path: str, storage: str = embedded_assets.ASSETS_STORAGE
) -> str:
    return f"{_frame_assets_cache_key(frame_id, assets_path, storage)}:refreshing"


def _frame_assets_cache_invalidated_key(
    frame_id: int, assets_path: str, storage: str = embedded_assets.ASSETS_STORAGE
) -> str:
    return f"{_frame_assets_cache_key(frame_id, assets_path, storage)}:invalidated"


def _frame_states_cache_key(frame_id: int) -> str:
    return f"frame:{frame_id}:states"


def _frame_state_cache_key(frame_id: int) -> str:
    return f"frame:{frame_id}:state"


def _frame_uploaded_scenes_cache_key(frame_id: int) -> str:
    return f"frame:{frame_id}:uploaded_scenes"


def _frame_image_cache_key(frame_id: int) -> str:
    return f"frame:{frame_id}:image"


# Runtimes before 2026.10.18 reported a scene they were handed (Preview on
# frame, a cloud push) as "uploaded/<id>"; later ones use the scene's own id.
# Only those older runtimes need the mapping below: delete both once they are
# gone.
UPLOADED_SCENE_PREFIX = "uploaded/"


def _configured_scene_ids(frame: Frame) -> set[str]:
    scene_ids: set[str] = set()
    for scene in frame.scenes or []:
        scene_id = scene.get("id") if isinstance(scene, dict) else None
        if isinstance(scene_id, str):
            scene_ids.add(scene_id)
    return scene_ids


def _scene_image_scene_id_for_frame(frame: Frame, scene_id: str) -> str:
    """The id a scene image is stored under: a plain id as it is, an older
    runtime's "uploaded/<id>" as the configured scene it names."""
    if not scene_id.startswith(UPLOADED_SCENE_PREFIX):
        return scene_id

    original_scene_id = scene_id[len(UPLOADED_SCENE_PREFIX) :]
    configured_scene_ids = _configured_scene_ids(frame)
    if scene_id in configured_scene_ids and original_scene_id not in configured_scene_ids:
        return scene_id
    if original_scene_id in configured_scene_ids:
        return original_scene_id

    return original_scene_id


def _coerce_frame_image_to_png(body: bytes, headers: dict[str, str]) -> bytes:
    content_type = headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if content_type not in ("image/bmp", "image/x-ms-bmp"):
        return body

    from PIL import Image

    with Image.open(io.BytesIO(body)) as image:
        out = io.BytesIO()
        image.save(out, format="PNG")
        return out.getvalue()


def _frame_states_cache_lock_key(frame_id: int) -> str:
    return f"frame:{frame_id}:states:refreshing"


def _frame_states_cache_invalidated_key(frame_id: int) -> str:
    return f"frame:{frame_id}:states:invalidated"


def _frame_image_refresh_lock_key(frame_id: int) -> str:
    return f"frame:{frame_id}:image:refreshing"


def _as_asset_listing(
    assets: "list[dict[str, Any]] | embedded_assets.AssetListing",
) -> embedded_assets.AssetListing:
    """Accept either a bare list (SSH/agent/virtual sources) or a listing that
    also carries the device's storage state."""
    if isinstance(assets, embedded_assets.AssetListing):
        return assets
    return embedded_assets.AssetListing(assets=list(assets or []))


async def _read_frame_assets_cache(redis: Redis, cache_key: str) -> dict[str, Any] | None:
    cached = await redis.get(cache_key)
    if not cached:
        return None
    try:
        payload = json.loads(cached.decode() if isinstance(cached, bytes) else cached)
    except (TypeError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict) or not isinstance(payload.get("assets"), list):
        return None
    if not isinstance(payload.get("storages"), list):
        # Written before listings named their storages: ask the frame again,
        # or an ESP32's internal storage stays hidden until the next refresh.
        return None
    return payload


async def _write_frame_assets_cache(
    redis: Redis,
    cache_key: str,
    assets: "list[dict[str, Any]] | embedded_assets.AssetListing",
    *,
    fetched_at: float | None = None,
) -> float:
    listing = _as_asset_listing(assets)
    cache_time = fetched_at if fetched_at is not None else time.time()
    if listing.mounted is False:
        # An unmounted SD card is a transient fault, not an empty card. Caching
        # its empty listing for 30 days is how "where did all my files go?!"
        # happens — drop whatever is stored and re-ask the device next time, so
        # a card that comes back shows up on the very next listing.
        await redis.delete(cache_key)
        return cache_time
    payload: dict[str, Any] = {
        "assets": listing.assets,
        "fetched_at": cache_time,
        "mounted": listing.mounted,
        "storage": listing.storage,
        "storages": listing.storages,
    }
    await redis.set(
        cache_key,
        json.dumps(payload).encode(),
        ex=FRAME_ASSETS_CACHE_TTL_SECONDS,
    )
    return cache_time


async def _invalidate_frame_assets_cache(redis: Redis, frame: Frame, assets_path: str) -> None:
    """Drop every storage's cached listing, not only the one written: on an
    ESP32 without a card the assets folder IS the internal flash, so a write
    to either changes both listings."""
    now = str(time.time())
    for storage in embedded_assets.STORAGE_IDS:
        await redis.set(
            _frame_assets_cache_invalidated_key(frame.id, assets_path, storage),
            now,
            ex=FRAME_ASSETS_CACHE_TTL_SECONDS,
        )
        await redis.delete(
            _frame_assets_cache_key(frame.id, assets_path, storage),
            _frame_assets_cache_lock_key(frame.id, assets_path, storage),
        )


def _frame_has_storages(frame: Frame) -> bool:
    """Only an ESP32's own HTTP API knows storages besides its assets folder."""
    return _is_embedded_frame(frame) and not is_virtual_frame(frame)


def _asset_storage(frame: Frame, storage: str | None) -> str:
    """The storage a request names (``assets`` when none), checked against the
    two ids there are and against the frame: a Linux or virtual frame has its
    assets folder and nothing else."""
    storage_id = embedded_assets.normalize_storage(storage)
    if storage_id != embedded_assets.ASSETS_STORAGE and not _frame_has_storages(frame):
        _bad_request(
            f'This frame has no "{storage_id}" storage: only ESP32 frames have storage '
            'besides their assets folder, so use storage "assets" (or leave it out)'
        )
    return storage_id


def _storage_kw(frame: Frame, storage: str) -> dict[str, str]:
    """The storage argument for the device asset module, which only the
    ESP32's takes (every other frame was refused anything but `assets`)."""
    return {"storage": storage} if _frame_has_storages(frame) else {}


def _normalise_frame_states_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        return {"sceneId": "", "states": {}}

    scene_id = payload.get("sceneId")
    if scene_id is None:
        scene_id = ""
    elif not isinstance(scene_id, str):
        scene_id = str(scene_id)

    states = payload.get("states")
    if not isinstance(states, dict):
        state = payload.get("state")
        states = {scene_id: state} if scene_id and isinstance(state, dict) else {}

    return {"sceneId": scene_id, "states": states}


async def _read_frame_states_cache(redis: Redis, cache_key: str) -> dict[str, Any] | None:
    cached = await redis.get(cache_key)
    if not cached:
        return None
    try:
        payload = json.loads(cached.decode() if isinstance(cached, bytes) else cached)
    except (TypeError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict) or not isinstance(payload.get("states"), dict):
        return None
    return payload


async def _write_frame_states_cache(
    redis: Redis,
    cache_key: str,
    state_record: dict[str, Any],
    *,
    fetched_at: float | None = None,
) -> float:
    cache_time = fetched_at if fetched_at is not None else time.time()
    payload = {**_normalise_frame_states_payload(state_record), "fetched_at": cache_time}
    if isinstance(state_record.get("error"), str):
        payload["error"] = _truncate_text(state_record["error"])
    await redis.set(cache_key, json.dumps(payload).encode(), ex=FRAME_STATES_CACHE_TTL_SECONDS)
    return cache_time


async def _mark_frame_states_cache_stale(
    redis: Redis,
    frame: Frame,
    *,
    scene_id: str | None = None,
) -> None:
    cache_key = _frame_states_cache_key(frame.id)
    if scene_id:
        await redis.set(f"frame:{frame.id}:active_scene", scene_id)
    cached = await _read_frame_states_cache(redis, cache_key)
    if cached is not None:
        payload = _normalise_frame_states_payload(cached)
        if scene_id:
            payload["sceneId"] = scene_id
        await _write_frame_states_cache(redis, cache_key, payload, fetched_at=0)
    await redis.set(
        _frame_states_cache_invalidated_key(frame.id),
        str(time.time()),
        ex=FRAME_STATES_CACHE_TTL_SECONDS,
    )


def _serialize_datetime(value: Optional[datetime]) -> Optional[str]:
    if not value:
        return None
    return value.replace(tzinfo=timezone.utc).isoformat()


def _require_valid_device_server_host(server_host: Any) -> None:
    """400 unless `server_host` names a host a device may be told to dial —
    app.utils.network.device_server_host_error. The value is the typed
    address ("host", "host:port", "scheme://host:port"); what it says about
    the scheme and port goes to `server_scheme` / `server_port`
    (split_typed_address, docs/server-address-fixtures.json) and only the
    bare host is checked and stored. An empty value ("no backend controls
    this frame") passes; `localhost` stays allowed here (single-machine
    development)."""
    host = split_typed_address(server_host).host
    if not host:
        return
    error = device_server_host_error(host)
    if error:
        raise HTTPException(
            status_code=HTTPStatus.BAD_REQUEST,
            detail=f"Server host {host!r} cannot be handed to the frame: {error}",
        )


def _apply_frame_preview_update(frame: Frame, data: FrameUpdateRequest) -> Any:
    update_data = data.model_dump(exclude_unset=True)
    if isinstance(update_data.get("scenes"), str):
        try:
            update_data["scenes"] = json.loads(update_data["scenes"])
        except json.JSONDecodeError:
            raise HTTPException(status_code=400, detail="Invalid input for scenes (must be JSON)")

    frame_dict = frame.to_dict()
    preview_data = {**frame_dict, **update_data}
    preview = SimpleNamespace(**preview_data)

    preview.id = frame.id
    preview.status = frame.status
    preview.version = frame.version
    preview.last_successful_deploy = frame.last_successful_deploy
    preview.last_successful_deploy_at = frame.last_successful_deploy_at
    preview.apps = frame.apps
    preview.image_url = frame.image_url

    if "https_proxy" in update_data:
        preview.https_proxy = normalize_https_proxy(preview.https_proxy)
        refresh_tls_certificate_validity_dates(preview)
    if "error_behavior" in update_data:
        preview.error_behavior = normalize_error_behavior(preview.error_behavior)
    if "input_settings" in update_data:
        preview.input_settings = normalize_input_settings(preview.input_settings)

    old_mode = frame.mode
    if data.mode == "buildroot" or ((preview.mode or "rpios") == "buildroot" and "buildroot" in update_data):
        ensure_buildroot_frame_defaults(preview, (preview.buildroot or {}).get("platform"))
    elif data.mode == "embedded" or (preview.mode or "rpios") == "embedded":
        ensure_embedded_frame_defaults(preview, (preview.embedded or {}).get("platform"))
    elif data.mode == "rpios" and old_mode == "buildroot" and preview.ssh_user == "root":
        preview.ssh_user = "pi"
    apply_device_config_defaults(preview, frame.device)
    apply_device_gpio_button_defaults(preview, frame.device)

    def _preview_to_dict():
        result = {**frame.to_dict(), **preview_data}
        result["mode"] = preview.mode
        result["device_config"] = preview.device_config
        result["gpio_buttons"] = preview.gpio_buttons
        result["https_proxy"] = normalize_https_proxy(preview.https_proxy)
        result["error_behavior"] = normalize_error_behavior(preview.error_behavior)
        result["input_settings"] = normalize_input_settings(preview.input_settings)
        result["ssh_user"] = preview.ssh_user
        return result

    preview.to_dict = _preview_to_dict
    return preview


def _sanitize_scene_state_filename(scene_id: str) -> str:
    sanitized = []
    for ch in scene_id:
        if ch.isalnum() or ch in ["-", "_", "."]:
            sanitized.append(ch)
        else:
            sanitized.append("_")
    collapsed = []
    last_was_underscore = False
    for ch in sanitized:
        if ch == "_":
            if not last_was_underscore:
                collapsed.append(ch)
            last_was_underscore = True
        else:
            collapsed.append(ch)
            last_was_underscore = False
    trimmed = "".join(collapsed).strip("_.")
    if not trimmed:
        trimmed = "untitled"
    return trimmed[:120]


def _frame_state_dir(frame: Frame) -> str:
    return "/srv/frameos/state"


_ascii_re = re.compile(r"[^A-Za-z0-9._-]")
_frame_image_locks: dict[int, asyncio.Lock] = {}
_detached_refresh_tasks: set[asyncio.Task[Any]] = set()


def _schedule_detached_refresh(coro: Awaitable[Any]) -> None:
    task = asyncio.create_task(coro)
    _detached_refresh_tasks.add(task)

    def _cleanup(completed_task: asyncio.Task[Any]) -> None:
        _detached_refresh_tasks.discard(completed_task)
        with contextlib.suppress(asyncio.CancelledError, Exception):
            completed_task.result()

    task.add_done_callback(_cleanup)


def _get_frame_image_lock(frame_id: int) -> asyncio.Lock:
    lock = _frame_image_locks.get(frame_id)
    if not lock:
        lock = asyncio.Lock()
        _frame_image_locks[frame_id] = lock
    return lock


async def _get_cached_frame_image(redis: Redis, cache_key: str) -> bytes | None:
    cached = await redis.get(cache_key)
    if not cached:
        return None
    return cached.encode("latin1") if isinstance(cached, str) else cached


async def _wait_for_cached_frame_image(redis: Redis, cache_key: str) -> bytes | None:
    deadline = time.monotonic() + FRAME_IMAGE_REFRESH_WAIT_SECONDS
    while time.monotonic() < deadline:
        cached = await _get_cached_frame_image(redis, cache_key)
        if cached:
            return cached
        await asyncio.sleep(0.1)
    return await _get_cached_frame_image(redis, cache_key)


def _frame_image_dimensions(frame: Frame) -> tuple[int, int]:
    width = int(frame.width or 800)
    height = int(frame.height or 600)
    if frame.rotate in (90, 270):
        width, height = height, width
    return width, height


def _frame_image_placeholder(frame: Frame) -> bytes:
    width, height = _frame_image_dimensions(frame)
    return render_line_of_text_png("no image", width, height)


async def _frame_image_placeholder_response(frame: Frame) -> Response:
    # PIL rendering is CPU-bound; keep it off the event loop.
    content = await asyncio.get_running_loop().run_in_executor(None, _frame_image_placeholder, frame)
    return Response(
        content=content,
        media_type="image/png",
        headers=FRAME_IMAGE_PLACEHOLDER_HEADERS,
    )


async def _frame_image_error_response(frame: Frame, detail: str, status_code: int | None = None) -> Response:
    width, height = _frame_image_dimensions(frame)
    headers = {
        "x-frameos-image-state": "error",
        **({"x-frameos-image-error-status": str(status_code)} if status_code else {}),
    }
    content = await asyncio.get_running_loop().run_in_executor(
        None, render_line_of_text_png, detail or "image error", width, height
    )
    return Response(
        content=content,
        media_type="image/png",
        headers=headers,
    )


async def _release_frame_image_refresh_lock(redis: Redis, lock_key: str, lock_token: str) -> None:
    current = await redis.get(lock_key)
    if isinstance(current, bytes):
        current = current.decode("utf-8", errors="ignore")
    if current == lock_token:
        await redis.delete(lock_key)


async def _store_frame_image(
    db: Session,
    redis: Redis,
    frame: Frame,
    body: bytes,
    *,
    scene_id: str | None = None,
    publish_rendered: bool = True,
) -> dict[str, Any]:
    cache_key = _frame_image_cache_key(frame.id)
    await redis.set(cache_key, body, ex=86400 * 30)

    stored_scene_id = scene_id
    width = height = None
    if stored_scene_id:
        stored_scene_id = _scene_image_scene_id_for_frame(frame, stored_scene_id)

    if stored_scene_id:
        from app.models.scene_image import SceneImage
        from app.api.scene_images import _generate_thumbnail

        def _decode_and_thumbnail():
            image_width = image_height = None
            try:
                from PIL import Image

                img = Image.open(io.BytesIO(body))
                image_width, image_height = img.width, img.height
            except Exception:
                pass
            thumb, t_width, t_height = _generate_thumbnail(body)
            return image_width, image_height, thumb, t_width, t_height

        width, height, thumb, t_width, t_height = await asyncio.get_running_loop().run_in_executor(
            None, _decode_and_thumbnail
        )

        now = datetime.utcnow()
        img_row = (
            db.query(SceneImage)
            .filter_by(project_id=frame.project_id, frame_id=frame.id, scene_id=stored_scene_id)
            .first()
        )
        if img_row:
            img_row.image = body
            img_row.timestamp = now
            img_row.width = width
            img_row.height = height
            img_row.thumb_image = thumb
            img_row.thumb_width = t_width
            img_row.thumb_height = t_height
        else:
            img_row = SceneImage(
                project_id=frame.project_id,
                frame_id=frame.id,
                scene_id=stored_scene_id,
                image=body,
                timestamp=now,
                width=width,
                height=height,
                thumb_image=thumb,
                thumb_width=t_width,
                thumb_height=t_height,
            )
            db.add(img_row)
        db.commit()

        await publish_message(
            redis,
            "new_scene_image",
            {
                "project_id": frame.project_id,
                "frameId": frame.id,
                "sceneId": stored_scene_id,
                "timestamp": now.isoformat(),
                "width": width,
                "height": height,
            },
        )

    if publish_rendered:
        await publish_message(
            redis,
            "frame_rendered",
            {
                "project_id": frame.project_id,
                "frameId": frame.id,
                "sceneId": stored_scene_id,
                "width": width,
                "height": height,
            },
        )

    return {
        "sceneId": stored_scene_id,
        "width": width,
        "height": height,
    }


def _normalize_upload_scenes_payload(body: Any) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    if isinstance(body, (bytes, bytearray)):
        try:
            body = json.loads(body)
        except json.JSONDecodeError:
            _bad_request("uploadScenes payload must be valid JSON")

    if not isinstance(body, dict):
        _bad_request("uploadScenes payload must be a JSON object")

    scenes_payload = body.get("scenes")
    if not isinstance(scenes_payload, list):
        _bad_request("uploadScenes payload must include scenes as an array")
    return scenes_payload, body
    return [], body  # for mypy


def _validate_upload_scenes_payload(
    scenes: list[dict[str, Any]],
    scene_id: str | None = None,
) -> None:
    if not scenes:
        _bad_request("uploadScenes payload must include at least one scene")

    scene_ids: set[str] = set()
    for scene in scenes:
        if not isinstance(scene, dict):
            _bad_request("uploadScenes scenes must be objects")
        scene_id = scene.get("id")
        if not isinstance(scene_id, str) or not scene_id:
            _bad_request("uploadScenes scenes must include an id")
        scene_ids.add(scene_id)

    if scene_id and scene_id not in scene_ids:
        _bad_request("uploadScenes sceneId must reference one of the uploaded scenes")

    bad_layouts = bad_layouts_message(scenes)
    if bad_layouts:
        _bad_request(bad_layouts)
    bad_app_configs = bad_app_configs_message(scenes)
    if bad_app_configs:
        _bad_request(bad_app_configs)

    for scene in scenes:
        nodes = scene.get("nodes") or []
        if not isinstance(nodes, list):
            _bad_request(f"Scene '{scene.get('id')}' has invalid nodes list")
        for node in nodes:
            if not isinstance(node, dict):
                _bad_request(f"Scene '{scene.get('id')}' has invalid node entry")
            node_type = node.get("type")
            data = node.get("data") or {}
            if not isinstance(data, dict):
                _bad_request(f"Scene '{scene.get('id')}' has invalid node data")
            if node_type == "scene":
                keyword = data.get("keyword")
                if not isinstance(keyword, str) or not keyword:
                    _bad_request(f"Scene '{scene.get('id')}' has invalid scene reference")
                if keyword not in scene_ids:
                    _bad_request(f"Scene '{scene.get('id')}' references missing scene '{keyword}'")
            elif node_type == "dispatch" and data.get("keyword") == "setCurrentScene":
                config = data.get("config") or {}
                if not isinstance(config, dict):
                    _bad_request(f"Scene '{scene.get('id')}' has invalid dispatch config")
                target_scene_id = config.get("sceneId")
                if isinstance(target_scene_id, str) and target_scene_id and target_scene_id not in scene_ids:
                    _bad_request(
                        f"Scene '{scene.get('id')}' references missing scene '{target_scene_id}'"
                    )


def _ascii_safe(name: str) -> str:
    """Return a stripped ASCII fallback (for very old clients)."""
    return _ascii_re.sub("_", name)[:150] or "download"


def _bytes_or_json(blob: bytes | str):
    """
    • If *blob* is str → return it as-is (already JSON-decoded upstream).
    • If bytes → try UTF-8 → json.loads() → dict.
      - valid JSON  → dict/list/…           (good for /state, /states)
      - invalid JSON → leave as raw bytes   (needed for /image etc.)
    """
    if isinstance(blob, (bytes, bytearray)):
        try:
            return json.loads(blob.decode())  # UTF-8 is the JSON default
        except Exception:
            return blob  # truly binary
    return blob


def _decode_bytes(data: bytes) -> str:
    try:
        return data.decode()
    except Exception:
        return data.decode("latin1", errors="replace")


def _truncate_text(msg: str, limit: int = 400) -> str:
    msg = msg.strip()
    if len(msg) > limit:
        msg = msg[: limit - 3].rstrip() + "..."
    return msg


def _format_body_preview(body: bytes) -> str:
    if not body:
        return ""
    return _truncate_text(_decode_bytes(body))




async def _icmp_ping_host(host: str, *, timeout: float = 2.0) -> tuple[bool, float | None, str]:
    if not shutil.which("ping"):
        return False, None, "ping command not available on server"

    started = time.perf_counter()
    timeout_arg = str(int(timeout * 1000)) if sys.platform == "darwin" else str(int(timeout))
    try:
        proc = await asyncio.create_subprocess_exec(
            "ping",
            "-c",
            "1",
            "-W",
            timeout_arg,
            host,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError:
        return False, None, "ping command not available on server"

    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout + 1.0)
    except asyncio.TimeoutError:
        proc.kill()
        with contextlib.suppress(Exception):
            await proc.wait()
        return False, None, f"Timeout after {timeout:.1f}s"

    elapsed_ms = (time.perf_counter() - started) * 1000
    if proc.returncode == 0:
        message = _decode_bytes(stdout or b"") or f"Reply from {host}"
        return True, elapsed_ms, _truncate_text(message)

    message = _decode_bytes(stderr or stdout or b"") or f"Unable to reach {host}"
    return False, elapsed_ms, _truncate_text(message)


async def _forward_frame_request(
    frame: Frame,
    redis: Redis,
    *,
    path: str,
    method: str = "GET",
    json_body: Any | None = None,
    cache_key: str | None = None,
    cache_ttl: int = 1,
) -> Any:
    if cache_key and (cached := await redis.get(cache_key)):
        return _bytes_or_json(cached)

    if json_body is None:
        status, got_body, got_headers = await _fetch_frame_http_bytes(
            frame,
            redis,
            path=path,
            method=method,
        )
        if status == 200:
            if cache_key:
                await redis.set(cache_key, got_body, ex=cache_ttl)
            payload = _bytes_or_json(got_body)
            if got_headers.get("content-type", "").startswith("application/json") or not isinstance(payload, bytes):
                return payload
            return _decode_bytes(got_body)

        if cache_key and (cached := await redis.get(cache_key)):
            return _bytes_or_json(cached)

        raise HTTPException(status_code=400, detail="Unable to reach frame")

    body_text: str | None = None
    if json_body is not None:
        if isinstance(json_body, (bytes, bytearray)):
            body_text = json_body.decode("latin1")
        else:
            body_text = json.dumps(json_body)

    body: bytes | str | None
    headers: dict[str, str] | None = None
    if isinstance(json_body, (bytes, bytearray)):
        body = bytes(json_body)
    else:
        body = body_text
        headers = {"Content-Type": "application/json"}

    status, body_bytes, response_headers = await _fetch_frame_http_bytes(
        frame,
        redis,
        path=path,
        method=method,
        body=body,
        headers=headers,
    )

    if status == 200:
        if cache_key:
            await redis.set(cache_key, body_bytes, ex=cache_ttl)
        payload = _bytes_or_json(body_bytes)
        if response_headers.get("content-type", "").startswith("application/json") or not isinstance(payload, bytes):
            return payload
        return _decode_bytes(body_bytes)

    # last-ditch: serve stale cache (JSON or bytes) ------------------------
    if cache_key and (cached := await redis.get(cache_key)):
        return _bytes_or_json(cached)

    raise HTTPException(
        status_code=400, detail="Unable to reach frame"
    )


async def _load_frame_states(redis: Redis, frame: Frame) -> dict[str, Any]:
    # A frame rendered here keeps its scene and its states on the backend,
    # as a virtual frame does (docs/server-rendering.md): its own runtime's
    # are left from before.
    if is_virtual_frame(frame) or is_thin_client_frame(frame):
        from .virtual_frame import virtual_frame_states_payload

        return _normalise_frame_states_payload(
            await virtual_frame_states_payload(redis, frame)
        )
    try:
        return _normalise_frame_states_payload(
            await _forward_frame_request(frame, redis, path="/states")
        )
    except HTTPException:
        state = await _forward_frame_request(frame, redis, path="/state")
        return _normalise_frame_states_payload(state)


async def _refresh_frame_states_cache(
    frame_id: int,
    cache_key: str,
    lock_key: str,
    invalidated_key: str,
    started_at: float,
) -> None:
    redis = create_redis_connection()
    db = SessionLocal()
    completed = False
    try:
        frame = db.get(Frame, frame_id)
        if frame is None:
            return
        if is_queued_embedded_frame(frame) and frame_is_asleep(frame) and not is_thin_client_frame(frame):
            # Asleep by its own forecast: nothing answers, and the cache holds
            # what the frame reported on its last pull (embedded_commands.py).
            completed = True
            return
        state_record = await _load_frame_states(redis, frame)
        invalidated_at = await redis.get(invalidated_key)
        if invalidated_at:
            invalidated_at = (
                invalidated_at.decode()
                if isinstance(invalidated_at, bytes)
                else invalidated_at
            )
            with contextlib.suppress(TypeError, ValueError):
                if float(invalidated_at) > started_at:
                    completed = True
                    return
        await _write_frame_states_cache(redis, cache_key, state_record)
        if state_record.get("sceneId"):
            await redis.set(f"frame:{frame.id}:active_scene", state_record["sceneId"])
        completed = True
    except Exception as exc:
        cached = await _read_frame_states_cache(redis, cache_key)
        fallback_record = _normalise_frame_states_payload(cached)
        if not fallback_record.get("sceneId"):
            fallback_record["sceneId"] = await _active_scene_id_from_cache(redis, frame_id)
        await _write_frame_states_cache(
            redis,
            cache_key,
            {
                **fallback_record,
                "error": str(exc) or exc.__class__.__name__,
            },
        )
        completed = True
    finally:
        if completed:
            with contextlib.suppress(Exception):
                await redis.delete(lock_key)
        db.close()
        await close_redis_connection(redis)


async def _schedule_frame_states_cache_refresh(
    redis: Redis,
    frame_id: int,
    cache_key: str,
    lock_key: str,
) -> bool:
    invalidated_key = _frame_states_cache_invalidated_key(frame_id)
    started_at = time.time()
    acquired = await redis.set(
        lock_key,
        "1",
        ex=FRAME_STATES_CACHE_LOCK_SECONDS,
        nx=True,
    )
    if acquired:
        _schedule_detached_refresh(
            _refresh_frame_states_cache(
                frame_id,
                cache_key,
                lock_key,
                invalidated_key,
                started_at,
            )
        )
    return True


def _frame_states_cache_meta(
    *,
    cached: bool,
    refreshing: bool,
    fetched_at: float | None,
    error: str | None = None,
) -> dict[str, Any]:
    retry_after = (
        FRAME_STATES_CACHE_FAILURE_RETRY_AFTER_SECONDS
        if error
        else FRAME_STATES_CACHE_RETRY_AFTER_SECONDS
    )
    return {
        "cached": cached,
        "refreshing": refreshing,
        "fetched_at": fetched_at,
        "refresh_after": FRAME_STATES_CACHE_REFRESH_AFTER_SECONDS,
        "retry_after": retry_after,
        **({"error": error} if error else {}),
    }


async def _active_scene_id_from_cache(redis: Redis, frame_id: int) -> str:
    """The last scene this frame is known to show. Never asks the device:
    callers run per frame on the frames list."""
    active_scene = await redis.get(f"frame:{frame_id}:active_scene")
    if active_scene:
        return active_scene.decode() if isinstance(active_scene, bytes) else str(active_scene)
    # The key used to expire after five minutes; the states cache outlives it
    # and names the scene it was read for. Backfill so this runs once.
    cached = await _read_frame_states_cache(redis, _frame_states_cache_key(frame_id))
    scene_id = _normalise_frame_states_payload(cached)["sceneId"] if cached else ""
    if scene_id:
        await redis.set(f"frame:{frame_id}:active_scene", scene_id, nx=True)
    return scene_id


async def _remote_file_md5(
    db: Session,
    redis: Redis,
    frame: Frame,
    remote_path: str,
) -> Tuple[str, bool]:
    """
    Return (md5, exists). Prefer the websocket remote, fall back to SSH.
    """
    if await _use_remote(frame, redis):
        resp = await file_md5_on_frame(frame.id, remote_path, redis=redis)
        return resp.get("md5", ""), bool(resp.get("exists", False))

    ssh = await get_ssh_connection(db, redis, frame)
    try:
        md5_out: list[str] = []
        response = await exec_command(
            db,
            redis,
            frame,
            ssh,
            f"md5sum {shlex.quote(remote_path)}",
            output=md5_out,
            log_output=False,
            raise_on_error=False,
        )
        if response != 0:
            return "", False
        txt = "".join(md5_out).strip()
        if not txt:
            return "", False
        return txt.split()[0], True
    finally:
        await remove_ssh_connection(db, redis, ssh, frame)


async def _remote_download_file(
    db: Session,
    redis: Redis,
    frame: Frame,
    remote_path: str,
) -> bytes:
    """
    Download *remote_path* – remote first, SSH SCP otherwise.
    """
    if await _use_remote(frame, redis):
        return await file_read_on_frame(frame.id, remote_path, redis=redis)

    ssh = await get_ssh_connection(db, redis, frame)
    try:
        with NamedTemporaryFile(delete=False) as tmp:
            tmp_name = tmp.name
        await asyncssh.scp((ssh, shlex.quote(remote_path)), tmp_name, recurse=False)
        with open(tmp_name, "rb") as fh:
            data = fh.read()
        os.remove(tmp_name)
        return data
    finally:
        await remove_ssh_connection(db, redis, ssh, frame)


# ---------------------------------------------------------------------------
#   📡  Endpoints
# ---------------------------------------------------------------------------


_LATEST_LOG_AT_UNSET = object()


def _frame_activity_log_filter():
    return Log.type.in_(FRAME_ACTIVITY_LOG_TYPES)


def _frame_to_response_dict(
    frame: Frame, latest_log_at: datetime | None | object = _LATEST_LOG_AT_UNSET
) -> dict[str, Any]:
    data = frame.to_dict()
    if (frame.mode or "rpios") == "embedded":
        # The flash layout + on-device memory plan the deploy drawer draws.
        # Derived, never stored: the frame row carries no build state.
        try:
            layout = embedded_firmware_layout_for_frame(frame)
        except ValueError:
            layout = None
        embedded = {key: value for key, value in (data.get("embedded") or {}).items() if key != "firmware"}
        if layout:
            embedded["layout"] = layout
        data["embedded"] = embedded
    if latest_log_at is not _LATEST_LOG_AT_UNSET:
        data["last_log_at"] = (
            latest_log_at.replace(tzinfo=timezone.utc).isoformat() if isinstance(latest_log_at, datetime) else None
        )
    return data


def _sync_hint_response_value(headers: dict[str, str], name: str) -> str | None:
    value = headers.get(name) or headers.get(name.lower())
    return value or None


def _frame_sync_hint_from_headers(headers: dict[str, str]) -> dict[str, Any] | None:
    changed = _sync_hint_response_value(headers, "X-FrameOS-Sync-Changed")
    if changed not in ("0", "1"):
        return None
    return {
        "has_changes": changed == "1",
        "checked_at": _sync_hint_response_value(headers, "X-FrameOS-Sync-Checked-At"),
        "current_revision": _sync_hint_response_value(headers, "X-FrameOS-Sync-Revision"),
        "deployed_revision": _sync_hint_response_value(headers, "X-FrameOS-Deployed-Revision"),
        "frame_config_modified_at": _sync_hint_response_value(headers, "X-FrameOS-Frame-Config-Modified-At"),
        "scenes_modified_at": _sync_hint_response_value(headers, "X-FrameOS-Scenes-Modified-At"),
        "last_successful_deploy_at": _sync_hint_response_value(
            headers, "X-FrameOS-Last-Successful-Deploy-At"
        ),
    }


async def _frame_sync_hint_for_response(redis: Redis, frame_id: int) -> dict[str, Any] | None:
    return _frame_sync_hint_from_headers(await read_frame_sync_hint_headers(redis, frame_id))


async def _frame_to_api_response_dict(
    frame: Frame,
    redis: Redis,
    latest_log_at: datetime | None | object = _LATEST_LOG_AT_UNSET,
    *,
    request: Request | None = None,
) -> dict[str, Any]:
    data = _frame_to_response_dict(frame, latest_log_at)
    sync_hint = await _frame_sync_hint_for_response(redis, frame.id)
    if sync_hint:
        data["frame_sync_hint"] = sync_hint
    if request is not None and request_token_is_read_only(request):
        # "May look" is not "may log in to the frame": a read-only token gets
        # the frame without its SSH password, keys, admin login and Wi-Fi
        # passphrases (the leaves app/utils/frame_secrets names).
        data = redact_frame_secrets(data)
        for key in TOP_LEVEL_SECRET_KEYS:
            data.setdefault(key, None)  # the response schema wants the keys
    return data


@api_project.get("/frames", response_model=FramesListResponse)
async def api_frames_list(
    request: Request, db: Session = Depends(get_db), redis: Redis = Depends(get_redis)
):
    project_id = current_project_id()
    frames = db.query(Frame).filter_by(project_id=project_id).all()
    latest_logs = dict(
        db.query(Log.frame_id, func.max(Log.timestamp))
        .filter(Log.project_id == project_id)
        .filter(_frame_activity_log_filter())
        .group_by(Log.frame_id)
        .all()
    )
    # Local import: the mypy baseline pins a frames.py message by line
    # number (tools/mypy_gate.py), so nothing new goes above it.
    from app.utils.frame_commands import pending_command_types_by_frame, scene_preview_info

    pending_types = pending_command_types_by_frame(db, project_id)
    frame_items = []
    for f in frames:
        data = await _frame_to_api_response_dict(f, redis, latest_logs.get(f.id), request=request)
        data["pending_command_types"] = pending_types.get(int(f.id), [])
        data["scene_preview"] = scene_preview_info(db, f)
        data["active_scene_id"] = await _active_scene_id_from_cache(redis, f.id)
        data["active_connections"] = await number_of_connections_for_frame(redis, f.id)
        frame_items.append(data)
    return {"frames": frame_items}


@api_project.get("/frames/{id:int}/state", response_model=FrameStateResponse)
async def api_frame_get_state(
    id: int, db: Session = Depends(get_db), redis: Redis = Depends(get_redis)
):
    frame = _project_frame(db, id) or _not_found()
    # A virtual frame and a frame the backend renders for answer from the
    # backend's own store: the board's runtime holds what is left from before.
    if is_virtual_frame(frame) or is_thin_client_frame(frame):
        from .virtual_frame import virtual_frame_states_payload

        payload = await virtual_frame_states_payload(redis, frame)
        scene_id = payload["sceneId"]
        return {"sceneId": scene_id, "state": payload["states"].get(scene_id) or {}}
    state = await _forward_frame_request(
        frame,
        redis,
        path="/state",
        cache_key=_frame_state_cache_key(frame.id),
    )
    if isinstance(state, dict) and state.get("sceneId"):
        await redis.set(f"frame:{frame.id}:active_scene", state["sceneId"])
    return state


@api_project.get("/frames/{id:int}/states", response_model=FrameStateResponse)
async def api_frame_get_states(
    id: int,
    refresh: bool = Query(False),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    # Virtual frames and frames the backend renders for answer from the
    # backend's own state store — nothing to poll, so no cache/background-
    # refresh dance.
    if is_virtual_frame(frame) or is_thin_client_frame(frame):
        state_record = await _load_frame_states(redis, frame)
        return {
            **state_record,
            "cache": _frame_states_cache_meta(
                cached=False,
                refreshing=False,
                fetched_at=time.time(),
            ),
        }
    cache_key = _frame_states_cache_key(frame.id)
    lock_key = _frame_states_cache_lock_key(frame.id)
    cached = await _read_frame_states_cache(redis, cache_key)

    if cached is not None:
        fetched_at = float(cached.get("fetched_at") or 0)
        cache_error = cached.get("error") if isinstance(cached.get("error"), str) else None
        refresh_after = (
            FRAME_STATES_CACHE_FAILURE_RETRY_AFTER_SECONDS
            if cache_error
            else FRAME_STATES_CACHE_REFRESH_AFTER_SECONDS
        )
        refreshing = refresh or time.time() - fetched_at >= refresh_after
        if refreshing:
            refreshing = await _schedule_frame_states_cache_refresh(
                redis,
                frame.id,
                cache_key,
                lock_key,
            )
        state_record = _normalise_frame_states_payload(cached)
        if state_record.get("sceneId"):
            await redis.set(f"frame:{frame.id}:active_scene", state_record["sceneId"])
        return {
            **state_record,
            "cache": _frame_states_cache_meta(
                cached=True,
                refreshing=refreshing,
                fetched_at=fetched_at,
                error=cache_error,
            ),
        }

    # The scene known before the refresh starts: read after, it races the
    # refresh's own write of the active scene.
    scene_id = await _active_scene_id_from_cache(redis, frame.id)
    refreshing = await _schedule_frame_states_cache_refresh(
        redis,
        frame.id,
        cache_key,
        lock_key,
    )
    return {
        "sceneId": scene_id,
        "states": {},
        "cache": _frame_states_cache_meta(
            cached=False,
            refreshing=refreshing,
            fetched_at=None,
        ),
    }


async def _uploaded_scenes_payload(frame: Frame, redis: Redis, answer: Any) -> dict[str, Any]:
    """What `/getUploadedScenes` answered, as this route serves it: the scenes
    the frame was handed, whole, and the one it shows as `sceneId` when it
    says. A Pi answers `{"scenes": [<scene>, …]}` (web_routes.nim). An ESP32
    answers its scene status under that key, `{"scenes": {"loaded",
    "available", "currentSceneId", …, "scenes": [{"id", "name",
    "refreshInterval"}, …]}}` (fos_http.c `uploaded_scenes_get_handler`):
    names without nodes, nothing to show or install (the drawer installs what
    this lists), so the scene it shows is read whole through its one-scene
    route instead, and none is listed when that cannot be read."""
    scenes = answer.get("scenes") if isinstance(answer, dict) else None
    if isinstance(scenes, dict):
        scene_id = scenes.get("currentSceneId")
        if not isinstance(scene_id, str) or not scene_id:
            return {"scenes": []}
        try:
            shown = await read_board_scene(frame, redis, _fetch_frame_http_bytes, scene_id)
        except (SceneImportError, HTTPException):
            # A firmware without the route (404), a board gone to sleep.
            return {"sceneId": scene_id, "scenes": []}
        return {"sceneId": scene_id, "scenes": [shown]}
    payload: dict[str, Any] = {
        "scenes": [scene for scene in scenes if isinstance(scene, dict)] if isinstance(scenes, list) else []
    }
    if isinstance(answer, dict) and isinstance(answer.get("sceneId"), str):
        payload["sceneId"] = answer["sceneId"]
    return payload


@api_project.get(
    "/frames/{id:int}/uploaded_scenes", response_model=FrameUploadedScenesResponse
)
async def api_frame_get_uploaded_scenes(
    id: int, db: Session = Depends(get_db), redis: Redis = Depends(get_redis)
):
    frame = _project_frame(db, id) or _not_found()
    answer = await _forward_frame_request(
        frame,
        redis,
        path="/getUploadedScenes",
        cache_key=_frame_uploaded_scenes_cache_key(frame.id),
    )
    payload = await _uploaded_scenes_payload(frame, redis, answer)
    if payload.get("sceneId") and not is_thin_client_frame(frame):
        await redis.set(f"frame:{frame.id}:active_scene", payload["sceneId"])
    return payload


@api_project.get("/frames/{id:int}/ping", response_model=FramePingResponse)
async def api_frame_ping(
    id: int,
    mode: str = Query("icmp"),
    path: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()

    mode_normalised = (mode or "").strip().lower()
    if mode_normalised not in {"icmp", "http"}:
        _bad_request("Ping mode must be 'icmp' or 'http'")

    if not is_safe_host(frame.frame_host):
        raise HTTPException(status_code=400, detail="Unsafe frame host")
    await assert_target_allowed(frame.frame_host, what="Frame host")

    if mode_normalised == "icmp":
        ok, elapsed_ms, message = await _icmp_ping_host(frame.frame_host)
        return FramePingResponse(
            ok=ok,
            mode="icmp",
            target=frame.frame_host,
            elapsed_ms=elapsed_ms,
            status=None,
            message=message,
        )

    ping_path = (path or "/ping").strip() or "/ping"
    if not ping_path.startswith("/"):
        ping_path = f"/{ping_path}"
    if len(ping_path) > 512:
        _bad_request("Ping path is too long")

    scheme, port = _frame_scheme_port(frame)
    display_target = f"{scheme}://{frame.frame_host}:{port}{ping_path}"
    started = time.perf_counter()

    try:
        status, body, _hdrs = await _fetch_frame_http_bytes(
            frame, redis, path=ping_path, method="GET"
        )
        elapsed_ms = (time.perf_counter() - started) * 1000
        # Only a success body is worth showing; an error page from whatever
        # answered on that address is not reflected back to the browser.
        message = (_format_body_preview(body) if 200 <= status < 300 else "") or f"HTTP {status}"
        return FramePingResponse(
            ok=200 <= status < 400,
            mode="http",
            target=display_target,
            elapsed_ms=elapsed_ms,
            status=status,
            message=message,
        )
    except HTTPException as exc:
        elapsed_ms = (time.perf_counter() - started) * 1000
        detail = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
        return FramePingResponse(
            ok=False,
            mode="http",
            target=display_target,
            elapsed_ms=elapsed_ms,
            status=None,
            message=_truncate_text(detail),
        )
    except Exception as exc:
        elapsed_ms = (time.perf_counter() - started) * 1000
        return FramePingResponse(
            ok=False,
            mode="http",
            target=display_target,
            elapsed_ms=elapsed_ms,
            status=None,
            message=_truncate_text(str(exc)),
        )


# How long an event route waits for an awake frame's ack, so the workspace
# can say "applied" rather than "queued" when it was.
EMBEDDED_EVENT_WAIT_SECONDS = 4.0
# A preview on an awake frame takes a nudge, the scenes pull and a second
# commands pull that reports holding them: a deploy's wait, not a switch's.
EMBEDDED_PREVIEW_WAIT_SECONDS = 20.0


def _embedded_event_command(frame: Frame, event: str, body: Any) -> tuple[str, dict[str, Any], str | None] | None:
    """The queue verb an event becomes for an ESP32, from the contract's
    `cloud` column (events_contract_gen.CLOUD_EVENT_ROUTE_VERBS — the same
    table the cloud's event route reads), or None for an event the queue
    does not carry (pushed straight to the device as before: a metrics
    request, turnOn/turnOff on a panel without power control). A name the
    contract does not know is a custom scene event. uploadScenes is not
    asked here: a preview is two rows (queue_embedded_scene_preview)."""
    payload = body if isinstance(body, dict) else {}
    route = CLOUD_EVENT_ROUTE_VERBS.get(event)
    if route is None:
        if event in CONTRACT_EVENTS:
            return None
        return "scene_event", {"name": event, "payload": payload}, None
    if route.get("eventRoute") is False:
        return None
    profiles = route.get("profiles")
    if isinstance(profiles, list) and "esp32" not in profiles:
        return None
    verb = route.get("verb")
    if verb == "set_current_scene":
        scene_id = payload.get("sceneId")
        if not isinstance(scene_id, str) or not scene_id:
            return None
        command: dict[str, Any] = {"scene_id": scene_id}
        state = payload.get("state")
        if isinstance(state, dict) and state:
            command["state"] = state
        return verb, command, _scene_name(frame, scene_id)
    if verb == "scene_event":
        return verb, {"name": event, "payload": payload}, None
    if verb == "render":
        return verb, {}, None
    return None


def _scene_name(frame: Frame, scene_id: str) -> str | None:
    for scene in frame.scenes or []:
        if isinstance(scene, dict) and scene.get("id") == scene_id:
            name = scene.get("name")
            return name if isinstance(name, str) and name else None
    return None


async def _log_virtual_scene_event(
    db: Session, redis: Redis, frame: Frame, event: str, scene_id: str | None, payload: Any
) -> None:
    """The `event:<name>` log line a device's dispatcher writes when it takes
    a scene event, for a virtual frame (which has no dispatcher): the log
    shows the switch and its state next to the render it caused, and the
    workspace reloads the Control panel's state on it
    (`sceneStateChangedLogEvents`). Origin `http:admin` is the backend's own
    (docs/events-contract.json)."""
    line: dict[str, Any] = {"event": f"event:{event}", "origin": "http:admin"}
    if scene_id:
        line["sceneId"] = scene_id
    if isinstance(payload, dict):
        line["payload"] = payload
    await log(db, redis, int(frame.id), "webhook", json.dumps(line, separators=(",", ":")))


@api_project.post("/frames/{id:int}/event/{event}")
async def api_frame_event(
    id: int,
    event: str,
    request: Request,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    body = await (
        request.json()
        if request.headers.get("content-type") == "application/json"
        else request.body()
    )
    return await dispatch_frame_event(db, redis, frame, event, body)


async def dispatch_frame_event(db: Session, redis: Redis, frame: Frame, event: str, body: Any) -> Any:
    """Hand a scene event or command to a frame the way its kind takes it: a
    virtual frame renders it here, a thin client has it stored for its next
    pull, an ESP32 gets it queued, a Pi is told over its HTTP API. The route
    above is one caller; the Home Assistant sync (app/ha) is the other, so a
    switch flipped in Home Assistant goes exactly where the editor's button
    goes. Raises HTTPException as the route would; needs no request or
    project context."""
    scenes = None
    if event == "uploadScenes":
        scenes, body = _normalize_upload_scenes_payload(body)
        scene_id = body.get("sceneId")
        _validate_upload_scenes_payload(scenes, scene_id)
    # Virtual frames have no device to forward to: every event reduces to
    # "note the scene choice and state, render the image, done".
    if is_virtual_frame(frame):
        from .virtual_frame import (
            apply_virtual_scene_state,
            refresh_virtual_frame_image,
            resolve_virtual_scene_id,
        )

        scene_id = body.get("sceneId") if isinstance(body, dict) else None
        scene_id = scene_id if isinstance(scene_id, str) else None
        if event in {"setCurrentScene", "setSceneState"}:
            state = body.get("state") if isinstance(body, dict) else None
            if isinstance(state, dict) and state:
                target_scene = await resolve_virtual_scene_id(redis, frame, scene_id)
                await apply_virtual_scene_state(redis, frame, target_scene, state)
            await _log_virtual_scene_event(db, redis, frame, event, scene_id, body)
        if event in {"setCurrentScene", "setSceneState", "uploadScenes"}:
            await _mark_frame_states_cache_stale(redis, frame, scene_id=scene_id)
        # uploadScenes = preview-on-frame: render the posted (possibly
        # unsaved) scenes without persisting them.
        upload = scenes if event == "uploadScenes" else None
        await refresh_virtual_frame_image(
            db, redis, frame, scenes_override=upload, scene_id=scene_id
        )
        return "OK"
    # A thin client (ESP32-C3, classic ESP32, Pico) renders nothing itself and
    # keeps no scene state: the backend is its runtime, as for a virtual frame.
    # The scene choice and its state go into the store the next render pull is
    # seeded from BEFORE the event reaches the device (queued or pushed): the
    # device re-renders on it, and that pull must already see them.
    if is_thin_client_frame(frame) and event in {"setCurrentScene", "setSceneState"} and isinstance(body, dict):
        from .virtual_frame import apply_virtual_scene_state, resolve_virtual_scene_id

        scene_id = body.get("sceneId")
        scene_id = scene_id if isinstance(scene_id, str) and scene_id else None
        state = body.get("state")
        if isinstance(state, dict) and state:
            target_scene = await resolve_virtual_scene_id(redis, frame, scene_id)
            await apply_virtual_scene_state(redis, frame, target_scene, state)
        if event == "setCurrentScene" and scene_id:
            await redis.set(f"frame:{frame.id}:active_scene", scene_id)
    if is_thin_client_frame(frame) and not is_queued_embedded_frame(frame) and isinstance(body, dict):
        # Nothing is queued for a board that pulls no queue (the Pico): a
        # preview is what its render pull runs until a deploy or a switch.
        from .embedded_device import clear_thin_client_preview, set_thin_client_preview

        if event == "uploadScenes":
            preview_scene_id = body.get("sceneId")
            preview_scene_id = preview_scene_id if isinstance(preview_scene_id, str) and preview_scene_id else None
            preview_state = body.get("state")
            await set_thin_client_preview(
                redis, frame, scenes or [], preview_scene_id, preview_state if isinstance(preview_state, dict) else None
            )
        elif event == "setCurrentScene":
            await clear_thin_client_preview(redis, frame)
    # A scene event for a thin client (a custom event, a `button` said over
    # HTTP; what the contract's `cloud` column sends as `scene_event`): the
    # board has no runtime to hand it to, so it waits for the board's next
    # render pull, which runs it in the scene before drawing. The board is
    # only asked to pull. `setSceneState` is in the store already (above).
    held_for_pull = False
    if is_thin_client_frame(frame) and event != "setSceneState":
        scene_event = _embedded_event_command(frame, event, body)
        if scene_event is not None and scene_event[0] == "scene_event":
            from .embedded_device import hold_thin_client_event

            await hold_thin_client_event(redis, frame, scene_event[1]["name"], scene_event[1]["payload"])
            held_for_pull = True
    # An ESP32 is a fresh boot on every wake and cannot be pushed to while
    # it sleeps: the event goes on its command queue, the cloud way, and the
    # answer says whether the frame has already taken it or still will.
    if is_queued_embedded_frame(frame):
        if event == "uploadScenes":
            from app.utils.embedded_commands import queue_embedded_scene_preview

            preview_scene_id = body.get("sceneId") if isinstance(body, dict) else None
            return await queue_embedded_scene_preview(
                db,
                redis,
                frame,
                scenes or [],
                preview_scene_id if isinstance(preview_scene_id, str) and preview_scene_id else None,
                wait_seconds=EMBEDDED_PREVIEW_WAIT_SECONDS,
            )
        # A held event's board (an ESP32-C3) only has to pull.
        queued = ("render", {}, None) if held_for_pull else _embedded_event_command(frame, event, body)
        if queued is not None:
            command_type, payload, detail = queued
            outcome = await queue_embedded_command(
                db, redis, frame, command_type, payload, detail=detail, wait_seconds=EMBEDDED_EVENT_WAIT_SECONDS
            )
            if outcome["status"] == "failed":
                raise HTTPException(
                    status_code=HTTPStatus.BAD_GATEWAY,
                    detail=f"The frame refused {event}: {outcome.get('error')}",
                )
            return outcome
    if event == "uploadScenes" and isinstance(body, dict):
        # Preview-on-frame: the editor's scenes as this frame's runtime reads
        # them (utils/retired_apps.py).
        from app.utils.retired_apps import frame_runtime_version, scenes_for_frame

        body = {**body, "scenes": scenes_for_frame(scenes, frame_runtime_version(frame))}
    # For a thin client without the queue (the Pico) these only ask it to
    # render now: the change is already in the store its pull reads (above).
    # A board that does not answer (asleep on battery, between networks)
    # shows it on its next pull, which is the queued answer, not an error.
    thin_push = (
        (held_for_pull or event in {"setCurrentScene", "setSceneState", "uploadScenes", "render"})
        and is_thin_client_frame(frame)
        and not is_queued_embedded_frame(frame)
    )
    try:
        if thin_push:
            # What it is asked is a render: the switch, the state, the
            # previewed scenes and the event stay here, where its scenes run
            # (docs/server-rendering.md "Nothing to keep on the board").
            await _forward_frame_request(frame, redis, path="/event/render", method="POST", json_body={})
        else:
            await _forward_frame_request(
                frame, redis, path=f"/event/{event}", method="POST", json_body=body
            )
        if event in {"setCurrentScene", "setSceneState", "uploadScenes"}:
            scene_id = body.get("sceneId") if isinstance(body, dict) else None
            await _mark_frame_states_cache_stale(
                redis,
                frame,
                scene_id=scene_id if isinstance(scene_id, str) else None,
            )
        return "OK"
    except (HTTPException, RuntimeError) as exc:
        detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
        if thin_push:
            await log(
                db, redis, int(frame.id), "stdinfo",
                f"The frame did not answer {event} ({detail}); it shows the change on its next render",
            )
            return {"status": "queued", "applied": False, "command": None}
        await log(db, redis, int(frame.id), "stderr", f"Error on frame event {event}: {detail}")
        raise exc


# The Nim → interpreted converter lives on the cloud (docs/nim-to-js-conversion.md);
# its API is public, so a self-hosted backend simply forwards the scene and hands
# the converted one back for the editor to apply. The backend's own OpenAI key
# (Settings → OpenAI) rides along when set, so the model pass is paid for by the
# operator rather than the cloud's shared budget. Body: optional {"scene": …} —
# the editor's unsaved copy, which wins over the stored frame.scenes entry.
CONVERTER_TIMEOUT_SECONDS = 320.0


def _converter_url() -> str:
    from app.utils.cloud_link import DEFAULT_CLOUD_PROVIDER_URL, default_cloud_provider_url

    provider = default_cloud_provider_url() or DEFAULT_CLOUD_PROVIDER_URL
    return f"{provider.rstrip('/')}/api/scenes/convert"


async def _post_to_converter(url: str, payload: dict) -> tuple[int, dict]:
    """One request to the cloud converter: (status, json). Patched in tests."""
    async with httpx.AsyncClient(timeout=CONVERTER_TIMEOUT_SECONDS) as client:
        response = await client.post(url, json=payload)
    try:
        content = response.json()
    except ValueError:
        content = {"error": "invalid_converter_reply", "detail": response.text[:500]}
    return response.status_code, content if isinstance(content, dict) else {"error": "invalid_converter_reply"}


@api_project.post("/frames/{id:int}/scenes/{scene_id}/convert")
async def api_frame_scene_convert(
    id: int,
    scene_id: str,
    request: Request,
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    body: dict = {}
    if request.headers.get("content-type", "").startswith("application/json"):
        parsed = await request.json()
        body = parsed if isinstance(parsed, dict) else {}
    scene = body.get("scene") if isinstance(body.get("scene"), dict) else None
    if scene is None:
        scene = next(
            (s for s in (frame.scenes or []) if isinstance(s, dict) and s.get("id") == scene_id),
            None,
        )
    if scene is None:
        raise HTTPException(status_code=404, detail="Scene not found")
    payload: dict = {"scene": scene}
    openai_settings = get_settings_dict(db, project_id=current_project_id()).get("openAI", {})
    api_key = openai_settings.get("backendApiKey") if isinstance(openai_settings, dict) else None
    if isinstance(api_key, str) and api_key.strip():
        payload["openaiApiKey"] = api_key.strip()
    try:
        status, content = await _post_to_converter(_converter_url(), payload)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Could not reach the FrameOS Cloud converter: {exc}")
    return JSONResponse(status_code=status, content=content)


@api_project.post("/frames/{id:int}/upload_scenes")
async def api_frame_upload_scenes(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    body = await (
        request.json()
        if request.headers.get("content-type") == "application/json"
        else request.body()
    )
    scenes, body = _normalize_upload_scenes_payload(body)
    scene_id = body.get("sceneId")
    _validate_upload_scenes_payload(scenes, scene_id)
    # The editor's scenes, as this frame's runtime has to receive them (an
    # older one gets data/immich back: utils/retired_apps.py).
    from app.utils.retired_apps import frame_runtime_version, scenes_for_frame

    body = {**body, "scenes": scenes_for_frame(scenes, frame_runtime_version(frame))}
    try:
        await _forward_frame_request(
            frame, redis, path="/uploadScenes", method="POST", json_body=body
        )
        await _mark_frame_states_cache_stale(
            redis,
            frame,
            scene_id=scene_id if isinstance(scene_id, str) else None,
        )
        return "OK"
    except HTTPException as exc:
        await log(
            db,
            redis,
            id,
            "stderr",
            f"Error on upload scenes request: {exc.detail}",
        )
        raise exc
    except RuntimeError as exc:
        await log(db, redis, id, "stderr", f"Error on upload scenes request: {str(exc)}")
        raise exc


@api_project.post("/frames/{id:int}/download_build_zip")
async def api_frame_local_build_zip(                 # noqa: D401
    id: int,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()

    # Locate Nim (needed only for path checks inside helpers)
    try:
        nim_path = find_nim_v2()
    except Exception as exc:
        raise HTTPException(
            status_code=HTTPStatus.INTERNAL_SERVER_ERROR,
            detail=f"Unable to locate Nim installation: {exc}",
        )

    # Workspace ────────────────────────────────────────────────────────────
    with tempfile.TemporaryDirectory() as tmp:
        deployer = FrameDeployer(db, redis, frame, nim_path, tmp)
        source_dir = deployer.create_local_source_folder(tmp)

        # Apply all frame‑specific code generation (scenes, drivers, …)
        await deployer.make_local_modifications(source_dir, compilation_mode=frame_compilation_mode(frame))
        await copy_custom_fonts_to_local_source_folder(db, source_dir, frame.project_id)

        # Package → .zip
        zip_path = os.path.join(tmp, f"frameos_{deployer.build_id}.zip")
        with zipfile.ZipFile(
            zip_path,
            "w",
            compression=zipfile.ZIP_DEFLATED,
            strict_timestamps=False,   # 🚩 allow < 1980 timestamps
        ) as zf:
            for root, _dirs, files in os.walk(source_dir):
                for file in files:
                    full = os.path.join(root, file)
                    arc  = os.path.relpath(full, source_dir)
                    zf.write(full, arc)

        # --- read once *before* tmp dir vanishes ---------------------------
        async with aiofiles.open(zip_path, "rb") as fh:
            zip_bytes = await fh.read()

        async def sender():
            # stream from an in‑memory view – no filesystem dependency
            yield zip_bytes

        safe_name = (frame.name or "frame").replace(" ", "_").replace("/", "_")
        filename  = f"{safe_name}_{deployer.build_id}.zip"
        headers   = {
            "Content-Disposition": (
                f'attachment; filename="{_ascii_safe(filename)}"'
            )
        }
        return StreamingResponse(sender(), headers=headers, media_type="application/zip")


@api_project.post("/frames/{id:int}/download_c_source_zip")
async def api_frame_local_c_source_zip(
    id: int,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()

    try:
        nim_path = find_nim_v2()
    except Exception as exc:
        raise HTTPException(
            status_code=HTTPStatus.INTERNAL_SERVER_ERROR,
            detail=f"Unable to locate Nim installation: {exc}",
        )

    with tempfile.TemporaryDirectory() as tmp:
        deployer = FrameDeployer(db, redis, frame, nim_path, tmp)

        try:
            arch = await deployer.get_cpu_architecture()
        except Exception as exc:
            raise HTTPException(
                status_code=HTTPStatus.BAD_GATEWAY,
                detail=f"Unable to detect frame architecture: {exc}",
            )

        source_dir = deployer.create_local_source_folder(tmp)
        compilation_mode = frame_compilation_mode(frame)
        await deployer.make_local_modifications(source_dir, compilation_mode=compilation_mode)
        await copy_custom_fonts_to_local_source_folder(db, source_dir, frame.project_id)

        build_dir = os.path.join(tmp, f"build_{deployer.build_id}")
        os.makedirs(build_dir, exist_ok=True)
        await deployer.create_local_build_archive(build_dir, source_dir, arch, compilation_mode=compilation_mode)

        zip_path = os.path.join(tmp, f"frameos_{deployer.build_id}_c_source.zip")
        with zipfile.ZipFile(
            zip_path,
            "w",
            compression=zipfile.ZIP_DEFLATED,
            strict_timestamps=False,
        ) as zf:
            for root, _dirs, files in os.walk(build_dir):
                for file in files:
                    full = os.path.join(root, file)
                    arc = os.path.relpath(full, build_dir)
                    zf.write(full, arc)

        async with aiofiles.open(zip_path, "rb") as fh:
            zip_bytes = await fh.read()

    async def sender():
        yield zip_bytes

    safe_name = (frame.name or "frame").replace(" ", "_").replace("/", "_")
    filename = f"{safe_name}_{deployer.build_id}_c_source.zip"
    headers = {
        "Content-Disposition": (
            f'attachment; filename="{_ascii_safe(filename)}"'
        )
    }
    return StreamingResponse(sender(), headers=headers, media_type="application/zip")


@api_project.post("/frames/{id:int}/download_binary_zip")
async def api_frame_local_binary_zip(
    id: int,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()

    try:
        # Ensure Nim is available before attempting to build
        nim_path = find_nim_v2()
    except Exception as exc:
        raise HTTPException(
            status_code=HTTPStatus.INTERNAL_SERVER_ERROR,
            detail=f"Unable to locate Nim installation: {exc}",
        )

    with tempfile.TemporaryDirectory() as tmp:
        deployer = FrameDeployer(db, redis, frame, nim_path, tmp)
        builder = FrameBinaryBuilder(db=db, redis=redis, frame=frame, deployer=deployer, temp_dir=tmp)

        try:
            build_plan = await builder.plan_build(force_cross_compile=True)
            build_result = await builder.build(build_plan)
        except Exception as exc:
            raise HTTPException(
                status_code=HTTPStatus.INTERNAL_SERVER_ERROR,
                detail=f"Failed to build FrameOS binary: {exc}",
            ) from exc

        binary_path = build_result.binary_path
        if not binary_path:
            raise HTTPException(
                status_code=HTTPStatus.INTERNAL_SERVER_ERROR,
                detail="Cross compilation completed without producing a binary",
            )

        dist_dir = os.path.join(tmp, "dist")
        os.makedirs(dist_dir, exist_ok=True)
        bin_dir = os.path.join(dist_dir, "bin")
        os.makedirs(bin_dir, exist_ok=True)
        shutil.copy2(binary_path, os.path.join(bin_dir, "frameos"))
        if build_result.driver_library_paths:
            driver_dir = os.path.join(dist_dir, "drivers")
            os.makedirs(driver_dir, exist_ok=True)
            for driver_library_path in build_result.driver_library_paths:
                if not os.path.isfile(driver_library_path):
                    raise HTTPException(
                        status_code=HTTPStatus.INTERNAL_SERVER_ERROR,
                        detail=f"Shared driver library missing after build: {driver_library_path}",
                    )
                shutil.copy2(driver_library_path, os.path.join(driver_dir, os.path.basename(driver_library_path)))

        zip_path = os.path.join(tmp, f"frameos_{deployer.build_id}_binary.zip")
        with zipfile.ZipFile(
            zip_path,
            "w",
            compression=zipfile.ZIP_DEFLATED,
            strict_timestamps=False,
        ) as zf:
            for root, _dirs, files in os.walk(dist_dir):
                for file in files:
                    full = os.path.join(root, file)
                    relative = os.path.relpath(full, dist_dir)
                    arc = os.path.join("dist", relative)
                    zf.write(full, arc)

        async with aiofiles.open(zip_path, "rb") as fh:
            zip_bytes = await fh.read()

    async def sender():
        yield zip_bytes

    safe_name = (frame.name or "frame").replace(" ", "_").replace("/", "_")
    filename = f"{safe_name}_{deployer.build_id}_binary.zip"
    headers = {
        "Content-Disposition": (
            f'attachment; filename="{_ascii_safe(filename)}"'
        )
    }
    return StreamingResponse(sender(), headers=headers, media_type="application/zip")


def _assets_over_device_http(frame: Frame) -> bool:
    """Whether this frame's assets are reached through the device's own HTTP
    API rather than SSH/Remote: embedded boards (no shell by nature) and the
    Linux frames this backend reaches only over their admin API."""
    return _is_embedded_frame(frame) or not frame_has_shell_access(frame)


def _device_assets(frame: Frame):
    """Asset backend for frames without SSH: virtual frames keep assets on the
    backend disk, embedded frames proxy to the device HTTP API, and a Linux
    frame the backend reaches only over its admin API proxies to that. The
    three modules share the same function signatures."""
    if is_virtual_frame(frame):
        return virtual_assets
    if _is_embedded_frame(frame):
        return embedded_assets
    return admin_api_assets


# What a thumbnail may be served as. The bytes come from a device (its own
# thumbnail cache, or the original when it would not decode) and the request
# names a `filename` of the caller's choosing, so neither picks the type: an
# "image" that is really HTML, served as text/html from this origin, would
# run with the owner's session.
_THUMBNAIL_MEDIA_TYPES = frozenset({"image/png", "image/jpeg", "image/gif", "image/bmp", "image/webp"})


def _thumbnail_response(data: bytes, media_type: str | None = None) -> StreamingResponse:
    """One thumbnail body: a raster image type or the thumbnail default,
    never sniffed, and inert if a browser is pointed straight at it."""
    kind = (media_type or "").split(";", 1)[0].strip().lower()
    if kind not in _THUMBNAIL_MEDIA_TYPES:
        kind = THUMBNAIL_CONTENT_TYPE
    return StreamingResponse(
        io.BytesIO(data),
        media_type=kind,
        headers={"X-Content-Type-Options": "nosniff", "Content-Security-Policy": INERT_ASSET_CSP},
    )


async def _embedded_asset_file_response(
    redis: Redis,
    frame: Frame,
    *,
    full_path: str,
    rel_path: str,
    mode: str,
    filename: str,
    thumb: bool,
    storage: str = embedded_assets.ASSETS_STORAGE,
) -> StreamingResponse:
    """Serve one asset from an embedded frame by proxying the device HTTP API.

    Thumbnails are generated on the backend (the device does not resize) and
    cached in redis keyed by the md5 of the original bytes, mirroring the
    SSH/agent code path's `asset:thumb:{md5}` cache."""
    try:
        data, _device_content_type = await _device_assets(frame).download_asset(
            frame, redis, full_path, **_storage_kw(frame, storage)
        )
    except HTTPException as exc:
        if exc.status_code == HTTPStatus.NOT_FOUND and exc.detail != embedded_assets.STORAGE_UNAVAILABLE:
            raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Asset not found")
        raise

    if thumb:
        full_md5 = hashlib.md5(data).hexdigest()
        cache_key = f"asset:thumb:{full_md5}"
        if cached := await redis.get(cache_key):
            return _thumbnail_response(cached, "image/jpeg")
        thumb_data = await asyncio.to_thread(embedded_assets.thumbnail_jpeg, data)
        if thumb_data is None:
            # Undecodable image (or Pillow missing): serve the original bytes,
            # typed by the asset's own (image) extension, which the route
            # checked: never by the caller's `filename`.
            return _thumbnail_response(data, mimetypes.guess_type(rel_path)[0])
        await redis.set(cache_key, thumb_data, ex=86400 * 30)
        return _thumbnail_response(thumb_data, "image/jpeg")

    md5 = hashlib.md5(data).hexdigest()
    await redis.set(f"asset:{md5}", data, ex=86400 * 30)

    media_type = "application/octet-stream"
    if mode == "image":
        media_type = (
            mimetypes.guess_type(filename or rel_path)[0]
            or "application/octet-stream"
        )

    return StreamingResponse(
        io.BytesIO(data),
        media_type=media_type,
        headers=inert_asset_headers(media_type, filename, inline=mode != "download"),
    )


async def _admin_api_asset_file_response(
    redis: Redis,
    frame: Frame,
    *,
    full_path: str,
    rel_path: str,
    mode: str,
    filename: str,
    thumb: bool,
) -> StreamingResponse:
    """Serve one asset from a Linux frame reached over its admin API. The
    runtime renders thumbnails itself (PNG, cached under .thumbs/), so a
    thumb request asks for that instead of pulling the original."""
    try:
        data, device_content_type = await admin_api_assets.download_asset(frame, redis, full_path, thumb=thumb)
    except HTTPException as exc:
        if exc.status_code == HTTPStatus.NOT_FOUND:
            raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Asset not found")
        raise

    if thumb:
        return _thumbnail_response(data, device_content_type)

    md5 = hashlib.md5(data).hexdigest()
    await redis.set(f"asset:{md5}", data, ex=86400 * 30)

    media_type = "application/octet-stream"
    if mode == "image":
        media_type = mimetypes.guess_type(filename or rel_path)[0] or "application/octet-stream"

    return StreamingResponse(
        io.BytesIO(data),
        media_type=media_type,
        headers=inert_asset_headers(media_type, filename, inline=mode != "download"),
    )


# One SSH thumbnail at a time per frame: each one is an md5sum plus an scp
# on pooled connections, and a burst of them is what made sshd drop the
# connections (MaxStartups). Keyed by frame id, process-local.
_ssh_thumbnail_slots: dict[int, asyncio.Semaphore] = {}


def _ssh_thumbnail_slot(frame_id: int) -> asyncio.Semaphore:
    slot = _ssh_thumbnail_slots.get(frame_id)
    if slot is None:
        slot = asyncio.Semaphore(1)
        _ssh_thumbnail_slots[frame_id] = slot
    return slot


async def _ssh_thumbnail_response(
    db: Session,
    redis: Redis,
    frame: Frame,
    assets_path: str,
    full_path: str,
) -> StreamingResponse:
    """A thumbnail for a frame reached over SSH or the Remote: the original's
    md5 names a redis cache entry; a miss renders the preview here from the
    original (no image FrameOS ships has ImageMagick to run)."""
    # Per frame: two frames (two projects) may hold different files under one
    # path, and the md5 names the thumbnail that is served.
    md5_key = f"asset-md5:{frame.id}:{full_path}"
    cached_md5 = await redis.get(md5_key)
    if cached_md5:
        full_md5 = cached_md5.decode() if isinstance(cached_md5, bytes) else cached_md5
    else:
        full_md5, exists = await _remote_file_md5(db, redis, frame, full_path)
        if not full_md5:
            _bad_request("Invalid asset path")
        await redis.set(md5_key, full_md5, ex=86400 * 30)

    # Keyed by format as well as content: caches written before frames
    # generated PNGs hold JPEG bytes, and serving those under the PNG
    # media type below would hand the browser a lie.
    cache_key = f"asset:thumb:png:{full_md5}"
    if cached := await redis.get(cache_key):
        data = cached
    else:
        thumb_root = os.path.join(assets_path, ".thumbs")
        thumb_rel = full_md5 + THUMBNAIL_FILE_SUFFIX
        thumb_full = os.path.normpath(os.path.join(thumb_root, thumb_rel))

        try:
            data = await _remote_download_file(db, redis, frame, thumb_full)
            await redis.set(cache_key, data, ex=86400 * 30)
        except Exception:
            # The frame renders its own thumbnails now (Pixie, in-process),
            # so the fallback is no longer a shell on the device: no image
            # FrameOS ships has ImageMagick to run, and asking a frame for
            # a shell to resize a photo was never a fair trade. Pull the
            # original once and render the preview here.
            original = await _remote_download_file(db, redis, frame, full_path)
            try:
                data = await asyncio.to_thread(render_thumbnail_png, original)
            except Exception as exc:
                raise HTTPException(
                    status_code=HTTPStatus.INTERNAL_SERVER_ERROR,
                    detail=f"Could not generate a thumbnail: {exc}",
                ) from exc
            await redis.set(cache_key, data, ex=86400 * 30)

    return _thumbnail_response(data, THUMBNAIL_CONTENT_TYPE)


@api_open.get("/projects/{project_id}/frames/{id:int}/asset")
async def api_frame_get_asset(
    project_id: int,
    id: int,
    request: Request,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = await _public_project_frame(
        project_id=project_id,
        frame_id=id,
        request=request,
        db=db,
        authorization=authorization,
    )

    assets_path = frame.assets_path or "/srv/assets"
    rel_path = request.query_params.get("path") or _bad_request(
        "Path parameter is required",
    )
    mode = request.query_params.get("mode", "download")
    filename = request.query_params.get("filename", os.path.basename(rel_path))
    thumb = request.query_params.get("thumb") == "1"
    storage = _asset_storage(frame, request.query_params.get("storage"))

    full_path = os.path.normpath(os.path.join(assets_path, rel_path))
    # Trailing separator so "/srv/assets-other" can't pass as "/srv/assets",
    # matching the upload endpoints.
    normalized_assets_path = os.path.normpath(assets_path)
    if full_path != normalized_assets_path and not full_path.startswith(normalized_assets_path + os.sep):
        _bad_request("Invalid asset path")

    if thumb and os.path.splitext(rel_path)[1].lower() not in {
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".bmp",
        ".webp",
    }:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail="Not an image")

    if _is_embedded_frame(frame):
        return await _embedded_asset_file_response(
            redis,
            frame,
            full_path=full_path,
            rel_path=rel_path,
            mode=mode,
            filename=filename,
            thumb=thumb,
            storage=storage,
        )

    if not frame_has_shell_access(frame):
        return await _admin_api_asset_file_response(
            redis,
            frame,
            full_path=full_path,
            rel_path=rel_path,
            mode=mode,
            filename=filename,
            thumb=thumb,
        )

    if thumb:
        # The runtime renders and caches thumbnails itself (admin_api_assets:
        # one HTTP GET, PNG). It used to be SSH only here: an md5sum, an scp
        # of a cache file the runtime no longer writes under that name, then
        # an scp of the original — three fresh SSH connections per thumbnail,
        # five thumbnails at a time, which tripped sshd's MaxStartups and left
        # every thumbnail spinning into a 30 s timeout (2026-10-10, frame 35).
        # A frame whose admin session the backend holds answers over HTTP;
        # SSH is the fallback, one thumbnail at a time per frame.
        if _frame_admin_api_available(frame):
            try:
                data, device_content_type = await admin_api_assets.download_asset(
                    frame, redis, full_path, thumb=True
                )
                return _thumbnail_response(data, device_content_type)
            except HTTPException as exc:
                if exc.status_code == HTTPStatus.NOT_FOUND:
                    raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Asset not found")
            except Exception:
                pass
        async with _ssh_thumbnail_slot(frame.id):
            return await _ssh_thumbnail_response(db, redis, frame, assets_path, full_path)

    if await _use_remote(frame, redis):
        try:
            data = await file_read_on_frame(frame.id, full_path, redis=redis)
        except Exception:  # file_read returns RuntimeError on missing file
            raise HTTPException(
                status_code=HTTPStatus.NOT_FOUND, detail="Asset not found",
            )

        md5 = hashlib.md5(data).hexdigest()
        cache_key = f"asset:{md5}"
        await redis.set(cache_key, data, ex=86400 * 30)

    else:
        md5, exists = await _remote_file_md5(db, redis, frame, full_path)
        if not exists:
            raise HTTPException(
                status_code=HTTPStatus.NOT_FOUND, detail="Asset not found",
            )

        cache_key = f"asset:{md5}"
        if cached := await redis.get(cache_key):
            data = cached
        else:
            data = await _remote_download_file(db, redis, frame, full_path)
            await redis.set(cache_key, data, ex=86400 * 30)

    media_type = "application/octet-stream"
    if mode == "image":
        media_type = (
            mimetypes.guess_type(filename or rel_path)[0]
            or "application/octet-stream"
        )

    return StreamingResponse(
        io.BytesIO(data),
        media_type=media_type,
        headers=inert_asset_headers(media_type, filename, inline=mode != "download"),
    )


@api_project.get("/frames/{id:int}", response_model=FrameResponse)
async def api_frame_get(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")

    latest_log_at = (
        db.query(func.max(Log.timestamp))
        .filter_by(project_id=frame.project_id, frame_id=frame.id)
        .filter(_frame_activity_log_filter())
        .scalar()
    )
    from app.utils.frame_commands import pending_command_types, scene_preview_info

    data = await _frame_to_api_response_dict(frame, redis, latest_log_at, request=request)
    data["pending_command_types"] = pending_command_types(db, frame)
    # The scene the frame shows for now without holding it in its saved list
    # (the editor's "Preview on frame", the voice chat's picture): the
    # workspace draws it as a preview row, the one place it is otherwise
    # invisible.
    data["scene_preview"] = scene_preview_info(db, frame)
    active = await redis.get(f"frame:{frame.id}:active_connections")
    data["active_connections"] = int(active or 0)
    data["active_scene_id"] = await _active_scene_id_from_cache(redis, frame.id)
    return {"frame": data}


@api_project.get("/frames/{id:int}/scene_preview")
async def api_frame_scene_preview(id: int, db: Session = Depends(get_db)):
    """The scene the frame shows for now (frame.scene_preview), with its JSON,
    for the preview row's "Install": the workspace adds it to the saved list
    and pushes, so it stays. 404 when the frame shows no preview. The same
    route exists on the cloud (/api/frames/{id}/scene-preview)."""
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    from app.utils.frame_commands import scene_preview_info, scene_preview_scene

    info = scene_preview_info(db, frame)
    scene = scene_preview_scene(db, frame)
    if info is None or scene is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="The frame shows no preview")
    return {"preview": info, "scene": scene}


@api_project.delete("/frames/{id:int}/scene_preview")
async def api_frame_discard_scene_preview(id: int, db: Session = Depends(get_db), redis: Redis = Depends(get_redis)):
    """The preview row's "Discard": the preview is over, so the next scene
    push (the workspace deploys right after) carries nothing and the frame
    goes back to its saved scenes. 404 when the frame shows no preview. The
    same route exists on the cloud (DELETE /api/frames/{id}/scene-preview)."""
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    from app.utils.frame_commands import discard_scene_preview

    if not discard_scene_preview(db, frame):
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="The frame shows no preview")
    await log(db, redis, int(frame.id), "stdinfo", "Discarded the previewed scene; the saved scenes are pushed next")
    return {"ok": True}


@api_project.get("/frames/{id:int}/scene_preview_settings", dependencies=[Depends(require_session_credential)])
async def api_frame_scene_preview_settings(
    id: int,
    db: Session = Depends(get_db),
):
    """Settings (incl. app API keys) the in-browser wasm live preview needs to
    run this frame's scenes, assembled exactly like the config the device
    receives (get_frame_json). Project-authenticated: only returns secrets to a
    caller already authorized to view/edit them in the settings UI."""
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    frame_json = get_frame_json(db, frame)
    return {"settings": frame_json.get("settings") or {}}


# The largest upstream body the live-preview proxy relays (generated images
# are a few MB); the rest is dropped mid-stream instead of buffered.
PREVIEW_PROXY_MAX_RESPONSE_BYTES = 32 * 1024 * 1024
# The JSON envelope the preview posts (an image-edit request carries the
# image base64-encoded); anything larger is not a scene's HTTP call.
PREVIEW_PROXY_MAX_REQUEST_BYTES = 16 * 1024 * 1024


def _preview_proxy_allows_private(frame: Frame) -> bool:
    """Whether the live-preview HTTP proxy may reach private ranges for this
    frame's scenes: what the frame itself would reach
    (``preview_network_policy``). A frame managed by this backend has no
    local-network block, so a scene that fetches from a NAS or a Home
    Assistant on the LAN must preview the same way; a virtual frame only with
    its local network access on (#868). Loopback and link-local stay refused
    whatever the frame says: they are the backend host's own, and the proxy
    relays any method and headers."""
    return preview_network_policy(frame) != NETWORK_POLICY_PUBLIC


# `X-FrameOS-Proxy-Refused` on a 403 names the rule that refused the host, so
# the preview runtime (frameos/tools/wasm/frameos_library.js) can say why in
# the scene instead of handing it a bare 403: `local-network` is the frame's
# own switch (a private address the frame would reach with local network
# access on), `host` anything else (loopback, link-local, a name that does not
# resolve). The cloud's store/preview-proxy answers `public-only`.
PREVIEW_PROXY_REFUSED_HEADER = "X-FrameOS-Proxy-Refused"


async def _preview_proxy_refusal(host: str, *, allow_private: bool) -> str | None:
    """SSRF guard for the live-preview HTTP proxy, on the shared resolver-based
    check (app/utils/network.py): None when the host may be fetched, else the
    rule that refused it (``PREVIEW_PROXY_REFUSED_HEADER``). The connect is
    checked again with the same settings (guarded_transport)."""
    if not host:
        return "host"
    try:
        await check_target_host(host, allow_private=allow_private, allow_loopback=False)
    except TargetBlocked:
        if not allow_private:
            try:
                # Would it pass as the frame with its local network access on?
                await check_target_host(host, allow_private=True, allow_loopback=False)
                return "local-network"
            except TargetBlocked:
                pass
        return "host"
    return None


@api_project.post("/frames/{id:int}/scene_preview_proxy")
async def api_frame_scene_preview_proxy(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
):
    """Server-side HTTP fetch for the in-browser wasm live preview. Data apps
    (image galleries, weather, ...) fetch external URLs that the browser can't
    reach directly because of CORS; the preview routes those requests here so
    they behave like the device, which fetches server-side. Project-authed and
    SSRF-guarded: public addresses, and the LAN where the frame itself would
    reach it (``_preview_proxy_allows_private``). Request body: {method, url, headers, bodyBase64, timeoutMs}.
    The response mirrors the upstream status code and body bytes."""
    try:
        envelope = json.loads(
            await read_body_limited(request, PREVIEW_PROXY_MAX_REQUEST_BYTES, "Proxy request body too large")
        )
        if not isinstance(envelope, dict):
            raise ValueError("not an object")
    except HTTPException:
        raise
    except Exception:
        _bad_request("Invalid proxy request body")

    frame = _project_frame(db, id)
    if frame is None:
        _not_found()

    url = (envelope.get("url") or "").strip()
    method = (envelope.get("method") or "GET").upper()
    req_headers = envelope.get("headers") or {}
    body_b64 = envelope.get("bodyBase64") or ""

    # Honor the app's requested timeout (e.g. openaiImage asks for 300s — DALL-E
    # is slow), clamped so one preview can't tie up the backend indefinitely.
    try:
        timeout_ms = int(envelope.get("timeoutMs") or 0)
    except (TypeError, ValueError):
        timeout_ms = 0
    timeout_seconds = 30.0 if timeout_ms <= 0 else min(max(timeout_ms / 1000.0, 5.0), 300.0)

    parsed = httpx.URL(url) if url else None
    if parsed is None or parsed.scheme not in ("http", "https") or not parsed.host:
        _bad_request(f"Invalid proxy URL: {url}")
    allow_private = _preview_proxy_allows_private(frame)
    refused = await _preview_proxy_refusal(parsed.host, allow_private=allow_private)
    if refused is not None:
        raise HTTPException(
            status_code=HTTPStatus.FORBIDDEN,
            detail="Proxy target host is not allowed",
            headers={PREVIEW_PROXY_REFUSED_HEADER: refused},
        )

    body_bytes = base64.b64decode(body_b64) if body_b64 else None
    # Drop hop-by-hop / host-scoped headers; forward app-supplied ones (API keys etc.).
    forward_headers = {
        k: v
        for k, v in req_headers.items()
        if isinstance(k, str) and k.lower() not in ("host", "content-length", "connection")
    }

    # Short connect timeout, long read timeout for slow APIs (image generation).
    timeout = httpx.Timeout(timeout_seconds, connect=min(timeout_seconds, 15.0))
    try:
        # No redirects: the host check covered the URL the app asked for, not
        # wherever it might bounce to. The connect is checked again where it
        # happens (guarded_transport), so a name cannot answer the check with a
        # public address and the connect with a private one. The body is
        # streamed under a cap.
        from app.utils.network import guarded_transport

        transport = guarded_transport(allow_private=allow_private, allow_loopback=False)
        async with httpx.AsyncClient(follow_redirects=False, timeout=timeout, transport=transport) as client:
            async with client.stream(method, url, headers=forward_headers, content=body_bytes) as upstream:
                upstream_status = upstream.status_code
                media_type = upstream.headers.get("content-type", "application/octet-stream")
                declared = upstream.headers.get("content-length") or ""
                if declared.isdigit() and int(declared) > PREVIEW_PROXY_MAX_RESPONSE_BYTES:
                    raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail="Proxy response too large")
                chunks: list[bytes] = []
                total = 0
                async for chunk in upstream.aiter_bytes():
                    total += len(chunk)
                    if total > PREVIEW_PROXY_MAX_RESPONSE_BYTES:
                        raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail="Proxy response too large")
                    chunks.append(chunk)
                upstream_body = b"".join(chunks)
    except httpx.HTTPError as exc:
        # Timeout exceptions often stringify empty; include the type so the
        # failure is diagnosable in the preview's runtime log.
        detail = str(exc).strip() or type(exc).__name__
        raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail=f"Proxy fetch failed: {detail}")

    return Response(content=upstream_body, status_code=upstream_status, media_type=media_type)


@api_project.get("/frames/{id:int}/sync")
async def api_frame_sync_status(
    id: int,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    return await get_frame_sync_status(frame, db, redis, _fetch_frame_http_bytes)


@api_project.post("/frames/{id:int}/sync")
async def api_frame_sync_apply(
    id: int,
    data: FrameSyncApplyRequest,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    sync_status = await apply_frame_sync(frame, data, db, redis, _fetch_frame_http_bytes)
    latest_log_at = (
        db.query(func.max(Log.timestamp))
        .filter_by(project_id=frame.project_id, frame_id=frame.id)
        .filter(_frame_activity_log_filter())
        .scalar()
    )
    return {
        "message": "Frame sync applied",
        "sync": sync_status,
        "frame": _frame_to_response_dict(frame, latest_log_at),
    }


@api_project.get("/frames/{id:int}/logs", response_model=FrameLogsResponse)
async def api_frame_get_logs(
    id: int,
    after_id: Optional[int] = Query(None, ge=0),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    if after_id is not None:
        # Incremental fetch: only rows newer than what the client already has.
        # Used on websocket reconnect so a flaky connection doesn't re-download
        # the whole buffer every time. Ascending so callers can append directly.
        rows = (
            db.query(Log)
            .filter(Log.project_id == frame.project_id, Log.frame_id == id, Log.id > after_id)
            .order_by(Log.id.asc())
            .limit(1000)
            .all()
        )
        return {"logs": [log_entry.to_dict() for log_entry in rows]}
    latest_logs = (
        db.query(Log)
        .filter_by(project_id=frame.project_id, frame_id=id)
        .order_by(Log.timestamp.desc(), Log.id.desc())
        .limit(1000)
        .all()
    )
    logs = [log_entry.to_dict() for log_entry in reversed(latest_logs)]
    return {"logs": logs}


def _format_frame_log_line(log_entry: Log) -> str:
    timestamp = log_entry.timestamp.replace(tzinfo=timezone.utc).isoformat()
    return f"[{timestamp}] ({log_entry.type}) {log_entry.line}"


# The full-log download is bounded to the retained window: maybe_prune_logs
# trims a frame back to LOG_LIMIT_PER_FRAME rows (checked every 100 inserts,
# so up to 100 more sit there briefly). Anything older is gone from the
# database anyway, so this cap only ever bites between two prune checks.
FULL_LOG_DOWNLOAD_MAX_ROWS = LOG_LIMIT_PER_FRAME
# Rows per SELECT while streaming the download. Small enough that a page is
# formatted and flushed before the next is fetched, so the request never holds
# the whole window as ORM objects (10k rows of 64 KiB lines is 640 MiB).
FULL_LOG_DOWNLOAD_PAGE_ROWS = 1000


def _iter_frame_log_pages(db: Session, frame: Frame, max_rows: int, page_rows: int):
    """Yield the newest ``max_rows`` log rows of ``frame``, oldest first, one
    page at a time. Each page is its own bounded SELECT keyed on the row id,
    which is unique and monotonic within a frame's log stream."""
    scoped = db.query(Log).filter(Log.project_id == frame.project_id, Log.frame_id == frame.id)
    # The id of the oldest row inside the retained window: everything from
    # here up is what the download contains.
    oldest_kept = (
        scoped.with_entities(Log.id)
        .order_by(Log.timestamp.desc(), Log.id.desc())
        .offset(max_rows - 1)
        .limit(1)
        .scalar()
    )
    if oldest_kept is None:
        # Fewer rows than the cap: the whole log fits.
        floor_id = 0
    else:
        floor_id = int(oldest_kept)
    after_id = floor_id - 1
    remaining = max_rows
    while remaining > 0:
        page = (
            scoped.filter(Log.id > after_id)
            .order_by(Log.id.asc())
            .limit(min(page_rows, remaining))
            .all()
        )
        if not page:
            return
        yield page
        after_id = int(page[-1].id)
        remaining -= len(page)
        if len(page) < page_rows:
            return


@api_project.get("/frames/{id:int}/logs/full")
async def api_frame_download_full_logs(id: int, db: Session = Depends(get_db)):
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")

    def render_pages():
        for page in _iter_frame_log_pages(db, frame, FULL_LOG_DOWNLOAD_MAX_ROWS, FULL_LOG_DOWNLOAD_PAGE_ROWS):
            yield "".join(_format_frame_log_line(log_entry) + "\n" for log_entry in page)
            # Drop the page's ORM objects before fetching the next one.
            db.expunge_all()

    timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H-%M-%SZ")
    filename = f"frame-{id}-full-logs-{timestamp}.log"
    return StreamingResponse(
        render_pages(),
        media_type="text/plain; charset=utf-8",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{_ascii_safe(filename)}"; '
                f"filename*=UTF-8''{quote(filename, safe='')}"
            ),
        },
    )


# Set while an embedded frame hands over its own image after each render
# (api_embedded_device_image below). Refreshed on every push; a frame renders
# at least weekly, so a frame that stopped pushing (an older firmware,
# another backend) is pulled again after this.
FRAME_IMAGE_PUSHED_TTL_SECONDS = 8 * 86400
# A 4bpp BMP of the largest supported panel (1200x1600) is under 1 MB.
MAX_EMBEDDED_IMAGE_BYTES = 8 * 1024 * 1024
# Frames push only when the panel changed, at most every 10 s; this only
# caps what a leaked key can make the backend decode.
EMBEDDED_IMAGE_PUSHES_PER_MINUTE = 30


def _frame_image_pushed_key(frame_id: int) -> str:
    return f"frame:{frame_id}:image:pushed"


@api_public.post("/frames/{id:int}/embedded/image")
async def api_embedded_device_image(
    id: int,
    request: Request,
    scene_id: str | None = Query(None, max_length=256),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
    authorization: str = Header(None),
):
    """The device hands over the image its panel now shows (the BMP its own
    /image serves) after a render. Pulling /image fails for a frame that
    deep-sleeps or cannot be routed to, and the device can always reach the
    backend; once a frame pushes, the image route serves its push."""
    from app.api.embedded_device import _embedded_frame_from_bearer
    from app.utils.rate_limit import hit_rate_limit

    frame = _embedded_frame_from_bearer(db, id, authorization)
    if await hit_rate_limit(
        redis, "embedded_image", str(frame.id), limit=EMBEDDED_IMAGE_PUSHES_PER_MINUTE, window_seconds=60
    ):
        raise HTTPException(status_code=HTTPStatus.TOO_MANY_REQUESTS, detail="Too many image pushes")
    body = await read_body_limited(request, MAX_EMBEDDED_IMAGE_BYTES, "Image too large")
    if not body:
        _bad_request("Missing image payload")
    try:
        # Always decoded and re-encoded: what is stored is an image, whatever
        # the device sent.
        png = await asyncio.get_running_loop().run_in_executor(
            None, _coerce_frame_image_to_png, body, {"content-type": "image/bmp"}
        )
    except Exception as exc:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=f"Not an image: {exc}")

    if is_thin_client_frame(frame):
        # A frame the backend renders for: the scene it names is its idle
        # runtime's, left from before; the picture is the backend's last
        # pull, and so is its scene (docs/server-rendering.md).
        scene_id = await _active_scene_id_from_cache(redis, frame.id) or None
    elif scene_id:
        # The frame says which scene drew this image, as on a pull.
        await redis.set(f"frame:{frame.id}:active_scene", scene_id)
    await redis.set(_frame_image_pushed_key(frame.id), b"1", ex=FRAME_IMAGE_PUSHED_TTL_SECONDS)
    image_info = await _store_frame_image(db, redis, frame, png, scene_id=scene_id or None)
    return {"message": "Frame image updated", **image_info}


@api_open.api_route("/projects/{project_id}/frames/{id:int}/image", methods=["GET", "HEAD"])
async def api_frame_get_image(
    project_id: int,
    id: int,
    request: Request,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = await _public_project_frame(
        project_id=project_id,
        frame_id=id,
        request=request,
        db=db,
    )

    cache_key = _frame_image_cache_key(frame.id)

    # Virtual frames have no device to fetch from: render server-side (the
    # same wasm path their public URLs use) instead of proxying to a
    # nonexistent host.
    if is_virtual_frame(frame):
        return await _frame_image_response(frame, await current_frame_image(db, redis, frame))

    if request.method == "HEAD":
        headers = await read_frame_sync_hint_headers(redis, frame.id)
        # The workspace HEADs every image it shows: name the scene in it, so
        # a frame that has not logged a scene change lately is still labelled.
        active_scene = await _active_scene_id_from_cache(redis, frame.id)
        if active_scene:
            headers["X-Scene-Id"] = active_scene
            exposed = headers.get("Access-Control-Expose-Headers")
            headers["Access-Control-Expose-Headers"] = f"{exposed}, X-Scene-Id" if exposed else "X-Scene-Id"
        if not await _get_cached_frame_image(redis, cache_key):
            headers.update(FRAME_IMAGE_PLACEHOLDER_HEADERS)
        return Response(content=b"", media_type="image/png", headers=headers)

    if request.query_params.get("t") == "-1":
        last_image = await _get_cached_frame_image(redis, cache_key)
        if last_image:
            return Response(
                content=last_image,
                media_type="image/png",
                headers=await read_frame_sync_hint_headers(redis, frame.id),
            )
        else:
            return await _frame_image_placeholder_response(frame)

    return await _frame_image_response(frame, await current_frame_image(db, redis, frame))


async def _frame_image_response(frame: Frame, result: "FrameImageResult") -> Response:
    if result.image is not None:
        return Response(content=result.image, media_type="image/png", headers=result.headers)
    if result.retry_after is not None:
        raise HTTPException(
            status_code=HTTPStatus.SERVICE_UNAVAILABLE,
            detail=result.error,
            headers={"Retry-After": str(result.retry_after)},
        )
    if result.error is not None:
        return await _frame_image_error_response(frame, result.error, result.error_status)
    return await _frame_image_placeholder_response(frame)


@dataclass
class FrameImageResult:
    """What a frame's panel shows, as `current_frame_image` found it.

    `image` is the picture (fresh from the device, or the cache when the
    device could not be asked); `headers` the sync hint headers a response
    carries. Without an image, `error` says why the pull failed (already
    logged on the frame), `error_status` with what status, `retry_after`
    that a virtual frame's render queue was full; all None means there is
    nothing to show yet, not even a cache."""

    image: bytes | None = None
    headers: dict[str, str] = dataclass_field(default_factory=dict)
    error: str | None = None
    error_status: int | None = None
    retry_after: int | None = None


async def current_frame_image(db: Session, redis: Redis, frame: Frame) -> FrameImageResult:
    """The image the frame's panel shows right now, without touching the
    scene: what `GET …/image` serves and what Home Assistant's "Refresh
    image" publishes. A virtual frame is rendered when nothing is cached, a
    frame that pushes its image answers from the cache, and any other is
    asked for `/image` (one pull at a time per frame across workers; a
    caller that finds one running waits for its result). What is fetched is
    stored as the frame's image, so every reader of the cache sees it."""
    cache_key = _frame_image_cache_key(frame.id)

    if is_virtual_frame(frame):
        # Serve the cached image; render only when there is none. Rendering
        # on every poll made the preview flash "rendering" continuously —
        # fresh frames come from deploy/activate/render events, which
        # publish straight into this cache.
        cached = await _get_cached_frame_image(redis, cache_key)
        if cached is None:
            from .virtual_frame import render_virtual_frame_png

            try:
                cached = await render_virtual_frame_png(db, redis, frame)
            except RenderQueueFull as exc:
                return FrameImageResult(error="Render queue is full, retry later", retry_after=exc.retry_after)
            active_scene = await _active_scene_id_from_cache(redis, frame.id)
            await _store_frame_image(
                db, redis, frame, cached,
                scene_id=active_scene or None, publish_rendered=False,
            )
        return FrameImageResult(image=cached, headers=await read_frame_sync_hint_headers(redis, frame.id))

    # A frame that pushes its image has already put what the panel shows in
    # the cache. Pulling would only fail: it sleeps between renders, and has
    # no mDNS name to be found by.
    if await redis.get(_frame_image_pushed_key(frame.id)):
        pushed = await _get_cached_frame_image(redis, cache_key)
        if pushed:
            return FrameImageResult(image=pushed, headers=await read_frame_sync_hint_headers(redis, frame.id))

    frame_image_lock = _get_frame_image_lock(frame.id)
    waited_for_lock = frame_image_lock.locked()
    if waited_for_lock:
        cached = await _wait_for_cached_frame_image(redis, cache_key)
        if cached:
            return FrameImageResult(image=cached, headers=await read_frame_sync_hint_headers(redis, frame.id))
        return FrameImageResult()

    async with frame_image_lock:
        cached = await _get_cached_frame_image(redis, cache_key)
        refresh_lock_key = _frame_image_refresh_lock_key(frame.id)
        refresh_lock_token = f"{config.INSTANCE_ID}:{time.time()}:{frame.id}"
        refresh_lock_acquired = await redis.set(
            refresh_lock_key,
            refresh_lock_token,
            ex=FRAME_IMAGE_REFRESH_LOCK_SECONDS,
            nx=True,
        )
        if not refresh_lock_acquired:
            cached = await _wait_for_cached_frame_image(redis, cache_key)
            if cached:
                return FrameImageResult(image=cached, headers=await read_frame_sync_hint_headers(redis, frame.id))
            return FrameImageResult()

        async def log_fetch_error(detail: str) -> None:
            # A frame that was never deployed has no image to fetch yet, so
            # the failure is expected and stays out of its log.
            if frame.status == "uninitialized" and not frame.last_successful_deploy:
                return
            await log(db, redis, frame.id, "stderr", f"Error fetching image from frame {frame.id}: {detail}")

        async def cached_or_error(logged: str, shown: str, status: int) -> FrameImageResult:
            """The cache when there is one; else the failure, logged on the
            frame as `logged` and returned as `shown`."""
            if cached:
                return FrameImageResult(image=cached, headers=await read_frame_sync_hint_headers(redis, frame.id))
            await log_fetch_error(logged)
            return FrameImageResult(error=shown, error_status=status)

        # Use shared semaphore and client
        try:
            status, body, headers = await _fetch_frame_http_bytes(frame, redis, path="/image")
            if status != 200:
                return await cached_or_error(f"{status} {body.decode(errors='ignore')}", "Unable to fetch image", status)

            body = await asyncio.get_running_loop().run_in_executor(
                None, _coerce_frame_image_to_png, body, headers
            )
            scene_id = headers.get("x-scene-id")
            if scene_id and not is_thin_client_frame(frame):
                # The frame says which scene drew this image (one the backend
                # renders for names its idle runtime's: the backend decides).
                await redis.set(f"frame:{frame.id}:active_scene", scene_id)
            else:
                scene_id = await _active_scene_id_from_cache(redis, frame.id) or None
            await _store_frame_image(db, redis, frame, body, scene_id=scene_id, publish_rendered=False)
            response_headers = await store_frame_sync_hint_headers(redis, frame.id, headers)
            return FrameImageResult(image=body, headers=response_headers)
        except httpx.ReadTimeout:
            return await cached_or_error("request timeout", "Request Timeout", HTTPStatus.REQUEST_TIMEOUT)
        except HTTPException as exc:
            return await cached_or_error(f"{exc.status_code}: {exc.detail}", str(exc.detail), exc.status_code)
        except Exception as e:
            return await cached_or_error(str(e), str(e), HTTPStatus.INTERNAL_SERVER_ERROR)
        finally:
            if refresh_lock_acquired:
                with contextlib.suppress(Exception):
                    await _release_frame_image_refresh_lock(redis, refresh_lock_key, refresh_lock_token)

# A frame's screenshot: a full-size PNG of a large panel is a few MB; the
# body used to be read unbounded.
MAX_FRAME_IMAGE_BYTES = 32 * 1024 * 1024


@api_project.post("/frames/{id:int}/image")
async def api_frame_upload_image(
    id: int,
    request: Request,
    scene_id: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    body = await read_body_limited(request, MAX_FRAME_IMAGE_BYTES, "Image too large")
    if not body:
        _bad_request("Missing image payload")

    headers = {"content-type": request.headers.get("content-type", "")}
    try:
        image_body = await asyncio.get_running_loop().run_in_executor(
            None, _coerce_frame_image_to_png, body, headers
        )
    except Exception as exc:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=f"Not an image: {exc}")

    image_info = await _store_frame_image(db, redis, frame, image_body, scene_id=scene_id)
    return {
        "message": "Frame image updated",
        **image_info,
    }


@api_project.get("/frames/{id:int}/scene_source/{scene}")
async def api_frame_scene_source(id: int, scene: str, db: Session = Depends(get_db)):
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")

    for scene_json in frame.scenes or []:
        if scene_json.get("id") == scene:
            return {"source": write_scene_nim(frame, scene_json)}
    raise HTTPException(
        status_code=HTTPStatus.NOT_FOUND, detail=f"Scene {scene} not found"
    )


async def _load_frame_assets(
    db: Session,
    redis: Redis,
    frame: Frame,
    assets_path: str,
    storage: str = embedded_assets.ASSETS_STORAGE,
) -> embedded_assets.AssetListing:
    if _assets_over_device_http(frame):
        # Embedded devices report whether their SD card is mounted and which
        # storages they have; virtual frames answer with a plain list (their
        # store is always there); a Linux frame reached over its admin API
        # lists through that.
        return _as_asset_listing(
            await _device_assets(frame).list_assets(frame, redis, **_storage_kw(frame, storage))
        )

    if _frame_admin_api_available(frame):
        try:
            return await admin_api_assets.list_assets(frame, redis)
        except Exception:
            pass

    if await _use_remote(frame, redis):
        assets = await assets_list_on_frame(frame.id, assets_path, redis=redis)
        assets.sort(key=lambda a: a["path"])
        return _as_asset_listing(assets)

    ssh = await get_ssh_connection(db, redis, frame)
    try:
        cmd = f"find {shlex.quote(assets_path)} -exec stat --printf='%F|%s|%Y|%n\\n' {{}} +"
        output: list[str] = []
        await exec_command(db, redis, frame, ssh, cmd, output, log_output=False)
    finally:
        await remove_ssh_connection(db, redis, ssh, frame)

    assets = []
    for line in output:
        if not line:
            continue
        parts = line.split("|", 3)
        if len(parts) != 4:
            continue
        ftype, s, m, p = parts
        if p.strip() != assets_path:
            assets.append({
                "path": p.strip(),
                "size": int(s),
                "mtime": int(m),
                "is_dir": ftype == "directory",
            })
    assets.sort(key=lambda a: a["path"])
    return _as_asset_listing(assets)


def _frame_admin_api_available(frame: Frame) -> bool:
    """A Linux frame this backend also holds an admin session for. Its
    runtime serves listings and thumbnails over plain HTTP, which beats an
    SSH connection per request (and keeps working while sshd is throttling
    us, which a burst of thumbnails has caused)."""
    if not frame_has_shell_access(frame):
        return False
    auth = normalize_frame_admin_auth(frame.frame_admin_auth)
    return bool(auth["enabled"] and auth["user"] and auth["pass"])


def _normalize_asset_folder(assets_path: str, folder: str) -> str:
    """The absolute path of one folder under the assets root, from the
    relative spelling the panel sends ("" or "." for the root)."""
    rel = (folder or "").strip().replace("\\", "/")
    while rel.startswith("./"):
        rel = rel[2:]
    rel = rel.strip("/")
    if rel in ("", "."):
        return os.path.normpath(assets_path)
    full = os.path.normpath(os.path.join(assets_path, rel))
    normalized_assets_path = os.path.normpath(assets_path)
    if full != normalized_assets_path and not full.startswith(normalized_assets_path + os.sep):
        _bad_request("Invalid folder")
    return full


def _direct_children(assets: list[dict[str, Any]], folder_full: str) -> list[dict[str, Any]]:
    """The entries of a full listing that sit directly in *folder_full*."""
    prefix = folder_full.rstrip("/") + "/"
    children = []
    for asset in assets:
        path = str(asset.get("path") or "")
        if not path.startswith(prefix):
            continue
        if "/" in path[len(prefix):]:
            continue
        children.append(asset)
    return children


async def _load_frame_assets_folder(
    db: Session,
    redis: Redis,
    frame: Frame,
    assets_path: str,
    folder_full: str,
    storage: str = embedded_assets.ASSETS_STORAGE,
) -> embedded_assets.AssetListing:
    """One folder's direct children, with the storage state of a full
    listing (`_load_frame_assets_folder_entries` is the folder itself)."""
    if _assets_over_device_http(frame):
        listing = await _load_frame_assets(db, redis, frame, assets_path, storage)
        listing.assets = _direct_children(listing.assets, folder_full)
        return listing
    return _as_asset_listing(
        await _load_frame_assets_folder_entries(db, redis, frame, assets_path, folder_full)
    )


async def _load_frame_assets_folder_entries(
    db: Session,
    redis: Redis,
    frame: Frame,
    assets_path: str,
    folder_full: str,
) -> list[dict[str, Any]]:
    """One folder's direct children on a frame with a shell. Over SSH this is
    a bounded `find`, the reason the panel loads a folder at a time: a card
    with thousands of photos used to be walked whole (and its listing polled)
    on every visit. The other sources answer with a full listing in one call
    anyway, so the folder is cut out of that."""

    # A frame whose admin session the backend holds lists its own folder
    # over one HTTP GET (the runtime walks the directory itself); SSH and the
    # Remote are the fallback, as for thumbnails above.
    if _frame_admin_api_available(frame):
        try:
            return await admin_api_assets.list_assets_folder(frame, redis, folder_full)
        except Exception:
            pass

    if await _use_remote(frame, redis):
        listing = await _load_frame_assets(db, redis, frame, assets_path)
        return _direct_children(listing.assets, folder_full)

    ssh = await get_ssh_connection(db, redis, frame)
    try:
        cmd = (
            f"find {shlex.quote(folder_full)} -mindepth 1 -maxdepth 1 "
            f"-exec stat --printf='%F|%s|%Y|%n\\n' {{}} +"
        )
        output: list[str] = []
        await exec_command(db, redis, frame, ssh, cmd, output, log_output=False, raise_on_error=False)
    finally:
        await remove_ssh_connection(db, redis, ssh, frame)

    assets: list[dict[str, Any]] = []
    for line in output:
        if not line:
            continue
        parts = line.split("|", 3)
        if len(parts) != 4:
            continue
        ftype, size, mtime, path = parts
        try:
            assets.append({
                "path": path.strip(),
                "size": int(size),
                "mtime": int(mtime),
                "is_dir": ftype == "directory",
            })
        except ValueError:
            continue
    assets.sort(key=lambda a: str(a["path"]))
    return assets


async def _refresh_frame_assets_cache(
    frame_id: int,
    assets_path: str,
    cache_key: str,
    lock_key: str,
    invalidated_key: str,
    started_at: float,
    storage: str = embedded_assets.ASSETS_STORAGE,
) -> None:
    redis = create_redis_connection()
    db = SessionLocal()
    completed = False
    try:
        frame = db.get(Frame, frame_id)
        if frame is None:
            return
        listing = await _load_frame_assets(db, redis, frame, assets_path, storage)
        invalidated_at = await redis.get(invalidated_key)
        if invalidated_at:
            invalidated_at = (
                invalidated_at.decode()
                if isinstance(invalidated_at, bytes)
                else invalidated_at
            )
            with contextlib.suppress(TypeError, ValueError):
                if float(invalidated_at) > started_at:
                    completed = True
                    return
        await _write_frame_assets_cache(redis, cache_key, listing)
        completed = True
    except Exception:
        # Keep serving the previous cached list. The lock TTL throttles retries.
        pass
    finally:
        if completed:
            with contextlib.suppress(Exception):
                await redis.delete(lock_key)
        db.close()
        await close_redis_connection(redis)


async def _schedule_frame_assets_cache_refresh(
    redis: Redis,
    frame_id: int,
    assets_path: str,
    cache_key: str,
    lock_key: str,
    storage: str = embedded_assets.ASSETS_STORAGE,
) -> bool:
    invalidated_key = _frame_assets_cache_invalidated_key(frame_id, assets_path, storage)
    started_at = time.time()
    acquired = await redis.set(
        lock_key,
        "1",
        ex=FRAME_ASSETS_CACHE_LOCK_SECONDS,
        nx=True,
    )
    if acquired:
        _schedule_detached_refresh(
            _refresh_frame_assets_cache(
                frame_id,
                assets_path,
                cache_key,
                lock_key,
                invalidated_key,
                started_at,
                storage,
            )
        )
    return True


def _frame_assets_cache_meta(
    *,
    cached: bool,
    refreshing: bool,
    fetched_at: float | None,
) -> dict[str, Any]:
    return {
        "cached": cached,
        "refreshing": refreshing,
        "fetched_at": fetched_at,
        "refresh_after": FRAME_ASSETS_CACHE_REFRESH_AFTER_SECONDS,
        "retry_after": FRAME_ASSETS_CACHE_RETRY_AFTER_SECONDS,
    }


def _frame_assets_listing_fields(listing: embedded_assets.AssetListing) -> dict[str, Any]:
    return {
        "assets": listing.assets,
        # None for every source that says nothing about a card (SSH, agent,
        # virtual, pre-flag firmware) — the UI only warns on False.
        "mounted": listing.mounted,
        "storage": listing.storage,
        "storages": listing.storages,
    }


@api_project.get("/frames/{id:int}/assets", response_model=FrameAssetsResponse)
async def api_frame_get_assets(
    id: int,
    refresh: bool = Query(False),
    folder: str | None = Query(None),
    storage: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """The frame's assets. ``storage`` picks which of its places
    (``assets``, the default, or an ESP32's ``internal`` flash); the answer
    names it (``storage``), every place the frame has (``storages``, id and
    display name) and whether a card is mounted (``mounted``, null when the
    frame does not say)."""
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")

    storage_id = _asset_storage(frame, storage)
    assets_path = frame.assets_path or "/srv/assets"
    if folder is not None:
        # One folder at a time, uncached: the panel asks for a folder when it
        # is opened, and the answer says which folder it is so an older
        # server's full listing (no `folder` key) is still told apart.
        folder_full = _normalize_asset_folder(assets_path, folder)
        listing = await _load_frame_assets_folder(db, redis, frame, assets_path, folder_full, storage_id)
        return {
            **_frame_assets_listing_fields(listing),
            "folder": folder,
            "cache": _frame_assets_cache_meta(cached=False, refreshing=False, fetched_at=time.time()),
        }
    cache_key = _frame_assets_cache_key(frame.id, assets_path, storage_id)
    lock_key = _frame_assets_cache_lock_key(frame.id, assets_path, storage_id)
    cached = None if refresh else await _read_frame_assets_cache(redis, cache_key)

    if cached is not None:
        fetched_at = float(cached.get("fetched_at") or 0)
        refreshing = False
        if time.time() - fetched_at >= FRAME_ASSETS_CACHE_REFRESH_AFTER_SECONDS:
            refreshing = await _schedule_frame_assets_cache_refresh(
                redis,
                frame.id,
                assets_path,
                cache_key,
                lock_key,
                storage_id,
            )
        cached_mounted = cached.get("mounted")
        return {
            "assets": cached["assets"],
            "mounted": cached_mounted if isinstance(cached_mounted, bool) else None,
            "storage": storage_id,
            "storages": cached["storages"],
            "cache": _frame_assets_cache_meta(
                cached=True,
                refreshing=refreshing,
                fetched_at=fetched_at,
            ),
        }

    listing = await _load_frame_assets(db, redis, frame, assets_path, storage_id)
    fetched_at = await _write_frame_assets_cache(redis, cache_key, listing)
    return {
        **_frame_assets_listing_fields(listing),
        "cache": _frame_assets_cache_meta(
            cached=False,
            refreshing=False,
            fetched_at=fetched_at,
        ),
    }


@api_project.post("/frames/{id:int}/assets/sync")
async def api_frame_assets_sync(
    id: int,
    storage: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    if _asset_storage(frame, storage) != embedded_assets.ASSETS_STORAGE:
        # The renderer looks for fonts in the assets folder alone.
        _bad_request('Fonts are synced to the assets folder, where scenes find them: use storage "assets"')
    if is_virtual_frame(frame):
        # Nowhere to sync to: a virtual frame renders in the browser with the
        # fonts bundled into the wasm build.
        raise HTTPException(
            status_code=HTTPStatus.BAD_REQUEST,
            detail="Asset sync is not supported for virtual frames — fonts are bundled with the renderer",
        )
    if _is_embedded_frame(frame):
        # An ESP32 with an SD card DOES have somewhere to keep fonts, and the
        # renderer reads them there, each in place (docs/esp32-fonts.md, the
        # embedded branch of frameos/src/frameos/utils/font.nim). Without a
        # card there is no filesystem at all, and saying so beats pretending
        # the sync worked.
        from app.models.assets import sync_embedded_font_assets

        listing = await embedded_assets.list_assets(frame, redis)
        if listing.mounted is False:
            raise HTTPException(
                status_code=HTTPStatus.BAD_REQUEST,
                detail="No SD card on this frame — fonts have nowhere to go. Insert a card and try again.",
            )
        try:
            uploaded = await sync_embedded_font_assets(db, redis, frame, listing)
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))
        await _invalidate_frame_assets_cache(redis, frame, embedded_assets.embedded_assets_path(frame))
        return {
            "message": "Fonts synced successfully" if uploaded else "Fonts are already up to date",
            "uploaded": uploaded,
        }
    if not frame_has_shell_access(frame):
        # A Linux frame reached over its admin API: the same size-compared
        # upload the ESP32 path makes, through the runtime's asset routes.
        from app.models.assets import sync_embedded_font_assets

        listing = await admin_api_assets.list_assets(frame, redis)
        try:
            uploaded = await sync_embedded_font_assets(db, redis, frame, listing, assets_client=admin_api_assets)
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))
        await _invalidate_frame_assets_cache(redis, frame, frame.assets_path or "/srv/assets")
        return {
            "message": "Fonts synced successfully" if uploaded else "Fonts are already up to date",
            "uploaded": uploaded,
        }
    try:
        from app.models.assets import sync_assets

        await sync_assets(db, redis, frame)
        await _invalidate_frame_assets_cache(redis, frame, frame.assets_path or "/srv/assets")
        return {"message": "Assets synced successfully"}
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/assets/upload_image")
async def api_frame_assets_upload_image(
    id: int,
    request: Request,
    file: UploadFile = File(...),
    storage: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    reject_oversized_content_length(request, MAX_ASSET_UPLOAD_BYTES)
    frame = _project_frame(db, id) or _not_found()
    storage_id = _asset_storage(frame, storage)

    data = await read_upload_limited(file, MAX_ASSET_UPLOAD_BYTES)
    if not data:
        _bad_request("Uploaded file is empty")

    original_name = os.path.basename(file.filename or "image")
    base_name, extension = os.path.splitext(original_name)
    safe_base = _ascii_re.sub("_", base_name).strip("._") or "image"
    safe_extension = _ascii_re.sub("", extension)
    md5sum = hashlib.md5(data).hexdigest()
    filename = f"{safe_base}.{md5sum}{safe_extension}"

    assets_path = frame.assets_path or "/srv/assets"
    upload_dir = os.path.normpath(os.path.join(assets_path, "uploads"))
    combined_path = os.path.normpath(os.path.join(upload_dir, filename))

    if not combined_path.startswith(os.path.normpath(assets_path) + os.sep):
        _bad_request("Invalid asset path")

    if _assets_over_device_http(frame):
        # The device API creates parent dirs and replaces in place; the
        # md5-derived filename keeps re-uploads of identical bytes idempotent.
        await _device_assets(frame).upload_asset(
            frame, redis, combined_path, data, **_storage_kw(frame, storage_id)
        )
        uploaded = True
    else:
        await make_dir(db, redis, frame, upload_dir)

        exists_status, _, _ = await run_command(
            db,
            redis,
            frame,
            f"test -f {shlex.quote(combined_path)}",
            log_output=False,
            log_command=False,
        )
        uploaded = False
        if exists_status != 0:
            await upload_file(db, redis, frame, combined_path, data)
            uploaded = True

    if uploaded:
        await _invalidate_frame_assets_cache(redis, frame, assets_path)

    rel = os.path.relpath(combined_path, assets_path)
    return {
        "path": rel,
        "filename": filename,
        "size": len(data),
        "uploaded": uploaded,
    }


def _asset_upload_combined_path(frame: Frame, subdir: str, filename: str) -> tuple[str, str]:
    """Validate subdir + filename against the frame's assets root; returns
    (assets_path, combined_path)."""
    subdir = (subdir or "").lstrip("/")
    if "*" in subdir or ".." in subdir or os.path.isabs(subdir):
        _bad_request("Invalid character * in path")
    assets_path = frame.assets_path or "/srv/assets"
    combined_path = os.path.normpath(
        os.path.join(assets_path, subdir, filename or "uploaded_file")
    )
    if not combined_path.startswith(os.path.normpath(assets_path) + os.sep):
        _bad_request("Invalid asset path")
    return assets_path, combined_path


async def _asset_upload_store(
    db: Session,
    redis: Redis,
    frame: Frame,
    combined_path: str,
    data: bytes,
    storage: str = embedded_assets.ASSETS_STORAGE,
) -> None:
    if _assets_over_device_http(frame):
        await _device_assets(frame).upload_asset(
            frame, redis, combined_path, data, **_storage_kw(frame, storage)
        )
    else:
        await upload_file(db, redis, frame, combined_path, data)


_UPLOAD_CHUNK_DIR = os.path.join(tempfile.gettempdir(), "frameos-upload-chunks")
_UPLOAD_CHUNK_STALE_SECONDS = 24 * 3600


def _upload_chunk_part_path(frame_id: int, upload_id: str) -> str:
    return os.path.join(_UPLOAD_CHUNK_DIR, f"{frame_id}-{upload_id}.part")


def _cleanup_stale_upload_parts() -> None:
    try:
        cutoff = time.time() - _UPLOAD_CHUNK_STALE_SECONDS
        for name in os.listdir(_UPLOAD_CHUNK_DIR):
            part = os.path.join(_UPLOAD_CHUNK_DIR, name)
            try:
                if os.path.getmtime(part) < cutoff:
                    os.unlink(part)
            except OSError:
                pass
    except OSError:
        pass


async def _chunked_asset_upload(
    request: Request, frame: Frame, db: Session, redis: Redis
) -> dict[str, Any]:
    """One chunk of a client-driven chunked upload (raw body + query params,
    same protocol as the on-device admin API). Real embedded devices get each
    chunk forwarded immediately — a completed chunk is on the device, so
    client progress is device progress. Virtual/SSH frames (and embedded
    devices on legacy firmware) accumulate locally and store on complete."""
    qp = request.query_params
    upload_id = qp.get("upload_id") or ""
    if not embedded_assets.valid_upload_id(upload_id):
        _bad_request("Invalid upload id")
    storage = _asset_storage(frame, qp.get("storage"))
    filename = os.path.basename((qp.get("filename") or "").strip()) or "uploaded_file"
    try:
        chunk_index = int(qp.get("chunk_index") or "0")
        offset = int(qp.get("offset") or "-1")
    except ValueError:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail="Invalid chunk parameters")
    if chunk_index < 0:
        _bad_request("Invalid chunk parameters")
    if chunk_index == 0 and offset < 0:
        offset = 0
    complete = (qp.get("complete") or "1") == "1"
    chunk = await read_body_limited(request, MAX_ASSET_UPLOAD_BYTES, "Uploaded file too large")
    if not chunk and not complete:
        _bad_request("Empty chunk")
    # The whole file is bounded like a one-shot upload, whichever chunk
    # carries the bytes that cross the line.
    if (offset if offset >= 0 else 0) + len(chunk) > MAX_ASSET_UPLOAD_BYTES:
        raise HTTPException(status_code=HTTPStatus.REQUEST_ENTITY_TOO_LARGE, detail="Uploaded file too large")

    assets_path, combined_path = _asset_upload_combined_path(frame, qp.get("path") or "", filename)

    part_path = _upload_chunk_part_path(frame.id, upload_id)
    accumulate = os.path.exists(part_path)

    if _is_embedded_frame(frame) and not is_virtual_frame(frame) and not accumulate:
        if offset < 0:
            _bad_request("Missing offset")
        payload = await embedded_assets.upload_asset_chunk(
            frame,
            redis,
            combined_path,
            chunk,
            upload_id=upload_id,
            chunk_index=chunk_index,
            offset=offset,
            complete=complete,
            storage=storage,
        )
        if payload is not None:
            if not complete:
                return {"pending": True, "received": payload.get("received", offset + len(chunk))}
            await _invalidate_frame_assets_cache(redis, frame, assets_path)
            rel = os.path.relpath(combined_path, assets_path)
            return {
                "path": rel,
                "size": payload.get("size", offset + len(chunk)),
                "mtime": payload.get("mtime", int(datetime.now().timestamp())),
                "is_dir": False,
            }
        # Legacy firmware without chunk support: accumulate locally instead
        # and deliver the whole file on the final chunk.
        accumulate = True

    if chunk_index > 0 and not accumulate:
        # The part vanished (backend restart, stale cleanup): client restarts.
        raise HTTPException(status_code=HTTPStatus.CONFLICT, detail="chunk_gap")

    os.makedirs(_UPLOAD_CHUNK_DIR, exist_ok=True)
    _cleanup_stale_upload_parts()
    if chunk_index == 0:
        with open(part_path, "wb") as fh:
            fh.write(chunk)
    else:
        part_size = os.path.getsize(part_path)
        seek_to = offset if offset >= 0 else part_size
        if seek_to > part_size:
            raise HTTPException(status_code=HTTPStatus.CONFLICT, detail="chunk_gap")
        if seek_to + len(chunk) > MAX_ASSET_UPLOAD_BYTES:
            os.unlink(part_path)
            raise HTTPException(status_code=HTTPStatus.REQUEST_ENTITY_TOO_LARGE, detail="Uploaded file too large")
        with open(part_path, "r+b") as fh:
            fh.seek(seek_to)
            fh.write(chunk)

    if not complete:
        return {"pending": True, "received": os.path.getsize(part_path)}

    with open(part_path, "rb") as fh:
        data = fh.read()
    os.unlink(part_path)
    await _asset_upload_store(db, redis, frame, combined_path, data, storage)
    await _invalidate_frame_assets_cache(redis, frame, assets_path)
    rel = os.path.relpath(combined_path, assets_path)
    return {
        "path": rel,
        "size": len(data),
        "mtime": int(datetime.now().timestamp()),
        "is_dir": False,
    }


@api_project.post("/frames/{id:int}/assets/upload")
async def api_frame_assets_upload(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Upload an asset. Two request shapes share this route:

    * multipart form (``file`` + optional ``path``) — the whole file at once;
    * chunked (query params ``upload_id``/``filename``/``chunk_index``/
      ``offset``/``complete`` + raw body) — the protocol the on-device admin
      API already speaks; used by the frontend for embedded frames so a slow
      device link never has to survive one giant request.
    """
    frame = _project_frame(db, id) or _not_found()

    if "upload_id" in request.query_params:
        return await _chunked_asset_upload(request, frame, db, redis)

    storage = _asset_storage(frame, request.query_params.get("storage"))
    reject_oversized_content_length(request, MAX_ASSET_UPLOAD_BYTES)
    form = await request.form()
    upload = form.get("file")
    if upload is None or isinstance(upload, str):
        _bad_request("Missing file")
    assets_path, combined_path = _asset_upload_combined_path(
        frame, str(form.get("path") or ""), upload.filename or ""
    )

    data = await read_upload_limited(upload, MAX_ASSET_UPLOAD_BYTES)
    await _asset_upload_store(db, redis, frame, combined_path, data, storage)
    await _invalidate_frame_assets_cache(redis, frame, assets_path)

    rel = os.path.relpath(combined_path, assets_path)
    return {
        "path": rel,
        "size": len(data),
        "mtime": int(datetime.now().timestamp()),
        "is_dir": False,
    }


@api_project.post("/frames/{id:int}/assets/mkdir")
async def api_frame_assets_mkdir(
    id: int,
    path: str = Form(...),
    storage: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    storage_id = _asset_storage(frame, storage)

    rel_path = path.lstrip("/")
    if ".." in rel_path or "*" in rel_path or os.path.isabs(rel_path):
        _bad_request("Invalid asset path")

    assets_path = frame.assets_path or "/srv/assets"
    full_path = os.path.normpath(os.path.join(assets_path, rel_path))
    # Trailing separator so "/srv/assets-other" can't pass as "/srv/assets",
    # matching the upload endpoints.
    normalized_assets_path = os.path.normpath(assets_path)
    if full_path != normalized_assets_path and not full_path.startswith(normalized_assets_path + os.sep):
        _bad_request("Invalid asset path")

    if _assets_over_device_http(frame):
        await _device_assets(frame).make_dir(frame, redis, full_path, **_storage_kw(frame, storage_id))
    else:
        await make_dir(db, redis, frame, full_path)
    await _invalidate_frame_assets_cache(redis, frame, assets_path)
    return {"message": "Created"}


@api_project.post("/frames/{id:int}/assets/delete")
async def api_frame_assets_delete(
    id: int,
    path: str = Form(...),
    storage: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    storage_id = _asset_storage(frame, storage)

    rel_path = path.lstrip("/")
    if ".." in rel_path or "*" in rel_path or os.path.isabs(rel_path):
        _bad_request("Invalid asset path")

    assets_path = frame.assets_path or "/srv/assets"
    full_path = os.path.normpath(os.path.join(assets_path, rel_path))
    # Trailing separator so "/srv/assets-other" can't pass as "/srv/assets",
    # matching the upload endpoints.
    normalized_assets_path = os.path.normpath(assets_path)
    if full_path != normalized_assets_path and not full_path.startswith(normalized_assets_path + os.sep):
        _bad_request("Invalid asset path")

    if _assets_over_device_http(frame):
        await _device_assets(frame).delete_path(frame, redis, full_path, **_storage_kw(frame, storage_id))
    else:
        await delete_path(db, redis, frame, full_path)
    await _invalidate_frame_assets_cache(redis, frame, assets_path)
    return {"message": "Deleted"}


@api_project.post("/frames/{id:int}/assets/rename")
async def api_frame_assets_rename(
    id: int,
    src: str = Form(...),
    dst: str = Form(...),
    storage: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    storage_id = _asset_storage(frame, storage)

    s_rel = src.lstrip("/")
    d_rel = dst.lstrip("/")
    if any(x in s_rel for x in ["..", "*"]) or os.path.isabs(s_rel):
        _bad_request("Invalid source path")
    if any(x in d_rel for x in ["..", "*"]) or os.path.isabs(d_rel):
        _bad_request("Invalid destination path")

    assets_path = frame.assets_path or "/srv/assets"
    src_full = os.path.normpath(os.path.join(assets_path, s_rel))
    dst_full = os.path.normpath(os.path.join(assets_path, d_rel))
    if not src_full.startswith(
        os.path.normpath(assets_path)
    ) or not dst_full.startswith(os.path.normpath(assets_path)):
        _bad_request("Invalid asset path")

    if _assets_over_device_http(frame):
        await _device_assets(frame).rename_path(
            frame, redis, src_full, dst_full, **_storage_kw(frame, storage_id)
        )
    else:
        await rename_path(db, redis, frame, src_full, dst_full)
    await _invalidate_frame_assets_cache(redis, frame, assets_path)
    return {"message": "Renamed"}


def _reject_embedded_frame(frame: Frame, reason: str) -> None:
    """400 for SSH/agent verbs that have no meaning on a microcontroller.

    Embedded frames have no shell, no systemd service and no FrameOS Remote
    agent; /restart and /reboot stay available through the device's HTTP API.
    """
    if _is_embedded_frame(frame):
        _bad_request(reason)


def _reject_admin_api_only_frame(frame: Frame, reason: str) -> None:
    """400 for SSH/Remote verbs on a Linux frame this backend reaches only
    over its admin API (an adopted generic card: no Remote, no SSH key or
    password). The SSH path would only fail with "No SSH private keys
    available" deep in a task log; saying so up front is kinder — and the
    workspace hides these controls for such frames anyway."""
    if not _is_embedded_frame(frame) and not frame_has_shell_access(frame):
        _bad_request(reason)


NO_SHELL_REASON = (
    "This backend reaches the frame only over its admin API (no FrameOS Remote, no SSH), "
    "so this action is not available"
)


@api_project.post("/frames/{id:int}/ssh_host_key/forget")
async def api_frame_forget_ssh_host_key(
    id: int, redis: Redis = Depends(get_redis), db: Session = Depends(get_db)
):
    """Drop the SSH host key pinned on first connect, so a reinstalled frame
    (new host key at the same address) can be reached again. The next
    connection records whatever key it is offered."""
    frame = _project_frame(db, id) or _not_found()
    frame.ssh_host_key = None
    await update_frame(db, redis, frame)
    await log(
        db, redis, id, "stdinfo",
        "Forgot the stored SSH host key; the next SSH connection records the key it is offered",
    )
    return {"frame": frame.to_dict()}


@api_project.post("/frames/{id:int}/clear_build_cache")
async def api_frame_clear_build_cache(
    id: int, redis: Redis = Depends(get_redis), db: Session = Depends(get_db)
):
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    _reject_embedded_frame(frame, "Embedded frames have no on-device build cache to clear")
    _reject_admin_api_only_frame(frame, f"{NO_SHELL_REASON}: there is no build cache to clear on a release image")

    if await _use_remote(frame, redis):
        try:
            await log(
                db,
                redis,
                id,
                "stdout",
                "> rm -rf /srv/frameos/build/cache && echo DONE",
            )
            await exec_shell_on_frame(
                frame.id,
                "rm -rf /srv/frameos/build/cache && echo DONE",
                redis=redis,
            )
            return {"message": "Build cache cleared successfully"}
        except Exception as e:
            raise HTTPException(
                status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e)
            )

    try:
        ssh = await get_ssh_connection(db, redis, frame)
        try:
            command = "rm -rf /srv/frameos/build/cache && echo 'Build cache cleared'"
            await exec_command(db, redis, frame, ssh, command)
        finally:
            await remove_ssh_connection(db, redis, ssh, frame)
        return {"message": "Build cache cleared successfully"}
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/reset")
async def api_frame_reset_event(
    id: int,
    redis: Redis = Depends(get_redis),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    _reject_embedded_frame(frame, "Reset over SSH is not available for embedded frames; reflash the firmware instead")
    try:
        from app.tasks import reset_frame

        await reset_frame(frame.id, redis)
        return "Success"
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/restart")
async def api_frame_restart_event(
    id: int,
    redis: Redis = Depends(get_redis),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    try:
        from app.tasks import restart_frame

        await _begin_control_progress_for(db, redis, frame, "restart")
        await restart_frame(frame.id, redis)
        return "Success"
    except Exception as e:
        await _fail_deploy_progress_for(db, redis, frame, str(e))
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/reboot")
async def api_frame_reboot_event(
    id: int,
    redis: Redis = Depends(get_redis),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    try:
        from app.tasks import reboot_frame

        await _begin_control_progress_for(db, redis, frame, "reboot")
        await reboot_frame(frame.id, redis)
        return "Success"
    except Exception as e:
        await _fail_deploy_progress_for(db, redis, frame, str(e))
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/deploy_remote")
async def api_frame_deploy_remote_event(
    id: int,
    recompile: bool = False,
    transport: str = "auto",
    redis: Redis = Depends(get_redis),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    _reject_embedded_frame(frame, "FrameOS Remote does not run on embedded frames")
    _reject_admin_api_only_frame(frame, f"{NO_SHELL_REASON}: installing FrameOS Remote needs a shell on the frame")
    remote_transport = _remote_task_transport(transport)
    try:
        from app.tasks import deploy_remote

        await deploy_remote(frame.id, redis, recompile=recompile, transport=remote_transport)
        return "Success"
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/restart_remote")
async def api_frame_restart_remote_event(
    id: int,
    transport: str = "auto",
    redis: Redis = Depends(get_redis),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    _reject_embedded_frame(frame, "FrameOS Remote does not run on embedded frames")
    _reject_admin_api_only_frame(frame, f"{NO_SHELL_REASON}: there is no FrameOS Remote on this frame to restart")
    remote_transport = _remote_task_transport(transport)
    try:
        from app.tasks import restart_remote

        await restart_remote(frame.id, redis, transport=remote_transport)
        return "Success"
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/stop")
async def api_frame_stop_event(
    id: int,
    redis: Redis = Depends(get_redis),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    _reject_embedded_frame(
        frame,
        "Stop is not available for embedded frames — the firmware is the runtime; use restart or reboot instead",
    )
    _reject_admin_api_only_frame(
        frame,
        f"{NO_SHELL_REASON}: stopping frameos.service needs a shell. Use Restart FrameOS or Reboot instead",
    )
    try:
        from app.tasks import stop_frame

        await stop_frame(frame.id, redis)
        return "Success"
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))

@api_project.post("/frames/{id:int}/deploy")
async def api_frame_deploy_event(
    id: int,
    task_id: str | None = Query(None),
    force: bool = Query(False),
    redis: Redis = Depends(get_redis),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    deploy_task_id = _task_id_param(task_id)
    try:
        from app.tasks import deploy_frame
        from app.tasks.deploy_frame import cancel_active_deploy

        if force:
            await cancel_active_deploy(db, redis, frame)
        # Before the enqueue: the worker may pick the job up at once, and its
        # first step must find the record it advances.
        await _begin_deploy_progress_for(db, redis, frame, "full", deploy_task_id)
        await deploy_frame(frame.id, redis, task_id=deploy_task_id)
        return {"message": "Success", "taskId": deploy_task_id}
    except JobAlreadyQueuedError as e:
        await _fail_deploy_progress_for(db, redis, frame, str(e))
        raise HTTPException(status_code=HTTPStatus.CONFLICT, detail=str(e))
    except Exception as e:
        await _fail_deploy_progress_for(db, redis, frame, str(e))
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/cancel_deploy")
async def api_frame_cancel_deploy(
    id: int,
    redis: Redis = Depends(get_redis),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id) or _not_found()
    try:
        from app.tasks.deploy_frame import cancel_active_deploy

        result = await cancel_active_deploy(db, redis, frame)
        return {"message": "Success", **result}
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.get("/frames/{id:int}/buildroot/sd_image")
async def api_frame_buildroot_sd_image_status(
    id: int,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    if (frame.mode or "rpios") != "buildroot":
        _bad_request("SD card image generation is only available for Buildroot frames")

    try:
        platform = normalize_buildroot_platform((frame.buildroot or {}).get("platform"))
    except ValueError as exc:
        _bad_request(str(exc))
    base_entry = None
    try:
        base_entry = await resolve_buildroot_base_entry(platform)
    except Exception:
        if not can_use_precompiled_buildroot_sd_image(frame):
            raise
    return {
        "sdImage": await refresh_buildroot_sd_image_status(db, redis, frame, base_entry)
        or {
            "status": "idle",
            "platform": platform,
        }
    }


@api_project.post("/frames/{id:int}/buildroot/sd_image")
async def api_frame_buildroot_sd_image(
    id: int,
    force: bool = Query(False),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    if (frame.mode or "rpios") != "buildroot":
        _bad_request("SD card image generation is only available for Buildroot frames")

    settings = get_settings_dict(db, project_id=frame.project_id)
    build_environment_provider = selected_build_environment_provider(settings)
    if build_environment_provider == "none" and not can_use_precompiled_buildroot_sd_image(frame):
        _bad_request(
            buildroot_sd_image_no_build_environment_message(
                "precompiled Buildroot SD image mode with no compiled scenes"
            )
        )
    if build_environment_requires_executor_config(build_environment_provider) and get_build_executor_config(db, frame.project_id) is None:
        _bad_request(f"Selected build environment '{build_environment_provider}' is not configured")

    try:
        ensure_buildroot_frame_defaults(frame)
    except ValueError as exc:
        _bad_request(str(exc))

    db.add(frame)
    db.commit()

    try:
        started, sd_image = await start_buildroot_sd_image(db, redis, frame, force=force)
        if started:
            message = "Buildroot SD card image preparation started"
        elif sd_image.get("status") == "ready":
            message = "Buildroot SD card image already ready"
        else:
            message = "Buildroot SD card image preparation already running"
        return {
            "message": message,
            "sdImage": sd_image,
        }
    except ValueError as e:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.get("/frames/{id:int}/buildroot/sd_image/download", dependencies=[Depends(refuse_read_only_token)])
async def api_frame_buildroot_sd_image_download(id: int, db: Session = Depends(get_db)):
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    if (frame.mode or "rpios") != "buildroot":
        _bad_request("SD card image downloads are only available for Buildroot frames")

    sd_image = latest_buildroot_sd_image(frame)
    if not sd_image or sd_image.get("status") != "ready":
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="No ready SD card image for this frame")

    path = sd_image.get("path")
    if not isinstance(path, str) or not os.path.isfile(path):
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Generated SD card image file not found")
    # The path is stored on the frame row, which clients can write (update,
    # import, backup restore). Only ever serve — or gzip next to — a file that
    # the builder itself put under the artifact directory.
    _require_artifact_path(path, buildroot_artifact_dir())

    filename = str(sd_image.get("filename") or f"frameos-{id}.img")
    download_path = path
    download_filename = filename
    if not path.endswith(".gz"):
        download_path = f"{path}.gz"
        download_filename = filename if filename.endswith(".gz") else f"{filename}.gz"
        if not os.path.isfile(download_path) or os.path.getmtime(download_path) < os.path.getmtime(path):
            with open(path, "rb") as source, open(download_path, "wb") as compressed:
                with gzip.GzipFile(filename="", mode="wb", fileobj=compressed, mtime=0) as destination:
                    shutil.copyfileobj(source, destination)

    return FileResponse(download_path, media_type="application/gzip", filename=download_filename)


@api_project.get("/frames/{id:int}/embedded/provisioning", dependencies=[Depends(refuse_read_only_token)])
async def api_frame_embedded_provisioning(
    id: int,
    db: Session = Depends(get_db),
):
    """The console command list that turns a stock release image into this
    frame — the alternative to compiling a per-frame image for a first flash.
    Carries the frame's API key and Wi-Fi password, which the frame payload
    this same session already fetches carries too."""
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    if (frame.mode or "rpios") != "embedded":
        _bad_request("Firmware provisioning is only available for embedded frames")
    # Which images the release carries decides between the layout-matched
    # asset and the generic one; the listing is the same cached lookup the
    # flasher's download goes through, so this costs no GitHub request.
    published_assets = await latest_published_provisioning_assets()
    try:
        return {"provisioning": embedded_provisioning_plan(frame, published_assets)}
    except ValueError as exc:
        _bad_request(str(exc))


# The frame setup document (cloud/docs/flasher.md "The setup document"): what
# a browser needs to turn a blank board into this frame with nothing else to
# ask — the console commands, the Wi-Fi, and the scenes. The backend's own
# flasher reads its scenes from here, flash.frameos.net gets the whole thing
# handed over by this backend's page (a page on plain http has no Web Serial),
# and "Download setup file" saves it for the flasher on another computer.
FRAME_SETUP_FORMAT = "frameos-setup"
FRAME_SETUP_VERSION = 1


@api_project.get("/frames/{id:int}/embedded/setup", dependencies=[Depends(refuse_read_only_token)])
async def api_frame_embedded_setup(
    id: int,
    db: Session = Depends(get_db),
):
    """This frame as a setup document: the provisioning plan and the scenes
    the board's own pull would get (`embedded_scenes_payload`: one empty scene
    for a board rendered here, the runtime's app keywords, no app test files),
    never the stored list as it is. Carries the frame's API key and Wi-Fi
    password, as the provisioning plan does."""
    from app.api.embedded_device import embedded_scenes_payload

    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    if (frame.mode or "rpios") != "embedded":
        _bad_request("A setup document is only available for embedded frames")
    published_assets = await latest_published_provisioning_assets()
    try:
        provisioning = embedded_provisioning_plan(frame, published_assets)
    except ValueError as exc:
        _bad_request(str(exc))
    backend_url = next(
        (setting["value"] for setting in provisioning["settings"] if setting["key"] == "backend"),
        None,
    )
    return {
        "format": FRAME_SETUP_FORMAT,
        "version": FRAME_SETUP_VERSION,
        "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "frame": {"id": frame.id, "name": frame.name or f"Frame {frame.id}"},
        "backend": {"url": backend_url},
        "provisioning": provisioning,
        "scenes": json.loads(embedded_scenes_payload(db, frame)),
    }


@api_project.post("/frames/{id:int}/embedded/firmware/ota")
async def api_frame_embedded_firmware_ota(
    id: int,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Ask the board to install the latest FrameOS release over the air. The
    device pulls this backend's relay of the release manifest and installs
    the signed release image for its flash layout if it runs an older
    version; progress arrives as ``ota:backend`` log lines."""
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    if (frame.mode or "rpios") != "embedded":
        _bad_request("OTA updates are only available for embedded frames")

    from app.tasks.embedded_firmware import embedded_release_firmware_for_frame
    from app.tasks.utils import advance_deploy_progress, begin_deploy_progress, record_task_failure

    release = embedded_release_firmware_for_frame(frame)
    await begin_deploy_progress(
        db, redis, frame, "firmware",
        version=str(release.get("version")) if isinstance(release, dict) and release.get("version") else None,
    )
    try:
        outcome = await request_embedded_firmware_update(db, redis, frame)
    except ValueError as exc:
        await record_task_failure(db, redis, int(frame.id), exc, frame=frame)
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=str(exc))
    # Taken now (the ack, or a pre-queue board's direct poke): the device is
    # off to its updater. Queued: it takes the check on its next wake.
    await advance_deploy_progress(
        db, redis, frame, "downloading" if outcome["applied"] else "waiting", kind="firmware"
    )

    return {
        "message": (
            "Firmware update requested"
            if outcome["applied"]
            else "Firmware update queued; the frame checks for it on its next check-in"
        ),
        "device": outcome,
    }


async def _record_device_reported_frameos_version(db: Session, redis: Redis, frame: Frame, payload: dict) -> None:
    """The version in the deploy baseline (what the drawer's "FrameOS a -> b"
    line and the change indicator compare against) follows what the device
    says it runs: here the upgrade status it just answered, and the version
    its bootup log carries (models/log.py). A shell-less card has no other
    way to report an upgrade, and a frame the backend can deploy to still
    upgrades itself through its own admin UI or the cloud."""
    version = payload.get("current_version") if isinstance(payload, dict) else None
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version.strip()):
        return
    if remember_device_reported_frameos_version(frame, version.strip()):
        await update_frame(db, redis, frame)


async def _relay_device_admin(
    frame: Frame, redis: Redis, path: str, *, method: str = "GET", body: dict | None = None
) -> dict:
    """One request against the frame's admin API with the stored admin login;
    the device's JSON comes back as-is, its errors as a 502 with the detail."""
    status, raw, _headers = await _frame_admin_request(
        frame,
        redis,
        _fetch_frame_http_bytes,
        path=path,
        method=method,
        body=json.dumps(body) if body is not None else None,
        headers={"Content-Type": "application/json"} if body is not None else None,
    )
    try:
        payload = json.loads(raw.decode("utf-8")) if raw else {}
    except (ValueError, UnicodeDecodeError):
        payload = {}
    if status >= 400:
        detail = payload.get("detail") if isinstance(payload, dict) else None
        raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail=f"Frame answered {status}: {detail or raw[:200]!s}")
    return payload if isinstance(payload, dict) else {"result": payload}


@api_project.get("/frames/{id:int}/device/upgrade")
async def api_frame_device_upgrade_status(
    id: int,
    check: bool = Query(False),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """The frame's own signed-release upgrade state (`/api/upgrade/status` on
    the device); `check=1` also asks it to look up the latest release for its
    target. This is the update path for a frame with no shell — the runtime
    fetches the release, verifies the minisign signature itself and installs
    through its privileged door; the backend only nudges and watches."""
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    payload = await _relay_device_admin(frame, redis, "/api/upgrade/status" + ("?check=1" if check else ""))
    payload["shell_access"] = frame_has_shell_access(frame)
    await _record_device_reported_frameos_version(db, redis, frame, payload)
    return payload


@api_project.post("/frames/{id:int}/device/upgrade")
async def api_frame_device_upgrade(
    id: int,
    request: Request,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Ask the frame to upgrade itself to the latest signed release
    (`POST /api/upgrade` on the device); `{"dry_run": true}` only reports
    what it would do."""
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001 - an empty body is "start"
        body = {}
    dry_run = bool(isinstance(body, dict) and body.get("dry_run"))
    payload = await _relay_device_admin(frame, redis, "/api/upgrade", method="POST", body={"dry_run": dry_run})
    payload["shell_access"] = frame_has_shell_access(frame)
    await _record_device_reported_frameos_version(db, redis, frame, payload)
    if not dry_run and payload.get("status") not in ("up_to_date", "error", "failed"):
        # The frame upgrades itself: its cloud:upgrade lines, bootup and
        # first render move the record from here (models/log.py).
        from app.tasks.utils import begin_deploy_progress

        latest = payload.get("latest_version")
        await begin_deploy_progress(
            db, redis, frame, "upgrade",
            version=latest if isinstance(latest, str) and latest else None,
            detail="the frame downloads the release itself",
        )
    return payload


@api_project.get("/frames/{id:int}/commands")
async def api_frame_pending_commands(id: int, db: Session = Depends(get_db)):
    """What is still waiting for this frame to act on it, oldest first.

    Cloud parity endpoint (docs/api-triality.md, docs/cloud-frames.md "Queue
    observability"): the cloud answers this from its durable `frame_commands`
    queue, the backend from its own (app/utils/frame_commands.py) — what an
    ESP32 takes on its next pull. Same wire shape either way, so the
    workspace's "Waiting for the frame" panel is one component. Rows past
    their TTL are filtered, not swept: reading the queue must not change it.
    """
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    return {"commands": list_pending_frame_commands(db, frame)}


@api_project.delete("/frames/{id:int}/commands/{command_id}")
async def api_frame_cancel_pending_command(
    id: int,
    command_id: str,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Take a command back off the queue while it is still undelivered: the
    same terminal state a superseded command gets. 404 when there is nothing
    to cancel — already taken, already expired, already cancelled — because a
    pretend success would have the UI claim it stopped something the device
    had already run."""
    frame = _project_frame(db, id)
    if not frame:
        _not_found()
    if not cancel_frame_command(db, frame, command_id):
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="No pending action with that id")
    await log(db, redis, int(frame.id), "stdinfo", "Cancelled a queued command before the frame took it")
    return {"ok": True}


@api_project.get("/frames/{id:int}/deploy_plan")
async def api_frame_deploy_plan(
    id: int,
    mode: str = Query("combined"),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if not frame:
        _not_found()

    # A GET is read-only: the plan runs against a detached copy of the frame
    # (the same stand-in the POST preview uses) and the workflow is told not
    # to persist the mode it detects, so opening the deploy drawer never
    # rewrites the row. The deploy job applies the detected mode for real.
    plan_frame = _apply_frame_preview_update(frame, FrameUpdateRequest())
    try:
        if mode in {"combined", "full"}:
            with tempfile.TemporaryDirectory() as temp_dir:
                deployer = FrameDeployer(db=db, redis=redis, frame=plan_frame, nim_path="", temp_dir=temp_dir)
                workflow = FrameDeployWorkflow(
                    db=db,
                    redis=redis,
                    frame=plan_frame,
                    deployer=deployer,
                    temp_dir=temp_dir,
                    persist_detected_mode=False,
                )
                plan = await workflow.plan(mode)
        elif mode == "fast":
            deployer = FrameDeployer(db=db, redis=redis, frame=plan_frame, nim_path="", temp_dir="")
            workflow = FrameDeployWorkflow(
                db=db,
                redis=redis,
                frame=plan_frame,
                deployer=deployer,
                temp_dir="",
                persist_detected_mode=False,
            )
            plan = await workflow.plan("fast")
        else:
            _bad_request("mode must be 'combined', 'full' or 'fast'")

        pending_mode_change = getattr(workflow, "pending_mode_change", None)
        if pending_mode_change and pending_mode_change not in plan.notes:
            plan.notes.append(pending_mode_change)
        return {"plan": plan.to_dict()}
    except HTTPException:
        # The unknown-mode 400 is raised inside the try.
        raise
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/deploy_plan")
async def api_frame_deploy_plan_preview(
    id: int,
    data: FrameUpdateRequest,
    mode: str = Query("combined"),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if not frame:
        _not_found()

    preview_frame = _apply_frame_preview_update(frame, data)
    preview_ssh_user_before_plan = preview_frame.ssh_user

    try:
        if mode in {"combined", "full"}:
            with tempfile.TemporaryDirectory() as temp_dir:
                deployer = FrameDeployer(db=db, redis=redis, frame=preview_frame, nim_path="", temp_dir=temp_dir)
                workflow = FrameDeployWorkflow(
                    db=db,
                    redis=redis,
                    frame=preview_frame,
                    deployer=deployer,
                    temp_dir=temp_dir,
                )
                plan = await workflow.plan(mode)
        elif mode == "fast":
            deployer = FrameDeployer(db=db, redis=redis, frame=preview_frame, nim_path="", temp_dir="")
            workflow = FrameDeployWorkflow(
                db=db,
                redis=redis,
                frame=preview_frame,
                deployer=deployer,
                temp_dir="",
            )
            plan = await workflow.plan("fast")
        else:
            _bad_request("mode must be 'combined', 'full' or 'fast'")

        frame_settings_changed = False
        if preview_frame.mode != frame.mode and preview_frame.mode in {"rpios", "buildroot"}:
            frame.mode = preview_frame.mode
            frame_settings_changed = True
        if preview_frame.ssh_user != preview_ssh_user_before_plan and preview_frame.ssh_user != frame.ssh_user:
            frame.ssh_user = preview_frame.ssh_user
            frame_settings_changed = True
        if frame_settings_changed:
            await update_frame(db, redis, frame)

        return {"plan": plan.to_dict()}
    except HTTPException:
        # The unknown-mode 400 is raised inside the try.
        raise
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/fast_deploy")
async def api_frame_fast_deploy_event(
    id: int,
    task_id: str | None = Query(None),
    force: bool = Query(False),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    deploy_task_id = _task_id_param(task_id)
    try:
        from app.tasks import fast_deploy_frame
        from app.tasks.deploy_frame import cancel_active_deploy

        if force:
            await cancel_active_deploy(db, redis, frame)
        await _begin_deploy_progress_for(db, redis, frame, "fast", deploy_task_id)
        await fast_deploy_frame(id, redis, task_id=deploy_task_id)
        return {"message": "Success", "taskId": deploy_task_id}
    except JobAlreadyQueuedError as e:
        await _fail_deploy_progress_for(db, redis, frame, str(e))
        raise HTTPException(status_code=HTTPStatus.CONFLICT, detail=str(e))
    except Exception as e:
        await _fail_deploy_progress_for(db, redis, frame, str(e))
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/embedded/usb_deploy_complete")
async def api_frame_embedded_usb_deploy_complete(
    id: int,
    task_id: str | None = Query(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id) or _not_found()
    if (frame.mode or "rpios") != "embedded":
        _bad_request("USB deploy completion is only available for embedded frames")

    snapshot = frame.to_dict()
    snapshot.pop("last_successful_deploy", None)
    snapshot.pop("last_successful_deploy_at", None)
    frameos_version = current_frameos_version()
    if isinstance(frameos_version, str) and frameos_version:
        snapshot["frameos_version"] = frameos_version
    frame.status = "starting"
    record_successful_deploy(frame, snapshot)
    await update_frame(db, redis, frame)
    # The browser did the flashing; the board's bootup and first render are
    # what is left of this deploy (docs/deploy-progress-contract.json).
    from app.tasks.utils import begin_deploy_progress

    await begin_deploy_progress(
        db, redis, frame, "esp32_usb", deploy_id=_task_id_param(task_id), stage="booting",
        detail="the board restarts on what the browser wrote",
    )
    await log(
        db,
        redis,
        id,
        "stdinfo",
        "Embedded USB fast deploy complete; reload queued",
    )
    if task_id:
        await log(
            db,
            redis,
            id,
            "stdout",
            f"[frameos-task:{_task_id_param(task_id)}] deploy completed fast",
        )
    return {"message": "Success", "frame": frame.to_dict()}


@api_project.post("/frames/{id:int}/set_next_scene")
async def api_frame_set_next_scene(
    id: int,
    data: FrameSetNextSceneRequest,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if not frame:
        _not_found()

    if not any(scene.get("id") == data.sceneId for scene in (frame.scenes or [])):
        _bad_request(f"Scene {data.sceneId} not found on frame")

    if data.state is not None and not isinstance(data.state, dict):
        _bad_request("State must be an object")

    if is_virtual_frame(frame):
        # No device and no boot-scene files: a virtual frame's deploy IS a
        # render (deploy_frame_task), and its switch is what the event route
        # does for setCurrentScene — keep the state and the active scene,
        # render that scene, record the deploy. Until 2026-10-12 this fell
        # through to the SSH branch below and died with "No SSH private keys
        # available for this frame": the workspace routes an activation here
        # for any scene it counts as unsaved or undeployed — a store scene
        # just installed on a virtual frame is — so the Control panel's
        # "Apply to active scene" lost its album and interval on the spot.
        from .virtual_frame import (
            apply_virtual_scene_state,
            mark_virtual_frame_deployed,
            refresh_virtual_frame_image,
        )

        state = data.state if isinstance(data.state, dict) else {}
        if state:
            await apply_virtual_scene_state(redis, frame, data.sceneId, state)
        await _log_virtual_scene_event(
            db, redis, frame, "setCurrentScene", data.sceneId, {"sceneId": data.sceneId, "state": state}
        )
        await _mark_frame_states_cache_stale(redis, frame, scene_id=data.sceneId)
        await refresh_virtual_frame_image(db, redis, frame, scene_id=data.sceneId)
        await mark_virtual_frame_deployed(db, redis, frame)
        return {"message": "Scene applied"}

    if is_thin_client_frame(frame) and not is_queued_embedded_frame(frame):
        # A thin client without the command queue (the Pico) keeps no scenes
        # and no state: the backend renders for it, so the switch is the
        # store its next render pull reads, and the deploy job asks the board
        # to pull now (a sleeping one shows it on its next wake).
        from .embedded_device import clear_thin_client_preview
        from .virtual_frame import apply_virtual_scene_state

        if isinstance(data.state, dict) and data.state:
            await apply_virtual_scene_state(redis, frame, data.sceneId, data.state)
        await clear_thin_client_preview(redis, frame)
        await _mark_frame_states_cache_stale(redis, frame, scene_id=data.sceneId)
        try:
            from app.tasks import fast_deploy_frame

            await _begin_deploy_progress_for(db, redis, frame, "fast", None)
            await fast_deploy_frame(id, redis)
        except Exception as e:
            await _fail_deploy_progress_for(db, redis, frame, str(e))
            raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))
        return {"message": "Scene applied"}

    if is_queued_embedded_frame(frame):
        # The scenes and settings the frame pulls are already the saved
        # ones; the deploy job records the deploy when the frame pulls them,
        # and the switch rides the same queue, right behind.
        try:
            from app.tasks import fast_deploy_frame

            await _begin_deploy_progress_for(db, redis, frame, "fast", None)
            await fast_deploy_frame(id, redis)
        except Exception as e:
            await _fail_deploy_progress_for(db, redis, frame, str(e))
            raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))
        command: dict[str, Any] = {"scene_id": data.sceneId}
        if isinstance(data.state, dict) and data.state:
            command["state"] = data.state
        outcome = await queue_embedded_command(
            db,
            redis,
            frame,
            "set_current_scene",
            command,
            detail=_scene_name(frame, data.sceneId),
            wait_seconds=EMBEDDED_EVENT_WAIT_SECONDS,
        )
        if outcome["status"] == "failed":
            raise HTTPException(
                status_code=HTTPStatus.BAD_GATEWAY,
                detail=f"The frame refused the scene switch: {outcome.get('error')}",
            )
        return {
            "message": "Scene applied" if outcome["applied"] else "Scene switch queued for the frame's next check-in",
            **outcome,
        }

    if not _is_embedded_frame(frame) and not frame_has_shell_access(frame):
        # No shell to write the boot-scene files with: the deploy job pushes
        # the scenes over the frame's admin API and switches to this one once
        # the runtime has taken them (frame_sync.push_backend_state_to_device).
        try:
            from app.tasks import fast_deploy_frame

            await _begin_deploy_progress_for(db, redis, frame, "fast", None)
            await fast_deploy_frame(
                id, redis, activate_scene={"sceneId": data.sceneId, "state": data.state or {}}
            )
        except Exception as e:
            await _fail_deploy_progress_for(db, redis, frame, str(e))
            raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))
        return {"message": "Scene deploy queued over the frame's admin API"}

    state_dir = _frame_state_dir(frame)
    await make_dir(db, redis, frame, state_dir)

    scene_payload = {"sceneId": data.sceneId}
    state_payload = data.state or {}
    scene_state_path = os.path.join(
        state_dir, f"scene-{_sanitize_scene_state_filename(data.sceneId)}.json"
    )

    await upload_file(
        db,
        redis,
        frame,
        os.path.join(state_dir, "scene.json"),
        (json.dumps(scene_payload, indent=2) + "\n").encode("utf-8"),
    )
    await upload_file(
        db,
        redis,
        frame,
        scene_state_path,
        (json.dumps(state_payload, indent=2) + "\n").encode("utf-8"),
    )

    try:
        await _begin_deploy_progress_for(db, redis, frame, "fast" if data.fastDeploy else "full", None)
        if data.fastDeploy:
            from app.tasks import fast_deploy_frame

            await fast_deploy_frame(id, redis)
        else:
            from app.tasks import deploy_frame

            await deploy_frame(id, redis)
    except Exception as e:
        await _fail_deploy_progress_for(db, redis, frame, str(e))
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))

    return {"message": "Next scene queued for boot"}


def check_frame_settings(update_data: dict[str, Any], frame: Frame) -> None:
    """The checks and rewrites every write of a frame's settings goes
    through, before any of it is set: the settings form's save and an
    imported frame file alike (a file is somebody's JSON). Raises the 400."""
    # The schedule becomes "<schedule> root <command>" in /etc/cron.d on the
    # next deploy; refuse what cron cannot parse or what would add a line.
    reboot_update = update_data.get("reboot")
    if isinstance(reboot_update, dict) and str(reboot_update.get("enabled")).lower() == "true":
        crontab = reboot_update.get("crontab")
        crontab_error = reboot_crontab_error(crontab) if isinstance(crontab, str) else "The reboot schedule is not text"
        if crontab_error:
            raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=crontab_error)
    # A new assets folder for a Linux frame must be inside the asset roots
    # (app/utils/assets_path.py); the folder the frame already has is left
    # alone, since the form sends every field. An ESP32 mounts its SD card
    # there instead.
    from app.utils.assets_path import ASSETS_PATH_RULE, assets_path_change_allowed

    assets_path_update = update_data.get("assets_path")
    if (
        isinstance(assets_path_update, str)
        and (update_data.get("mode") or frame.mode or "rpios") != "embedded"
        and not assets_path_change_allowed(assets_path_update, frame.assets_path)
    ):
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=ASSETS_PATH_RULE)
    if isinstance(update_data.get("scenes"), str):
        try:
            update_data["scenes"] = json.loads(update_data["scenes"])
        except json.JSONDecodeError:
            raise HTTPException(status_code=400, detail="Invalid input for scenes (must be JSON)")
    # Templates, imports and chat-built scenes arrive without an execution
    # mode; stamp it here so nothing downstream has to guess.
    bad_layouts = bad_layouts_message(update_data.get("scenes"))
    if bad_layouts:
        _bad_request(bad_layouts)
    # An app's config.json is what it asks for (permissions, settings), read
    # one way by every surface and by the frame (utils/app_config.py): one
    # that is not strict JSON is not saved.
    bad_app_configs = bad_app_configs_message(update_data.get("scenes"))
    if bad_app_configs:
        _bad_request(bad_app_configs)
    normalize_scenes_execution(update_data.get("scenes"))
    # An editor tab or a saved draft from before the upgrade still holds the
    # retired Nim keyword (data/immich); store it as the JS app it became.
    from app.utils.retired_apps import retire_apps_in_scenes

    retire_apps_in_scenes(update_data.get("scenes"))

    if "server_host" in update_data:
        # Handed to the device as frame.json serverHost on the next deploy or
        # sync, so only the bare host is stored: a scheme or port typed into
        # the field ("https://host:8443") moves to its own column and wins
        # over the form's sibling fields. An empty value is the documented
        # "no backend" state.
        _require_valid_device_server_host(update_data["server_host"])
        typed = split_typed_address(update_data["server_host"])
        update_data["server_host"] = typed.host
        if typed.port is not None:
            update_data["server_port"] = typed.port
        if typed.said_scheme:
            update_data["server_scheme"] = typed.scheme


def normalize_frame_settings(frame: Frame, update_data: dict[str, Any], previous_agent: Any) -> None:
    """What every write of a frame's settings stores in its normal form,
    after the values are set (the form's save and an import alike)."""
    if "agent" in update_data:
        frame.agent = ensure_agent_shared_secret(frame.agent, previous_agent)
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


@api_project.post("/frames/{id:int}")
async def api_frame_update_endpoint(
    id: int,
    data: FrameUpdateRequest,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if not frame:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")

    update_data = data.model_dump(exclude_unset=True)
    # On a frame this backend can only reach over its admin API, that login
    # is the one way in: switching it off or blanking it locks the backend
    # out for good. The form disables the switch and says why; this is the
    # same rule for API callers.
    if "frame_admin_auth" in update_data and not frame_has_shell_access(frame):
        proposed = normalize_frame_admin_auth(update_data.get("frame_admin_auth"))
        if not (proposed["enabled"] and proposed["user"] and proposed["pass"]):
            raise HTTPException(
                status_code=HTTPStatus.BAD_REQUEST,
                detail="The admin login is the only way this backend reaches the frame (no SSH key, "
                "password or FrameOS Remote on it) — it cannot be disabled or left blank",
            )
    previous_buildroot_sd_image_fingerprint = (
        buildroot_sd_image_config_fingerprint(frame)
        if (frame.mode or "rpios") == "buildroot"
        else ""
    )
    check_frame_settings(update_data, frame)

    old_mode = frame.mode
    old_device = frame.device
    previous_sd_image = (frame.buildroot or {}).get("sdImage") if isinstance(frame.buildroot, dict) else None
    previous_embedded_boot = (frame.embedded or {}).get("lastBoot") if isinstance(frame.embedded, dict) else None
    previous_embedded_storage = (frame.embedded or {}).get("storage") if isinstance(frame.embedded, dict) else None
    previous_scene_import = (frame.embedded or {}).get(SCENE_IMPORT_KEY) if isinstance(frame.embedded, dict) else None
    previous_agent = frame.agent
    for field, value in update_data.items():
        setattr(frame, field, value)
    normalize_frame_settings(frame, update_data, previous_agent)

    if "buildroot" in update_data:
        # buildroot.sdImage is build output owned by the backend (written by the
        # SD image worker), not frame configuration. Clients echo back whatever
        # copy they loaded with the form, so accepting it here would revert the
        # record to a stale image the moment anyone saves the frame after a
        # rebuild. Keep the server-side record authoritative.
        buildroot = dict(frame.buildroot or {})
        if previous_sd_image is not None:
            buildroot["sdImage"] = previous_sd_image
        else:
            buildroot.pop("sdImage", None)
        frame.buildroot = buildroot

    if "embedded" in update_data:
        # The same for an ESP32: embedded.lastBoot is what the board's last
        # bootup line said (models/log.py), and its IP and version are what
        # the backend reaches the board by. A form loaded before the board
        # woke would put the older boot back. embedded.layout is derived on
        # every read and never stored.
        embedded = dict(frame.embedded or {})
        embedded.pop("layout", None)
        if previous_embedded_boot is not None:
            embedded["lastBoot"] = previous_embedded_boot
        else:
            embedded.pop("lastBoot", None)
        # And embedded.storage, what the board said its state partition holds.
        if previous_embedded_storage is not None:
            embedded["storage"] = previous_embedded_storage
        else:
            embedded.pop("storage", None)
        # And whether an adopted board's own scenes are still to be read
        # (utils/embedded_scene_import.py): a form must neither drop the mark
        # nor bring it back.
        if previous_scene_import is not None:
            embedded[SCENE_IMPORT_KEY] = previous_scene_import
        else:
            embedded.pop(SCENE_IMPORT_KEY, None)
        frame.embedded = embedded

    if data.mode == "buildroot" or ((frame.mode or "rpios") == "buildroot" and "buildroot" in update_data):
        try:
            ensure_buildroot_frame_defaults(frame, (frame.buildroot or {}).get("platform"))
        except ValueError as exc:
            _bad_request(str(exc))
    elif data.mode == "embedded" or (frame.mode or "rpios") == "embedded":
        try:
            ensure_embedded_frame_defaults(frame, (frame.embedded or {}).get("platform"))
        except ValueError as exc:
            _bad_request(str(exc))
    elif data.mode == "rpios" and old_mode == "buildroot" and frame.ssh_user == "root":
        frame.ssh_user = "pi"
    apply_device_config_defaults(frame, old_device)
    apply_device_gpio_button_defaults(frame, old_device)

    if (
        (frame.mode or "rpios") == "buildroot"
        and previous_buildroot_sd_image_fingerprint
        and buildroot_sd_image_config_fingerprint(frame) != previous_buildroot_sd_image_fingerprint
    ):
        clear_buildroot_sd_image(frame)

    await update_frame(db, redis, frame)

    if data.next_action == "restart":
        from app.tasks import restart_frame

        await _begin_control_progress_for(db, redis, frame, "restart")
        await restart_frame(id, redis)
    elif data.next_action == "reboot":
        from app.tasks import reboot_frame

        await _begin_control_progress_for(db, redis, frame, "reboot")
        await reboot_frame(id, redis)
    elif data.next_action == "stop":
        from app.tasks import stop_frame

        await stop_frame(id, redis)
    elif data.next_action == "deploy":
        from app.tasks import deploy_frame

        await _begin_deploy_progress_for(db, redis, frame, "full", None)
        await deploy_frame(id, redis)

    return {"message": "Frame updated successfully"}




@api_project.post("/frames/{id:int}/tls/generate")
async def api_frame_generate_tls_material_endpoint(
    id: int,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if not frame:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")

    material = generate_frame_tls_material(frame.frame_host or "")
    server_not_valid_after = parse_certificate_not_valid_after(material["server"])
    client_ca_not_valid_after = parse_certificate_not_valid_after(material["client_ca"])

    return {
        "certs": {
            "server": material["server"],
            "server_key": material["server_key"],
            "client_ca": material["client_ca"],
        },
        "server_cert_not_valid_after": _serialize_datetime(server_not_valid_after),
        "client_ca_cert_not_valid_after": _serialize_datetime(client_ca_not_valid_after),
    }


@api_project.post("/frames/new", response_model=FrameResponse)
async def api_frame_new(
    data: FrameCreateRequest,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    project_id = current_project_id()
    settings = get_settings_dict(db, project_id=project_id)
    if isinstance(data.network, dict) and is_masked_setting_value(data.network.get("wifiPassword")):
        # The add-frame form prefills the passphrase from GET /api/settings,
        # which answers a mask (app/utils/settings_secrets); the real default
        # is substituted here so the frame never carries the mask.
        data.network = {
            **data.network,
            "wifiPassword": resolve_masked_secret(
                data.network.get("wifiPassword"), (settings.get("defaults") or {}).get("wifiPassword")
            ),
        }
    _require_valid_device_server_host(data.server_host)
    try:
        if data.mode == "buildroot":
            normalize_buildroot_platform(data.platform)
            validate_buildroot_network(data.network)
        elif data.mode == "embedded":
            normalize_embedded_platform(data.platform)

        frame = await new_frame(
            db,
            redis,
            data.name,
            data.frame_host,
            data.server_host,
            data.device,
            project_id=project_id,
            server_port=data.server_port,
            server_scheme=data.server_scheme,
        )
        if data.device_config is not None:
            frame.device_config = dict(data.device_config)
        if data.embedded is not None:
            frame.embedded = dict(data.embedded)
        if data.gpio_buttons is not None:
            frame.gpio_buttons = list(data.gpio_buttons)
        if data.event_map is not None:
            frame.event_map = list(data.event_map)
        if data.input_settings is not None:
            frame.input_settings = normalize_input_settings(data.input_settings)
        apply_device_config_defaults(frame)
        apply_device_gpio_button_defaults(frame)

        if data.ssh_keys is not None:
            frame.ssh_keys = list(dict.fromkeys([key for key in data.ssh_keys if key]))
        else:
            frame.ssh_keys = default_ssh_key_ids(settings) or None
        # The SSH install form carries the password inside the connection
        # string ("user:pass@host"), which new_frame() already parsed. Only
        # an explicitly supplied ssh_pass (the SD-card form's root password
        # field) may override it; a missing field must not wipe it.
        if data.ssh_pass is not None:
            frame.ssh_pass = data.ssh_pass

        frame.mode = data.mode or "rpios"
        if frame.mode == "buildroot":
            frame.timezone = frame_timezone(data.timezone, (settings.get("defaults") or {}).get("timezone"))
            frame.network = {
                **(frame.network or {}),
                **(data.network or {}),
            }
            # Remote on by default for a flashed card, but the add-frame form
            # can turn it off for an SSH-only frame. Applied here, at creation,
            # so nothing later re-imposes it.
            frame.agent = {
                **(frame.agent or {}),
                **buildroot_agent_defaults(),
                **(data.agent or {}),
            }
            ensure_buildroot_frame_defaults(frame, data.platform)
            validate_buildroot_wifi_credentials(frame)
            db.add(frame)
            db.commit()
            db.refresh(frame)
        elif frame.mode == "embedded":
            frame.timezone = frame_timezone(data.timezone, (settings.get("defaults") or {}).get("timezone"))
            if data.network:
                frame.network = {
                    **(frame.network or {}),
                    **data.network,
                }
            ensure_embedded_frame_defaults(frame, data.platform)
            seed_embedded_preset_rotation(frame)
            db.add(frame)
            db.commit()
            db.refresh(frame)
        else:
            frame.timezone = normalize_timezone(data.timezone) or None
            rpios_settings = {**(frame.rpios or {})}
            rpios_settings["platform"] = data.platform or (frame.rpios or {}).get('platform') or ''
            frame.rpios = rpios_settings
            if data.agent:
                frame.agent = ensure_agent_shared_secret(
                    {**(frame.agent or {}), **data.agent},
                    frame.agent,
                )
            db.add(frame)
            db.commit()
            db.refresh(frame)

        return {"frame": frame.to_dict()}
    except ValueError as e:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=str(e))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.post("/frames/{id:int}/ssh_keys")
async def api_frame_update_ssh_keys(
    id: int,
    data: FrameSSHKeysUpdateRequest,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    frame = _project_frame(db, id)
    if not frame:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    _reject_admin_api_only_frame(
        frame,
        f"{NO_SHELL_REASON}: authorized keys are installed over SSH, which needs a key already on the frame",
    )

    settings = get_settings_dict(db, project_id=frame.project_id)
    try:
        new_keys, public_keys, known_public_keys = resolve_authorized_keys_update(
            data.ssh_keys,
            frame.ssh_keys,
            settings,
        )
        await _install_authorized_keys(db, redis, frame, public_keys, known_public_keys)
    except ValueError as exc:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=str(exc))
    frame.ssh_keys = new_keys
    if (frame.mode or "rpios") == "buildroot":
        clear_buildroot_sd_image(frame)
    await update_frame(db, redis, frame)

    return {"message": "SSH keys updated successfully"}


@api_project.post("/frames/adopt", response_model=FrameResponse)
async def api_frame_adopt(
    data: FrameAdoptRequest,
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Adopt a running standalone frame: log into its local admin API, import
    its config and scenes, and write this backend's server credentials back so
    the device becomes backend-managed (docs/api-triality.md)."""
    frame = await adopt_standalone_frame(
        db, redis, data, _fetch_frame_http_bytes, project_id=current_project_id()
    )
    return {"frame": frame.to_dict()}


# The keys `POST /frames/import` takes: exactly what the settings form may
# set. Deploy state, TOFU host keys, `status`, `apps`, id/project are decided
# by this backend, never read from a file.
FRAME_IMPORT_KEYS = frozenset(FrameUpdateRequest.model_fields.keys())
# Handed to new_frame; not set again afterwards.
FRAME_IMPORT_CREATE_KEYS = frozenset({"name", "frame_host", "server_host", "device"})
MAX_FRAME_IMPORT_BYTES = 16 * 1024 * 1024


@api_project.post("/frames/import", response_model=FrameResponse)
async def api_frame_import(
    request: Request,
    file: UploadFile = File(None),
    db: Session = Depends(get_db),
    redis: Redis = Depends(get_redis),
):
    """Import a frame from a JSON body or uploaded file.

    Only the keys a frame's settings form can set (FrameUpdateRequest) are
    taken, type-checked. The old `setattr` over every key with a matching
    attribute let an export forge the deploy baseline (`last_successful_deploy`,
    so every pending-change indicator went quiet), pre-pin an SSH host key
    (defeating first-connect trust), or set `status` and `apps` — none of
    which a person restoring a backup means to carry over.
    """
    try:
        if file is not None:
            reject_oversized_content_length(request, MAX_FRAME_IMPORT_BYTES)
            content = await read_upload_limited(file, MAX_FRAME_IMPORT_BYTES)
        else:
            content = await read_body_limited(request, MAX_FRAME_IMPORT_BYTES, "Frame export too large")
        data = json.loads(content)
        if not isinstance(data, dict):
            raise ValueError("not an object")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail="Invalid JSON")

    importable = {key: value for key, value in data.items() if key in FRAME_IMPORT_KEYS}
    try:
        FrameUpdateRequest.model_validate(importable)
    except ValidationError as exc:
        raise RequestValidationError(exc.errors())
    # What a device reported about itself (an ESP32's last boot address, the
    # SD image this backend built) is this backend's to learn, never a
    # file's: a last boot address is where requests carrying the frame's
    # key are sent.
    for owned_key, kept in (
        ("embedded", ("lastBoot", "storage", "layout", SCENE_IMPORT_KEY)),
        ("buildroot", ("sdImage",)),
    ):
        if isinstance(importable.get(owned_key), dict):
            importable[owned_key] = {k: v for k, v in importable[owned_key].items() if k not in kept}
    # The form's own checks: a cron line run as root, an assets folder
    # outside the asset roots, scenes and layouts, the server address.
    check_frame_settings(importable, Frame(project_id=current_project_id(), assets_path=None, mode=None))

    _require_valid_device_server_host(data.get("server_host"))
    try:
        frame = await new_frame(
            db,
            redis,
            data.get("name"),
            data.get("frame_host"),
            importable.get("server_host", data.get("server_host")),
            data.get("device"),
            project_id=current_project_id(),
            server_port=importable.get("server_port", data.get("server_port")),
            server_scheme=importable.get("server_scheme", data.get("server_scheme")),
        )

        previous_agent = frame.agent
        for key, value in importable.items():
            if key in FRAME_IMPORT_CREATE_KEYS:
                continue
            if key == "server_api_key":
                if not value or db.query(Frame).filter(Frame.server_api_key == value, Frame.id != frame.id).first():
                    continue
            setattr(frame, key, value)
        normalize_frame_settings(frame, importable, previous_agent)

        await update_frame(db, redis, frame)
        db.refresh(frame)

        return {"frame": frame.to_dict()}
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.delete("/frames/{frame_id}")
async def api_frame_delete(
    frame_id: int, db: Session = Depends(get_db), redis: Redis = Depends(get_redis)
):
    frame = _project_frame(db, frame_id)
    if frame is not None and is_virtual_frame(frame):
        virtual_assets.delete_frame_assets(frame)
    success = await delete_frame(db, redis, frame_id, current_project_id())
    if success:
        return {"message": "Frame deleted successfully"}
    else:
        raise HTTPException(status_code=404, detail="Frame not found")


REBOOT_CONTEXT_LOOKBACK = timedelta(minutes=30)


def _json_log_payload(line: str) -> dict[str, Any] | None:
    try:
        payload = json.loads(line)
    except (TypeError, ValueError):
        return None
    return payload if isinstance(payload, dict) else None


def _reboot_kind_from_service_result(service_result: str | None) -> str | None:
    if not service_result:
        return None
    if service_result == "oom-kill":
        return "oom"
    if service_result == "watchdog":
        return "watchdog"
    if service_result == "success":
        return "initiated"
    return "error"


def _reboot_details_from_payload(payload: dict[str, Any]) -> dict[str, Any]:
    reboot = payload.get("reboot")
    if not isinstance(reboot, dict):
        return {}

    details: dict[str, Any] = {}
    field_map = {
        "bootId": "boot_id",
        "boot_id": "boot_id",
        "previousBootId": "previous_boot_id",
        "previous_boot_id": "previous_boot_id",
        "kind": "kind",
        "reason": "reason",
        "source": "source",
        "message": "message",
        "error": "error",
        "serviceResult": "service_result",
        "service_result": "service_result",
        "exitCode": "exit_code",
        "exit_code": "exit_code",
        "exitStatus": "exit_status",
        "exit_status": "exit_status",
    }
    for source_key, target_key in field_map.items():
        value = reboot.get(source_key)
        if value is not None and value != "":
            details[target_key] = str(value)

    if "kind" not in details:
        kind = _reboot_kind_from_service_result(details.get("service_result"))
        if kind:
            details["kind"] = kind
    return details


def _line_without_prompt(line: str) -> str:
    return line[2:].strip() if line.startswith("> ") else line.strip()


def _reboot_hint_from_log(log: Log) -> dict[str, Any] | None:
    line = _line_without_prompt(log.line)
    lower = line.lower()

    if any(token in lower for token in ("oom-kill", "oom killer", "out of memory", "killed process")):
        return {"kind": "oom", "reason": "OOM restart", "source": "system", "message": line}

    if "reload failed" in lower or "reload request failed" in lower:
        return {"kind": "error", "reason": "Reload error triggered FrameOS restart", "source": "backend", "error": line}

    if log.type == "stderr" or any(token in lower for token in (" failed", " error", "exception")):
        return {"kind": "error", "reason": "Error before restart", "source": "backend", "error": line}

    if "rebooting device" in lower:
        return {"kind": "initiated", "reason": line, "source": "backend", "message": line}

    if line in {"sudo reboot", "sudo -n reboot", "/sbin/shutdown -r now", "sudo shutdown -r now"} or "systemctl reboot" in lower:
        return {"kind": "initiated", "reason": "Device reboot requested", "source": "backend", "message": line}

    if "restarting frameos" in lower or line in {
        "sudo systemctl restart frameos.service",
        "sudo -n systemctl restart frameos.service",
        "systemctl restart frameos.service",
        "sudo systemctl start frameos.service",
        "sudo -n systemctl start frameos.service",
    }:
        return {"kind": "initiated", "reason": "FrameOS restart requested", "source": "backend", "message": line}

    return None


def _reboot_hint_for_boot(logs_before_boot: list[Log]) -> dict[str, Any]:
    for entry in reversed(logs_before_boot):
        hint = _reboot_hint_from_log(entry)
        if hint:
            return hint
    return {}


def _merge_reboot_details(primary: dict[str, Any], secondary: dict[str, Any]) -> dict[str, Any]:
    if not secondary:
        return primary
    merged = {**primary}
    primary_kind = primary.get("kind")
    secondary_kind = secondary.get("kind")
    if not primary_kind or primary_kind in {"initiated", "clean", "unknown"} or secondary_kind in {"oom", "error"}:
        merged.update(secondary)
    return merged


# Reboot markers come from the frame's ``bootup`` webhook lines. Both metrics
# routes used to walk EVERY log row of the frame (up to LOG_LIMIT_PER_FRAME,
# each parsed as JSON) on every GET; now only the bootup lines inside the
# requested window are selected, at most REBOOT_MARKERS_MAX of them, and the
# context that classifies each boot (the lines just before it) is a second
# bounded SELECT per marker.
REBOOT_MARKERS_MAX = 100
REBOOT_CONTEXT_MAX_LINES = 200
# A boot that precedes the first metric sample by up to this much still
# belongs to that sample's window: the runtime posts its first metrics one
# ``metrics_interval`` after it comes up.
REBOOT_MARKERS_WINDOW_LEAD = timedelta(hours=1)


def _naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(timezone.utc).replace(tzinfo=None)


def _frame_reboot_markers(
    db: Session,
    frame: Frame,
    since: Optional[datetime] = None,
    until: Optional[datetime] = None,
) -> list[dict[str, Any]]:
    scoped = db.query(Log).filter(Log.project_id == frame.project_id, Log.frame_id == frame.id)
    boots = scoped.filter(Log.type == "webhook", Log.line.contains("bootup"))
    if since is not None:
        boots = boots.filter(Log.timestamp >= _naive_utc(since))
    if until is not None:
        boots = boots.filter(Log.timestamp <= _naive_utc(until))
    boot_logs = boots.order_by(Log.timestamp.desc(), Log.id.desc()).limit(REBOOT_MARKERS_MAX).all()

    markers: list[dict[str, Any]] = []
    for log_entry in reversed(boot_logs):
        payload = _json_log_payload(log_entry.line)
        if not payload or payload.get("event") != "bootup":
            continue
        details = _reboot_details_from_payload(payload)
        lookback_start = log_entry.timestamp - REBOOT_CONTEXT_LOOKBACK
        nearby_context = (
            scoped.filter(Log.timestamp >= lookback_start, Log.timestamp <= log_entry.timestamp, Log.id < log_entry.id)
            .order_by(Log.timestamp.desc(), Log.id.desc())
            .limit(REBOOT_CONTEXT_MAX_LINES)
            .all()
        )
        details = _merge_reboot_details(details, _reboot_hint_for_boot(list(reversed(nearby_context))))
        timestamp = log_entry.timestamp
        if timestamp.tzinfo is None:
            timestamp = timestamp.replace(tzinfo=timezone.utc)
        else:
            timestamp = timestamp.astimezone(timezone.utc)
        markers.append(
            {
                "timestamp": timestamp.isoformat(),
                "log_id": log_entry.id,
                **details,
            }
        )
    return markers


def _reboot_markers_for_metrics(
    db: Session,
    frame: Frame,
    metrics: list[Metrics],
    since: Optional[datetime] = None,
) -> list[dict[str, Any]]:
    """Markers for the window the returned ``metrics`` span. With no explicit
    ``since`` the window starts a little before the oldest returned sample;
    with no samples at all there is no window and the newest boots are
    returned (still bounded by REBOOT_MARKERS_MAX)."""
    until: Optional[datetime] = None
    if metrics:
        oldest = min(metric.timestamp for metric in metrics)
        newest = max(metric.timestamp for metric in metrics)
        if since is None:
            since = oldest - REBOOT_MARKERS_WINDOW_LEAD
        until = newest
    return _frame_reboot_markers(db, frame, since, until)


@api_project.get("/frames/{id:int}/metrics", response_model=FrameMetricsResponse)
async def api_frame_metrics(
    id: int,
    reboots: bool = Query(True, description="Attach the reboot markers inside the returned samples' window"),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    try:
        # The retained window, newest first, so the bound holds even between
        # two trims; served oldest first like before.
        metrics = (
            db.query(Metrics)
            .filter_by(project_id=frame.project_id, frame_id=id)
            .order_by(Metrics.timestamp.desc(), Metrics.id.desc())
            .limit(METRICS_RETAINED_PER_FRAME)
            .all()
        )
        metrics.reverse()
        return {
            "metrics": [metric.to_dict() for metric in metrics],
            "reboots": _reboot_markers_for_metrics(db, frame, metrics) if reboots else [],
            "retained": METRICS_RETAINED_PER_FRAME,
        }
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))


@api_project.get("/frames/{id:int}/metrics/recent", response_model=FrameMetricsResponse)
async def api_frame_recent_metrics(
    id: int,
    limit: int = Query(1000, ge=1, le=1000),
    since: Optional[datetime] = Query(None),
    reboots: bool = Query(True, description="Attach the reboot markers inside the returned samples' window"),
    db: Session = Depends(get_db),
):
    frame = _project_frame(db, id)
    if frame is None:
        raise HTTPException(status_code=HTTPStatus.NOT_FOUND, detail="Frame not found")
    try:
        query = db.query(Metrics).filter_by(project_id=frame.project_id, frame_id=id)
        if since is not None:
            query = query.filter(Metrics.timestamp >= _naive_utc(since))
        metrics = query.order_by(Metrics.timestamp.desc()).limit(limit).all()
        metrics.reverse()
        return {
            "metrics": [metric.to_dict() for metric in metrics],
            "reboots": _reboot_markers_for_metrics(db, frame, metrics, since) if reboots else [],
            "retained": METRICS_RETAINED_PER_FRAME,
        }
    except Exception as e:
        raise HTTPException(status_code=HTTPStatus.INTERNAL_SERVER_ERROR, detail=str(e))
