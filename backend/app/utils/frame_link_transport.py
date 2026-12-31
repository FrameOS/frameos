"""The requests this backend makes to a frame's HTTP API, said as the cloud's
verbs to a linked frame.

Every route that talks to a frame goes through frame_http
`_fetch_frame_http_bytes`. A linked frame has no address: `fetch_over_link`
answers the same requests over its management socket, in the shape the
runtime's HTTP routes answer in, so the asset panel, the picture, the state
and the update button need no second path. What the protocol has no verb for
is a 501 that says so. Scene events and deploys do not come this way: they are
rows of the command queue (`dispatch_link_event`, frame_link_deploy.py).
"""
from __future__ import annotations

import base64
import hashlib
import json
from http import HTTPStatus
from typing import Any, Optional
from urllib.parse import parse_qs, parse_qsl, unquote, urlsplit

import httpx
from arq import ArqRedis as Redis
from fastapi import HTTPException
from sqlalchemy.orm import Session, object_session

from app.database import SessionLocal
from app.models.frame import Frame
from app.models.frame_link import FrameLink
from app.utils.embedded_commands import command_outcome, wait_for_frame_command
from app.utils.frame_link_queue import (
    REQUEST_TIMEOUT_SECONDS,
    LinkReply,
    LinkRequestError,
    link_is_connected,
    link_request,
    queue_link_command,
    wake_link,
)

HttpAnswer = tuple[int, bytes, dict[str, str]]

NOT_CONNECTED = "The frame is not connected"
# How long a route waits for a connected frame before it says "queued".
EVENT_WAIT_SECONDS = 4.0
PREVIEW_WAIT_SECONDS = 20.0

_FRAME_PREFIX = "/api/frames/1"
_ERROR_STATUS = {
    "not_found": 404,
    "no_image": 404,
    "invalid_path": 400,
    "is_directory": 400,
    "too_large": 413,
    "busy": 503,
    "insufficient_scope": 403,
    "unsupported_verb": 501,
}


def scene_image_asset_path(scene_id: str) -> str:
    """Where the runtime keeps a scene's snapshot, under its assets
    (scenes.nim sceneImageFilename)."""
    safe = "".join(ch if (ch.isascii() and ch.isalnum()) or ch in "-_." else "_" for ch in scene_id)
    safe = safe.strip("_.-") or "scene"
    digest = hashlib.md5(scene_id.encode("utf-8"), usedforsecurity=False).hexdigest()
    return f".frameos/scene_images/{safe[:64]}-{digest}.png"


def _json(payload: Any, status: int = 200) -> HttpAnswer:
    return status, json.dumps(payload).encode("utf-8"), {"content-type": "application/json"}


def _file(reply: LinkReply, fallback: str) -> HttpAnswer:
    content_type = reply.fields.get("content_type")
    return 200, reply.data, {"content-type": content_type if isinstance(content_type, str) else fallback}


def _state(reply: LinkReply) -> tuple[str, dict[str, Any]]:
    state = reply.fields.get("state")
    state = state if isinstance(state, dict) else {}
    active, states = state.get("active_scene"), state.get("states")
    return active if isinstance(active, str) else "", states if isinstance(states, dict) else {}


async def _upload_chunk(frame: Frame, redis: Redis, query: dict[str, str], body: bytes, timeout: float) -> HttpAnswer:
    from app.utils.admin_api_assets import ADMIN_API_UPLOAD_CHUNK_BYTES

    complete = query.get("complete") == "1"
    payload: dict[str, Any] = {
        "upload_id": query.get("upload_id", ""),
        "offset": int(query.get("chunk_index") or 0) * ADMIN_API_UPLOAD_CHUNK_BYTES,
        "data": base64.b64encode(body).decode("ascii"),
    }
    if complete:
        payload["complete"] = True
        payload["path"] = "/".join(part for part in (query.get("path"), query.get("filename")) if part)
    reply = await link_request(redis, int(frame.id), "asset_put_chunk", payload, timeout=timeout)
    asset = reply.fields.get("asset")
    return _json(asset if isinstance(asset, dict) else {"received": reply.fields.get("received")})


def _upgrade_status(frame: Frame) -> dict[str, Any]:
    from app.utils.versions import current_frameos_version, version_tuple

    db = object_session(frame)
    link = db.get(FrameLink, int(frame.id)) if db is not None else None
    running = link.frameos_version if link is not None else None
    latest = (current_frameos_version() or "").split("+", 1)[0] or None
    ours, theirs = version_tuple(running), version_tuple(latest)
    behind = ours is not None and theirs is not None and ours < theirs
    return {
        "status": "update_available" if behind else "up_to_date",
        "current_version": (running or "").split("+", 1)[0] or None,
        "latest_version": latest,
        "update_available": behind,
    }


async def _request(frame: Frame, redis: Redis, path: str, method: str, body: bytes, timeout: float) -> HttpAnswer | None:
    """The answer, or None for a request the protocol has no verb for."""
    parts = urlsplit(path)
    route = parts.path.rstrip("/") or "/"
    query = {key: values[-1] for key, values in parse_qs(parts.query, keep_blank_values=True).items()}
    frame_id = int(frame.id)

    async def ask(verb: str, payload: dict[str, Any] | None = None) -> LinkReply:
        return await link_request(redis, frame_id, verb, payload, timeout=timeout)

    if method == "GET":
        if route in ("/ping", f"{_FRAME_PREFIX}/ping"):
            await ask("get_state")
            return 200, b"pong", {"content-type": "text/plain"}
        if route in ("/states", "/state"):
            active, states = _state(await ask("get_state"))
            if route == "/state":
                return _json({"sceneId": active, "state": states.get(active) or {}})
            return _json({"sceneId": active, "states": states})
        if route == "/getUploadedScenes":
            document = json.loads((await ask("scenes_get")).data)
            return _json({"sceneId": document.get("active_scene") or "", "scenes": document.get("scenes") or []})
        if route == "/image":
            return _file(await ask("image_get"), "image/png")
        if route == f"{_FRAME_PREFIX}/assets":
            # The verb lists everything; the caller cuts out a folder itself
            # when the answer does not echo it.
            fields = (await ask("assets_list")).fields
            return _json({"assets": fields.get("assets") or [], "truncated": bool(fields.get("truncated"))})
        if route == f"{_FRAME_PREFIX}/asset":
            payload: dict[str, Any] = {"path": query.get("path", "")}
            if query.get("thumb") == "1":
                payload["thumb"] = True
            return _file(await ask("asset_get", payload), "application/octet-stream")
        if route.startswith(f"{_FRAME_PREFIX}/scene_images/"):
            scene_id = unquote(route.rsplit("/", 1)[1])
            return _file(await ask("asset_get", {"path": scene_image_asset_path(scene_id)}), "image/png")
        if route == "/api/upgrade/status":
            return _json(_upgrade_status(frame))
    elif method == "POST":
        if route == f"{_FRAME_PREFIX}/assets/upload":
            return await _upload_chunk(frame, redis, query, body, timeout)
        action = route.removeprefix(f"{_FRAME_PREFIX}/assets/")
        if action in ("mkdir", "delete", "rename"):
            form = dict(parse_qsl(body.decode("utf-8"), keep_blank_values=True))
            fields = {key: form.get(key, "") for key in (("src", "dst") if action == "rename" else ("path",))}
            await ask(f"asset_{action}", fields)
            return _json({"status": "ok"})
        if route == "/api/upgrade":
            status = _upgrade_status(frame)
            if not json.loads(body or b"{}").get("dry_run") and status["update_available"]:
                with SessionLocal() as db:
                    row = db.get(Frame, frame_id)
                    if row is not None:
                        await queue_link_command(db, redis, row, "notify_update_available")
                status["status"] = "started"
            return _json(status)
    return None


async def fetch_over_link(
    frame: Frame,
    redis: Redis,
    *,
    path: str,
    method: str = "GET",
    body: bytes | str | None = None,
    timeout: Optional[httpx.Timeout] = None,
) -> HttpAnswer:
    """One HTTP request to a linked frame. The frame's refusal is an HTTP
    error answer with its token; a frame that is away or does not answer
    raises what an unreachable address would."""
    raw = body.encode("utf-8") if isinstance(body, str) else body or b""
    seconds = max(REQUEST_TIMEOUT_SECONDS, float(timeout.read or 0)) if timeout is not None else REQUEST_TIMEOUT_SECONDS
    try:
        answer = await _request(frame, redis, path, method.upper(), raw, seconds)
    except LinkRequestError as error:
        if error.code == "not_connected":
            raise HTTPException(status_code=HTTPStatus.BAD_GATEWAY, detail=NOT_CONNECTED)
        if error.code == "timeout":
            raise HTTPException(status_code=HTTPStatus.REQUEST_TIMEOUT, detail="The frame did not answer in time")
        return _json({"error": error.code, "detail": error.code}, _ERROR_STATUS.get(error.code, 502))
    if answer is None:
        return _json(
            {"detail": "Not available on a frame that is connected over its own link"}, HTTPStatus.NOT_IMPLEMENTED
        )
    return answer


def _event_verb(event: str, body: Any) -> tuple[str, dict[str, Any]] | None:
    """The verb the contract sends an event to a Linux frame as
    (events_contract_gen.CLOUD_EVENT_ROUTE_VERBS, the cloud's event route)."""
    from app.utils.events_contract_gen import CLOUD_EVENT_ROUTE_VERBS, CONTRACT_EVENTS

    payload = body if isinstance(body, dict) else {}
    route = CLOUD_EVENT_ROUTE_VERBS.get(event)
    if route is None:
        return None if event in CONTRACT_EVENTS else ("scene_event", {"name": event, "payload": payload})
    if "linux" not in route.get("profiles", ["linux"]):
        return None
    verb = route["verb"]
    if verb == "set_current_scene":
        scene_id = payload.get("sceneId")
        if not isinstance(scene_id, str) or not scene_id:
            return None
        state = payload.get("state")
        return verb, {"scene_id": scene_id, **({"state": state} if isinstance(state, dict) and state else {})}
    if verb == "scene_event":
        return verb, {"name": event, "payload": payload}
    if verb == "set_display_power":
        return verb, {"on": event == "turnOn"}
    if verb in ("render", "restart_runtime", "reboot"):
        return verb, {}
    return None


async def dispatch_link_event(db: Session, redis: Redis, frame: Frame, event: str, body: Any) -> dict[str, Any]:
    """A scene event or command for a linked frame: a row of its queue, so one
    that is away takes it when it is back. Answers command_outcome(); raises
    HTTPException for a refusal and for an event the protocol does not carry."""
    if event == "uploadScenes":
        from app.models.log import new_log
        from app.utils.frame_link_deploy import LinkDeployError, queue_link_preview

        payload = body if isinstance(body, dict) else {}
        scene_id, state = payload.get("sceneId"), payload.get("state")
        link = db.get(FrameLink, int(frame.id))
        if link is None:
            raise HTTPException(status_code=HTTPStatus.CONFLICT, detail=NOT_CONNECTED)
        try:
            command = queue_link_preview(
                db, frame, link, payload.get("scenes") or [],
                scene_id if isinstance(scene_id, str) and scene_id else None,
                state if isinstance(state, dict) and state else None,
            )
        except LinkDeployError as error:
            raise HTTPException(status_code=HTTPStatus.REQUEST_ENTITY_TOO_LARGE, detail=str(error))
        await new_log(db, redis, int(frame.id), "stdinfo", f"Queued for the frame: {command.detail}")
        await wake_link(redis, int(frame.id))
        waited = None
        if await link_is_connected(redis, int(frame.id)):
            waited = await wait_for_frame_command(db, frame, command.id, PREVIEW_WAIT_SECONDS)
        outcome = command_outcome(waited or command)
    else:
        mapped = _event_verb(event, body)
        if mapped is None:
            raise HTTPException(status_code=HTTPStatus.BAD_REQUEST, detail=f"This frame does not take {event}")
        verb, fields = mapped
        name = next(
            (s.get("name") for s in frame.scenes or [] if isinstance(s, dict) and s.get("id") == fields.get("scene_id")),
            None,
        )
        outcome = await queue_link_command(
            db, redis, frame, verb, fields, detail=name or fields.get("name"), wait_seconds=EVENT_WAIT_SECONDS
        )
    if outcome["status"] == "failed":
        raise HTTPException(
            status_code=HTTPStatus.BAD_GATEWAY, detail=f"The frame refused {event}: {outcome.get('error')}"
        )
    return outcome
