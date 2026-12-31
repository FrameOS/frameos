from typing import Any
from sqlalchemy.orm import Session
from arq import ArqRedis as Redis

from app.models.frame import Frame, frame_has_shell_access, is_android_frame, is_linked_frame
from app.models.log import new_log as log
from app.models.frame import update_frame
from app.tasks.utils import advance_deploy_progress, get_fresh_frame, record_task_failure
from app.utils.remote_exec import run_commands

# How long a restart or reboot waits for an awake frame's ack before the
# task reports it as queued instead of done.
EMBEDDED_ACTION_WAIT_SECONDS = 5.0

# The runtime takes the verb, logs it and can do nothing (docs/android-frame.md),
# so the frame would read "rebooting" for good.
ANDROID_REBOOT_REASON = "An Android app cannot reboot the device it runs on. Restart FrameOS instead."


async def restart_frame(id: int, redis: Redis):
    await redis.enqueue_job("restart_frame", id=id)


async def _embedded_device_action(
    db: Session,
    redis: Redis,
    frame: Frame,
    *,
    path: str,
    pending_status: str,
    final_status: str | None,
    action_label: str,
) -> None:
    """POST an /api/action/* verb on an embedded device over LAN HTTP.

    Microcontrollers have no SSH or systemd; the firmware exposes restart and
    reboot as authenticated HTTP actions (on ESP32 the runtime IS the firmware,
    so both reboot the chip). Status transitions mirror the SSH paths.
    """
    from app.tasks.embedded_firmware import embedded_platform_spec_for_frame
    from app.utils.embedded_commands import embedded_frame_pulls_commands, queue_embedded_command

    if embedded_platform_spec_for_frame(frame)["family"] == "virtual":
        await log(db, redis, int(frame.id),
                  "stderr", f"Virtual frames have no device to {action_label}")
        return

    if not embedded_frame_pulls_commands(frame):
        # Firmware from before the command queue: the direct push, awake only.
        await _device_http_action(
            db, redis, frame,
            path=path,
            pending_status=pending_status,
            final_status=final_status,
            action_label=action_label,
            success_line=f"Requested embedded {action_label}; the device reboots in about a second",
        )
        return

    # Through the frame's command queue (app/utils/frame_commands.py), the
    # cloud way: an awake frame takes it within a second, a deep-sleeping one
    # on its next check-in; either way the queue says what is still waiting.
    # `path` names the verb the queue carries.
    command_type = "reboot" if path.endswith("/reboot") else "restart_runtime"
    try:
        outcome = await queue_embedded_command(
            db, redis, frame, command_type, wait_seconds=EMBEDDED_ACTION_WAIT_SECONDS
        )
        if outcome["status"] == "failed":
            frame.status = pending_status  # record_task_failure flips it to uninitialized
            raise Exception(f"The frame refused the {action_label}: {outcome.get('error')}")
        if outcome["applied"]:
            frame.status = pending_status
            await update_frame(db, redis, frame)
            await advance_deploy_progress(db, redis, frame, "restarting", kind=action_label)
            await log(db, redis, int(frame.id), "stdout",
                      f"Requested embedded {action_label}; the device reboots in about a second")
            if final_status is not None:
                frame.status = final_status
                await update_frame(db, redis, frame)
        else:
            await advance_deploy_progress(db, redis, frame, "waiting", kind=action_label)
            await log(db, redis, int(frame.id), "stdout",
                      f"The {action_label} is queued; the frame runs it on its next check-in")
    except Exception as e:
        await record_task_failure(db, redis, int(frame.id), e, frame=frame)
        raise


async def _shell_less_control_event(
    db: Session,
    redis: Redis,
    frame: Frame,
    *,
    event: str,
    pending_status: str,
    final_status: str | None,
    action_label: str,
) -> None:
    """Restart / reboot a Linux frame the backend only reaches over its admin
    HTTP API (an adopted generic Buildroot card: no Remote, no SSH — the SSH
    path died with "No SSH private keys available for this frame",
    2026-09-08). The runtime's own control verbs, POST /event/restart and
    /event/reboot, take the serverApiKey bearer the adoption wrote to the
    device; `restart` exits the process and systemd starts it again,
    `reboot` goes through the privileged door on a uid-990 card."""
    await _device_http_action(
        db, redis, frame,
        path=f"/event/{event}",
        pending_status=pending_status,
        final_status=final_status,
        action_label=action_label,
        success_line=(
            f"Requested {action_label} over the frame's admin API (no shell on this frame); "
            "the runtime comes back in a few seconds"
        ),
    )


async def _linked_control_verb(
    db: Session, redis: Redis, frame: Frame, *, verb: str, final_status: str | None, action_label: str
) -> None:
    """Restart / reboot over the frame's link: a row of its queue. One that is
    away keeps its status and takes the verb if it is back within its TTL."""
    from app.utils.frame_link_queue import queue_link_command

    try:
        outcome = await queue_link_command(db, redis, frame, verb, wait_seconds=10.0)
        if outcome["status"] == "failed":
            raise RuntimeError(f"The frame refused to {action_label}: {outcome['error']}")
        if not outcome["applied"]:
            await log(db, redis, int(frame.id), "stdout", f"The {action_label} waits for the frame to connect")
            return
        db.refresh(frame)
        if final_status is not None:
            frame.status = final_status
            await update_frame(db, redis, frame)
    except Exception as e:
        await record_task_failure(db, redis, int(frame.id), e, frame=frame)
        raise


async def _device_http_action(
    db: Session,
    redis: Redis,
    frame: Frame,
    *,
    path: str,
    pending_status: str,
    final_status: str | None,
    action_label: str,
    success_line: str,
) -> None:
    from app.utils.frame_http import _fetch_frame_http_bytes

    try:
        frame.status = pending_status
        await update_frame(db, redis, frame)

        status, body, _headers = await _fetch_frame_http_bytes(
            frame,
            redis,
            path=path,
            method="POST",
        )
        if status >= 300:
            detail = body.decode("utf-8", errors="replace").strip()
            raise Exception(
                f"The {action_label} request failed with HTTP {status}"
                + (f": {detail}" if detail else "")
            )
        await advance_deploy_progress(db, redis, frame, "restarting", kind=action_label)
        await log(db, redis, int(frame.id), "stdout", success_line)

        if final_status is not None:
            frame.status = final_status
            await update_frame(db, redis, frame)
    except Exception as e:
        await record_task_failure(db, redis, int(frame.id), e, frame=frame)
        raise


async def restart_frame_task(ctx: dict[str, Any], id: int):
    db: Session = ctx['db']
    redis: Redis = ctx['redis']

    frame = get_fresh_frame(db, id)
    if not frame:
        await log(db, redis, id, "stderr", "Frame not found")
        return

    if (frame.mode or "rpios") == "embedded":
        await _embedded_device_action(
            db,
            redis,
            frame,
            path="/api/action/restart",
            pending_status="restarting",
            final_status="starting",
            action_label="restart",
        )
        return

    if is_linked_frame(frame):
        await _linked_control_verb(
            db, redis, frame, verb="restart_runtime", final_status="starting", action_label="restart"
        )
        return

    if not frame_has_shell_access(frame):
        await _shell_less_control_event(
            db, redis, frame,
            event="restart",
            pending_status="restarting",
            final_status="starting",
            action_label="restart",
        )
        return

    try:
        frame.status = "restarting"
        await update_frame(db, redis, frame)
        await advance_deploy_progress(db, redis, frame, "restarting", kind="restart")

        await run_commands(
            db,
            redis,
            frame,
            [
                "sudo -n systemctl stop frameos.service || true",
                "sudo -n systemctl enable frameos.service",
                "sudo -n systemctl start frameos.service",
                "sudo -n systemctl status frameos.service",
            ],
        )

        frame.status = "starting"
        await update_frame(db, redis, frame)
        await advance_deploy_progress(db, redis, frame, "booting", kind="restart")

    except Exception as e:
        await record_task_failure(db, redis, id, e, frame=frame)
        raise

async def reboot_frame(id: int, redis: Redis):
    await redis.enqueue_job("reboot_frame", id=id)

async def reboot_frame_task(ctx: dict[str, Any], id: int):
    db: Session = ctx['db']
    redis: Redis = ctx['redis']

    frame = get_fresh_frame(db, id)
    if not frame:
        await log(db, redis, id, "stderr", "Frame not found")
        return

    if (frame.mode or "rpios") == "embedded":
        await _embedded_device_action(
            db,
            redis,
            frame,
            path="/api/action/reboot",
            pending_status="rebooting",
            # The SSH path leaves the frame in "rebooting" until it reports
            # back; the embedded device's bootup log flips it to "ready".
            final_status=None,
            action_label="reboot",
        )
        return

    if is_android_frame(frame):
        await record_task_failure(db, redis, id, Exception(ANDROID_REBOOT_REASON), frame=frame)
        return

    if is_linked_frame(frame):
        await _linked_control_verb(db, redis, frame, verb="reboot", final_status=None, action_label="reboot")
        return

    if not frame_has_shell_access(frame):
        await _shell_less_control_event(
            db, redis, frame,
            event="reboot",
            pending_status="rebooting",
            final_status=None,
            action_label="reboot",
        )
        return

    try:
        frame.status = "rebooting"
        await update_frame(db, redis, frame)
        await advance_deploy_progress(db, redis, frame, "restarting", kind="reboot")
        await run_commands(
            db,
            redis,
            frame,
            [
                "sudo -n reboot",
            ],
        )
        await advance_deploy_progress(db, redis, frame, "booting", kind="reboot")

    except Exception as e:
        await record_task_failure(db, redis, id, e, frame=frame)
        raise
