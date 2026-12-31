"""Reaching a linked frame's session from any process.

The management WebSocket of a linked frame (app/ws/frame_hub.py) lives in one
web process; the verbs come from every web process and the arq worker (the
Home Assistant add-on alone runs two uvicorns). Two lanes lead to it:

- **Durable verbs** are rows of the frame command queue (frame_commands.py),
  the queue the ESP32 frames have: `queue_link_command` writes the row and
  wakes the session, a frame that is away takes it when it connects.
- **Questions** (a file, the picture, the state) make sense only while
  somebody waits for the answer: `link_request` hands one to the session over
  Redis and waits. Nothing of it is stored, and with no session it fails at
  once.

Every key here is short-lived; Redis losing them costs a reconnect.
"""
from __future__ import annotations

import json
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from arq import ArqRedis as Redis
from sqlalchemy.orm import Session

from app.models.frame import Frame
from app.models.log import new_log
from app.utils.embedded_commands import command_label, command_outcome, wait_for_frame_command
from app.utils.frame_commands import enqueue_frame_command

# The session key outlives two missed heartbeats (frame_hub.HEARTBEAT_SECONDS).
SESSION_TTL_SECONDS = 75
REPLY_TTL_SECONDS = 60
REQUEST_TIMEOUT_SECONDS = 15.0


def link_channel(frame_id: int) -> str:
    return f"framelink:{int(frame_id)}"


def link_session_key(frame_id: int) -> str:
    return f"framelink:{int(frame_id)}:session"


def link_requests_key(frame_id: int) -> str:
    return f"framelink:{int(frame_id)}:requests"


class LinkRequestError(Exception):
    """A question the frame did not answer, or answered with an error token.
    `code` is the device's token, or `not_connected` / `timeout`."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


@dataclass
class LinkReply:
    # The fields of the answer (the ack, plus what the verb's own message said).
    fields: dict[str, Any] = field(default_factory=dict)
    # A streamed file, whole (asset_get, image_get, scenes_get).
    data: bytes = b""


def pack_link_reply(ok: bool, *, error: str | None = None, fields: dict[str, Any] | None = None, data: bytes = b"") -> bytes:
    head = json.dumps({"ok": ok, "error": error, "fields": fields or {}}, separators=(",", ":"))
    return head.encode("utf-8") + b"\n" + data


async def link_is_connected(redis: Redis, frame_id: int) -> bool:
    return bool(await redis.exists(link_session_key(frame_id)))


async def wake_link(redis: Redis, frame_id: int) -> None:
    await redis.publish(link_channel(frame_id), json.dumps({"op": "wake"}))


async def revoke_link_sessions(redis: Redis, frame_id: int) -> None:
    """The frame is gone (or its link is): whoever holds its socket closes it."""
    await redis.delete(link_session_key(frame_id), link_requests_key(frame_id))
    await redis.publish(link_channel(frame_id), json.dumps({"op": "revoked"}))


async def link_request(
    redis: Redis,
    frame_id: int,
    verb: str,
    payload: dict[str, Any] | None = None,
    *,
    timeout: float = REQUEST_TIMEOUT_SECONDS,
) -> LinkReply:
    """Ask a connected frame one question and wait for its answer. Raises
    LinkRequestError."""
    if not await link_is_connected(redis, frame_id):
        raise LinkRequestError("not_connected")
    request_id = f"req-{uuid.uuid4()}"
    reply_key = f"framelink:reply:{request_id}"
    requests_key = link_requests_key(frame_id)
    await redis.rpush(
        requests_key,
        json.dumps({"id": request_id, "type": verb, "payload": payload or {}, "deadline": time.time() + timeout}),
    )
    await redis.expire(requests_key, REPLY_TTL_SECONDS)
    await wake_link(redis, frame_id)
    answer = await redis.blpop([reply_key], timeout=timeout)
    if answer is None:
        raise LinkRequestError("timeout")
    head, _, data = answer[1].partition(b"\n")
    parsed = json.loads(head)
    if not parsed.get("ok"):
        raise LinkRequestError(str(parsed.get("error") or "failed"))
    return LinkReply(fields=parsed.get("fields") or {}, data=data)


async def queue_link_command(
    db: Session,
    redis: Redis,
    frame: Frame,
    command_type: str,
    payload: dict[str, Any] | None = None,
    *,
    detail: str | None = None,
    wait_seconds: float = 0.0,
) -> dict[str, Any]:
    """Queue one verb and wake the session; with a session there, wait up to
    `wait_seconds` for the frame's ack. Returns command_outcome()."""
    command = enqueue_frame_command(db, frame, command_type, payload, detail=detail)
    await new_log(db, redis, int(frame.id), "stdinfo", f"Queued for the frame: {command_label(command)}")
    await wake_link(redis, int(frame.id))
    if wait_seconds > 0 and await link_is_connected(redis, int(frame.id)):
        command = await wait_for_frame_command(db, frame, command.id, wait_seconds) or command
    return command_outcome(command)
