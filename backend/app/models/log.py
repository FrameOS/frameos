import json
import logging
import re
from datetime import timezone, datetime, timedelta
from copy import deepcopy
from ipaddress import ip_address
from typing import Any, Optional
from arq import ArqRedis as Redis

from .frame import Frame, record_successful_deploy, remember_device_reported_frameos_version, update_frame
from app.utils.deploy_progress import fold_log as fold_deploy_progress_log
from app.utils.firmware_update import (
    LEAVE as FIRMWARE_UPDATE_LEAVE,
    firmware_update_after_boot,
    firmware_update_already_applied,
    firmware_update_done,
    firmware_update_from_log,
)
from .metrics import new_metrics
from app.database import Base
from app.utils.events_contract_gen import SCENE_CHANGED_LOG_EVENTS
from app.utils.timezone import stored_timezone
from sqlalchemy import Index, Integer, String, DateTime, ForeignKey, Text, delete, event, func, select
from sqlalchemy.orm import relationship, backref, Session, mapped_column
from app.websockets import publish_message

logger = logging.getLogger(__name__)

LOG_LIMIT_PER_FRAME = 10000
# Run the count+prune query only every N inserts per frame (per process).
# Frames stream logs continuously; counting on every insert dominated
# ingestion cost before the (frame_id, timestamp) index existed.
PRUNE_CHECK_EVERY = 100
FRAME_ACTIVITY_LOG_TYPES = ("webhook",)

_inserts_since_prune_check: dict[int, int] = {}


def _aware_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _parse_iso_datetime(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return _aware_utc(parsed)


def _is_ip_literal(value: Any) -> bool:
    if not isinstance(value, str) or not value.strip():
        return False
    try:
        ip_address(value)
    except ValueError:
        return False
    return True


def _is_mdns_name(host: str) -> bool:
    return host.strip().lower().rstrip(".").endswith(".local")


def _follow_boot_ip_enabled(frame: Frame) -> bool:
    embedded = frame.embedded if isinstance(frame.embedded, dict) else {}
    return bool(embedded.get("followBootIp"))


def _accepted_boot_ip(frame: Frame, log: dict, ip: str | None) -> str | None:
    """The address a `bootup` event may move `frame_host` to, or None.

    Anyone holding a frame's server_api_key can post a bootup, and the backend
    then pushes ssh credentials and frame.json at whatever host it records, so
    the device's own claim is not enough. An embedded frame that DHCP moved is
    still followed: its claimed address must be the one the request really
    came from (`ip`: the socket peer, or what a proxy named in
    FRAMEOS_TRUSTED_PROXIES forwarded — never a header from an arbitrary
    LAN peer). An explicit
    `embedded.followBootIp` opt-in trusts the claim as-is; a hostname in
    `frame_host` is never replaced, except a `.local` one: the ESP32
    firmware answers no mDNS, so that name (the `frame{id}.local` default
    embedded frames get) can never resolve.
    """
    if (frame.mode or "rpios") != "embedded":
        return None
    claimed = log.get("ip")
    if not _is_ip_literal(claimed):
        claimed = ip if _is_ip_literal(ip) else None
    if not claimed:
        return None
    current_host = frame.frame_host or ""
    if current_host and not _is_ip_literal(current_host) and not _is_mdns_name(current_host):
        return None
    if claimed == current_host:
        return None
    if claimed == ip or _follow_boot_ip_enabled(frame):
        return claimed
    logger.warning(
        "Ignoring bootup ip %s for frame %s: request came from %s and embedded.followBootIp is off "
        "(behind a reverse proxy, name it in FRAMEOS_TRUSTED_PROXIES so its X-Forwarded-For counts)",
        claimed, frame.id, ip,
    )
    return None


def _frameos_version_from_boot(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    # Bounded: the text is the frame's, and an open-ended run of digits is
    # searched again from each of them.
    match = re.search(r"(\d{1,9}\.\d{1,9}\.\d{1,9})", value)
    return match.group(1) if match else None


def _sleep_forecast_changes(frame: Frame, event: str, log: dict, timestamp: datetime) -> dict[str, Any]:
    """The device's own sleep forecast, kept on the frame row the way the
    cloud keeps a frame's `sleep` message (docs/cloud-frames.md): an ESP32
    about to deep-sleep logs `{"event":"sleep","wakeInSeconds":N,
    "nextRenderAt":T,"reason":"battery"}` as the last line of its pass. The
    workspace says "asleep, wakes in 5 min" from it, and a command queued
    meanwhile gets a TTL that reaches past the wake. Spent the moment the
    device is heard from again: a wake or bootup line clears it (so does a
    commands pull, app/api/embedded_commands.py)."""
    if event == 'sleep':
        wake_in = log.get('wakeInSeconds')
        if not isinstance(wake_in, (int, float)) or isinstance(wake_in, bool) or wake_in <= 0:
            return {}
        wake_in = min(float(wake_in), 7 * 86400 + 3600)
        changes: dict[str, Any] = {'next_wake_at': timestamp + timedelta(seconds=wake_in)}
        render_at = log.get('nextRenderAt')
        if isinstance(render_at, (int, float)) and not isinstance(render_at, bool) and render_at > 1_000_000_000:
            changes['next_render_at'] = datetime.utcfromtimestamp(float(render_at))
        else:
            changes['next_render_at'] = None
        reason = log.get('reason')
        changes['sleep_reason'] = reason if isinstance(reason, str) and reason in ('battery', 'always', 'battery_critical') else None
        return changes
    if event in ('wake', 'bootup') and (
        frame.next_wake_at is not None or frame.next_render_at is not None or frame.sleep_reason is not None
    ):
        return {'next_wake_at': None, 'next_render_at': None, 'sleep_reason': None}
    return {}


def _known_frameos_version(frame: Frame) -> str | None:
    """The FrameOS the row believed the frame ran before this boot: what its
    last bootup line said (embedded.lastBoot) or, failing that, the deploy
    baseline's version."""
    embedded = frame.embedded if isinstance(frame.embedded, dict) else {}
    last_boot = embedded.get("lastBoot")
    if isinstance(last_boot, dict):
        version = _frameos_version_from_boot(last_boot.get("frameosVersion"))
        if version:
            return version
    snapshot = frame.last_successful_deploy if isinstance(frame.last_successful_deploy, dict) else {}
    version = snapshot.get("frameos_version")
    return _frameos_version_from_boot(version) if isinstance(version, str) else None


def _should_mark_embedded_boot_deployed(frame: Frame, boot_version: str | None) -> bool:
    """A boot on firmware the last recorded deploy did not know about IS the
    deploy landing: the board pulled a release over the air (the backend
    builds nothing, so the release version is the only thing that changes),
    and the deploy snapshot must say which version it now runs."""
    if (frame.mode or "rpios") != "embedded" or not boot_version:
        return False
    last_deploy = frame.last_successful_deploy if isinstance(frame.last_successful_deploy, dict) else None
    if not last_deploy:
        return False
    return _frameos_version_from_boot(last_deploy.get("frameos_version")) != boot_version


def _embedded_boot_metadata(log: dict, boot_timestamp: datetime, ip: str | None = None) -> dict[str, Any]:
    boot_ip = log.get("ip") or ip
    if isinstance(boot_ip, str):
        try:
            ip_address(boot_ip)
        except ValueError:
            boot_ip = None
    else:
        boot_ip = None

    raw_version = log.get("version")
    metadata: dict[str, Any] = {
        "at": _aware_utc(boot_timestamp).isoformat(),
        "source": log.get("source") or "embedded",
    }
    frameos_version = _frameos_version_from_boot(raw_version)
    if isinstance(raw_version, str) and raw_version:
        metadata["version"] = raw_version
    if frameos_version:
        metadata["frameosVersion"] = frameos_version
    if boot_ip:
        metadata["ip"] = boot_ip
    for key in ("width", "height", "pixelFormat", "mode", "renderMode", "panel", "wifi"):
        value = log.get(key)
        if value is not None:
            metadata[key] = value
    return metadata


def _embedded_boot_deploy_snapshot(frame: Frame, boot_metadata: dict[str, Any]) -> dict[str, Any]:
    snapshot = frame.to_dict()
    snapshot.pop("last_successful_deploy", None)
    snapshot.pop("last_successful_deploy_at", None)
    frameos_version = boot_metadata.get("frameosVersion")
    if isinstance(frameos_version, str) and frameos_version:
        snapshot["frameos_version"] = frameos_version
    return snapshot


def is_frame_activity_log(type: str, _line: str) -> bool:
    return type in FRAME_ACTIVITY_LOG_TYPES

class Log(Base):
    __tablename__ = 'log'
    __table_args__ = (
        Index('ix_log_frame_id_timestamp', 'frame_id', 'timestamp'),
    )
    id = mapped_column(Integer, primary_key=True)
    project_id = mapped_column(Integer, ForeignKey("project.id"), nullable=False, index=True)
    timestamp = mapped_column(DateTime, nullable=False, default=func.current_timestamp())
    type = mapped_column(String(10), nullable=False)
    line = mapped_column(Text, nullable=False)
    ip = mapped_column(String(64), nullable=True)
    frame_id = mapped_column(Integer, ForeignKey('frame.id'), nullable=False)

    frame = relationship('Frame', backref=backref('logs', lazy=True))

    def to_dict(self):
        return {
            'id': self.id,
            'project_id': self.project_id,
            'timestamp': self.timestamp.replace(tzinfo=timezone.utc).isoformat(),
            'type': self.type,
            'line': self.line,
            'ip': self.ip,
            'frame_id': self.frame_id
        }


@event.listens_for(Log, "before_insert")
def _set_log_project_id(_mapper, connection, target: Log):
    if target.project_id is not None or target.frame_id is None:
        return
    project_id = connection.execute(
        Frame.__table__.select().with_only_columns(Frame.__table__.c.project_id).where(Frame.__table__.c.id == target.frame_id)
    ).scalar()
    target.project_id = project_id


def maybe_prune_logs(db: Session, project_id: int, frame_id: int, inserts: int = 1) -> None:
    """Trim a frame's logs back to LOG_LIMIT_PER_FRAME, checking the count only
    every PRUNE_CHECK_EVERY inserts (and on the first insert this process sees
    for the frame). Leaves the deletes pending; the caller commits."""
    since_check = _inserts_since_prune_check.get(frame_id)
    if since_check is not None and since_check + inserts < PRUNE_CHECK_EVERY:
        _inserts_since_prune_check[frame_id] = since_check + inserts
        return
    _inserts_since_prune_check[frame_id] = 0

    frame_logs_count = db.query(Log).filter_by(project_id=project_id, frame_id=frame_id).count()
    if frame_logs_count > LOG_LIMIT_PER_FRAME + 100:
        # One bulk DELETE: loading the excess rows as ORM objects and deleting
        # them one by one held the write transaction open for the whole sweep,
        # locking out every other writer.
        oldest_ids = (
            select(Log.id)
            .where(Log.project_id == project_id, Log.frame_id == frame_id)
            .order_by(Log.timestamp)
            .limit(frame_logs_count - LOG_LIMIT_PER_FRAME)
        )
        db.execute(delete(Log).where(Log.id.in_(oldest_ids)))


async def new_log(
    db: Session,
    redis: Redis,
    frame_id: int,
    type: str,
    line: str,
    timestamp: Optional[datetime] = None,
    ip: Optional[str] = None,
) -> Log:
    timestamp = timestamp or datetime.utcnow()
    frame = db.get(Frame, frame_id)
    if frame is None:
        raise ValueError(f"Frame {frame_id} not found")

    log = Log(
        project_id=frame.project_id,
        frame_id=frame_id,
        type=type,
        line=line,
        timestamp=timestamp,
        ip=ip,
    )
    db.add(log)
    if is_frame_activity_log(type, line) and (frame.last_log_at is None or timestamp > frame.last_log_at):
        frame.last_log_at = timestamp
    # Make the pending row visible to the prune count and assign its id.
    db.flush()
    payload = {**log.to_dict(), "timestamp": log.timestamp.replace(tzinfo=timezone.utc).isoformat()}
    maybe_prune_logs(db, frame.project_id, frame_id)
    # Commit before any await. Sessions here run sync SQLAlchemy on the event
    # loop: awaiting while the flush's write transaction is open suspends this
    # task with the SQLite write lock held, and any other request that then
    # blocks on that lock freezes the loop, so the holder never resumes to
    # commit ("database is locked" storms).
    db.commit()

    await publish_message(redis, "new_log", payload)
    return log


# A device's bootup line reports its panel: width/height as pixel counts,
# `color` as a short descriptor ("monochrome", "spectra6", ...). Values
# outside these forms (a string width, a JSON object, a control character)
# are dropped rather than written onto the frame row.
BOOTUP_MAX_DIMENSION = 16384
BOOTUP_COLOR_MAX_LENGTH = 64
_BOOTUP_COLOR_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.:/#,-]*$")


def _bootup_display_value(key: str, value: Any) -> Any:
    """`value` normalized for the frame column `key`, or None to ignore it."""
    if value is None or isinstance(value, bool):
        return None
    if key in ("width", "height"):
        if isinstance(value, float) and value.is_integer():
            value = int(value)
        if not isinstance(value, int) or not 1 <= value <= BOOTUP_MAX_DIMENSION:
            return None
        return value
    if key == "color":
        if not isinstance(value, str):
            return None
        text = value.strip()
        if not text or len(text) > BOOTUP_COLOR_MAX_LENGTH or not _BOOTUP_COLOR_RE.fullmatch(text):
            return None
        return text
    return None


def _rendered_by_the_backend(frame: Frame) -> bool:
    """A board the backend renders for (docs/server-rendering.md): the scene
    its own render lines name is its idle runtime's, left from before, and
    the backend's pull is what decides the scene shown. Taking the board's
    word undid every switch the pull had just drawn (E1003, 2026-11-12)."""
    from app.tasks.embedded_firmware import is_thin_client_frame

    return is_thin_client_frame(frame)


async def process_log(
    db: Session,
    redis: Redis,
    frame: Frame,
    log: dict | list,
    ip: Optional[str] = None,
):
    if isinstance(log, list):
        timestamp = datetime.utcfromtimestamp(log[0])
        log = log[1]
    else:
        timestamp = datetime.utcnow()
    if not isinstance(log, dict):
        # The HTTP route validates the shape before anything is written
        # (app/schemas/log.py); this is the guard for every other caller.
        raise ValueError(f"Log must be a dict, got {type(log).__name__}")

    await new_log(db, redis, int(frame.id), "webhook", json.dumps(log), timestamp, ip=ip)

    event = log.get('event', 'log')

    if event in SCENE_CHANGED_LOG_EVENTS and not _rendered_by_the_backend(frame):
        scene_id = log.get("sceneId") or log.get("scene") or log.get("id")
        if scene_id:
            # No TTL: a frame that renders once an hour (or sleeps for a day)
            # is still showing this scene, and every other writer keeps it too.
            await redis.set(f"frame:{frame.id}:active_scene", scene_id)

    changes: dict[str, Any] = {}
    changes.update(_sleep_forecast_changes(frame, event, log, timestamp))
    # The rotation and scale a person set on the frame's own screen
    # (docs/scene-settings.md "What a control plane learns").
    from app.utils.frame_settings_adopt import panel_settings_changes, sound_log_changes

    changes.update(panel_settings_changes(frame, log))
    # The volume set at the frame (a key, a schedule, its page) and the sound
    # outputs it says it has (docs/audio.md).
    changes.update(sound_log_changes(frame, log, timestamp))
    # The device narrating its firmware update (`ota:<plane>` from an ESP32,
    # `cloud:upgrade` from a Pi) lands on the row as the cloud hub lands it,
    # so the workspace shows the download instead of a frame that reads
    # "ready" with an OTA button inviting a second click.
    firmware_update = firmware_update_from_log(log, frame.firmware_update, timestamp)
    if firmware_update is not None:
        # A verified install the frame already runs (its bootup said so) is
        # over on arrival; the row says "done" with the device's own sentence.
        changes['firmware_update'] = (
            firmware_update_done(firmware_update)
            if firmware_update_already_applied(firmware_update, _known_frameos_version(frame))
            else firmware_update
        )
    # The deploy's bar: a bootup, a reload, a render:done, an ota:* or
    # cloud:upgrade line moves the frame's deploy_progress along its kind's
    # stages (app/utils/deploy_progress.py; the current stage decides which
    # lines count, so a late line from the previous runtime moves nothing).
    moved_deploy_progress = fold_deploy_progress_log(frame.deploy_progress, log, now=timestamp)
    if moved_deploy_progress is not None:
        changes['deploy_progress'] = moved_deploy_progress
    if event == 'render':
        changes['status'] = 'preparing'
    if event == 'render:device':
        changes['status'] = 'rendering'
    if event == 'render:done':
        changes['status'] = 'ready'
    marked_buildroot_sd_image_booted = False
    mark_embedded_boot_deployed = False
    embedded_boot_metadata: dict[str, Any] | None = None
    if event == 'bootup':
        from app.tasks.buildroot_deploy_state import (
            buildroot_sd_image_deploy_snapshot,
            mark_buildroot_sd_image_booted,
        )

        marked_buildroot_sd_image_booted = await mark_buildroot_sd_image_booted(db, redis, frame)
        # The boot that follows a firmware update closes the row's progress:
        # a verified install, or any version the row did not know (a success
        # the backend missed) becomes "done" with the version now running. A
        # failure on the same version stays visible.
        # ...and a boot on a version the row never knew, with no narrative
        # at all, is an update that happened unseen (firmware_update_after_boot).
        known_version = _known_frameos_version(frame)
        boot_version = _frameos_version_from_boot(log.get("version"))
        after = firmware_update_after_boot(frame.firmware_update, boot_version, known_version, timestamp)
        if after is not FIRMWARE_UPDATE_LEAVE:
            changes["firmware_update"] = after
        if (frame.mode or "rpios") != "embedded":
            # The bootup line is where the backend learns which FrameOS the
            # frame now runs (the runtime sends `version` since 2026.9.13):
            # a shell-less card upgrades itself, and a frame the backend CAN
            # deploy to still upgrades behind its back through the device's
            # own admin UI or the cloud — either way the drawer kept saying
            # "2026.9.12 -> 2026.9.13" until this. The baseline keeps
            # everything else.
            boot_version = _frameos_version_from_boot(log.get("version"))
            if boot_version and remember_device_reported_frameos_version(frame, boot_version):
                changes["last_successful_deploy"] = frame.last_successful_deploy
        if (frame.mode or "rpios") == "embedded":
            embedded_boot_metadata = _embedded_boot_metadata(log, timestamp, ip=ip)
            embedded = dict(frame.embedded or {})
            embedded["lastBoot"] = embedded_boot_metadata
            changes["embedded"] = embedded
            mark_embedded_boot_deployed = _should_mark_embedded_boot_deployed(
                frame, embedded_boot_metadata.get("frameosVersion")
            )
        if frame.status != 'ready':
            changes['status'] = 'ready'
        boot_ip = _accepted_boot_ip(frame, log, ip)
        if boot_ip:
            changes["frame_host"] = boot_ip
        for key in ['width', 'height', 'color']:
            # Width/height left empty means "autodetect": fill them in from the device's bootup
            # report, but never overwrite an explicitly configured resolution with a detected one.
            if key in ('width', 'height') and getattr(frame, key) is not None:
                continue
            # The line is device-written: only a well-typed value reaches the
            # row (an int in range for the dimensions, a short identifier for
            # the colour descriptor); anything else is ignored, not stored.
            reported = _bootup_display_value(key, log.get(key))
            if reported is not None and reported != getattr(frame, key):
                changes[key] = reported
            config = log.get('config')
            reported = _bootup_display_value(key, config.get(key)) if isinstance(config, dict) else None
            if reported is not None and reported != getattr(frame, key):
                changes[key] = reported
        if not frame.timezone:
            config = log.get("config") if isinstance(log.get("config"), dict) else {}
            boot_timezone = stored_timezone(config.get("timeZone") or log.get("timeZone"))
            if boot_timezone:
                changes["timezone"] = boot_timezone
    if len(changes) > 0:
        if frame.last_log_at is None or timestamp > frame.last_log_at:
            changes['last_log_at'] = timestamp
        for key, value in changes.items():
            setattr(frame, key, value)
        if marked_buildroot_sd_image_booted and isinstance(frame.last_successful_deploy, dict):
            record_successful_deploy(
                frame, buildroot_sd_image_deploy_snapshot(frame, frame.buildroot["sdImage"]), frame.last_successful_deploy_at
            )
        if mark_embedded_boot_deployed and embedded_boot_metadata is not None:
            record_successful_deploy(frame, _embedded_boot_deploy_snapshot(frame, embedded_boot_metadata), timestamp)
        await update_frame(db, redis, frame)

    # A frame rendered on the backend that goes to sleep has its next picture
    # drawn before it wakes, so the wake is a download, not a render
    # (docs/server-rendering.md "Deep sleep").
    if event == 'sleep' and changes.get('next_wake_at') is not None:
        from app.api.embedded_device import leave_built_in_scene
        from app.utils.server_render import schedule_prerender

        # The scene switcher or the scene settings a key opened do not
        # outlive the sleep, on the frame or here: the picture for the wake
        # is the scene they were opened from (docs/server-rendering.md).
        await leave_built_in_scene(redis, frame)
        await schedule_prerender(redis, frame)

    if event == 'metrics':
        metrics_dict = deepcopy(log)
        if 'event' in metrics_dict:
            del metrics_dict['event']
        if 'timestamp' in metrics_dict:
            del metrics_dict['timestamp']
        await new_metrics(db, redis, int(frame.id), metrics_dict)
