"""The management WebSocket of a linked frame: this backend as a provider of
the cloud's protocol (docs/cloud-frames.md; docs/convergence-todo.md item 7).

The self-hosted counterpart of cloud/apps/frame-hub/src/hub.ts, for the Linux
runtime's hub client (frameos/src/frameos/cloud/hub_client.nim): the frame
dials `/api/frames/ws` with the bearer its enrollment gave it, proves its key
by signing a nonce, says what it runs and holds (`hello`), and takes the
commands waiting for it. A frame has one session; a newer one closes the
older, in whichever process that lives.

One session is three loops: what the frame sends (one message at a time, in
order; TCP holds the rest back), what other processes ask of it (Redis,
utils/frame_link_queue.py), and a heartbeat. The WebSocket pings are the
server's (uvicorn, every 20 s), which is also what closes a dead socket.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import secrets
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from arq import ArqRedis as Redis
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from sqlalchemy.orm import Session
from starlette.responses import JSONResponse

from app.database import SessionLocal
from app.models.frame import (
    Frame,
    grant_store_scene_setting_groups,
    record_successful_deploy,
    remember_device_reported_frameos_version,
    set_deploy_progress,
    update_frame,
)
from app.models.frame_command import FrameCommand
from app.models.frame_link import FrameLink
from app.models.log import new_log, process_log
from app.models.metrics import new_metrics
from app.redis import create_redis_connection, close_redis_connection
from app.utils import deploy_progress
from app.utils.cloud_frames_contract import LINUX_PROFILE, check_verb, contract_limit
from app.utils.embedded_commands import command_label
from app.utils.frame_commands import (
    ack_frame_command,
    deploy_commands_settled,
    deploy_id_of,
    deploy_snapshot_for,
    drain_frame_commands,
    failed_deploy_row,
    frame_command_wire,
    pending_command_count,
    spend_older_scene_pushes,
    utcnow,
)
from app.utils.frame_link_auth import find_link_by_bearer
from app.utils.frame_link_deploy import requeue_link_scenes
from app.utils.frame_link_queue import (
    REPLY_TTL_SECONDS,
    SESSION_TTL_SECONDS,
    link_channel,
    link_requests_key,
    link_session_key,
    pack_link_reply,
)

logger = logging.getLogger(__name__)

router = APIRouter()

# The close codes of docs/cloud-frames.md "Session start".
CLOSE_AUTH_FAILED = 4401
CLOSE_AUTH_TIMEOUT = 4408
CLOSE_SUPERSEDED = 4409
CLOSE_INBOUND_LIMIT = 1008
CLOSE_TOO_BIG = 1009
CLOSE_GOING_AWAY = 1001

AUTH_TIMEOUT_SECONDS = 15.0
HEARTBEAT_SECONDS = 30.0
MAX_MESSAGE_BYTES = 4 * 1024 * 1024
# A token bucket over everything a frame sends (hub.ts inboundLimits).
INBOUND_PER_SECOND = 500.0
INBOUND_BURST = 2000.0
MAX_STATE_BYTES = 64 * 1024
MAX_METRICS_BYTES = 16 * 1024
MAX_HARDWARE_BYTES = 8 * 1024
MAX_CHECKSUM_CHARS = 128
MAX_SCENE_ID_CHARS = 256
MAX_LOG_ENTRIES = 500
MAX_LOG_LINE_BYTES = 64 * 1024
LOG_BATCHES_PER_MINUTE = 120
MAX_STREAMS = 4
# A stream or an answer that stops coming is dropped after this.
REQUEST_IDLE_SECONDS = 60.0

STREAMED_VERBS = frozenset({"asset_get", "image_get", "scenes_get"})


def _size(value: Any) -> int:
    return len(json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))


def _text(value: Any, limit: int) -> str | None:
    return value[:limit] if isinstance(value, str) else None


def verify_signature(public_key: str, nonce: bytes, signature: Any) -> bool:
    if not isinstance(signature, str):
        return False
    try:
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(public_key, validate=True))
        key.verify(base64.b64decode(signature, validate=True), nonce)
        return True
    except (InvalidSignature, ValueError, binascii.Error):
        return False


def log_timestamp(value: Any) -> float:
    """Epoch seconds from what a frame's log line carries: seconds,
    milliseconds or ISO. The clock here when it is none, or in the future."""
    now = time.time()
    seconds: float | None = None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        seconds = float(value) / 1000 if value >= 1e12 else float(value)
    elif isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            seconds = (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).timestamp()
        except ValueError:
            pass
    return seconds if seconds is not None and 0 < seconds <= now + 60 else now


@dataclass
class _Request:
    """A question another process waits on (utils/frame_link_queue.py)."""

    verb: str
    touched: float
    acked: bool = False
    fields: dict[str, Any] = field(default_factory=dict)
    chunks: list[bytes] = field(default_factory=list)
    size: int = 0
    # None: the answer goes to Redis. Set: the session asked it itself.
    internal: bool = False


class FrameSession:
    def __init__(self, ws: WebSocket, redis: Redis, link: FrameLink):
        self.ws = ws
        self.redis = redis
        self.frame_id = int(link.frame_id)
        self.public_key = str(link.public_key)
        self.token_hash = str(link.token_hash)
        self.scopes = str(link.scope).split()
        self.id = uuid.uuid4().hex
        self.nonce = secrets.token_bytes(32)
        self.hello: dict[str, Any] | None = None
        self.authed = False
        self.ready = False
        self.closed = False
        self.requests: dict[str, _Request] = {}
        self._tokens = INBOUND_BURST
        self._tokens_at = time.monotonic()
        self._log_batches: deque[float] = deque()
        # Two writers (the reader's replies, the wake loop) and one queue.
        self._drain_lock = asyncio.Lock()

    # ------------------------------------------------------------- transport

    async def send(self, message: dict[str, Any]) -> None:
        await self.ws.send_text(json.dumps(message, separators=(",", ":"), ensure_ascii=False))

    async def close(self, code: int, reason: str) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            await self.ws.close(code=code, reason=reason)
        except Exception:  # noqa: BLE001 - already gone
            pass

    def _admit(self) -> bool:
        now = time.monotonic()
        self._tokens = min(INBOUND_BURST, self._tokens + (now - self._tokens_at) * INBOUND_PER_SECOND)
        self._tokens_at = now
        if self._tokens < 1:
            return False
        self._tokens -= 1
        return True

    async def run(self) -> None:
        await self.send({"id": str(uuid.uuid4()), "type": "challenge", "nonce": base64.b64encode(self.nonce).decode()})
        try:
            await asyncio.wait_for(self._handshake(), AUTH_TIMEOUT_SECONDS)
        except asyncio.TimeoutError:
            await self.close(CLOSE_AUTH_TIMEOUT, "auth_timeout")
            return
        if self.closed:
            return
        # Subscribed before the session is claimed: nothing asked of it in
        # between is missed.
        pubsub = self.redis.pubsub()
        tasks: list[asyncio.Task[None]] = []
        try:
            await pubsub.subscribe(link_channel(self.frame_id))
            if not await self._activate():
                return
            tasks = [
                asyncio.create_task(self._read_loop()),
                asyncio.create_task(self._control_loop(pubsub)),
                asyncio.create_task(self._heartbeat_loop()),
            ]
            done, _pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await self._release()
            await pubsub.aclose()  # type: ignore[attr-defined]

    async def _receive(self) -> dict[str, Any] | None:
        """The next message, None for one to skip. Raises WebSocketDisconnect."""
        event = await self.ws.receive()
        if event["type"] == "websocket.disconnect":
            self.closed = True
            raise WebSocketDisconnect(event.get("code") or 1000)
        raw = event.get("text")
        if raw is None:
            raw = event.get("bytes") or b""
        if len(raw) > MAX_MESSAGE_BYTES:
            await self.close(CLOSE_TOO_BIG, "message_too_big")
            raise WebSocketDisconnect(CLOSE_TOO_BIG)
        if not self._admit():
            logger.warning("Frame %s sends too fast; closing its session", self.frame_id)
            await self.close(CLOSE_INBOUND_LIMIT, "message_rate")
            raise WebSocketDisconnect(CLOSE_INBOUND_LIMIT)
        try:
            message = json.loads(raw)
        except (ValueError, RecursionError):
            return None
        return message if isinstance(message, dict) and isinstance(message.get("type"), str) else None

    # --------------------------------------------------------- session start

    async def _handshake(self) -> None:
        """`hello` and `auth`, in either order."""
        while not (self.authed and self.hello is not None):
            message = await self._receive()
            if message is None:
                continue
            if message["type"] == "hello":
                self.hello = message
            elif message["type"] == "auth":
                if not verify_signature(self.public_key, self.nonce, message.get("signature")):
                    logger.warning("Frame %s failed the key challenge", self.frame_id)
                    await self.close(CLOSE_AUTH_FAILED, "invalid_signature")
                    return
                self.authed = True

    def _load(self, db: Session) -> tuple[Frame, FrameLink] | None:
        """The rows, while this session's bearer is still the link's."""
        link = db.get(FrameLink, self.frame_id)
        frame = db.get(Frame, self.frame_id)
        if link is None or frame is None or link.token_hash != self.token_hash:
            return None
        return frame, link

    async def _activate(self) -> bool:
        hello = self.hello or {}
        with SessionLocal() as db:
            rows = self._load(db)
            if rows is None:
                await self.close(CLOSE_AUTH_FAILED, "frame_revoked")
                return False
            frame, link = rows
            await self.redis.set(link_session_key(self.frame_id), self.id, ex=SESSION_TTL_SECONDS)
            await self.redis.publish(link_channel(self.frame_id), json.dumps({"op": "session", "id": self.id}))

            now = utcnow()
            link.connected_at = link.last_seen_at = now
            version = _text(hello.get("frameos_version"), 64)
            if version:
                link.frameos_version = version
                remember_device_reported_frameos_version(frame, version)
            hardware = hello.get("hardware")
            if isinstance(hardware, dict) and _size(hardware) <= MAX_HARDWARE_BYTES:
                link.hardware = hardware
                self._follow_hardware(db, frame, link, hardware)
            checksum = hello.get("scenes_checksum")
            if isinstance(checksum, str) and len(checksum) <= MAX_CHECKSUM_CHARS:
                link.scenes_checksum = checksum
                if checksum == "" and link.assigned_checksum and not self._scenes_waiting(db):
                    requeue_link_scenes(db, frame)
            # The frame is back: the hello is the cloud's `bootup` signal.
            moved = deploy_progress.fold(frame.deploy_progress, "bootup", now=datetime.now(timezone.utc))
            if moved is not None:
                frame.deploy_progress = moved
            if frame.status in ("uninitialized", "starting", "restarting", "rebooting"):
                frame.status = "ready"
            db.commit()
            await self._keep_state(db, link, hello)
            await update_frame(db, self.redis, frame)
            wants_scenes = (
                not frame.scenes and link.assigned_checksum is None
                and isinstance(hello.get("scene_count"), int) and hello["scene_count"] > 0
            )
            # What died with the last socket is waiting again, and counted.
            commands = drain_frame_commands(db, frame, over_socket=True, new_session=True)
            pending = pending_command_count(db, frame)
            # Before the write: no await with SQLite's write lock held.
            db.commit()
            await self.send({
                "id": str(uuid.uuid4()), "type": "ready", "pending_commands": pending, "scopes": self.scopes,
            })
            await self._write_commands(db, frame, commands)
        self.ready = True
        if wants_scenes:
            await self._ask("scenes_get", {}, internal=True)
        await self._take_requests()
        return True

    def _scenes_waiting(self, db: Session) -> bool:
        return (
            db.query(FrameCommand)
            .filter(
                FrameCommand.frame_id == self.frame_id,
                FrameCommand.type == "set_scenes",
                FrameCommand.status.in_(("pending", "sent")),
            )
            .count()
            > 0
        )

    def _follow_hardware(self, db: Session, frame: Frame, link: FrameLink, hardware: dict[str, Any]) -> None:
        """What the frame reports of itself onto the row: a size nobody set,
        and the rotation and scale somebody changed at the frame (its own
        page), unless a push of ours is still on its way."""
        for key in ("width", "height"):
            value = hardware.get(key)
            if getattr(frame, key) is None and isinstance(value, int) and 0 < value <= 16384:
                setattr(frame, key, value)
        if (
            db.query(FrameCommand)
            .filter(
                FrameCommand.frame_id == self.frame_id,
                FrameCommand.type == "set_settings",
                FrameCommand.status.in_(("pending", "sent")),
            )
            .count()
        ):
            return
        acked = dict(link.acked_settings) if isinstance(link.acked_settings, dict) else {}
        for reported, key, allowed in (
            ("rotate", "rotate", lambda v: v in (0, 90, 180, 270)),
            ("renderScale", "render_scale", lambda v: 0 <= v <= 4),
        ):
            value = hardware.get(reported)
            if not isinstance(value, (int, float)) or isinstance(value, bool) or not allowed(value):
                continue
            if key in acked and acked[key] == value:
                continue
            acked[key] = value
            setattr(frame, key, value)
        link.acked_settings = acked

    async def _keep_state(self, db: Session, link: FrameLink, message: dict[str, Any]) -> None:
        """The scene on the frame and every scene's state, for the workspace
        (its states cache) and for a frame that is away."""
        from app.api.frames import _frame_states_cache_key, _write_frame_states_cache

        states = message.get("states")
        if not isinstance(states, dict) or _size(states) > MAX_STATE_BYTES:
            return
        active = _text(message.get("active_scene"), MAX_SCENE_ID_CHARS) or ""
        record = {"sceneId": active, "states": {k: v for k, v in states.items() if isinstance(v, dict)}}
        link.last_state = record
        db.commit()
        if active:
            await self.redis.set(f"frame:{self.frame_id}:active_scene", active)
        await _write_frame_states_cache(
            self.redis, _frame_states_cache_key(self.frame_id), record, fetched_at=time.time()
        )

    async def _release(self) -> None:
        """Let go of the session key, unless a newer session holds it."""
        for request_id in list(self.requests):
            await self._answer(request_id, False, "not_connected")
        try:
            key = link_session_key(self.frame_id)
            if (await self.redis.get(key) or b"").decode() == self.id:
                await self.redis.delete(key)
        except Exception:  # noqa: BLE001 - it expires by itself
            logger.warning("Could not release the session of frame %s", self.frame_id, exc_info=True)

    # ----------------------------------------------------------------- loops

    async def _control_loop(self, pubsub: Any) -> None:
        async for event in pubsub.listen():
            if event.get("type") != "message":
                continue
            message = json.loads(event["data"])
            op = message.get("op")
            # A channel is one for every database of a Redis, so another
            # backend beside this one is heard too: these two say where to
            # look, and the row and the key say whether it is so.
            if op == "revoked":
                with SessionLocal() as db:
                    gone = self._load(db) is None
                if gone:
                    await self.close(CLOSE_AUTH_FAILED, "frame_revoked")
                    return
            if op == "session" and message.get("id") != self.id:
                holder = await self.redis.get(link_session_key(self.frame_id))
                if holder is not None and holder.decode() != self.id:
                    await self.close(CLOSE_SUPERSEDED, "superseded")
                    return
            if op == "wake":
                await self._take_requests()
                await self._drain()

    async def _heartbeat_loop(self) -> None:
        while True:
            await asyncio.sleep(HEARTBEAT_SECONDS)
            key = link_session_key(self.frame_id)
            holder = await self.redis.get(key)
            if holder is not None and holder.decode() != self.id:
                await self.close(CLOSE_SUPERSEDED, "superseded")
                return
            await self.redis.set(key, self.id, ex=SESSION_TTL_SECONDS)
            with SessionLocal() as db:
                rows = self._load(db)
                if rows is None:
                    await self.close(CLOSE_AUTH_FAILED, "frame_revoked")
                    return
                rows[1].last_seen_at = utcnow()
                db.commit()
            horizon = time.monotonic() - REQUEST_IDLE_SECONDS
            for request_id, request in list(self.requests.items()):
                if request.touched < horizon:
                    await self._answer(request_id, False, "timeout")
            # A wake lost with a Redis restart, and what is due again.
            await self._take_requests()
            await self._drain()

    async def _read_loop(self) -> None:
        while not self.closed:
            try:
                message = await self._receive()
            except WebSocketDisconnect:
                return
            if message is None:
                continue
            try:
                await self._handle(message)
            except Exception:  # noqa: BLE001 - one bad message is not the session's end
                logger.exception("Frame %s: its %.32s message could not be handled", self.frame_id, message["type"])

    # -------------------------------------------------------------- commands

    async def _drain(self) -> None:
        async with self._drain_lock:
            with SessionLocal() as db:
                rows = self._load(db)
                if rows is None or self.closed:
                    return
                frame = rows[0]
                await self._write_commands(db, frame, drain_frame_commands(db, frame, over_socket=True))

    async def _write_commands(self, db: Session, frame: Frame, commands: list[FrameCommand]) -> None:
        """Write what the drain handed out. Committed as `sent` first: a
        socket that dies half way has them requeued by the next session."""
        refused = []
        for command in commands:
            error = check_verb(LINUX_PROFILE, command.type, self.scopes)
            if error:
                command.status, command.error = "failed", error
                refused.append(command.id)
        db.commit()
        for command in commands:
            if command.id not in refused:
                await self.send(frame_command_wire(command))
        for command in commands:
            await self._fold_command(db, frame, command)

    async def _fold_command(self, db: Session, frame: Frame, command: FrameCommand) -> None:
        moved = deploy_progress.fold_command(
            frame.deploy_progress, command.type, command.status, now=datetime.now(timezone.utc), error=command.error
        )
        await set_deploy_progress(db, self.redis, frame, moved)

    # ------------------------------------------------------------- questions

    async def _take_requests(self) -> None:
        while not self.closed:
            raw = await self.redis.lpop(link_requests_key(self.frame_id))
            if raw is None:
                return
            request = json.loads(raw)
            if float(request.get("deadline") or 0) < time.time():
                continue
            await self._ask(str(request["type"]), request.get("payload") or {}, request_id=str(request["id"]))

    async def _ask(
        self, verb: str, payload: dict[str, Any], *, request_id: str | None = None, internal: bool = False
    ) -> None:
        request_id = request_id or f"req-{uuid.uuid4()}"
        self.requests[request_id] = _Request(verb=verb, touched=time.monotonic(), internal=internal)
        error = check_verb(LINUX_PROFILE, verb, self.scopes)
        if not error and verb in STREAMED_VERBS:
            if sum(1 for request in self.requests.values() if request.verb in STREAMED_VERBS) > MAX_STREAMS:
                error = "busy"
        if error:
            await self._answer(request_id, False, error)
            return
        await self.send({**payload, "id": request_id, "type": verb})

    async def _answer(self, request_id: str, ok: bool, error: str | None = None) -> None:
        request = self.requests.pop(request_id, None)
        if request is None:
            return
        data = b"".join(request.chunks)
        if request.internal:
            if ok and request.verb == "scenes_get":
                await self._import_scenes(data)
            return
        reply_key = f"framelink:reply:{request_id}"
        await self.redis.rpush(reply_key, pack_link_reply(ok, error=error, fields=request.fields, data=data))
        await self.redis.expire(reply_key, REPLY_TTL_SECONDS)

    async def _import_scenes(self, document: bytes) -> None:
        """A frame that joined already running scenes of its own keeps them:
        they become the row's, before any deploy could replace them."""
        from app.utils.legacy_app_migration import migrate_legacy_apps_in_scenes
        from app.utils.retired_apps import retire_apps_in_scenes
        from app.utils.scene_execution import retire_compiled_scenes

        try:
            parsed = json.loads(document)
        except ValueError:
            return
        found = parsed.get("scenes") if isinstance(parsed, dict) else None
        scenes = [s for s in found if isinstance(s, dict) and s.get("id")] if isinstance(found, list) else []
        if not scenes:
            return
        migrate_legacy_apps_in_scenes(scenes)
        retire_apps_in_scenes(scenes)
        retire_compiled_scenes(scenes)
        with SessionLocal() as db:
            rows = self._load(db)
            if rows is None or rows[0].scenes:
                return
            frame = rows[0]
            frame.scenes = scenes
            grant_store_scene_setting_groups(frame, scenes)
            if isinstance(frame.last_successful_deploy, dict):
                frame.last_successful_deploy = {**frame.last_successful_deploy, "scenes": scenes}
            await update_frame(db, self.redis, frame)
            await new_log(
                db, self.redis, self.frame_id, "stdinfo",
                f"Read {len(scenes)} scene{'' if len(scenes) == 1 else 's'} from the frame",
            )

    # -------------------------------------------------- what the frame says

    async def _handle(self, message: dict[str, Any]) -> None:
        kind = message["type"]
        if kind == "ack":
            await self._handle_ack(message)
        elif kind == "asset_chunk":
            await self._handle_chunk(message)
        elif kind == "assets":
            request = self.requests.get(str(message.get("id")))
            if request is not None and request.verb == "assets_list" and isinstance(message.get("assets"), list):
                limit = contract_limit("assetListMaxEntries", LINUX_PROFILE)
                request.fields.update(
                    assets=message["assets"][:limit],
                    truncated=bool(message.get("truncated")) or len(message["assets"]) > limit,
                )
                await self._answer(str(message["id"]), True)
        elif kind == "log_batch":
            await self._handle_logs(message)
        elif kind in ("scene_ack", "state", "render", "metrics"):
            with SessionLocal() as db:
                rows = self._load(db)
                if rows is None:
                    return
                frame, link = rows
                if kind == "state":
                    await self._keep_state(db, link, message)
                elif kind == "metrics":
                    metrics = message.get("metrics")
                    if (
                        "telemetry:metrics" in self.scopes
                        and isinstance(metrics, dict)
                        and _size(metrics) <= MAX_METRICS_BYTES
                    ):
                        await new_metrics(db, self.redis, self.frame_id, metrics)
                elif kind == "render":
                    await self._handle_render(db, frame, message)
                else:
                    await self._handle_scene_ack(db, frame, link, message)
        # Anything else is a newer frame's: ignored, as the spec asks.

    async def _handle_render(self, db: Session, frame: Frame, message: dict[str, Any]) -> None:
        active = _text(message.get("active_scene"), MAX_SCENE_ID_CHARS)
        if active:
            await self.redis.set(f"frame:{self.frame_id}:active_scene", active)
        moved = deploy_progress.fold(frame.deploy_progress, "render:done", now=datetime.now(timezone.utc))
        await set_deploy_progress(db, self.redis, frame, moved)

    async def _handle_scene_ack(self, db: Session, frame: Frame, link: FrameLink, message: dict[str, Any]) -> None:
        checksum = message.get("checksum")
        if not isinstance(checksum, str) or len(checksum) > MAX_CHECKSUM_CHARS:
            return
        # The frame draws nothing for a set it already held, unless the push
        # also asked for a scene: such a deploy is over here.
        command = db.get(FrameCommand, message["id"]) if isinstance(message.get("id"), str) else None
        payload = command.payload if command is not None and isinstance(command.payload, dict) else {}
        unshown = checksum == link.scenes_checksum and not payload.get("scene_id") and "state" not in payload
        link.scenes_checksum = checksum
        db.commit()
        active = _text(message.get("active_scene"), MAX_SCENE_ID_CHARS)
        if active:
            await self.redis.set(f"frame:{self.frame_id}:active_scene", active)
        moved = deploy_progress.fold(
            frame.deploy_progress, "scene_ack:unshown" if unshown else "scene_ack", now=datetime.now(timezone.utc)
        )
        await set_deploy_progress(db, self.redis, frame, moved)

    async def _handle_logs(self, message: dict[str, Any]) -> None:
        entries = message.get("logs")
        if "telemetry:logs" not in self.scopes or not isinstance(entries, list):
            return
        now = time.monotonic()
        while self._log_batches and self._log_batches[0] < now - 60:
            self._log_batches.popleft()
        if len(self._log_batches) >= LOG_BATCHES_PER_MINUTE:
            return
        self._log_batches.append(now)
        with SessionLocal() as db:
            rows = self._load(db)
            if rows is None:
                return
            for entry in entries[:MAX_LOG_ENTRIES]:
                payload = entry.get("payload") if isinstance(entry, dict) else None
                if payload is None or _size(payload) > MAX_LOG_LINE_BYTES:
                    continue
                if not isinstance(payload, dict):
                    payload = {"event": "log", "message": payload}
                await process_log(db, self.redis, rows[0], [log_timestamp(entry.get("timestamp")), payload])

    async def _handle_ack(self, message: dict[str, Any]) -> None:
        command_id = message.get("id")
        if not isinstance(command_id, str):
            return
        ok = message.get("ok") is True
        error = _text(message.get("error"), 200) or "failed"
        request = self.requests.get(command_id)
        if request is not None:
            request.touched = time.monotonic()
            request.fields.update({k: message[k] for k in ("asset", "received", "state", "logs", "metrics") if k in message})
            if not ok:
                await self._answer(command_id, False, error)
            elif request.verb not in STREAMED_VERBS and request.verb != "assets_list":
                await self._answer(command_id, True)
            else:
                request.acked = True
            return
        with SessionLocal() as db:
            rows = self._load(db)
            if rows is None:
                return
            await self._command_answered(db, *rows, command_id, ok, error)

    async def _command_answered(
        self, db: Session, frame: Frame, link: FrameLink, command_id: str, ok: bool, error: str
    ) -> None:
        before = db.get(FrameCommand, command_id)
        already = before.status if before is not None else None
        command = ack_frame_command(db, frame, command_id, ok=ok, error=error)
        if command is None:
            return
        payload = command.payload if isinstance(command.payload, dict) else {}
        # The frame applied it even when a newer push had already replaced the
        # row here, so what it holds is noted either way.
        if ok and command.type == "set_settings" and isinstance(payload.get("settings"), dict):
            link.acked_settings = {**(link.acked_settings or {}), **payload["settings"]}
        elif ok and command.type == "set_schedule":
            link.acked_schedule = payload.get("schedule")
        elif ok and command.type == "set_scenes":
            link.assigned_checksum = payload.get("checksum")
            if command.status == "acked":
                spend_older_scene_pushes(db, frame, command)
        db.commit()
        if already not in ("pending", "sent"):
            return
        if command.status == "failed":
            await new_log(
                db, self.redis, self.frame_id, "stderr", f"Frame refused: {command_label(command)} ({command.error})"
            )
        else:
            await new_log(db, self.redis, self.frame_id, "stdinfo", f"Frame applied: {command_label(command)}")
        await self._fold_command(db, frame, command)
        await self._deploy_settled(db, frame, command)

    async def _deploy_settled(self, db: Session, frame: Frame, command: FrameCommand) -> None:
        """Every row of the deploy answered: it is the baseline, or it failed."""
        deploy_id = deploy_id_of(command)
        if not deploy_id:
            return
        now = datetime.now(timezone.utc)
        if command.status == "failed":
            moved = deploy_progress.fail(
                frame.deploy_progress, f"The frame refused {command_label(command)}: {command.error}", now=now
            )
            await set_deploy_progress(db, self.redis, frame, moved)
        if not deploy_commands_settled(db, frame, deploy_id) or failed_deploy_row(db, frame, deploy_id):
            return
        snapshot = deploy_snapshot_for(db, frame, deploy_id)
        if snapshot is None:
            return
        record_successful_deploy(frame, snapshot)
        if frame.status in ("deploying", "uninitialized"):
            frame.status = "ready"
        settled = deploy_progress.fold(frame.deploy_progress, "commands:settled", now=now)
        if settled is not None:
            frame.deploy_progress = settled
        await update_frame(db, self.redis, frame)
        await new_log(db, self.redis, self.frame_id, "stdinfo", "✅ The frame applied the deploy; recorded as deployed")

    async def _handle_chunk(self, message: dict[str, Any]) -> None:
        request_id = str(message.get("id"))
        request = self.requests.get(request_id)
        if request is None or request.verb not in STREAMED_VERBS or not request.acked:
            return
        if message.get("seq") != len(request.chunks):
            await self._answer(request_id, False, "bad_stream")
            return
        try:
            data = base64.b64decode(message.get("data") or "", validate=True)
        except (ValueError, binascii.Error, TypeError):
            await self._answer(request_id, False, "bad_stream")
            return
        request.size += len(data)
        if request.size > contract_limit("assetMaxFileBytes", LINUX_PROFILE):
            await self._answer(request_id, False, "too_large")
            return
        request.chunks.append(data)
        request.touched = time.monotonic()
        request.fields.update({k: message[k] for k in ("size", "mtime", "content_type") if k in message})
        if message.get("done") is True:
            await self._answer(request_id, True)


async def _refuse(ws: WebSocket) -> None:
    """A bad bearer is a plain HTTP 401 before the upgrade, as on the cloud:
    the frame stops dialing on it. A server without the extension says 403,
    which the frame reads the same way."""
    if "websocket.http.response" in ws.scope.get("extensions", {}):
        await ws.send_denial_response(JSONResponse({"error": "invalid_link_token"}, status_code=401))
    else:
        await ws.close(code=1008)


@router.websocket("/api/frames/ws")
async def frame_hub_endpoint(ws: WebSocket) -> None:
    with SessionLocal() as db:
        link = find_link_by_bearer(db, ws.headers.get("authorization"))
    if link is None:
        await _refuse(ws)
        return
    await ws.accept()
    redis = create_redis_connection()
    session = FrameSession(ws, redis, link)
    try:
        await session.run()
    except (WebSocketDisconnect, RuntimeError):
        # The socket went away under a write.
        logger.info("Frame %s disconnected", session.frame_id)
    finally:
        await session.close(CLOSE_GOING_AWAY, "going_away")
        await close_redis_connection(redis)
