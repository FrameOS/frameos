import pytest
from unittest.mock import patch, AsyncMock
from datetime import datetime, timedelta, timezone
from app.models.frame import new_frame, Frame
from app.models.log import LOG_LIMIT_PER_FRAME, new_log, process_log, Log
from app.tasks.buildroot_image import (
    BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
    SUPPORTED_BUILDROOT_PLATFORM,
    buildroot_sd_image_config_fingerprint,
)

@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_new_log(mock_pub, db, redis):
    frame = await new_frame(db, redis, "LogFrame", "localhost", "server_host")
    log_entry = await new_log(db, redis, frame.id, "info", "Sample log")
    assert log_entry.id is not None
    assert log_entry.type == "info"
    assert "Sample log" in log_entry.line
    assert log_entry.frame_id == frame.id
    # First publish_message: "new_frame", second: "new_log"
    assert mock_pub.await_count == 2


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_new_log_updates_frame_last_log_at(mock_pub, db, redis):
    frame = await new_frame(db, redis, "LogFrame", "localhost", "server_host")
    timestamp = (datetime.now(timezone.utc) + timedelta(seconds=1)).replace(tzinfo=None)

    await new_log(db, redis, frame.id, "webhook", "Sample log", timestamp=timestamp)

    updated = db.get(Frame, frame.id)
    assert updated.last_log_at == timestamp


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_new_log_ignores_frame_image_fetch_errors_for_last_log_at(mock_pub, db, redis):
    frame = await new_frame(db, redis, "LogFrame", "localhost", "server_host")
    original_last_log_at = frame.last_log_at
    timestamp = (datetime.now(timezone.utc) + timedelta(seconds=1)).replace(tzinfo=None)

    for log_type in ("stderr", "info"):
        await new_log(
            db,
            redis,
            frame.id,
            log_type,
            f"Error fetching image from frame {frame.id}: 502: All connection attempts failed",
            timestamp=timestamp,
        )

    updated = db.get(Frame, frame.id)
    assert updated.last_log_at == original_last_log_at


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_new_log_ignores_backend_connection_logs_for_last_log_at(mock_pub, db, redis):
    frame = await new_frame(db, redis, "LogFrame", "localhost", "server_host")
    original_last_log_at = frame.last_log_at
    timestamp = (datetime.now(timezone.utc) + timedelta(seconds=1)).replace(tzinfo=None)

    for line in (
        "Connecting via SSH to pi@10.8.0.62 (keypair: Default)",
        "Unable to connect to 10.8.0.62:22 via SSH: [Errno 51] Connect call failed ('10.8.0.62', 22)",
        "SSH connection idle for 30s, closing until further commands",
        "Error on frame event uploadScenes: All connection attempts failed",
        "Error on upload scenes request: All connection attempts failed",
    ):
        await new_log(db, redis, frame.id, "stdinfo", line, timestamp=timestamp)

    updated = db.get(Frame, frame.id)
    assert updated.last_log_at == original_last_log_at

@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_render(mock_pub, db, redis):
    frame = await new_frame(db, redis, "RenderFrame", "localhost", "server_host")
    # event=render => sets status='preparing'
    assert mock_pub.await_count == 1
    await process_log(db, redis, frame, {"event": "render"})
    assert mock_pub.await_count == 2
    updated = db.get(Frame, frame.id)
    assert updated.status == "preparing"

@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_bootup(mock_pub, db, redis):
    frame = await new_frame(db, redis, "BootFrame", "localhost", "server_host")
    boot_time = datetime(2026, 6, 2, 3, 4, 5)
    await process_log(db, redis, frame, [
        boot_time.replace(tzinfo=timezone.utc).timestamp(),
        {
            "event": "bootup",
            "width": 200,
            "height": 300,
            "color": "monochrome",
            "config": {
                "timeZone": "Custom/Zone",
            },
        },
    ])
    updated = db.get(Frame, frame.id)
    assert updated.status == "ready"
    assert updated.width == 200
    assert updated.height == 300
    assert updated.color == "monochrome"
    assert updated.timezone == "Custom/Zone"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_bootup_preserves_hostname_frame_host(mock_pub, db, redis):
    frame = await new_frame(db, redis, "BootFrame", "espframe.lan", "server_host")
    frame.mode = "embedded"
    db.add(frame)
    db.commit()

    await process_log(db, redis, frame, {"event": "bootup", "ip": "10.8.0.204"}, ip="10.8.0.204")

    updated = db.get(Frame, frame.id)
    assert updated.frame_host == "espframe.lan"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_bootup_replaces_an_embedded_mdns_name(mock_pub, db, redis):
    """The ESP32 firmware answers no mDNS: its `.local` name never resolves,
    and the backend could never fetch its image or reach its admin API."""
    frame = await new_frame(db, redis, "BootFrame", "frame70.local", "server_host")
    frame.mode = "embedded"
    db.add(frame)
    db.commit()

    # Still only the address the request really came from.
    await process_log(db, redis, frame, {"event": "bootup", "ip": "10.8.0.9"}, ip="10.8.0.7")
    assert db.get(Frame, frame.id).frame_host == "frame70.local"

    await process_log(db, redis, frame, {"event": "bootup", "ip": "10.8.0.9"}, ip="10.8.0.9")
    assert db.get(Frame, frame.id).frame_host == "10.8.0.9"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_bootup_updates_ip_frame_host(mock_pub, db, redis):
    frame = await new_frame(db, redis, "BootFrame", "10.8.0.100", "server_host")
    frame.mode = "embedded"
    db.add(frame)
    db.commit()

    # A claimed address the request did not come from is ignored ...
    await process_log(db, redis, frame, {"event": "bootup", "ip": "10.8.0.204"}, ip="10.8.0.7")
    assert db.get(Frame, frame.id).frame_host == "10.8.0.100"

    # ... the one it did come from is followed.
    await process_log(db, redis, frame, {"event": "bootup", "ip": "10.8.0.204"}, ip="10.8.0.204")
    assert db.get(Frame, frame.id).frame_host == "10.8.0.204"

    # Without a claimed address the observed peer is used.
    await process_log(db, redis, frame, {"event": "bootup"}, ip="10.8.0.205")
    assert db.get(Frame, frame.id).frame_host == "10.8.0.205"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_bootup_does_not_override_configured_resolution(mock_pub, db, redis):
    frame = await new_frame(db, redis, "BootFrame", "localhost", "server_host")
    frame.width = 800
    frame.height = 480
    db.add(frame)
    db.commit()

    await process_log(db, redis, frame, {
        "event": "bootup",
        "config": {
            "width": 720,
            "height": 576,
        },
    })

    updated = db.get(Frame, frame.id)
    assert updated.width == 800
    assert updated.height == 480


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_bootup_does_not_override_stored_timezone(mock_pub, db, redis):
    frame = await new_frame(db, redis, "BootFrame", "localhost", "server_host")
    frame.timezone = "Europe/Brussels"
    db.add(frame)
    db.commit()

    await process_log(
        db,
        redis,
        frame,
        {
            "event": "bootup",
            "config": {
                "timeZone": "America/New_York",
            },
        },
    )

    updated = db.get(Frame, frame.id)
    assert updated.timezone == "Europe/Brussels"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_embedded_bootup_marks_a_new_firmware_version_deployed(mock_pub, db, redis):
    """The backend builds no ESP32 firmware any more: an embedded frame that
    boots a FrameOS version the last recorded deploy did not know about has
    just landed a release OTA, so that boot IS the deploy."""
    frame = await new_frame(db, redis, "EmbeddedBootFrame", "frame53.local", "server_host")
    frame.mode = "embedded"
    frame.embedded = {"platform": "esp32-s3"}
    frame.last_successful_deploy = {"frameos_version": "2026.6.15"}
    frame.last_successful_deploy_at = datetime(2026, 6, 13, 23, 41, 55)
    db.add(frame)
    db.commit()

    boot_time = datetime(2026, 6, 27, 13, 23, 17)
    await process_log(
        db,
        redis,
        frame,
        [
            boot_time.replace(tzinfo=timezone.utc).timestamp(),
            {
                "event": "bootup",
                "source": "esp32",
                "ip": "10.8.0.232",
                "width": 800,
                "height": 480,
                "pixelFormat": 7,
                "mode": "embedded",
                "renderMode": "local",
                "version": "v2026.6.26-6-gdf4b4945-dirty",
                "panel": "EPD_7in3e",
                "wifi": "connected",
            },
        ],
    )

    updated = db.get(Frame, frame.id)
    assert updated.frame_host == "frame53.local"
    assert updated.last_successful_deploy_at == boot_time
    assert updated.last_successful_deploy["frameos_version"] == "2026.6.26"
    assert updated.last_successful_deploy["frame_host"] == "frame53.local"
    assert updated.embedded["lastBoot"]["ip"] == "10.8.0.232"
    assert updated.embedded["lastBoot"]["frameosVersion"] == "2026.6.26"
    assert updated.embedded["lastBoot"]["panel"] == "EPD_7in3e"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_embedded_bootup_does_not_remark_the_same_version(mock_pub, db, redis):
    """A plain reboot (power cycle, restart, deep-sleep wake) reports the same
    version the deploy snapshot already names — that is not a new deploy."""
    frame = await new_frame(db, redis, "EmbeddedBootFrame", "frame53.local", "server_host")
    frame.mode = "embedded"
    frame.embedded = {"platform": "esp32-s3"}
    frame.last_successful_deploy = {"frameos_version": "2026.6.26"}
    frame.last_successful_deploy_at = datetime(2026, 6, 13, 23, 41, 55)
    db.add(frame)
    db.commit()

    boot_time = datetime(2026, 6, 27, 13, 23, 17)
    await process_log(
        db,
        redis,
        frame,
        [
            boot_time.replace(tzinfo=timezone.utc).timestamp(),
            {
                "event": "bootup",
                "source": "esp32",
                "ip": "10.8.0.232",
                "version": "v2026.6.26-6-gdf4b4945-dirty",
            },
        ],
    )

    updated = db.get(Frame, frame.id)
    assert updated.embedded["lastBoot"]["frameosVersion"] == "2026.6.26"
    assert updated.last_successful_deploy == {"frameos_version": "2026.6.26"}
    assert updated.last_successful_deploy_at == datetime(2026, 6, 13, 23, 41, 55)


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_embedded_bootup_without_a_previous_deploy_is_not_a_deploy(mock_pub, db, redis):
    """A frame that has never deployed has no snapshot to update: the first
    boot after a USB flash is recorded by the USB deploy flow, not here."""
    frame = await new_frame(db, redis, "EmbeddedBootFrame", "frame53.local", "server_host")
    frame.mode = "embedded"
    frame.embedded = {"platform": "esp32-s3"}
    frame.last_successful_deploy = None
    frame.last_successful_deploy_at = None
    db.add(frame)
    db.commit()

    boot_time = datetime(2026, 6, 27, 13, 23, 17)
    await process_log(
        db,
        redis,
        frame,
        [
            boot_time.replace(tzinfo=timezone.utc).timestamp(),
            {
                "event": "bootup",
                "source": "esp32",
                "ip": "10.8.0.232",
                "version": "v2026.6.26-6-gdf4b4945-dirty",
            },
        ],
    )

    updated = db.get(Frame, frame.id)
    assert updated.embedded["lastBoot"]["frameosVersion"] == "2026.6.26"
    assert updated.last_successful_deploy is None
    assert updated.last_successful_deploy_at is None


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_bootup_marks_matching_buildroot_sd_image_deployed(mock_pub, db, redis):
    frame = await new_frame(db, redis, "BuildrootBootFrame", "frame53.local", "server_host")
    frame.mode = "buildroot"
    frame.status = "uninitialized"
    frame.buildroot = {
        "platform": SUPPORTED_BUILDROOT_PLATFORM,
        "sdImage": {
            "status": "ready",
            "platform": SUPPORTED_BUILDROOT_PLATFORM,
            "frameosVersion": "2026.6.2",
            "customizationVersion": BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
        },
    }
    db.add(frame)
    db.commit()
    db.refresh(frame)
    sd_image = dict(frame.buildroot["sdImage"])
    sd_image["configFingerprint"] = buildroot_sd_image_config_fingerprint(frame)
    frame.buildroot = {**frame.buildroot, "sdImage": sd_image}
    db.add(frame)
    db.commit()

    await process_log(db, redis, frame, {"event": "bootup", "width": 200, "height": 300})

    updated = db.get(Frame, frame.id)
    assert updated.last_successful_deploy_at is not None
    assert updated.last_successful_deploy["frameos_version"] == "2026.6.2"
    assert updated.last_successful_deploy["width"] == 200
    assert updated.last_successful_deploy["height"] == 300
    assert updated.status == "ready"

@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_new_log_trimming(mock_pub, db, redis):
    frame = await new_frame(db, redis, "TrimFrame", "localhost", "server_host")
    # Clear existing logs
    db.query(Log).delete()
    db.commit()

    # Seed logs up to the trim threshold, then add one via new_log to trigger pruning.
    db.add_all(
        [
            Log(project_id=frame.project_id, frame_id=frame.id, type="info", line=f"Log {i}")
            for i in range(LOG_LIMIT_PER_FRAME + 100)
        ]
    )
    db.commit()
    # The prune count runs only every PRUNE_CHECK_EVERY inserts; reset the
    # throttle so this insert performs the check.
    from app.models.log import _inserts_since_prune_check
    _inserts_since_prune_check.clear()
    await new_log(db, redis, frame.id, "info", "Trigger trim")
    count = db.query(Log).filter_by(frame_id=frame.id).count()
    # Pruning trims back down to exactly the limit; the new log survives.
    assert count == LOG_LIMIT_PER_FRAME
    assert db.query(Log).filter_by(frame_id=frame.id).order_by(Log.id.desc()).first().line == "Trigger trim"


@pytest.mark.asyncio
async def test_new_log_commits_before_publishing(db, redis):
    """new_log must not await while a write transaction is open: the session is
    sync SQLAlchemy on the event loop, so a task suspended mid-publish would
    hold the SQLite write lock while other requests block the loop waiting for
    it ("database is locked" storms in production)."""
    with patch("app.models.log.publish_message", new_callable=AsyncMock):
        frame = await new_frame(db, redis, "PublishFrame", "localhost", "server_host")

    tx_open_during_publish = None

    async def record_tx_state(_redis, _event, _payload):
        nonlocal tx_open_during_publish
        tx_open_during_publish = db.in_transaction()

    with patch("app.models.log.publish_message", record_tx_state):
        await new_log(db, redis, frame.id, "webhook", '{"event":"test"}')

    assert tx_open_during_publish is False


def _ota_line(status: str, detail: str = "") -> dict:
    return {"event": "ota:backend", "source": "esp32", "status": status, "detail": detail}


@pytest.mark.asyncio
@patch("app.models.frame.publish_message", new_callable=AsyncMock)
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_folds_esp32_ota_lines_into_the_frame_row(mock_pub, mock_frame_pub, db, redis):
    """The device narrates its OTA as `ota:backend` lines; the row carries the
    newest one so the workspace shows the download instead of a frame that
    reads "ready" with an OTA button inviting a second click."""
    frame = await new_frame(db, redis, "OtaFrame", "frame53.local", "server_host")
    frame.mode = "embedded"
    frame.embedded = {"platform": "esp32-s3", "lastBoot": {"frameosVersion": "2026.10.5"}}
    frame.status = "ready"
    db.add(frame)
    db.commit()

    at = datetime(2026, 10, 12, 9, 30, 0)
    await process_log(db, redis, frame, [at.replace(tzinfo=timezone.utc).timestamp(), _ota_line("downloading", "2026.10.6")])
    updated = db.get(Frame, frame.id)
    assert updated.firmware_update == {
        "at": "2026-10-12T09:30:00+00:00",
        "detail": "2026.10.6",
        "plane": "backend",
        "status": "downloading",
        "version": "2026.10.6",
    }
    # The row rides the update_frame broadcast (the last publish).
    broadcast = [call.args for call in mock_frame_pub.await_args_list if call.args[1] == "update_frame"][-1][2]
    assert broadcast["firmware_update"]["status"] == "downloading"
    assert broadcast["pending_command_types"] == []

    await process_log(db, redis, frame, _ota_line("progress", "1048576/2500000"))
    updated = db.get(Frame, frame.id)
    assert updated.firmware_update["status"] == "progress"
    assert updated.firmware_update["detail"] == "1048576/2500000"
    assert updated.firmware_update["version"] == "2026.10.6"

    # A render line in between does not touch it.
    await process_log(db, redis, frame, {"event": "render:done"})
    assert db.get(Frame, frame.id).firmware_update["status"] == "progress"

    await process_log(db, redis, frame, _ota_line("verified", "rebooting"))
    assert db.get(Frame, frame.id).firmware_update["status"] == "verified"

    # The boot into the new release closes it: "done", with the version the
    # frame now runs, so the deploy drawer can say "updated to 2026.10.6".
    await process_log(db, redis, frame, {"event": "bootup", "source": "esp32", "version": "v2026.10.6", "mode": "embedded"})
    updated = db.get(Frame, frame.id)
    assert updated.firmware_update["status"] == "done"
    assert updated.firmware_update["version"] == "2026.10.6"
    assert updated.firmware_update["detail"] == "rebooting"
    assert updated.embedded["lastBoot"]["frameosVersion"] == "2026.10.6"
    # The next boot on that version leaves the row alone.
    await process_log(db, redis, frame, {"event": "bootup", "source": "esp32", "version": "v2026.10.6", "mode": "embedded"})
    assert db.get(Frame, frame.id).firmware_update["status"] == "done"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_folds_pi_upgrade_lines_and_keeps_a_failure_across_the_same_version_boot(mock_pub, db, redis):
    """frameos/upgrade.nim narrates a Pi's release upgrade as `cloud:upgrade`
    lines, which reach every control plane that reads the frame log."""
    frame = await new_frame(db, redis, "PiFrame", "pi.local", "server_host")
    frame.mode = "buildroot"
    frame.last_successful_deploy = {"frameos_version": "2026.10.4"}
    db.add(frame)
    db.commit()

    await process_log(db, redis, frame, {"event": "cloud:upgrade", "status": "scheduled"})
    updated = db.get(Frame, frame.id)
    assert updated.firmware_update["status"] == "downloading"
    assert updated.firmware_update["version"] is None

    await process_log(
        db,
        redis,
        frame,
        {
            "event": "cloud:upgrade",
            "status": "running",
            "message": "FrameOS upgrade is running.",
            "current_version": "2026.10.4",
            "latest_version": "2026.10.5",
        },
    )
    updated = db.get(Frame, frame.id)
    assert updated.firmware_update["status"] == "downloading"
    assert updated.firmware_update["detail"] == "FrameOS upgrade is running."
    assert updated.firmware_update["version"] == "2026.10.5"

    await process_log(db, redis, frame, {"event": "cloud:upgrade", "status": "failed", "message": "signature mismatch"})
    updated = db.get(Frame, frame.id)
    assert updated.firmware_update["status"] == "error"
    assert updated.firmware_update["detail"] == "signature mismatch"

    # The runtime restarts on the same release: the failure is still the news.
    await process_log(db, redis, frame, {"event": "bootup", "version": "2026.10.4"})
    updated = db.get(Frame, frame.id)
    assert updated.firmware_update["status"] == "error"

    # A boot on another version means the error belongs to a release that is
    # no longer running: the update happened after all.
    await process_log(db, redis, frame, {"event": "bootup", "version": "2026.10.5"})
    updated = db.get(Frame, frame.id)
    assert updated.firmware_update["status"] == "done"
    assert updated.firmware_update["version"] == "2026.10.5"
    assert updated.firmware_update["detail"] == ""
    assert updated.last_successful_deploy["frameos_version"] == "2026.10.5"


@pytest.mark.asyncio
@patch("app.models.log.publish_message", new_callable=AsyncMock)
async def test_process_log_bootup_without_a_version_only_closes_a_verified_update(mock_pub, db, redis):
    frame = await new_frame(db, redis, "OldFirmwareFrame", "frame.local", "server_host")
    frame.firmware_update = {"status": "error", "detail": "download failed", "version": "2026.10.6", "plane": "backend", "at": "x"}
    db.add(frame)
    db.commit()

    await process_log(db, redis, frame, {"event": "bootup"})
    assert db.get(Frame, frame.id).firmware_update["status"] == "error"

    frame.firmware_update = {"status": "verified", "detail": "", "version": "2026.10.6", "plane": "backend", "at": "x"}
    db.add(frame)
    db.commit()
    await process_log(db, redis, frame, {"event": "bootup"})
    # No version in the line: the done row keeps the one the update named.
    assert db.get(Frame, frame.id).firmware_update["status"] == "done"
    assert db.get(Frame, frame.id).firmware_update["version"] == "2026.10.6"


def test_the_boot_version_is_read_in_linear_time():
    from time import perf_counter

    from app.models.log import _frameos_version_from_boot

    assert _frameos_version_from_boot("v2026.12.10+abc") == "2026.12.10"
    assert _frameos_version_from_boot("FrameOS 2026.9.1-dev") == "2026.9.1"
    assert _frameos_version_from_boot("unknown") is None
    # An open-ended \d+ took about 50 s on this one, holding the event loop.
    started = perf_counter()
    assert _frameos_version_from_boot("0" * 200_000) is None
    assert perf_counter() - started < 5
