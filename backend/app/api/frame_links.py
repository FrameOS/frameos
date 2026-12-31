"""Linking a frame over the cloud's protocol: the backend as its provider
(docs/cloud-frames.md; docs/convergence-todo.md item 7).

- `POST /projects/{project_id}/frames/claim_tokens`: the owner mints a claim
  token, good for one frame, once.
- `POST /frames/enroll`: the frame trades it, with its public key, for a frame
  row here and a bearer of its own. The frame does this with the claim token
  and this backend's address where it would have the cloud's (its setup page,
  a setup file).
- `GET /frames/{id}/service-settings`: the service keys its scenes use, pulled
  by the frame. They are in no queue, no push and no log line.

The management WebSocket itself is app/ws/frame_hub.py. Errors on the device
routes have the cloud's shape, `{"error": token}`: the frame reads that field.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
from datetime import timedelta
from typing import Any
from urllib.parse import urlsplit

from arq import ArqRedis as Redis
from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database import get_db
from app.models.frame import Frame, shipped_frame_settings
from app.models.frame_link import FrameClaimToken, FrameLink
from app.models.log import new_log
from app.models.settings import get_settings_dict
from app.redis import get_redis
from app.api.project_auth import ProjectContext, get_current_project
from app.utils.frame_commands import utcnow
from app.utils.frame_link_auth import CLAIM_TOKEN_PREFIX, LINK_TOKEN_PREFIX, find_link_by_bearer, hash_token, mint_token
from app.utils.frame_link_deploy import link_settings
from app.utils.frame_secrets import websocket_frame_payload
from app.utils.network import is_safe_host, literal_address
from app.utils.rate_limit import hit_rate_limit
from app.utils.request_ip import client_ip_for_request
from app.websockets import publish_message

from . import api_project, api_public

LINK_SCOPES = "frame:managed settings:services telemetry:logs telemetry:metrics"
WS_PATH = "/api/frames/ws"
MAX_ENROLL_BODY_BYTES = 32 * 1024
MAX_HARDWARE_BYTES = 8 * 1024
CLAIM_TOKEN_DEFAULT_HOURS = 24
CLAIM_TOKEN_MAX_HOURS = 7 * 24
MAX_LIVE_CLAIM_TOKENS = 100
ENROLL_LIMIT, SERVICE_SETTINGS_LIMIT, LIMIT_WINDOW_SECONDS = 30, 120, 15 * 60

# hardware.platform of the Linux runtime is frame.json's `mode`. The boards
# (ESP32, Pico) are not taken here: this backend reaches them by their pulls,
# and their scene sets need the cloud's patches and parts to fit a message.
_LINUX_PLATFORMS = ("", "rpios", "buildroot")
_ROTATIONS = (0, 90, 180, 270)


class ClaimTokenRequest(BaseModel):
    name: str | None = Field(default=None, max_length=256)
    expires_in_hours: int = Field(default=CLAIM_TOKEN_DEFAULT_HOURS, ge=1, le=CLAIM_TOKEN_MAX_HOURS)


def _claim_token_public(row: FrameClaimToken) -> dict[str, Any]:
    return {
        "id": row.id,
        "name": row.name,
        "created_at": row.created_at.isoformat() + "Z",
        "expires_at": row.expires_at.isoformat() + "Z",
        "used_at": row.used_at.isoformat() + "Z" if row.used_at else None,
        "frame_id": row.frame_id,
    }


@api_project.post("/frames/claim_tokens")
async def api_frame_claim_token_create(
    data: ClaimTokenRequest,
    db: Session = Depends(get_db),
    project: ProjectContext = Depends(get_current_project),
):
    """Mint a claim token. The token is in this answer and nowhere else."""
    now = utcnow()
    live = db.query(FrameClaimToken).filter(
        FrameClaimToken.project_id == project.project.id,
        FrameClaimToken.used_at.is_(None),
        FrameClaimToken.expires_at > now,
    )
    if live.count() >= MAX_LIVE_CLAIM_TOKENS:
        raise HTTPException(status_code=409, detail="Too many unused claim tokens; delete some first")
    token = mint_token(CLAIM_TOKEN_PREFIX)
    row = FrameClaimToken(
        project_id=project.project.id,
        token_hash=hash_token(token),
        name=(data.name or "").strip() or None,
        created_at=now,
        expires_at=now + timedelta(hours=data.expires_in_hours),
    )
    db.add(row)
    db.commit()
    return {**_claim_token_public(row), "claim_token": token}


@api_project.get("/frames/claim_tokens")
async def api_frame_claim_tokens(db: Session = Depends(get_db), project: ProjectContext = Depends(get_current_project)):
    rows = (
        db.query(FrameClaimToken)
        .filter(FrameClaimToken.project_id == project.project.id, FrameClaimToken.expires_at > utcnow())
        .order_by(FrameClaimToken.created_at.desc())
        .all()
    )
    return {"claim_tokens": [_claim_token_public(row) for row in rows]}


@api_project.delete("/frames/claim_tokens/{token_id}")
async def api_frame_claim_token_delete(
    token_id: str, db: Session = Depends(get_db), project: ProjectContext = Depends(get_current_project)
):
    row = db.query(FrameClaimToken).filter_by(id=token_id, project_id=project.project.id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Claim token not found")
    db.delete(row)
    db.commit()
    return {"ok": True}


def _error(status: int, code: str) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status, headers={"Cache-Control": "no-store"})


def _public_key(value: Any) -> str | None:
    """A raw Ed25519 public key in base64, in its one canonical spelling."""
    if not isinstance(value, str) or len(value) > 64:
        return None
    try:
        raw = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        return None
    return base64.b64encode(raw).decode("ascii") if len(raw) == 32 else None


def _local_host(origin: Any) -> str:
    """The host of the address a browser reached the frame at (`local_origin`),
    kept to show and to open the frame's own page; "" for anything else."""
    if not isinstance(origin, str) or len(origin) > 256:
        return ""
    try:
        parts = urlsplit(origin)
        host = parts.hostname or ""
    except ValueError:
        return ""
    if parts.scheme not in ("http", "https") or parts.username or parts.password or not is_safe_host(host):
        return ""
    literal = literal_address(host)
    if literal is not None:
        return host if literal.is_private and not literal.is_loopback else ""
    return host if host.endswith((".local", ".lan", ".home", ".internal")) or "." not in host else ""


def _dimension(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 < value <= 16384 else None


def _frame_from_report(token: FrameClaimToken, body: dict[str, Any], hardware: dict[str, Any]) -> Frame:
    """The row of a frame that is already set up: what it says of itself.
    Everything it did not say stays empty, which no deploy sends, so linking a
    frame changes nothing on it."""
    name = body.get("name")
    reported_name = name if isinstance(name, str) else ""
    device = hardware.get("device")
    color = hardware.get("color")
    rotate = hardware.get("rotate")
    scale = hardware.get("renderScale")
    buttons = hardware.get("gpioButtons")
    event_map = hardware.get("eventMap")
    return Frame(
        project_id=token.project_id,
        name=(token.name or reported_name.strip() or "FrameOS frame")[:256],
        mode=hardware.get("platform") or "rpios",
        frame_host=_local_host(body.get("local_origin")),
        frame_access="private",
        # No backend address on the frame but the link's: a server_host in its
        # frame.json is what makes a runtime refuse a provider.
        server_host="",
        server_send_logs=False,
        status="uninitialized",
        linked=True,
        width=_dimension(hardware.get("width")),
        height=_dimension(hardware.get("height")),
        device=device if isinstance(device, str) and 0 < len(device) <= 64 else None,
        color=color if isinstance(color, str) and 0 < len(color) <= 64 else None,
        rotate=rotate if not isinstance(rotate, bool) and rotate in _ROTATIONS else None,
        render_scale=scale if isinstance(scale, (int, float)) and not isinstance(scale, bool) and 0 <= scale <= 4 else 0,
        gpio_buttons=[b for b in buttons if isinstance(b, dict)] if isinstance(buttons, list) else None,
        event_map=[r for r in event_map if isinstance(r, dict)] if isinstance(event_map, list) and event_map else None,
        metrics_interval=None,
        max_http_response_bytes=None,
        assets_path="/srv/assets",
        scenes=[],
        apps=[],
    )


@api_public.post("/frames/enroll")
async def api_frame_enroll(request: Request, db: Session = Depends(get_db), redis: Redis = Depends(get_redis)):
    ip = client_ip_for_request(request, strict=True) or "unknown"
    if await hit_rate_limit(redis, "frame_enroll", ip, limit=ENROLL_LIMIT, window_seconds=LIMIT_WINDOW_SECONDS):
        return _error(429, "rate_limited")
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > MAX_ENROLL_BODY_BYTES:
            return _error(413, "body_too_large")
    try:
        body = json.loads(bytes(raw))
    except (ValueError, RecursionError):
        body = None
    if not isinstance(body, dict):
        return _error(400, "invalid_request")

    # The token first: without one, nothing is said about the rest.
    token_text = body.get("claim_token")
    token = None
    if isinstance(token_text, str) and token_text.startswith(CLAIM_TOKEN_PREFIX):
        token = db.query(FrameClaimToken).filter_by(token_hash=hash_token(token_text)).first()
    if token is None or token.expires_at < utcnow():
        return _error(400, "invalid_claim_token")
    public_key = _public_key(body.get("public_key"))
    if public_key is None:
        return _error(400, "invalid_public_key")
    reported = body.get("hardware")
    hardware: dict[str, Any] = reported if isinstance(reported, dict) else {}
    if len(json.dumps(hardware)) > MAX_HARDWARE_BYTES:
        return _error(400, "invalid_hardware")
    if hardware.get("platform", "") not in _LINUX_PLATFORMS:
        return _error(400, "unsupported_platform")
    version = body.get("frameos_version")
    version = version[:64] if isinstance(version, str) else None

    bearer = mint_token(LINK_TOKEN_PREFIX)
    if token.used_at is not None:
        # The same frame asking again: its first answer was lost. Only until
        # it has connected; after that the token is spent for good.
        link = db.get(FrameLink, token.frame_id) if token.frame_id is not None else None
        if link is None or link.public_key != public_key or link.connected_at is not None:
            return _error(400, "invalid_claim_token")
        link.token_hash = hash_token(bearer)
        db.commit()
        return _enrolled(link, bearer)

    # Taken in one statement, so two frames with one token are one frame.
    taken = (
        db.query(FrameClaimToken)
        .filter(FrameClaimToken.id == token.id, FrameClaimToken.used_at.is_(None))
        .update({"used_at": utcnow()}, synchronize_session=False)
    )
    if not taken:
        db.rollback()
        return _error(400, "invalid_claim_token")
    frame = _frame_from_report(token, body, hardware)
    db.add(frame)
    db.flush()
    known, _refused = link_settings(frame, version)
    if token.name:
        known.pop("name", None)  # the owner's name for it, which the frame has yet to hear
    link = FrameLink(
        frame_id=frame.id,
        project_id=token.project_id,
        public_key=public_key,
        token_hash=hash_token(bearer),
        scope=LINK_SCOPES,
        frameos_version=version,
        hardware=hardware,
        acked_settings=known,
    )
    db.add(link)
    db.query(FrameClaimToken).filter_by(id=token.id).update({"frame_id": frame.id}, synchronize_session=False)
    db.commit()
    await publish_message(redis, "new_frame", websocket_frame_payload(frame.to_dict()))
    await new_log(db, redis, int(frame.id), "welcome", f'The frame "{frame.name}" linked itself to this backend')
    return _enrolled(link, bearer)


def _enrolled(link: FrameLink, bearer: str) -> JSONResponse:
    return JSONResponse(
        {
            "access_token": bearer,
            "token_type": "Bearer",
            "scope": link.scope,
            # Text, as the cloud's: the frame puts it in a URL.
            "frame_id": str(link.frame_id),
            "status": "active",
            "ws_path": WS_PATH,
        },
        headers={"Cache-Control": "no-store"},
    )


@api_public.get("/frames/{id:int}/service-settings")
async def api_frame_service_settings(
    id: int, request: Request, db: Session = Depends(get_db), redis: Redis = Depends(get_redis)
):
    ip = client_ip_for_request(request, strict=True) or "unknown"
    limit = {"limit": SERVICE_SETTINGS_LIMIT, "window_seconds": LIMIT_WINDOW_SECONDS}
    if await hit_rate_limit(redis, "frame_service_settings_ip", ip, **limit):
        return _error(429, "rate_limited")
    link = find_link_by_bearer(db, request.headers.get("authorization"))
    if link is None:
        return _error(401, "invalid_link_token")
    if int(link.frame_id) != id:
        return _error(403, "frame_mismatch")
    if "settings:services" not in link.scope.split():
        return _error(403, "insufficient_scope")
    if await hit_rate_limit(redis, "frame_service_settings", str(id), **limit):
        return _error(429, "rate_limited")
    frame = db.get(Frame, id)
    if frame is None:
        return _error(401, "invalid_link_token")
    settings = shipped_frame_settings(frame, get_settings_dict(db, project_id=frame.project_id))
    body = json.dumps(
        {"settings": settings, "groups": sorted(settings)}, sort_keys=True, separators=(",", ":")
    ).encode("utf-8")
    etag = f'"{hashlib.sha256(body).hexdigest()}"'
    headers = {"ETag": etag, "Cache-Control": "no-store"}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(body, media_type="application/json", headers=headers)
