"""The worker's half of a virtual frame shown on a Samsung EMDX
(app/api/virtual_display.py): hands each picture to the display, and keeps
trying while the display sleeps.

One task in the worker, like the Home Assistant link (one worker process, so
one service). Every few seconds it looks at each virtual frame on a display
and runs a cycle for one that is due:

- the scene draws again when it says (its nextSleep or refresh interval, a
  minute at least), through `refresh_virtual_frame_image`, which every other
  render of the frame (deploy, a scene switch, render now, a preview) goes
  through too and which holds the picture for the display;
- a held picture is pushed (samsung_mdc.push), unless it is the one the
  display already shows;
- a display that does not answer is asleep: the picture is tried every minute
  until it wakes, the scene's newer picture in its place when one is drawn;
  one that answered and failed (a wrong PIN, no download) is tried after a
  minute, then two, four, up to half an hour;
- a picture not taken within the frame's wait (device_config.emdxWaitMinutes,
  a day by default) is given up, and the scene's next picture tries again.

The log lines are the Linux driver's (`driver:samsungEmdx`,
`driver:samsungEmdx:error`), and the display's battery goes into the frame's
metrics as `batteryPercent` / `onBattery`, as a Linux frame's does.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import secrets
import ssl
import time
from datetime import datetime
from typing import Any

from sqlalchemy.orm import Session

from app.api.virtual_display import (
    ASLEEP_RETRY_SECONDS,
    DEFAULT_RENDER_SECONDS,
    DEFAULT_WAIT_MINUTES,
    ERROR_RETRY_FIRST_SECONDS,
    ERROR_RETRY_MAX_SECONDS,
    close_download,
    display_download_base,
    display_state,
    download_served,
    drop_held_picture,
    held_picture,
    open_download,
    save_display_state,
    virtual_display,
)
from app.drivers.devices import SAMSUNG_EMDX_DEVICES
from app.models.frame import Frame
from app.utils import samsung_mdc
from app.utils.embedded_render import RenderQueueFull

TICK_SECONDS = 3.0
# A frame the service looked at that turned out not to be a virtual frame on
# a display (a Linux frame with the EMDX driver): asked again in an hour.
NOT_A_DISPLAY_SECONDS = 3600


def wait_limit_seconds(frame: Frame) -> float:
    """How long a picture waits for a display that does not take it."""
    config = frame.device_config if isinstance(frame.device_config, dict) else {}
    value = config.get("emdxWaitMinutes")
    try:
        minutes = float(value) if value not in (None, "") else float(DEFAULT_WAIT_MINUTES)
    except (TypeError, ValueError):
        minutes = float(DEFAULT_WAIT_MINUTES)
    return max(1.0, minutes) * 60.0


WAIT_KEYS = ("waiting_since", "failures", "asleep")


async def _settle(
    redis,
    frame_id: int,
    picture: bytes,
    *,
    due_at: float | None = None,
    after_render: bool = False,
    later_than: float = 0.0,
    done: bool = False,
    set_keys: dict | None = None,
    pop_keys: tuple[str, ...] = (),
) -> None:
    """End a cycle against the state as it is now, not as it was when the
    cycle began: a render elsewhere (a deploy, a scene switch, render now)
    may have held a newer picture meanwhile, which then goes at once.
    `done` lets go of the picture this cycle had; `after_render` looks again
    when the scene draws next (not before `later_than`), else at `due_at`."""
    state = await display_state(redis, frame_id)
    for key in pop_keys:
        state.pop(key, None)
    state.update(set_keys or {})
    now = time.time()
    held = await held_picture(redis, frame_id)
    if held is not None and held != picture:
        state["due_at"] = now
    else:
        if done and held is not None:
            await drop_held_picture(redis, frame_id)
        if after_render:
            state["due_at"] = max(float(state.get("next_render_at") or now + DEFAULT_RENDER_SECONDS), later_than)
        else:
            state["due_at"] = due_at if due_at is not None else now
    await save_display_state(redis, frame_id, state)


async def _log(db: Session, redis, frame: Frame, entry: dict) -> None:
    from app.models.log import new_log

    await new_log(db, redis, int(frame.id), "webhook", json.dumps(entry, separators=(",", ":")))


async def _failed(
    db: Session, redis, frame: Frame, state: dict, picture: bytes, host: str, message: str, *, asleep: bool, now: float
) -> None:
    frame_id = int(frame.id)
    first = "waiting_since" not in state
    waiting_since = float(state.get("waiting_since") or now)
    limit = wait_limit_seconds(frame)
    if now - waiting_since >= limit:
        await _log(db, redis, frame, {
            "event": "driver:samsungEmdx:error",
            "host": host,
            "error": f"{message}; gave up on this picture after {int((now - waiting_since) // 60)} min:"
                     " the scene's next one tries again",
        })
        await _settle(
            redis, frame_id, picture, done=True, after_render=True, later_than=now + ASLEEP_RETRY_SECONDS,
            pop_keys=WAIT_KEYS,
        )
        return
    if asleep:
        if first or not state.get("asleep"):
            await _log(db, redis, frame, {
                "event": "driver:samsungEmdx:error",
                "host": host,
                "error": f"{message}; it may be asleep: trying again every {ASLEEP_RETRY_SECONDS} s until it wakes,"
                         f" for up to {int(limit // 60)} min",
            })
        await _settle(
            redis, frame_id, picture, due_at=now + ASLEEP_RETRY_SECONDS,
            set_keys={"waiting_since": waiting_since, "asleep": True}, pop_keys=("failures",),
        )
        return
    failures = int(state.get("failures") or 0) + 1
    retry = min(ERROR_RETRY_MAX_SECONDS, ERROR_RETRY_FIRST_SECONDS * (1 << min(failures - 1, 5)))
    await _log(db, redis, frame, {
        "event": "driver:samsungEmdx:error",
        "host": host,
        "error": f"{message}; trying again in {retry} s",
    })
    await _settle(
        redis, frame_id, picture, due_at=now + retry,
        set_keys={"waiting_since": waiting_since, "asleep": False, "failures": failures},
    )


async def run_display_cycle(db: Session, redis, frame: Frame, *, push: Any = None, now: float | None = None) -> None:
    """One look at a virtual frame on a display: draw the scene if it is due,
    hand the display the picture it does not have, and say when to look
    again (the state's `due_at`)."""
    from app.api.virtual_frame import refresh_virtual_frame_image
    from app.models.metrics import new_metrics

    push = push or samsung_mdc.push
    frame_id = int(frame.id)
    now = time.time() if now is None else now
    state = await display_state(redis, frame_id)
    picture = await held_picture(redis, frame_id)
    if picture is None or now >= float(state.get("next_render_at") or 0):
        try:
            # Holds the new picture (hold_display_picture) and moves
            # next_render_at to when the scene wants its next one.
            await refresh_virtual_frame_image(db, redis, frame)
        except RenderQueueFull:
            state["due_at"] = now + ASLEEP_RETRY_SECONDS
            await save_display_state(redis, frame_id, state)
            return
        state = await display_state(redis, frame_id)
        picture = await held_picture(redis, frame_id)
        if picture is None:
            state["due_at"] = now + ASLEEP_RETRY_SECONDS
            await save_display_state(redis, frame_id, state)
            return
    config = frame.device_config if isinstance(frame.device_config, dict) else {}
    host = str(config.get("emdxHost") or "").strip()
    pin = str(config.get("emdxPin") or "").strip()
    mac = str(config.get("emdxMac") or "").strip()
    if not host or not pin:
        if not state.get("unconfigured"):
            await _log(db, redis, frame, {
                "event": "driver:samsungEmdx:error",
                "error": "No display address or PIN set for the Samsung EMDX",
            })
        await _settle(redis, frame_id, picture, after_render=True, set_keys={"unconfigured": True})
        return
    state.pop("unconfigured", None)

    digest = hashlib.md5(picture).hexdigest()
    if digest == state.get("shown_md5"):
        # What the display shows already: every push refreshes the glass.
        await _settle(redis, frame_id, picture, done=True, after_render=True, pop_keys=WAIT_KEYS + ("unconfigured",))
        return

    token = secrets.token_urlsafe(24)
    file_id = samsung_mdc.new_file_id()
    file_name = f"{file_id}.png"

    async def content_url_for(local_address: str) -> str:
        base = f"{display_download_base(frame, local_address)}/api/frames/{frame_id}/display/{token}/"
        content = samsung_mdc.content_json(
            base + file_name, file_id, file_name, len(picture), datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        )
        await open_download(redis, frame_id, token, picture, file_name, content)
        return base + "content.json"

    async def served() -> bool:
        return await download_served(redis, frame_id, token)

    started = time.monotonic()
    try:
        result = await push(host, pin, content_url_for, served, mac=mac)
    except samsung_mdc.DisplayUnreachable as exc:
        # With a MAC the display was woken and did not come: an error, backed
        # off. Without one it is asleep, most likely.
        await _failed(db, redis, frame, state, picture, host, str(exc), asleep=not mac, now=now)
        return
    except (samsung_mdc.DisplayError, OSError, ssl.SSLError, asyncio.TimeoutError, ValueError) as exc:
        await _failed(db, redis, frame, state, picture, host, str(exc) or type(exc).__name__, asleep=False, now=now)
        return
    finally:
        await close_download(redis, frame_id, token)

    entry: dict[str, Any] = {
        "event": "driver:samsungEmdx",
        "host": host,
        "bytes": len(picture),
        "seconds": round(time.monotonic() - started, 2),
    }
    if state.get("waiting_since"):
        entry["waitedSeconds"] = int(time.time() - float(state["waiting_since"]))
    if result.content_source is not None:
        entry["contentSource"] = samsung_mdc.source_name(result.content_source)
        if result.content_source != samsung_mdc.SOURCE_PHONE:
            entry["contentSourceAfter"] = samsung_mdc.source_name(result.content_source_after)
    if result.battery is not None:
        entry["battery"] = result.battery.percent
        entry["pluggedIn"] = result.battery.plugged_in
        await new_metrics(db, redis, frame_id, {
            "batteryPercent": result.battery.percent,
            "onBattery": not result.battery.plugged_in,
        })
    await _log(db, redis, frame, entry)
    await _settle(
        redis, frame_id, picture, done=True, after_render=True,
        set_keys={"shown_md5": digest}, pop_keys=WAIT_KEYS + ("unconfigured",),
    )


class VirtualDisplayService:
    """The loop: one cycle at a time per frame, frames side by side."""

    def __init__(self) -> None:
        self._cycles: dict[int, asyncio.Task] = {}

    async def run(self) -> None:
        from app.redis import close_redis_connection, create_redis_connection

        redis = create_redis_connection()
        try:
            while True:
                try:
                    await self.tick(redis)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # the loop outlives any one frame's trouble
                    print(f"🔴 Virtual display error: {exc}")
                await asyncio.sleep(TICK_SECONDS)
        finally:
            for task in self._cycles.values():
                task.cancel()
            await close_redis_connection(redis)

    async def tick(self, redis, now: float | None = None) -> None:
        from app.database import SessionLocal

        now = time.time() if now is None else now
        for frame_id in [key for key, task in self._cycles.items() if task.done()]:
            del self._cycles[frame_id]
        db = SessionLocal()
        try:
            frame_ids = [
                row[0]
                for row in db.query(Frame.id).filter(
                    Frame.mode == "embedded", Frame.device.in_(sorted(SAMSUNG_EMDX_DEVICES))
                )
            ]
        finally:
            db.close()
        for frame_id in frame_ids:
            if frame_id in self._cycles:
                continue
            state = await display_state(redis, frame_id)
            if float(state.get("due_at") or 0) > now:
                continue
            self._cycles[frame_id] = asyncio.create_task(self._cycle(redis, frame_id))

    async def _cycle(self, redis, frame_id: int) -> None:
        from app.database import SessionLocal

        db = SessionLocal()
        try:
            frame = db.get(Frame, frame_id)
            if frame is None:
                return
            if virtual_display(frame) is None:
                state = await display_state(redis, frame_id)
                state["due_at"] = time.time() + NOT_A_DISPLAY_SECONDS
                await save_display_state(redis, frame_id, state)
                return
            await run_display_cycle(db, redis, frame)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            print(f"🔴 Virtual display error for frame {frame_id}: {exc}")
            state = await display_state(redis, frame_id)
            state["due_at"] = time.time() + ASLEEP_RETRY_SECONDS
            await save_display_state(redis, frame_id, state)
        finally:
            db.close()


virtual_display_service = VirtualDisplayService()
