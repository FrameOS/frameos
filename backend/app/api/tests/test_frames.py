import asyncio
import gzip
import io
import json
import pytest
import subprocess
import time
from unittest.mock import AsyncMock, patch
import httpx
from fastapi import HTTPException
from datetime import datetime, timedelta, timezone
from PIL import Image


def _stamped(scenes):
    """What ingest does to scenes that arrive without an execution mode."""
    return [{**scene, 'settings': {**scene.get('settings', {}), 'execution': 'interpreted'}} for scene in scenes]
from urllib.parse import urlparse

from app.api import frame_sync, frames as frames_api
from app.utils.assets_path import ASSETS_PATH_RULE, assets_path_allowed
from app.utils.embedded_assets import AssetListing
from app.models import new_frame
from app.models.frame import Frame, frame_has_shell_access, get_frame_json
from app.models.log import Log
from app.models.metrics import METRICS_RETAINED_PER_FRAME, Metrics
from app.models.scene_image import SceneImage
from app.models.settings import Settings
from app.models.user import User
from app.tenancy import ensure_default_project_for_user
from app.tasks.buildroot_image import (
    BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
    buildroot_sd_image_config_fingerprint,
    ensure_buildroot_frame_defaults,
)
from app.drivers.devices import (
    WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE,
    WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_PINS,
)


def set_buildroot_sd_image_config_fingerprint(frame: Frame) -> None:
    buildroot = dict(frame.buildroot or {})
    sd_image = dict(buildroot.get('sdImage') or {})
    sd_image['configFingerprint'] = buildroot_sd_image_config_fingerprint(frame)
    buildroot['sdImage'] = sd_image
    frame.buildroot = buildroot


@pytest.mark.asyncio
async def test_api_frames(async_client, db, redis):
    # Create a frame:
    await new_frame(db, redis, 'TestFrame', 'localhost', 'localhost')

    # GET /api/frames
    response = await async_client.get('/api/frames')
    assert response.status_code == 200
    data = response.json()
    assert 'frames' in data
    assert len(data['frames']) == 1
    assert data['frames'][0]['name'] == 'TestFrame'

@pytest.mark.asyncio
async def test_api_frame_get_found(async_client, db, redis):
    frame = await new_frame(db, redis, 'FoundFrame', 'localhost', 'localhost')
    response = await async_client.get(f'/api/frames/{frame.id}')
    assert response.status_code == 200
    data = response.json()
    assert 'frame' in data
    assert data['frame']['name'] == 'FoundFrame'


@pytest.mark.asyncio
async def test_api_frame_bootstrap_command_enables_remote_and_returns_script(async_client, no_auth_client, db, redis):
    frame = await new_frame(db, redis, 'BootstrapFrame', 'frame.local', 'backend.local')
    frame.device = 'framebuffer'
    frame.scenes = [
        {
            'id': 'scene-1',
            'name': 'Scene 1',
            'settings': {'execution': 'interpreted'},
            'nodes': [],
            'edges': [],
        }
    ]
    db.add(frame)
    db.commit()

    command_response = await async_client.post(f'/api/frames/{frame.id}/frame_bootstrap')

    assert command_response.status_code == 200
    command_payload = command_response.json()
    assert command_payload['script_url'].startswith(
        f'http://backend.local:8989/api/projects/{frame.project_id}/frame-bootstrap/{frame.id}/'
    )
    assert command_payload['command'] == f"curl -fsSL {command_payload['script_url']} | sudo sh"

    db.refresh(frame)
    assert frame.agent['agentEnabled'] is True
    assert frame.agent['agentRunCommands'] is True
    assert frame.agent['deployWithAgent'] is True

    script_path = urlparse(command_payload['script_url']).path
    script_response = await no_auth_client.get(script_path)

    assert script_response.status_code == 200
    assert script_response.headers['content-type'].startswith('text/x-shellscript')
    script = script_response.text
    assert 'frameos_remote' in script
    assert 'frameos.service' in script
    # The archive is signature-checked on the device before anything in it
    # runs as root: the .minisig beside the asset, the release key in SPKI
    # form, openssl doing minisign's prehashed Ed25519 verify.
    assert 'download_file "$archive_url.minisig"' in script
    assert 'verify_release_signature "$work_dir/frameos.tar.gz" "$work_dir/frameos.tar.gz.minisig"' in script
    assert 'openssl dgst -blake2b512 -binary' in script
    assert 'openssl pkeyutl -verify -pubin' in script
    assert 'FRAMEOS_RELEASE_SIGNING_KEY_SPKI=MCowBQYDK2VwAyEA0LvFbK8ePu0fSujVkabbyzo0gEppxSV3qhyBHQfaoMw=' in script
    assert script.index('verify_release_signature "$work_dir') < script.index('tar -xzf "$work_dir/frameos.tar.gz"')
    # The test backend is reached over http, and the response says so.
    assert command_payload['plain_http'] is True
    assert 'plain HTTP' in command_payload['warning']
    # The script is the code: over http it can be swapped, not just read.
    assert 'runs as root' in command_payload['warning']
    assert 'RestartSec=5' in script
    assert 'After=network.target getty@tty1.service' in script
    assert 'Conflicts=getty@tty1.service' in script
    assert 'TTYPath=/dev/tty1' in script
    assert 'StandardInput=tty-force' in script
    assert 'TTYReset=yes' in script
    assert 'ExecStopPost=-+/bin/sh -lc' in script
    assert '/srv/frameos/runtime/frameos-last-exit' in script
    # A bare %s in a unit file is systemd's "user shell" specifier, not printf's.
    assert 'printf "serviceResult=%%s\\nexitCode=%%s\\nexitStatus=%%s\\n"' in script
    assert "serviceResult=%s" not in script
    assert (
        "ExecStopPost=-+/bin/systemd-run --quiet --collect --on-active=10 "
        "/bin/sh -lc '/bin/systemctl show -p ActiveState --value frameos.service 2>/dev/null | "
        "/bin/grep -xq -e active -e activating -e reloading && exit 0; "
        "/bin/systemctl reset-failed getty@tty1.service; /bin/systemctl start getty@tty1.service'"
        in script
    )
    assert '--on-active=3 /bin/systemctl reset-failed getty@tty1.service' not in script
    assert '--on-active=4 /bin/systemctl start getty@tty1.service' not in script
    assert 'python3 -c' not in script
    assert 'TTYVHangup=yes' not in script
    assert 'TTYVTDisallocate=yes' not in script
    assert 'FRAMEOS_DIR=/srv/frameos' in script
    assert './frameos setup' in script
    assert 'install -m 0644 "$frameos_release_dir/frameos.service" /etc/systemd/system/frameos.service' in script
    assert (
        'install -m 0644 "$remote_release_dir/frameos-remote.service" '
        '/etc/systemd/system/frameos-remote.service'
    ) in script
    assert 'FrameOS and FrameOS Remote are installed and started' in script
    assert 'compile_frameos_remote' not in script
    assert 'sh compile' not in script
    syntax_check = subprocess.run(["sh", "-n"], input=script, text=True, capture_output=True)
    assert syntax_check.returncode == 0, syntax_check.stderr

    config_json = script.split("<<'FRAMEOS_CONFIG_JSON'\n", 1)[1].split(
        '\nFRAMEOS_CONFIG_JSON',
        1,
    )[0]
    config = json.loads(config_json)
    assert config['serverHost'] == 'backend.local'
    assert config['serverApiKey'] == frame.server_api_key
    assert config['agent']['agentEnabled'] is True
    assert config['agent']['agentRunCommands'] is True
    assert config['agent']['agentSharedSecret'] == frame.agent['agentSharedSecret']

    scenes_json = script.split("<<'FRAMEOS_SCENES_JSON'\n", 1)[1].split(
        '\nFRAMEOS_SCENES_JSON',
        1,
    )[0]
    assert json.loads(scenes_json) == frame.scenes

    bad_response = await no_auth_client.get(f'/api/projects/{frame.project_id}/frame-bootstrap/{frame.id}/not-the-token')
    assert bad_response.status_code == 404


@pytest.mark.asyncio
async def test_api_frame_bootstrap_command_can_preserve_deploy_transport(async_client, db, redis):
    frame = await new_frame(db, redis, 'BootstrapFrame', 'frame.local', 'backend.local')
    frame.agent = {'deployWithAgent': False}
    db.add(frame)
    db.commit()

    response = await async_client.post(f'/api/frames/{frame.id}/frame_bootstrap?select_remote=0')

    assert response.status_code == 200
    db.refresh(frame)
    assert frame.agent['agentEnabled'] is True
    assert frame.agent['agentRunCommands'] is True
    assert frame.agent['deployWithAgent'] is False

    legacy_frame = await new_frame(db, redis, 'BootstrapLegacyFrame', 'legacy-frame.local', 'backend.local')
    legacy_frame.agent = {'deployWithAgent': False}
    db.add(legacy_frame)
    db.commit()

    legacy_response = await async_client.post(f'/api/frames/{legacy_frame.id}/frame_bootstrap?select_agent=0')

    assert legacy_response.status_code == 200
    db.refresh(legacy_frame)
    assert legacy_frame.agent['agentEnabled'] is True
    assert legacy_frame.agent['agentRunCommands'] is True
    assert legacy_frame.agent['deployWithAgent'] is False


@pytest.mark.asyncio
async def test_api_frame_bootstrap_command_can_regenerate_token(async_client, no_auth_client, db, redis):
    frame = await new_frame(db, redis, 'BootstrapFrame', 'frame.local', 'backend.local')

    first_response = await async_client.post(f'/api/frames/{frame.id}/frame_bootstrap')
    assert first_response.status_code == 200
    first_payload = first_response.json()
    first_script_path = urlparse(first_payload['script_url']).path
    db.refresh(frame)
    first_remote_secret = frame.agent['agentSharedSecret']

    second_response = await async_client.post(f'/api/frames/{frame.id}/frame_bootstrap?regenerate=1')
    assert second_response.status_code == 200
    second_payload = second_response.json()
    second_script_path = urlparse(second_payload['script_url']).path
    db.refresh(frame)

    assert second_payload['script_url'] != first_payload['script_url']
    assert frame.agent['agentSharedSecret'] != first_remote_secret
    assert (await no_auth_client.get(first_script_path)).status_code == 404
    assert (await no_auth_client.get(second_script_path)).status_code == 200


@pytest.mark.asyncio
async def test_api_frame_remote_tasks_default_to_auto_transport(async_client, db, redis, monkeypatch):
    import app.tasks as tasks_package

    frame = await new_frame(
        db,
        redis,
        name="AgentTaskFrame",
        frame_host="localhost",
        server_host="localhost",
        project_id=async_client.project_id,
    )

    captured: list[tuple[str, int, dict]] = []

    async def fake_deploy_remote(id, _redis, **kwargs):
        captured.append(("deploy", id, kwargs))

    async def fake_restart_remote(id, _redis, **kwargs):
        captured.append(("restart", id, kwargs))

    monkeypatch.setattr(tasks_package, "deploy_remote", fake_deploy_remote)
    monkeypatch.setattr(tasks_package, "restart_remote", fake_restart_remote)

    deploy_response = await async_client.post(f'/api/frames/{frame.id}/deploy_remote?recompile=1')
    restart_response = await async_client.post(f'/api/frames/{frame.id}/restart_remote')

    assert deploy_response.status_code == 200
    assert restart_response.status_code == 200
    assert captured == [
        ("deploy", frame.id, {"recompile": True, "transport": "auto"}),
        ("restart", frame.id, {"transport": "auto"}),
    ]


@pytest.mark.asyncio
async def test_api_frame_cancel_deploy_and_force_deploy(async_client, db, redis, monkeypatch):
    import importlib

    import app.tasks as tasks_package

    deploy_frame_module = importlib.import_module("app.tasks.deploy_frame")

    frame = await new_frame(
        db,
        redis,
        name="CancelDeployFrame",
        frame_host="localhost",
        server_host="localhost",
        project_id=async_client.project_id,
    )

    calls: list[tuple[str, int]] = []

    async def fake_cancel_active_deploy(_db, _redis, target_frame):
        calls.append(("cancel", target_frame.id))
        return {"abortedJob": True, "clearedLock": True, "resetStatus": False}

    async def fake_deploy_frame(id, _redis, **kwargs):
        calls.append(("deploy", id))

    monkeypatch.setattr(deploy_frame_module, "cancel_active_deploy", fake_cancel_active_deploy)
    monkeypatch.setattr(tasks_package, "deploy_frame", fake_deploy_frame)

    cancel_response = await async_client.post(f'/api/frames/{frame.id}/cancel_deploy')
    assert cancel_response.status_code == 200
    assert cancel_response.json() == {
        "message": "Success",
        "abortedJob": True,
        "clearedLock": True,
        "resetStatus": False,
    }

    plain_response = await async_client.post(f'/api/frames/{frame.id}/deploy')
    forced_response = await async_client.post(f'/api/frames/{frame.id}/deploy?force=true')
    assert plain_response.status_code == 200
    assert forced_response.status_code == 200
    assert calls == [
        ("cancel", frame.id),
        ("deploy", frame.id),
        ("cancel", frame.id),
        ("deploy", frame.id),
    ]


@pytest.mark.asyncio
async def test_api_frame_embedded_usb_deploy_complete_marks_snapshot(async_client, db, redis):
    frame = await new_frame(
        db,
        redis,
        name="UsbDeployFrame",
        frame_host="localhost",
        server_host="localhost",
        project_id=async_client.project_id,
    )
    frame.mode = "embedded"
    frame.status = "deploying"
    frame.scenes = [
        {
            "id": "scene-1",
            "name": "Scene 1",
            "settings": {},
            "nodes": [],
            "edges": [],
        }
    ]
    frame.last_successful_deploy = {"stale": True}
    frame.last_successful_deploy_at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    db.add(frame)
    db.commit()

    response = await async_client.post(
        f"/api/frames/{frame.id}/embedded/usb_deploy_complete?task_id=usb_task.1"
    )

    assert response.status_code == 200
    payload = response.json()["frame"]
    assert payload["status"] == "starting"
    assert payload["last_successful_deploy"]["id"] == frame.id
    assert payload["last_successful_deploy"]["mode"] == "embedded"
    assert payload["last_successful_deploy"]["frameos_version"] == frames_api.current_frameos_version()
    assert payload["last_successful_deploy"]["scenes"] == frame.scenes
    assert "last_successful_deploy" not in payload["last_successful_deploy"]
    assert "last_successful_deploy_at" not in payload["last_successful_deploy"]
    assert payload["last_successful_deploy_at"] is not None

    logs = db.query(Log).filter_by(frame_id=frame.id).order_by(Log.id).all()
    assert [(entry.type, entry.line) for entry in logs[-2:]] == [
        ("stdinfo", "Embedded USB fast deploy complete; reload queued"),
        ("stdout", "[frameos-task:usb_task.1] deploy completed fast"),
    ]


@pytest.mark.asyncio
async def test_api_frame_embedded_usb_deploy_complete_rejects_non_embedded(async_client, db, redis):
    frame = await new_frame(
        db,
        redis,
        name="NotEmbeddedFrame",
        frame_host="localhost",
        server_host="localhost",
        project_id=async_client.project_id,
    )

    response = await async_client.post(f"/api/frames/{frame.id}/embedded/usb_deploy_complete")

    assert response.status_code == 400
    assert response.json()["detail"] == "USB deploy completion is only available for embedded frames"


@pytest.mark.asyncio
async def test_api_frame_uses_latest_activity_log_timestamp(async_client, db, redis):
    frame = await new_frame(db, redis, 'LatestLogFrame', 'localhost', 'localhost')
    frame.last_log_at = datetime(2026, 1, 1, 0, 0, 0)
    latest_timestamp = datetime(2026, 6, 1, 12, 0, 0)
    ignored_timestamp = datetime(2026, 6, 1, 12, 5, 0)
    db.add(
        Log(
            frame_id=frame.id,
            type='webhook',
            line='{"event":"metrics"}',
            timestamp=latest_timestamp,
        )
    )
    db.add(
        Log(
            frame_id=frame.id,
            type='info',
            line=f'Error fetching image from frame {frame.id}: 502: All connection attempts failed',
            timestamp=ignored_timestamp,
        )
    )
    db.add(
        Log(
            frame_id=frame.id,
            type='stdinfo',
            line='Connecting via SSH to pi@10.8.0.62 (keypair: Default)',
            timestamp=datetime(2026, 6, 1, 12, 6, 0),
        )
    )
    db.add(
        Log(
            frame_id=frame.id,
            type='stderr',
            line="Unable to connect to 10.8.0.62:22 via SSH: [Errno 51] Connect call failed ('10.8.0.62', 22)",
            timestamp=datetime(2026, 6, 1, 12, 7, 0),
        )
    )
    db.commit()

    detail_response = await async_client.get(f'/api/frames/{frame.id}')
    list_response = await async_client.get('/api/frames')

    expected_timestamp = latest_timestamp.replace(tzinfo=timezone.utc).isoformat().replace("+00:00", "Z")
    assert detail_response.json()['frame']['last_log_at'] == expected_timestamp
    latest_frame = next(item for item in list_response.json()['frames'] if item['id'] == frame.id)
    assert latest_frame['last_log_at'] == expected_timestamp


@pytest.mark.asyncio
async def test_api_frame_clears_last_log_at_without_frame_activity_logs(async_client, db, redis):
    frame = await new_frame(db, redis, 'NoActivityFrame', 'localhost', 'localhost')
    frame.last_log_at = datetime(2026, 1, 1, 0, 0, 0)
    db.add(
        Log(
            frame_id=frame.id,
            type='stdinfo',
            line='Connecting via SSH to pi@10.8.0.62 (keypair: Default)',
            timestamp=datetime(2026, 6, 1, 12, 0, 0),
        )
    )
    db.commit()

    detail_response = await async_client.get(f'/api/frames/{frame.id}')
    list_response = await async_client.get('/api/frames')

    assert detail_response.json()['frame']['last_log_at'] is None
    latest_frame = next(item for item in list_response.json()['frames'] if item['id'] == frame.id)
    assert latest_frame['last_log_at'] is None


@pytest.mark.asyncio
async def test_api_frame_metrics_returns_metrics_separately_from_reboot_markers(async_client, db, redis):
    frame = await new_frame(db, redis, 'MetricsFrame', 'localhost', 'localhost')
    boot_timestamp = datetime(2026, 6, 2, 3, 4, 5)
    metric_timestamp = datetime(2026, 6, 2, 3, 5, 0)
    reboot_metric_timestamp = datetime(2026, 6, 2, 3, 6, 0)
    second_reboot_metric_timestamp = datetime(2026, 6, 2, 3, 7, 0)
    db.add_all(
        [
            Metrics(frame_id=frame.id, timestamp=metric_timestamp, metrics={"load": [0.12], "runtime": {"bootId": "boot-a"}}),
            Metrics(
                frame_id=frame.id,
                timestamp=reboot_metric_timestamp,
                metrics={"load": [0.18], "runtime": {"bootId": "boot-a"}},
            ),
            Metrics(
                frame_id=frame.id,
                timestamp=second_reboot_metric_timestamp,
                metrics={
                    "load": [0.24],
                    "runtime": {"bootId": "boot-b"},
                },
            ),
            Log(frame_id=frame.id, type='webhook', line=json.dumps({"event": "bootup"}), timestamp=boot_timestamp),
            Log(frame_id=frame.id, type='webhook', line=json.dumps({"event": "metrics"}), timestamp=metric_timestamp),
            Log(frame_id=frame.id, type='webhook', line='not json bootup', timestamp=metric_timestamp),
        ]
    )
    db.commit()

    response = await async_client.get(f'/api/frames/{frame.id}/metrics')

    assert response.status_code == 200
    payload = response.json()
    assert payload['metrics'][0]['metrics'] == {"load": [0.12], "runtime": {"bootId": "boot-a"}}
    assert payload['reboots'][0]['timestamp'] == boot_timestamp.replace(tzinfo=timezone.utc).isoformat()
    assert payload['reboots'][0]['log_id'] is not None


@pytest.mark.asyncio
async def test_api_frame_metrics_attaches_reboot_context(async_client, db, redis):
    frame = await new_frame(db, redis, 'MetricsRebootContextFrame', 'localhost', 'localhost')
    db.add_all(
        [
            Log(
                frame_id=frame.id,
                type='stdinfo',
                line='OK Deployed! Rebooting device after boot config changes',
                timestamp=datetime(2026, 6, 2, 3, 4, 0),
            ),
            Log(
                frame_id=frame.id,
                type='webhook',
                line=json.dumps(
                    {
                        "event": "bootup",
                        "reboot": {
                            "serviceResult": "success",
                            "exitCode": "exited",
                            "exitStatus": "0",
                        },
                    }
                ),
                timestamp=datetime(2026, 6, 2, 3, 5, 0),
            ),
            Log(
                frame_id=frame.id,
                type='webhook',
                line=json.dumps(
                    {
                        "event": "bootup",
                        "reboot": {
                            "serviceResult": "oom-kill",
                            "exitCode": "killed",
                            "exitStatus": "KILL",
                        },
                    }
                ),
                timestamp=datetime(2026, 6, 2, 3, 10, 0),
            ),
        ]
    )
    db.commit()

    response = await async_client.get(f'/api/frames/{frame.id}/metrics')

    assert response.status_code == 200
    reboots = response.json()['reboots']
    assert reboots[0]['kind'] == 'initiated'
    assert reboots[0]['source'] == 'backend'
    assert reboots[0]['reason'] == 'OK Deployed! Rebooting device after boot config changes'
    assert reboots[0]['service_result'] == 'success'
    assert reboots[1]['kind'] == 'oom'
    assert reboots[1]['service_result'] == 'oom-kill'


@pytest.mark.asyncio
async def test_api_frame_recent_metrics_limits_metrics(async_client, db, redis):
    frame = await new_frame(db, redis, 'RecentMetricsFrame', 'localhost', 'localhost')
    for index in range(4):
        db.add(
            Metrics(
                frame_id=frame.id,
                timestamp=datetime(2026, 6, 2, 3, index, 0),
                metrics={"load": [index]},
            )
        )
    db.commit()

    response = await async_client.get(f'/api/frames/{frame.id}/metrics/recent?limit=3&since=2026-06-02T03:01:30Z')

    assert response.status_code == 200
    payload = response.json()
    assert [metric['metrics']['load'][0] for metric in payload['metrics']] == [2, 3]


@pytest.mark.asyncio
async def test_api_frame_metrics_report_the_retention_window(async_client, db, redis):
    # The panel counts its own datapoints and explains the number with this:
    # the retained window, plus whatever arrived live since the page loaded.
    # It rides the response because the cloud keeps a different depth, and a
    # number the SPA hardcoded would be wrong on one of the two planes.
    frame = await new_frame(db, redis, 'RetentionFrame', 'localhost', 'localhost')
    db.add(Metrics(frame_id=frame.id, timestamp=datetime(2026, 6, 2, 3, 0, 0), metrics={"load": [0.1]}))
    db.commit()

    for path in (f'/api/frames/{frame.id}/metrics', f'/api/frames/{frame.id}/metrics/recent'):
        response = await async_client.get(path)
        assert response.status_code == 200
        assert response.json()['retained'] == METRICS_RETAINED_PER_FRAME


@pytest.mark.asyncio
async def test_api_frame_get_not_found(async_client):
    # Large ID that doesn't exist
    response = await async_client.get('/api/frames/999999')
    assert response.status_code == 404
    assert response.json()['detail'] == 'Frame not found'


@pytest.mark.asyncio
async def test_api_frame_logs_full_download_includes_all_persisted_logs(async_client, db):
    frame = Frame(
        project_id=async_client.project_id,
        name="LogFrame",
        mode="rpios",
        frame_host="localhost",
        frame_port=8787,
        frame_access_key="key",
        frame_access="private",
        ssh_user="pi",
        ssh_port=22,
        server_host="localhost",
        server_port=8989,
        server_api_key="server-key",
        server_send_logs=True,
        status="uninitialized",
        metrics_interval=60,
        scenes=[],
        apps=[],
        scaling_mode="contain",
        rotate=0,
        assets_path="/srv/assets",
        save_assets=True,
        upload_fonts="",
    )
    db.add(frame)
    db.commit()
    db.refresh(frame)
    base_timestamp = datetime(2026, 5, 8, 8, 0, 0)
    db.add_all(
        Log(
            frame_id=frame.id,
            type='stdout',
            line=f'line {index}',
            timestamp=base_timestamp + timedelta(seconds=index),
        )
        for index in range(1002)
    )
    db.commit()

    capped_response = await async_client.get(f'/api/frames/{frame.id}/logs')
    assert capped_response.status_code == 200
    capped_logs = capped_response.json()['logs']
    assert len(capped_logs) == 1000
    assert capped_logs[0]['line'] == 'line 2'
    assert capped_logs[-1]['line'] == 'line 1001'

    full_response = await async_client.get(f'/api/frames/{frame.id}/logs/full')
    assert full_response.status_code == 200
    assert full_response.headers['content-type'].startswith('text/plain')
    assert 'attachment;' in full_response.headers['content-disposition']
    assert f'frame-{frame.id}-full-logs-' in full_response.headers['content-disposition']
    full_lines = full_response.text.splitlines()
    assert len(full_lines) == 1002

    # Incremental fetch returns only rows newer than after_id, ascending.
    midpoint = capped_logs[500]['id']
    incremental = await async_client.get(f'/api/frames/{frame.id}/logs?after_id={midpoint}')
    assert incremental.status_code == 200
    new_logs = incremental.json()['logs']
    assert all(log['id'] > midpoint for log in new_logs)
    assert new_logs == sorted(new_logs, key=lambda log: log['id'])
    # Nothing newer than the most recent id.
    newest = capped_logs[-1]['id']
    empty = await async_client.get(f'/api/frames/{frame.id}/logs?after_id={newest}')
    assert empty.status_code == 200
    assert empty.json()['logs'] == []
    assert full_lines[0].endswith('(stdout) line 0')
    assert full_lines[-1].endswith('(stdout) line 1001')

@pytest.mark.asyncio
async def test_api_frame_get_image_cached(async_client, db, redis):
    # Create the frame
    frame = await new_frame(db, redis, 'CachedImageFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_image_cache_key(frame.id)
    await redis.set(cache_key, b'cached_image_data')

    image_url = f'/api/frames/{frame.id}/image?t=-1'
    response = await async_client.get(image_url)
    assert response.status_code == 200
    assert response.content == b'cached_image_data'


@pytest.mark.asyncio
async def test_api_frame_get_image_converts_bmp_preview(async_client, db, redis):
    frame = await new_frame(db, redis, 'BmpImageFrame', 'localhost', 'localhost')
    bmp = io.BytesIO()
    Image.new('RGB', (2, 1), 'white').save(bmp, format='BMP')
    bmp_body = bmp.getvalue()

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        return 200, bmp_body, {'content-type': 'image/bmp', 'x-scene-id': 'scene-1'}

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')

    assert response.status_code == 200
    assert response.content.startswith(b'\x89PNG')
    with Image.open(io.BytesIO(response.content)) as image:
        assert image.size == (2, 1)
    cached = await redis.get(frames_api._frame_image_cache_key(frame.id))
    assert cached.startswith(b'\x89PNG')


@pytest.mark.asyncio
async def test_api_frame_get_image_caches_sync_hint_headers_for_head(async_client, db, redis):
    frame = await new_frame(db, redis, 'SyncHintImageFrame', 'localhost', 'localhost')
    png = io.BytesIO()
    Image.new('RGB', (2, 1), 'white').save(png, format='PNG')
    png_body = png.getvalue()

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        return 200, png_body, {
            'content-type': 'image/png',
            'x-scene-id': 'scene-1',
            'x-frameos-sync-changed': '1',
            'x-frameos-sync-revision': 'rev-local',
            'x-frameos-deployed-revision': 'rev-deployed',
            'x-frameos-frame-config-modified-at': '2026-06-28T10:00:00Z',
            'x-frameos-scenes-modified-at': '2026-06-28T10:01:00Z',
            'x-frameos-last-successful-deploy-at': '2026-06-28T09:59:00Z',
        }

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')

    assert response.status_code == 200
    assert response.headers['x-frameos-sync-changed'] == '1'
    assert response.headers['x-frameos-sync-revision'] == 'rev-local'
    assert response.headers['x-frameos-deployed-revision'] == 'rev-deployed'
    assert response.headers['x-frameos-frame-config-modified-at'] == '2026-06-28T10:00:00Z'
    assert response.headers['x-frameos-scenes-modified-at'] == '2026-06-28T10:01:00Z'

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock()) as fetch_frame:
        head_response = await async_client.head(f'/api/frames/{frame.id}/image?t=123')

    assert head_response.status_code == 200
    assert head_response.headers['x-frameos-sync-changed'] == '1'
    assert head_response.headers['x-frameos-sync-revision'] == 'rev-local'
    assert head_response.headers['x-frameos-deployed-revision'] == 'rev-deployed'
    assert head_response.headers['x-frameos-last-successful-deploy-at'] == '2026-06-28T09:59:00Z'
    # The image named its scene: remembered (no TTL) and echoed on the HEAD.
    assert head_response.headers['x-scene-id'] == 'scene-1'
    assert 'X-Scene-Id' in head_response.headers['access-control-expose-headers']
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'scene-1'
    assert await redis.ttl(f'frame:{frame.id}:active_scene') == -1
    fetch_frame.assert_not_awaited()


@pytest.mark.asyncio
async def test_api_frames_active_scene_falls_back_to_states_cache(async_client, db, redis):
    from app.api.frames import _frame_states_cache_key, _write_frame_states_cache

    frame = await new_frame(db, redis, 'RememberedSceneFrame', 'localhost', 'localhost')
    await redis.delete(f'frame:{frame.id}:active_scene')
    await _write_frame_states_cache(
        redis, _frame_states_cache_key(frame.id), {'sceneId': 'remembered-scene', 'states': {}}
    )

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock()) as fetch_frame:
        list_response = await async_client.get('/api/frames')

    list_frame = next(item for item in list_response.json()['frames'] if item['id'] == frame.id)
    assert list_frame['active_scene_id'] == 'remembered-scene'
    assert await redis.get(f'frame:{frame.id}:active_scene') == b'remembered-scene'
    fetch_frame.assert_not_awaited()


@pytest.mark.asyncio
async def test_api_frames_include_cached_sync_hint(async_client, db, redis):
    frame = await new_frame(db, redis, 'SyncHintFrame', 'localhost', 'localhost')
    await frame_sync.store_frame_sync_hint_headers(
        redis,
        frame.id,
        {
            'x-frameos-sync-changed': '1',
            'x-frameos-sync-revision': 'rev-local',
            'x-frameos-deployed-revision': 'rev-deployed',
            'x-frameos-frame-config-modified-at': '2026-06-28T10:00:00Z',
            'x-frameos-scenes-modified-at': '2026-06-28T10:01:00Z',
            'x-frameos-last-successful-deploy-at': '2026-06-28T09:59:00Z',
        },
    )

    detail_response = await async_client.get(f'/api/frames/{frame.id}')
    assert detail_response.status_code == 200
    detail_hint = detail_response.json()['frame']['frame_sync_hint']
    assert detail_hint['has_changes'] is True
    assert detail_hint['current_revision'] == 'rev-local'
    assert detail_hint['deployed_revision'] == 'rev-deployed'
    assert detail_hint['frame_config_modified_at'] == '2026-06-28T10:00:00Z'
    assert detail_hint['scenes_modified_at'] == '2026-06-28T10:01:00Z'
    assert detail_hint['last_successful_deploy_at'] == '2026-06-28T09:59:00Z'

    list_response = await async_client.get('/api/frames')
    assert list_response.status_code == 200
    list_frame = next(item for item in list_response.json()['frames'] if item['id'] == frame.id)
    assert list_frame['frame_sync_hint']['has_changes'] is True
    assert list_frame['frame_sync_hint']['current_revision'] == 'rev-local'


@pytest.mark.asyncio
async def test_api_frame_get_image_caches_a_plain_scene_id_as_it_is(async_client, db, redis):
    # 2026.10.18+ runtimes report a scene they were handed under its own id;
    # the two tests below are older runtimes' "uploaded/<id>".
    frame = await new_frame(db, redis, 'PlainSceneIdImageFrame', 'localhost', 'localhost')
    frame.scenes = [{'id': 'scene-1', 'name': 'Scene 1', 'nodes': [], 'edges': []}]
    db.add(frame)
    db.commit()

    png = io.BytesIO()
    Image.new('RGB', (2, 1), 'white').save(png, format='PNG')
    png_body = png.getvalue()

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        return 200, png_body, {'content-type': 'image/png', 'x-scene-id': 'scene-1'}

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')

    assert response.status_code == 200
    assert (
        db.query(SceneImage)
        .filter_by(project_id=frame.project_id, frame_id=frame.id, scene_id='scene-1')
        .first()
        is not None
    )


@pytest.mark.asyncio
async def test_api_frame_get_image_caches_uploaded_preview_under_original_scene_id(async_client, db, redis):
    frame = await new_frame(db, redis, 'UploadedPreviewImageFrame', 'localhost', 'localhost')
    frame.scenes = [{'id': 'scene-1', 'name': 'Scene 1', 'nodes': [], 'edges': []}]
    db.add(frame)
    db.commit()

    png = io.BytesIO()
    Image.new('RGB', (2, 1), 'white').save(png, format='PNG')
    png_body = png.getvalue()

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        return 200, png_body, {'content-type': 'image/png', 'x-scene-id': 'uploaded/scene-1'}

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')

    assert response.status_code == 200
    assert response.content == png_body
    assert (
        db.query(SceneImage)
        .filter_by(project_id=frame.project_id, frame_id=frame.id, scene_id='scene-1')
        .first()
        is not None
    )
    assert (
        db.query(SceneImage)
        .filter_by(project_id=frame.project_id, frame_id=frame.id, scene_id='uploaded/scene-1')
        .first()
        is None
    )


@pytest.mark.asyncio
async def test_api_frame_get_image_caches_unsaved_uploaded_preview_under_original_scene_id(async_client, db, redis):
    frame = await new_frame(db, redis, 'UnsavedUploadedPreviewImageFrame', 'localhost', 'localhost')

    png = io.BytesIO()
    Image.new('RGB', (2, 1), 'white').save(png, format='PNG')
    png_body = png.getvalue()

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        return 200, png_body, {'content-type': 'image/png', 'x-scene-id': 'uploaded/new-scene'}

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')

    assert response.status_code == 200
    assert (
        db.query(SceneImage)
        .filter_by(project_id=frame.project_id, frame_id=frame.id, scene_id='new-scene')
        .first()
        is not None
    )
    assert (
        db.query(SceneImage)
        .filter_by(project_id=frame.project_id, frame_id=frame.id, scene_id='uploaded/new-scene')
        .first()
        is None
    )


@pytest.mark.asyncio
async def test_api_frame_get_image_does_not_share_host_port_cache_across_projects(async_client, db, redis):
    frame = await new_frame(
        db,
        redis,
        'ProjectImageFrame',
        'same-frame.local',
        'localhost',
        project_id=async_client.project_id,
    )
    other_user = User(email='other-cache-project@example.com')
    other_user.set_password('testpassword')
    db.add(other_user)
    db.commit()
    db.refresh(other_user)
    other_project = ensure_default_project_for_user(db, other_user)
    await new_frame(
        db,
        redis,
        'OtherProjectImageFrame',
        'same-frame.local',
        'localhost',
        project_id=other_project.id,
    )
    old_shared_cache_key = f'frame:{frame.frame_host}:{frame.frame_port}:image'
    await redis.set(old_shared_cache_key, b'other_project_image')

    response = await async_client.get(f'/api/frames/{frame.id}/image?t=-1')

    assert response.status_code == 200
    assert response.content != b'other_project_image'
    assert response.headers['x-frameos-image-state'] == 'placeholder'


@pytest.mark.asyncio
async def test_api_frame_get_image_placeholder_uses_rotated_dimensions(async_client, db, redis):
    frame = await new_frame(db, redis, 'RotatedPlaceholderFrame', 'localhost', 'localhost')
    frame.width = 800
    frame.height = 480
    frame.rotate = 90
    db.add(frame)
    db.commit()

    cache_key = frames_api._frame_image_cache_key(frame.id)
    await redis.delete(cache_key)

    response = await async_client.get(f'/api/frames/{frame.id}/image?t=-1')

    assert response.status_code == 200
    assert response.headers['x-frameos-image-state'] == 'placeholder'
    with Image.open(io.BytesIO(response.content)) as image:
        assert image.size == (480, 800)


@pytest.mark.asyncio
async def test_api_frame_get_image_head_marks_missing_cache_without_refresh(async_client, db, redis):
    frame = await new_frame(db, redis, 'HeadPlaceholderFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_image_cache_key(frame.id)
    await redis.delete(cache_key)

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock()) as fetch_frame:
        response = await async_client.head(f'/api/frames/{frame.id}/image?t=-1')

    assert response.status_code == 200
    assert response.content == b''
    assert response.headers['x-frameos-image-state'] == 'placeholder'
    fetch_frame.assert_not_awaited()


@pytest.mark.asyncio
async def test_api_frame_get_image_head_omits_placeholder_header_for_cache(async_client, db, redis):
    frame = await new_frame(db, redis, 'HeadCachedFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_image_cache_key(frame.id)
    await redis.set(cache_key, b'cached_image_data')

    response = await async_client.head(f'/api/frames/{frame.id}/image?t=-1')

    assert response.status_code == 200
    assert response.content == b''
    assert 'x-frameos-image-state' not in response.headers


@pytest.mark.asyncio
async def test_api_frame_get_image_returns_cache_when_refresh_already_running(async_client, db, redis):
    frame = await new_frame(db, redis, 'LockedImageFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_image_cache_key(frame.id)
    await redis.set(cache_key, b'cached_while_refreshing')
    lock = frames_api._get_frame_image_lock(frame.id)

    await lock.acquire()
    try:
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')
    finally:
        lock.release()

    assert response.status_code == 200
    assert response.content == b'cached_while_refreshing'


@pytest.mark.asyncio
async def test_api_frame_get_image_returns_cache_when_refresh_fails(async_client, db, redis):
    frame = await new_frame(db, redis, 'FailingImageFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_image_cache_key(frame.id)
    await redis.set(cache_key, b'cached_after_refresh_error')

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        raise HTTPException(status_code=408, detail='timeout')

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')

    assert response.status_code == 200
    assert response.content == b'cached_after_refresh_error'


@pytest.mark.asyncio
async def test_api_frame_get_image_returns_error_png_when_refresh_fails_without_cache(async_client, db, redis):
    frame = await new_frame(db, redis, 'NoCacheFailingImageFrame', 'localhost', 'localhost')
    frame.width = 320
    frame.height = 240
    db.add(frame)
    db.commit()
    cache_key = frames_api._frame_image_cache_key(frame.id)
    await redis.delete(cache_key)

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        raise HTTPException(status_code=502, detail='All connection attempts failed')

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')

    assert response.status_code == 200
    assert response.headers['content-type'].startswith('image/png')
    assert response.headers['x-frameos-image-state'] == 'error'
    assert response.headers['x-frameos-image-error-status'] == '502'
    assert not response.content.startswith(b'{"detail"')
    with Image.open(io.BytesIO(response.content)) as image:
        assert image.size == (320, 240)


@pytest.mark.asyncio
async def test_api_frame_get_image_failure_is_logged_only_once_deployed(async_client, db, redis):
    # A frame that was just added has no device answering yet: the failed
    # fetch still returns the placeholder, but writes nothing to its log.
    frame = await new_frame(db, redis, 'JustAddedFrame', 'frame70.local', 'localhost')
    assert frame.status == 'uninitialized'
    await redis.delete(frames_api._frame_image_cache_key(frame.id))

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        raise HTTPException(status_code=403, detail='Frame host is not allowed: frame70.local: does not resolve')

    def fetch_errors() -> list[str]:
        return [
            entry.line
            for entry in db.query(Log).filter(Log.frame_id == frame.id).all()
            if entry.line.startswith('Error fetching image')
        ]

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=1')
    assert response.headers['x-frameos-image-state'] == 'error'
    assert fetch_errors() == []

    frame.status = 'ready'
    frame.last_successful_deploy = {'frameos_version': '2026.10.0'}
    db.add(frame)
    db.commit()
    await redis.delete(frames_api._frame_image_refresh_lock_key(frame.id))
    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        await async_client.get(f'/api/frames/{frame.id}/image?t=2')
    assert len(fetch_errors()) == 1


@pytest.mark.asyncio
async def test_api_frame_get_image_uses_redis_refresh_lock(async_client, db, redis):
    frame = await new_frame(db, redis, 'RedisLockedImageFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_image_cache_key(frame.id)
    lock_key = frames_api._frame_image_refresh_lock_key(frame.id)
    await redis.set(cache_key, b'cached_during_redis_refresh')
    await redis.set(lock_key, 'other-worker', ex=30)

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock()) as fetch_frame:
        response = await async_client.get(f'/api/frames/{frame.id}/image?t=123')

    assert response.status_code == 200
    assert response.content == b'cached_during_redis_refresh'
    fetch_frame.assert_not_awaited()


@pytest.mark.asyncio
async def test_api_frame_assets_returns_fresh_cache_without_reloading(async_client, db, redis):
    frame = await new_frame(db, redis, 'CachedAssetsFrame', 'localhost', 'localhost')
    assets_path = frame.assets_path or "/srv/assets"
    cache_key = frames_api._frame_assets_cache_key(frame.id, assets_path)
    lock_key = frames_api._frame_assets_cache_lock_key(frame.id, assets_path)
    cached_assets = [
        {"path": "/srv/assets/photo.png", "size": 123, "mtime": 1000, "is_dir": False},
    ]
    await redis.delete(cache_key, lock_key)
    await frames_api._write_frame_assets_cache(redis, cache_key, cached_assets, fetched_at=time.time())

    with patch("app.api.frames._load_frame_assets", new=AsyncMock()) as load_assets:
        response = await async_client.get(f'/api/frames/{frame.id}/assets')

    assert response.status_code == 200
    payload = response.json()
    assert payload["assets"] == cached_assets
    assert payload["cache"]["cached"] is True
    assert payload["cache"]["refreshing"] is False
    load_assets.assert_not_awaited()


@pytest.mark.asyncio
async def test_api_frame_assets_refresh_bypasses_cache(async_client, db, redis):
    frame = await new_frame(db, redis, 'RefreshAssetsFrame', 'localhost', 'localhost')
    assets_path = frame.assets_path or "/srv/assets"
    cache_key = frames_api._frame_assets_cache_key(frame.id, assets_path)
    lock_key = frames_api._frame_assets_cache_lock_key(frame.id, assets_path)
    cached_assets = [
        {"path": "/srv/assets/old.png", "size": 123, "mtime": 1000, "is_dir": False},
    ]
    fresh_assets = [
        {"path": "/srv/assets/fresh.png", "size": 456, "mtime": 2000, "is_dir": False},
    ]
    await redis.delete(cache_key, lock_key)
    await frames_api._write_frame_assets_cache(redis, cache_key, cached_assets, fetched_at=time.time())

    with patch(
        "app.api.frames._load_frame_assets",
        new=AsyncMock(return_value=AssetListing(assets=fresh_assets)),
    ) as load_assets:
        response = await async_client.get(f'/api/frames/{frame.id}/assets?refresh=1')

    assert response.status_code == 200
    payload = response.json()
    assert payload["assets"] == fresh_assets
    assert payload["cache"]["cached"] is False
    load_assets.assert_awaited_once()


@pytest.mark.asyncio
async def test_api_frame_assets_returns_stale_cache_and_refreshes(async_client, db, redis):
    frame = await new_frame(db, redis, 'StaleAssetsFrame', 'localhost', 'localhost')
    assets_path = frame.assets_path or "/srv/assets"
    cache_key = frames_api._frame_assets_cache_key(frame.id, assets_path)
    lock_key = frames_api._frame_assets_cache_lock_key(frame.id, assets_path)
    cached_assets = [
        {"path": "/srv/assets/old.png", "size": 123, "mtime": 1000, "is_dir": False},
    ]
    fresh_assets = [
        {"path": "/srv/assets/new.png", "size": 456, "mtime": 2000, "is_dir": False},
    ]
    await redis.delete(cache_key, lock_key)
    await frames_api._write_frame_assets_cache(
        redis,
        cache_key,
        cached_assets,
        fetched_at=time.time() - frames_api.FRAME_ASSETS_CACHE_REFRESH_AFTER_SECONDS - 1,
    )

    with patch(
        "app.api.frames._load_frame_assets",
        new=AsyncMock(return_value=AssetListing(assets=fresh_assets)),
    ) as load_assets:
        response = await async_client.get(f'/api/frames/{frame.id}/assets')

    assert response.status_code == 200
    payload = response.json()
    assert payload["assets"] == cached_assets
    assert payload["cache"]["cached"] is True
    assert payload["cache"]["refreshing"] is True

    for _ in range(10):
        refreshed = await frames_api._read_frame_assets_cache(redis, cache_key)
        if refreshed and refreshed["assets"] == fresh_assets:
            break
        await asyncio.sleep(0.05)
    else:
        pytest.fail("assets cache was not refreshed in the background")

    load_assets.assert_awaited_once()


@pytest.mark.asyncio
async def test_api_frame_states_returns_fresh_cache_without_reloading(async_client, db, redis):
    frame = await new_frame(db, redis, 'CachedStatesFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_states_cache_key(frame.id)
    lock_key = frames_api._frame_states_cache_lock_key(frame.id)
    cached_state = {"sceneId": "scene-1", "states": {"scene-1": {"temperature": 21}}}
    await redis.delete(cache_key, lock_key)
    await frames_api._write_frame_states_cache(redis, cache_key, cached_state, fetched_at=time.time())

    with patch("app.api.frames._load_frame_states", new=AsyncMock()) as load_states:
        response = await async_client.get(f'/api/frames/{frame.id}/states')

    assert response.status_code == 200
    payload = response.json()
    assert payload["sceneId"] == "scene-1"
    assert payload["states"] == cached_state["states"]
    assert payload["cache"]["cached"] is True
    assert payload["cache"]["refreshing"] is False
    load_states.assert_not_awaited()


@pytest.mark.asyncio
async def test_api_frame_states_returns_empty_shell_and_refreshes(async_client, db, redis):
    frame = await new_frame(db, redis, 'EmptyStatesFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_states_cache_key(frame.id)
    lock_key = frames_api._frame_states_cache_lock_key(frame.id)
    fresh_state = {"sceneId": "fresh-scene", "states": {"fresh-scene": {"count": 2}}}
    await redis.delete(cache_key, lock_key)
    await redis.set(f"frame:{frame.id}:active_scene", "last-scene")

    with patch("app.api.frames._load_frame_states", new=AsyncMock(return_value=fresh_state)) as load_states:
        response = await async_client.get(f'/api/frames/{frame.id}/states')

    assert response.status_code == 200
    payload = response.json()
    assert payload["sceneId"] == "last-scene"
    assert payload["states"] == {}
    assert payload["cache"]["cached"] is False
    assert payload["cache"]["refreshing"] is True

    for _ in range(10):
        refreshed = await frames_api._read_frame_states_cache(redis, cache_key)
        if refreshed and refreshed["states"] == fresh_state["states"]:
            break
        await asyncio.sleep(0.05)
    else:
        pytest.fail("states cache was not refreshed in the background")

    load_states.assert_awaited_once()


@pytest.mark.asyncio
async def test_api_frame_states_response_does_not_wait_for_refresh(async_client, db, redis):
    frame = await new_frame(db, redis, 'SlowStatesFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_states_cache_key(frame.id)
    lock_key = frames_api._frame_states_cache_lock_key(frame.id)
    fresh_state = {"sceneId": "fresh-scene", "states": {"fresh-scene": {"count": 3}}}
    await redis.delete(cache_key, lock_key)
    await redis.set(f"frame:{frame.id}:active_scene", "last-scene")

    started = asyncio.Event()
    release = asyncio.Event()
    loaded = asyncio.Event()

    async def slow_load_states(_redis, _frame):
        started.set()
        await release.wait()
        loaded.set()
        return fresh_state

    async def cache_refreshed():
        while True:
            refreshed = await frames_api._read_frame_states_cache(redis, cache_key)
            if refreshed and refreshed["states"] == fresh_state["states"]:
                return
            await asyncio.sleep(0.02)

    # The load cannot finish before `release`, which is set only once the
    # response is in, so a route that waited for the refresh would never
    # answer. The timeouts turn such a hang into a failure; they are not a
    # latency budget (0.5 s was one, and a loaded CI runner missed it).
    with patch("app.api.frames._load_frame_states", new=AsyncMock(side_effect=slow_load_states)) as load_states:
        response = await asyncio.wait_for(async_client.get(f'/api/frames/{frame.id}/states'), timeout=10)
        assert not loaded.is_set()

        assert response.status_code == 200
        payload = response.json()
        assert payload["sceneId"] == "last-scene"
        assert payload["states"] == {}
        assert payload["cache"]["cached"] is False
        assert payload["cache"]["refreshing"] is True

        await asyncio.wait_for(started.wait(), timeout=10)
        load_states.assert_awaited_once()
        release.set()

        try:
            await asyncio.wait_for(cache_refreshed(), timeout=10)
        except TimeoutError:
            pytest.fail("states cache was not refreshed after the response returned")


@pytest.mark.asyncio
async def test_api_frame_states_returns_stale_cache_and_refreshes(async_client, db, redis):
    frame = await new_frame(db, redis, 'StaleStatesFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_states_cache_key(frame.id)
    lock_key = frames_api._frame_states_cache_lock_key(frame.id)
    cached_state = {"sceneId": "old-scene", "states": {"old-scene": {"count": 1}}}
    fresh_state = {"sceneId": "new-scene", "states": {"new-scene": {"count": 2}}}
    await redis.delete(cache_key, lock_key)
    await frames_api._write_frame_states_cache(
        redis,
        cache_key,
        cached_state,
        fetched_at=time.time() - frames_api.FRAME_STATES_CACHE_REFRESH_AFTER_SECONDS - 1,
    )

    with patch("app.api.frames._load_frame_states", new=AsyncMock(return_value=fresh_state)) as load_states:
        response = await async_client.get(f'/api/frames/{frame.id}/states')

    assert response.status_code == 200
    payload = response.json()
    assert payload["sceneId"] == "old-scene"
    assert payload["states"] == cached_state["states"]
    assert payload["cache"]["cached"] is True
    assert payload["cache"]["refreshing"] is True

    for _ in range(10):
        refreshed = await frames_api._read_frame_states_cache(redis, cache_key)
        if refreshed and refreshed["states"] == fresh_state["states"]:
            break
        await asyncio.sleep(0.05)
    else:
        pytest.fail("states cache was not refreshed in the background")

    load_states.assert_awaited_once()


@pytest.mark.asyncio
async def test_api_frame_states_caches_refresh_failure(async_client, db, redis):
    frame = await new_frame(db, redis, 'FailingStatesFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_states_cache_key(frame.id)
    lock_key = frames_api._frame_states_cache_lock_key(frame.id)
    await redis.delete(cache_key, lock_key)
    await redis.set(f"frame:{frame.id}:active_scene", "last-scene")

    load_states = AsyncMock(side_effect=HTTPException(status_code=408, detail="timeout"))
    with patch("app.api.frames._load_frame_states", new=load_states):
        response = await async_client.get(f'/api/frames/{frame.id}/states')

        assert response.status_code == 200
        payload = response.json()
        assert payload["sceneId"] == "last-scene"
        assert payload["states"] == {}
        assert payload["cache"]["cached"] is False
        assert payload["cache"]["refreshing"] is True

        for _ in range(10):
            refreshed = await frames_api._read_frame_states_cache(redis, cache_key)
            if refreshed and refreshed.get("error"):
                break
            await asyncio.sleep(0.05)
        else:
            pytest.fail("states cache did not record the refresh failure")

        second_response = await async_client.get(f'/api/frames/{frame.id}/states')

    assert second_response.status_code == 200
    second_payload = second_response.json()
    assert second_payload["sceneId"] == "last-scene"
    assert second_payload["states"] == {}
    assert second_payload["cache"]["cached"] is True
    assert second_payload["cache"]["refreshing"] is False
    assert second_payload["cache"]["retry_after"] == frames_api.FRAME_STATES_CACHE_FAILURE_RETRY_AFTER_SECONDS
    assert "timeout" in second_payload["cache"]["error"]
    load_states.assert_awaited_once()


@pytest.mark.asyncio
async def test_forward_frame_request_get_uses_bounded_frame_http(db, redis):
    frame = await new_frame(db, redis, 'BoundedHttpFrame', 'localhost', 'localhost')

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        assert frame_obj.id == frame.id
        assert path == "/states"
        assert method == "GET"
        return 200, b'{"sceneId":"scene-1","states":{"scene-1":{"value":1}}}', {
            "content-type": "application/json"
        }

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch) as fetch_frame:
        response = await frames_api._forward_frame_request(frame, redis, path="/states")

    assert response == {"sceneId": "scene-1", "states": {"scene-1": {"value": 1}}}
    assert fetch_frame.call_count == 1


@pytest.mark.asyncio
async def test_forward_frame_request_json_uses_bounded_frame_http(db, redis):
    frame = await new_frame(db, redis, 'BoundedHttpJsonFrame', '10.8.0.159', 'localhost')
    payload = {"scenes": [{"id": "scene-a", "nodes": []}], "sceneId": "scene-a"}

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        assert frame_obj.id == frame.id
        assert path == "/event/uploadScenes"
        assert method == "POST"
        assert json.loads(body) == payload
        assert headers == {"Content-Type": "application/json"}
        return 200, b"OK", {"content-type": "text/plain"}

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch) as fetch_frame:
        response = await frames_api._forward_frame_request(
            frame,
            redis,
            path="/event/uploadScenes",
            method="POST",
            json_body=payload,
        )

    assert response == "OK"
    assert fetch_frame.call_count == 1


@pytest.mark.asyncio
async def test_api_frame_event_render(async_client, db, redis):
    """
    Patch post to return 200. The route then returns "OK", which we check via response.text.
    """
    frame = await new_frame(db, redis, 'RenderFrame', 'example.com', 'localhost')

    class MockResponse:
        status_code = 200
        def json(self):
            return {}
        @property
        def text(self):
            return 'OK'

    async def mock_httpx_post(url, **kwargs):
        return MockResponse()

    with patch.object(httpx.AsyncClient, 'post', side_effect=mock_httpx_post):
        response = await async_client.post(f'/api/frames/{frame.id}/event/render')
        assert response.status_code == 200
        assert response.text == 'OK'


@pytest.mark.asyncio
async def test_api_frame_reset_event(async_client, db, redis):
    frame = await new_frame(db, redis, 'ResetFrame', 'example.com', 'localhost')
    response = await async_client.post(f'/api/frames/{frame.id}/reset')
    assert response.status_code == 200
    assert response.text == '"Success"'


@pytest.mark.asyncio
async def test_api_frame_not_found_for_reset(async_client):
    response = await async_client.post('/api/frames/999999/reset')
    assert response.status_code == 404
    assert response.json()["detail"] == "Frame not found"


@pytest.mark.asyncio
async def test_api_frame_update_name(async_client, db, redis):
    frame = await new_frame(db, redis, 'InitialName', 'localhost', 'localhost')
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"name": "Updated Name"})
    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.name == "Updated Name"


@pytest.mark.asyncio
async def test_api_frame_update_buildroot_keeps_https_proxy(async_client, db, redis):
    # HTTPS is served by the runtime itself (OpenSSL is in every Buildroot
    # image), so a Buildroot frame keeps the setting it is given. Until
    # 2026-09-12 ensure_buildroot_frame_defaults forced it off on every save
    # because the images shipped no Caddy.
    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.buildroot = {'platform': 'raspberry-pi-64'}
    frame.scenes = []
    ensure_buildroot_frame_defaults(frame)
    db.add(frame)
    db.commit()
    proxy = dict(frame.https_proxy or {})

    resp = await async_client.post(f'/api/frames/{frame.id}', json={"https_proxy": {**proxy, "enable": True}})
    assert resp.status_code == 200
    db.expire_all()
    stored = db.get(Frame, frame.id)
    assert stored.mode == "buildroot"
    assert stored.https_proxy["enable"] is True

    # A later save that touches something else does not turn it off again.
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"name": "Still Buildroot"})
    assert resp.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).https_proxy["enable"] is True

    resp = await async_client.post(f'/api/frames/{frame.id}', json={"https_proxy": {**proxy, "enable": False}})
    assert resp.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).https_proxy["enable"] is False


@pytest.mark.asyncio
async def test_api_frame_update_keeps_server_side_sd_image_record(async_client, db, redis):
    # The SD image record is build output owned by the backend. Clients echo
    # back the buildroot dict they loaded with the form, so a save made after
    # a rebuild must not revert sdImage to the stale copy the client holds.
    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.buildroot = {'platform': 'raspberry-pi-32'}
    frame.scenes = []
    ensure_buildroot_frame_defaults(frame)
    db.add(frame)
    db.commit()

    fresh_sd_image = {
        'status': 'ready',
        'buildId': 'freshbuild',
        'frameosVersion': '2026.8.2',
        'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
    }
    stale_sd_image = {
        'status': 'ready',
        'buildId': 'stalebuild',
        'frameosVersion': '2026.8.0',
        'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
    }
    buildroot = dict(frame.buildroot)
    buildroot['sdImage'] = fresh_sd_image
    frame.buildroot = buildroot
    set_buildroot_sd_image_config_fingerprint(frame)
    fresh_sd_image = frame.buildroot['sdImage']
    db.add(frame)
    db.commit()

    client_buildroot = {
        **{key: value for key, value in frame.buildroot.items() if key != 'sdImage'},
        'sdImage': stale_sd_image,
    }
    resp = await async_client.post(f'/api/frames/{frame.id}', json={'buildroot': client_buildroot})
    assert resp.status_code == 200
    db.expire_all()
    stored = db.get(Frame, frame.id).buildroot['sdImage']
    assert stored['buildId'] == 'freshbuild'
    assert stored == fresh_sd_image


@pytest.mark.asyncio
async def test_api_frame_update_keeps_the_boards_last_boot_and_drops_layout(async_client, db, redis):
    # embedded.lastBoot is what the board's last bootup line said; a form
    # loaded before the board woke echoes back the older boot. embedded.layout
    # is derived on every read and should never be stored.
    frame = await new_frame(db, redis, 'EspFrame', '10.8.0.9', 'backend.local')
    frame.mode = 'embedded'
    frame.embedded = {
        'platform': 'esp32-s3',
        'flashSize': '32MB',
        'lastBoot': {'at': '2026-10-12T22:22:31+00:00', 'ip': '10.8.0.9', 'frameosVersion': '2026.10.11'},
        'storage': {'stateTotalBytes': 957314, 'stateUsedBytes': 418000, 'scenesBytes': 318000, 'sceneCount': 19},
    }
    db.add(frame)
    db.commit()

    resp = await async_client.post(f'/api/frames/{frame.id}', json={'embedded': {
        'platform': 'esp32-s3',
        'flashSize': '16MB',
        'lastBoot': {'at': '2026-10-12T22:17:48+00:00', 'ip': '10.8.0.3', 'frameosVersion': '2026.10.10'},
        'layout': {'ram': {'panel': 'EPD_13in3e'}},
        'storage': {'stateTotalBytes': 957314, 'stateUsedBytes': 1, 'scenesBytes': 1, 'sceneCount': 1},
    }})
    assert resp.status_code == 200
    db.expire_all()
    stored = db.get(Frame, frame.id).embedded
    assert stored['flashSize'] == '16MB'
    assert stored['lastBoot'] == {'at': '2026-10-12T22:22:31+00:00', 'ip': '10.8.0.9', 'frameosVersion': '2026.10.11'}
    assert stored['storage']['stateUsedBytes'] == 418000
    assert 'layout' not in stored


@pytest.mark.asyncio
async def test_api_frame_update_clears_sd_image_when_config_changes(async_client, db, redis):
    # Config changes that alter the SD image fingerprint must still clear the
    # record (the preserved server-side copy no longer matches the config).
    frame = await new_frame(db, redis, 'BuildrootFrame2', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.buildroot = {'platform': 'raspberry-pi-32'}
    frame.scenes = []
    ensure_buildroot_frame_defaults(frame)
    db.add(frame)
    db.commit()

    buildroot = dict(frame.buildroot)
    buildroot['sdImage'] = {
        'status': 'ready',
        'buildId': 'freshbuild',
        'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
    }
    frame.buildroot = buildroot
    set_buildroot_sd_image_config_fingerprint(frame)
    db.add(frame)
    db.commit()

    resp = await async_client.post(f'/api/frames/{frame.id}', json={'name': 'RenamedBuildrootFrame'})
    assert resp.status_code == 200
    db.expire_all()
    updated = db.get(Frame, frame.id)
    assert updated.name == 'RenamedBuildrootFrame'
    assert 'sdImage' not in (updated.buildroot or {})


@pytest.mark.asyncio
async def test_api_frame_update_max_http_response_bytes(async_client, db, redis):
    frame = await new_frame(db, redis, 'HttpLimitFrame', 'localhost', 'localhost')
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"max_http_response_bytes": 32 * 1024 * 1024})
    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.max_http_response_bytes == 32 * 1024 * 1024


@pytest.mark.asyncio
async def test_api_frame_update_render_scale(async_client, db, redis):
    frame = await new_frame(db, redis, 'RenderScaleFrame', 'localhost', 'localhost')
    assert frame.render_scale == 0
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"render_scale": 2.25})
    assert resp.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).render_scale == 2.25

    # The contract's range: 0 (automatic) up to 4.
    for bad in (-1, 4.5, "auto"):
        resp = await async_client.post(f'/api/frames/{frame.id}', json={"render_scale": bad})
        assert resp.status_code == 422, bad
    db.expire_all()
    assert db.get(Frame, frame.id).render_scale == 2.25

    # An explicit null is automatic: the column is never empty.
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"render_scale": None})
    assert resp.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).render_scale == 0


@pytest.mark.asyncio
async def test_api_frame_update_assets_path_stays_inside_the_asset_roots(async_client, db, redis):
    # Scenes and the frame's asset routes write into the assets folder: pointed
    # at the runtime's own, an upload could rewrite state/local_access.json.
    frame = await new_frame(db, redis, 'AssetsFrame', 'localhost', 'localhost')
    for path in ("/srv/frameos/state", "state", "/srv/assets/../frameos", "/home/pi"):
        resp = await async_client.post(f'/api/frames/{frame.id}', json={"assets_path": path})
        assert resp.status_code == 400, path
        assert resp.json()["detail"] == ASSETS_PATH_RULE
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"assets_path": "/mnt/photos/"})
    assert resp.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).assets_path == "/mnt/photos/"


@pytest.mark.asyncio
async def test_api_frame_update_keeps_an_assets_path_stored_before_the_rule(async_client, db, redis):
    frame = await new_frame(db, redis, 'LegacyAssetsFrame', 'localhost', 'localhost')
    frame.assets_path = "/home/pi/assets"
    db.commit()
    # The form sends every field: an unchanged folder is not a new one.
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"assets_path": "/home/pi/assets/", "name": "Kept"})
    assert resp.status_code == 200
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"assets_path": "/home/pi/elsewhere"})
    assert resp.status_code == 400


@pytest.mark.asyncio
async def test_api_frame_update_assets_path_is_an_esp32s_sd_mount(async_client, db, redis):
    frame = await new_frame(db, redis, 'SdFrame', 'localhost', 'localhost')
    frame.mode = "embedded"
    db.commit()
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"assets_path": "/sdcard"})
    assert resp.status_code == 200


def test_assets_path_rule():
    for path in ("/srv/assets", "/srv/assets/", "/srv/assets/x", "/mnt", "/mnt/usb", "/media/pi/USB"):
        assert assets_path_allowed(path), path
    for path in ("", "/", "/srv", "/srv/frameos/state", "/srv/assets/../x", "/srv/assets/./x",
                 "/srv//assets", "/srv/assetsx", "/mntx", "state", "./tmp"):
        assert not assets_path_allowed(path), path


@pytest.mark.asyncio
async def test_api_frame_update_input_settings(async_client, db, redis):
    frame = await new_frame(db, redis, 'InputFrame', 'localhost', 'localhost')
    resp = await async_client.post(
        f'/api/frames/{frame.id}',
        json={"input_settings": {"keyboardLayout": "de", "grabKeyboard": False}},
    )
    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.input_settings == {"keyboardLayout": "de", "grabKeyboard": False}
    assert updated_frame.to_dict()["input_settings"] == {"keyboardLayout": "de", "grabKeyboard": False}

    resp = await async_client.get(f'/api/frames/{frame.id}')
    assert resp.status_code == 200
    assert resp.json()["frame"]["input_settings"] == {"keyboardLayout": "de", "grabKeyboard": False}

    # A partial object is stored whole: the missing half is the default.
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"input_settings": {"keyboardLayout": "fr"}})
    assert resp.status_code == 200
    db.expire_all()
    assert db.get(Frame, frame.id).input_settings == {"keyboardLayout": "fr", "grabKeyboard": True}


@pytest.mark.asyncio
async def test_api_frame_update_input_settings_rejects_unknown_layout(async_client, db, redis):
    frame = await new_frame(db, redis, 'InputFrame', 'localhost', 'localhost')
    frame.input_settings = {"keyboardLayout": "gb", "grabKeyboard": True}
    db.commit()

    resp = await async_client.post(f'/api/frames/{frame.id}', json={"input_settings": {"keyboardLayout": "dvorak"}})
    assert resp.status_code == 422
    assert "Unknown keyboard layout 'dvorak'" in json.dumps(resp.json())

    resp = await async_client.post(f'/api/frames/{frame.id}', json={"input_settings": {"grabKeyboard": "yes"}})
    assert resp.status_code == 422
    assert "grabKeyboard must be true or false" in json.dumps(resp.json())

    db.expire_all()
    assert db.get(Frame, frame.id).input_settings == {"keyboardLayout": "gb", "grabKeyboard": True}


@pytest.mark.asyncio
async def test_api_frame_update_gpio_button_role_survives_to_frame_json(async_client, db, redis):
    frame = await new_frame(db, redis, 'ButtonFrame', 'localhost', 'localhost')
    resp = await async_client.post(
        f'/api/frames/{frame.id}',
        json={"gpio_buttons": [{"pin": 5, "label": "A", "role": "next"}, {"pin": 6, "label": "B"}]},
    )
    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.gpio_buttons == [{"pin": 5, "label": "A", "role": "next"}, {"pin": 6, "label": "B"}]
    assert get_frame_json(db, updated_frame)["gpioButtons"] == [
        {"pin": 5, "label": "A", "role": "next"},
        {"pin": 6, "label": "B"},
    ]
    assert frame_sync._sync_gpio_buttons(updated_frame.gpio_buttons) == [
        {"pin": 5, "label": "A", "role": "next"},
        {"pin": 6, "label": "B"},
    ]


@pytest.mark.asyncio
async def test_api_frame_update_archived(async_client, db, redis):
    frame = await new_frame(db, redis, 'ArchiveMe', 'localhost', 'localhost')
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"archived": True})
    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.archived is True

    frames_response = await async_client.get('/api/frames')
    assert frames_response.status_code == 200
    assert frames_response.json()['frames'][0]['archived'] is True


@pytest.mark.asyncio
async def test_api_frame_update_timezone_for_rpios(async_client, db, redis):
    frame = await new_frame(db, redis, 'TimezoneFrame', 'localhost', 'localhost')
    frame.mode = 'rpios'
    db.add(frame)
    db.commit()

    resp = await async_client.post(f'/api/frames/{frame.id}', json={"timezone": "Europe/Brussels"})

    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.timezone == "Europe/Brussels"


@pytest.mark.asyncio
async def test_api_frame_update_preserves_custom_timezone_string(async_client, db, redis):
    frame = await new_frame(db, redis, 'CustomTimezoneFrame', 'localhost', 'localhost')
    frame.mode = 'rpios'
    frame.timezone = 'Custom/Zone'
    db.add(frame)
    db.commit()

    resp = await async_client.post(f'/api/frames/{frame.id}', json={"timezone": "Custom/Zone"})

    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.timezone == "Custom/Zone"


@pytest.mark.asyncio
async def test_api_frame_update_compacts_timezone_updater(async_client, db, redis):
    frame = await new_frame(db, redis, 'TimezoneUpdaterFrame', 'localhost', 'localhost')
    frame.timezone_updater = {
        "enabled": True,
        "hour": 3,
        "url": "https://tz.frameos.net/tzdata.json.gz",
    }
    db.add(frame)
    db.commit()

    resp = await async_client.post(
        f'/api/frames/{frame.id}',
        json={
            "timezone_updater": {
                "enabled": True,
                "hour": 3,
                "url": "https://tz.frameos.net/tzdata.json.gz",
            }
        },
    )

    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.timezone_updater is None


@pytest.mark.asyncio
async def test_api_frame_update_keeps_custom_timezone_updater(async_client, db, redis):
    frame = await new_frame(db, redis, 'CustomTimezoneUpdaterFrame', 'localhost', 'localhost')

    resp = await async_client.post(
        f'/api/frames/{frame.id}',
        json={
            "timezone_updater": {
                "enabled": True,
                "hour": 5,
                "url": "https://example.com/tzdata.json.gz",
            }
        },
    )

    assert resp.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.timezone_updater == {
        "hour": 5,
        "url": "https://example.com/tzdata.json.gz",
    }


@pytest.mark.asyncio
async def test_api_frame_update_requires_admin_credentials_when_enabled(async_client, db, redis):
    frame = await new_frame(db, redis, 'AdminFrame', 'localhost', 'localhost')

    resp = await async_client.post(
        f'/api/frames/{frame.id}',
        json={
            'frame_admin_auth': {
                'enabled': True,
                'user': 'admin',
                'pass': '',
            }
        },
    )

    assert resp.status_code == 422
    assert 'Username and password are required when frame admin is enabled' in json.dumps(resp.json()['detail'])


@pytest.mark.asyncio
async def test_api_frame_update_scenes_json_format(async_client, db, redis):
    frame = await new_frame(db, redis, 'SceneTest', 'localhost', 'localhost')
    resp = await async_client.post(
        f'/api/frames/{frame.id}',
        json={"scenes": [{"sceneName":"Scene1"},{"sceneName":"Scene2"}]}
    )
    assert resp.status_code == 200
    db.expire_all()
    updated = db.get(Frame, frame.id)
    # Scenes are stamped with an execution mode on the way in.
    assert updated.scenes == [
        {"sceneName": "Scene1", "settings": {"execution": "interpreted"}},
        {"sceneName": "Scene2", "settings": {"execution": "interpreted"}},
    ]


@pytest.mark.asyncio
async def test_api_frame_update_stamps_execution_from_scene_content(async_client, db, redis):
    frame = await new_frame(db, redis, 'SceneStamp', 'localhost', 'localhost')
    nim_scene = {
        "id": "nim",
        "apps": {"custom": {"sources": {"app.nim": "proc run*() = discard"}}},
        "nodes": [{"id": "n1", "type": "app", "data": {"keyword": "custom"}}],
    }
    compiled_scene = {
        "id": "old",
        "settings": {"execution": "compiled"},
        "nodes": [{"id": "c", "type": "code", "data": {"code": "1 + 1"}}],
    }
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"scenes": [nim_scene, compiled_scene]})
    assert resp.status_code == 200
    db.expire_all()
    updated = db.get(Frame, frame.id)
    # Absent means interpreted, even for a scene that carries Nim: nothing
    # infers the legacy mode (the editor flags it instead).
    assert updated.scenes[0]["settings"] == {"execution": "interpreted"}
    # A scene from before 2026.12.0 stamped compiled is retired on the way in:
    # interpreted, its Nim kept and flagged for the converter.
    assert updated.scenes[1]["settings"] == {"execution": "interpreted"}
    code = updated.scenes[1]["nodes"][0]["data"]
    assert code["code"] == "1 + 1"
    assert "2026.12.0" in code["needsConversion"]["reason"]
    assert updated.to_dict()["nim_scene_count"] == 2


@pytest.mark.asyncio
async def test_api_frame_update_scenes_invalid(async_client, db, redis):
    frame = await new_frame(db, redis, 'SceneTest2', 'localhost', 'localhost')
    resp = await async_client.post(f'/api/frames/{frame.id}', json={"scenes": "not valid JSON"})
    assert resp.status_code == 422
    assert "Input should be a valid list" in json.dumps(resp.json()['detail'])


def _sync_admin_login_response():
    return 200, b'{"status":"ok"}', {'set-cookie': 'frame_admin_session=test-session; Path=/'}


@pytest.mark.asyncio
async def test_api_frame_update_refuses_an_app_config_that_is_not_strict_json(async_client, db, redis):
    # config.json is what an app asks for (permissions, settings), read one
    # way by every surface and by the frame (utils/app_config.py). One that
    # only a lenient parser reads would show as asking for nothing: not saved.
    frame = await new_frame(db, redis, 'ConfigFrame', 'localhost', 'localhost')

    def scene(config: str) -> dict:
        return {
            'id': 's', 'name': 'Scene', 'nodes': [{'id': 'a', 'type': 'app', 'data': {'keyword': 'ui'}}], 'edges': [],
            'apps': {'ui': {'sources': {'app.ts': 'export function get() { return 1 }', 'config.json': config}}},
        }

    for lenient in ('{\n  // hidden\n  "permissions": ["frame"]\n}', '{"permissions": ["frame"],}', '\ufeff{}', '[]'):
        resp = await async_client.post(f'/api/frames/{frame.id}', json={'scenes': [scene(lenient)]})
        assert resp.status_code == 400, lenient
        assert 'App "ui" in scene "Scene": config.json is not valid JSON' in resp.json()['detail']
    db.refresh(frame)
    assert not frame.scenes
    resp = await async_client.post(f'/api/frames/{frame.id}', json={'scenes': [scene('{"permissions": ["frame"]}')]})
    assert resp.status_code == 200, resp.text
    db.refresh(frame)
    assert frame.scenes[0]['apps']['ui']['sources']['config.json'] == '{"permissions": ["frame"]}'



@pytest.mark.asyncio
async def test_api_frame_sync_status_reports_frame_and_scene_changes(async_client, db, redis):
    frame = await new_frame(db, redis, 'Backend Name', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    frame.scenes = [{'id': 'scene-1', 'name': 'Backend scene', 'nodes': [], 'edges': []}]
    frame.last_successful_deploy = frame.to_dict()
    frame.last_successful_deploy_at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    db.add(frame)
    db.commit()

    remote_frame = {
        **frame.to_dict(),
        'id': 1,
        'name': 'Frame Name',
        'scenes': [{'id': 'scene-2', 'name': 'Frame scene', 'nodes': [], 'edges': []}],
        'frame_sync': {
            'frame_config_modified_at': '2026-06-28T10:00:00Z',
            'scenes_modified_at': '2026-06-28T10:01:00Z',
        },
    }

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        assert headers and 'Cookie' in headers
        assert path == '/api/frames/1'
        return 200, json.dumps({'frame': remote_frame}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.get(f'/api/frames/{frame.id}/sync')

    assert response.status_code == 200
    sync = response.json()['sync']
    assert sync['has_changes'] is True
    assert sync['last_in_sync_at'] is not None
    assert sync['sections'][0]['id'] == 'frame_json'
    assert any(change['path'] == 'name' for change in sync['sections'][0]['changes'])
    assert sync['sections'][0]['frame_updated_at'] == '2026-06-28T10:00:00Z'
    assert sync['sections'][1]['id'] == 'scenes_json'
    assert {change['kind'] for change in sync['sections'][1]['changes']} == {'added', 'removed'}
    assert sync['sections'][1]['frame_updated_at'] == '2026-06-28T10:01:00Z'


@pytest.mark.asyncio
async def test_api_frame_sync_status_ignores_backend_only_changes_since_last_deploy(async_client, db, redis):
    frame = await new_frame(db, redis, 'Baseline Name', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    frame.scenes = [{'id': 'scene-1', 'name': 'Baseline scene', 'nodes': [], 'edges': []}]
    baseline = frame.to_dict()
    frame.last_successful_deploy = baseline
    frame.last_successful_deploy_at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    frame.name = 'Backend Name'
    frame.scenes = [
        {'id': 'scene-1', 'name': 'Baseline scene', 'nodes': [], 'edges': []},
        {'id': 'scene-2', 'name': 'Custom events', 'nodes': [], 'edges': []},
    ]
    db.add(frame)
    db.commit()

    remote_frame = {
        **baseline,
        'id': 1,
        'frame_sync': {
            'frame_config_modified_at': '2026-06-28T10:00:00Z',
            'scenes_modified_at': '2026-06-28T10:01:00Z',
        },
    }

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        assert headers and 'Cookie' in headers
        assert path == '/api/frames/1'
        return 200, json.dumps({'frame': remote_frame}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.get(f'/api/frames/{frame.id}/sync')

    assert response.status_code == 200
    sync = response.json()['sync']
    assert sync['has_changes'] is False
    assert sync['sections'][0]['changes'] == []
    assert sync['sections'][1]['changes'] == []


def test_frame_sync_scene_diff_ignores_editor_layout_noise():
    backend_scene = {
        'id': 'scene-1',
        'name': 'Calendar',
        'settings': {'execution': 'interpreted', 'refreshInterval': 300},
        'nodes': [
            {
                'id': 'node-1',
                'type': 'app',
                'position': {'x': 189.39661853806825, 'y': -941.1436002264414},
                'positionAbsolute': {'x': 189.39661853806825, 'y': -941.1436002264414},
                'width': 237,
                'height': 134,
                'selected': False,
                'dragging': False,
                'data': {'keyword': 'render/text', 'config': {'text': 'Calendar'}},
            }
        ],
        'edges': [],
    }
    frame_scene = {
        **backend_scene,
        'nodes': [
            {
                'id': 'node-1',
                'type': 'app',
                'position': {'x': 0, 'y': 12},
                'data': {'keyword': 'render/text', 'config': {'text': 'Calendar'}},
            }
        ],
    }

    section = frame_sync._build_scene_sync_section({'scenes': [backend_scene]}, {'scenes': [frame_scene]})

    assert section['changes'] == []


def test_frame_sync_scene_diff_reports_semantic_scene_changes():
    backend_scene = {
        'id': 'scene-1',
        'name': 'Calendar',
        'settings': {'execution': 'interpreted', 'refreshInterval': 300},
        'nodes': [
            {
                'id': 'node-1',
                'type': 'app',
                'position': {'x': 189.39661853806825, 'y': -941.1436002264414},
                'width': 237,
                'height': 134,
                'data': {'keyword': 'render/text', 'config': {'text': 'Calendar'}},
            }
        ],
        'edges': [],
    }
    frame_scene = {
        **backend_scene,
        'nodes': [
            {
                'id': 'node-1',
                'type': 'app',
                'position': {'x': 0, 'y': 12},
                'data': {'keyword': 'render/text', 'config': {'text': 'Frame Calendar'}},
            }
        ],
    }

    section = frame_sync._build_scene_sync_section({'scenes': [backend_scene]}, {'scenes': [frame_scene]})

    assert len(section['changes']) == 1
    assert section['changes'][0]['backend_json'] == backend_scene
    assert section['changes'][0]['frame_json'] == frame_scene
    details = section['changes'][0]['details']
    assert details == [
        {
            'path': 'Node render/text config.text',
            'backend': 'Calendar',
            'frame': 'Frame Calendar',
        }
    ]
    assert 'scene-1' not in details[0]['path']
    assert 'nodes[0]' not in details[0]['path']


def test_frame_sync_scene_diff_reports_custom_event_changes():
    backend_scene = {
        'id': 'scene-1',
        'name': 'Calendar',
        'settings': {'execution': 'interpreted', 'refreshInterval': 300},
        'customEvents': [
            {
                'name': 'refresh',
                'label': 'Refresh',
                'fields': [{'name': 'message', 'type': 'string'}],
            }
        ],
        'nodes': [],
        'edges': [],
    }
    frame_scene = {
        **backend_scene,
        'customEvents': [
            {
                'name': 'refresh',
                'label': 'Refresh now',
                'fields': [{'name': 'message', 'type': 'string'}],
            }
        ],
    }

    section = frame_sync._build_scene_sync_section({'scenes': [backend_scene]}, {'scenes': [frame_scene]})

    assert len(section['changes']) == 1
    assert section['changes'][0]['backend_json'] == backend_scene
    assert section['changes'][0]['frame_json'] == frame_scene
    assert section['changes'][0]['details'] == [
        {
            'path': 'Custom events[0].label',
            'backend': 'Refresh',
            'frame': 'Refresh now',
        }
    ]


def test_frame_sync_scene_diff_keeps_custom_event_origins():
    # `origins` is what lets a schedule or the cloud fire a custom event: a
    # frame that lost it must show as a change, an empty list must not.
    backend_scene = {
        'id': 'scene-1',
        'name': 'Calendar',
        'settings': {'execution': 'interpreted', 'refreshInterval': 300},
        'customEvents': [{'name': 'nextPage', 'origins': ['cloud', 'schedule']}],
        'nodes': [],
        'edges': [],
    }
    frame_scene = {**backend_scene, 'customEvents': [{'name': 'nextPage', 'origins': []}]}

    section = frame_sync._build_scene_sync_section({'scenes': [backend_scene]}, {'scenes': [frame_scene]})

    assert len(section['changes']) == 1
    assert section['changes'][0]['backend_json'] == backend_scene
    assert [detail['path'] for detail in section['changes'][0]['details']] == ['Custom events[0].origins']

    undeclared = {**backend_scene, 'customEvents': [{'name': 'nextPage'}]}
    section = frame_sync._build_scene_sync_section({'scenes': [undeclared]}, {'scenes': [frame_scene]})
    assert section['changes'] == []


@pytest.mark.asyncio
async def test_api_frame_sync_status_filters_runtime_and_deploy_noise(async_client, db, redis):
    frame = await new_frame(db, redis, 'Noise Backend', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    frame.https_proxy = {
        'enable': True,
        'port': 8443,
        'expose_only_port': True,
        'certs': {
            'server': 'server-cert',
            'server_key': 'server-key',
            'client_ca': 'client-ca',
        },
        'server_cert_not_valid_after': '2028-06-15T00:17:50+00:00',
        'client_ca_cert_not_valid_after': '2036-03-10T00:17:50+00:00',
    }
    frame.ssh_user = 'marius'
    frame.ssh_keys = ['default', 'secondary']
    frame.timezone_updater = {'enabled': True}
    frame.log_to_file = None
    frame.device_config = {
        'queryParam': 'images',
        'uploadMethod': 'POST',
    }
    frame.reboot = {'enabled': False, 'crontab': '0 0 * * *'}
    frame.control_code = {'enabled': 'false', 'size': '5', 'offsetX': '0', 'offsetY': '0'}
    frame.schedule = {'disabled': False, 'events': []}
    frame.gpio_buttons = [{'pin': '5', 'label': 'Pin 5'}]
    frame.network = {
        'agent': True,
        'agentConnection': True,
        'agentEnabled': True,
        'agentSharedSecret': 'legacy-secret',
        'reverseProxyEnabled': True,
        'reverseProxyTlsCert': 'cert',
        'reverseProxyTlsKey': 'key',
    }
    frame.agent = {
        'agentEnabled': False,
        'agentVersion': '2026.6.24',
        'remoteCapabilities': {'restart': True},
        'deployWithAgent': False,
    }
    frame.buildroot = {'readonly': True}
    frame.rpios = {}
    frame.scenes = []
    db.add(frame)
    db.commit()

    remote_frame = {
        **frame.to_dict(),
        'id': 1,
        'ssh_user': '',
        'ssh_keys': [],
        'timezone_updater': None,
        'log_to_file': '',
        'https_proxy': {
            'enable': True,
            'port': 8443,
            'expose_only_port': True,
            'certs': {
                'server': 'server-cert',
                'server_key': 'server-key',
                'client_ca': '',
            },
            'server_cert_not_valid_after': None,
            'client_ca_cert_not_valid_after': None,
        },
        'device_config': {
            'partial': False,
            'partialMaxAreaPercent': 0,
            'partialMaxRefreshesBeforeFull': 0,
            'vcom': 0,
        },
        'reboot': None,
        'control_code': {
            'enabled': False,
            'size': 5,
            'padding': 1,
            'offsetX': 0,
            'offsetY': 0,
            'qrCodeColor': '#000000',
            'backgroundColor': '#FFFFFF',
        },
        'schedule': {'events': []},
        'gpio_buttons': [{'pin': 5}],
        'network': {},
        'agent': {
            'agentEnabled': False,
            'agentRunCommands': False,
            'agentSharedSecret': '',
        },
        'palette': {},
        'buildroot': None,
        'rpios': None,
        'frame_sync': {
            'frame_config_modified_at': '2026-06-28T10:00:00Z',
            'scenes_modified_at': '2026-06-28T10:01:00Z',
        },
    }

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        assert headers and 'Cookie' in headers
        assert path == '/api/frames/1'
        return 200, json.dumps({'frame': remote_frame}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.get(f'/api/frames/{frame.id}/sync')

    assert response.status_code == 200
    sync = response.json()['sync']
    assert sync['has_changes'] is False
    assert sync['sections'][0]['changes'] == []
    assert sync['sections'][1]['changes'] == []


@pytest.mark.asyncio
async def test_api_frame_sync_status_repairs_synced_baseline_missing_frameos_version(async_client, db, redis):
    frame = await new_frame(db, redis, 'Synced No Version', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    frame.scenes = [{'id': 'scene-1', 'name': 'Scene 1', 'nodes': [], 'edges': []}]
    baseline = frame.to_dict()
    baseline.pop('last_successful_deploy', None)
    baseline.pop('last_successful_deploy_at', None)
    baseline.pop('frameos_version', None)
    frame.last_successful_deploy = baseline
    frame.last_successful_deploy_at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    db.add(frame)
    db.commit()

    remote_frame = {
        **frame.to_dict(),
        'id': 1,
        'frame_sync': {
            'frame_config_modified_at': '2026-06-28T10:00:00Z',
            'scenes_modified_at': '2026-06-28T10:01:00Z',
        },
    }

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        assert headers and 'Cookie' in headers
        assert path == '/api/frames/1'
        return 200, json.dumps({'frame': remote_frame}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.get(f'/api/frames/{frame.id}/sync')

    assert response.status_code == 200
    payload = response.json()
    assert payload['sync']['has_changes'] is False
    assert payload['frame']['last_successful_deploy']['frameos_version'] == frames_api.current_frameos_version()
    assert payload['frame']['last_successful_deploy_at'] == '2026-01-01T00:00:00+00:00'
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.last_successful_deploy['frameos_version'] == frames_api.current_frameos_version()
    assert updated_frame.last_successful_deploy_at == datetime(2026, 1, 1)


@pytest.mark.asyncio
async def test_api_frame_sync_apply_imports_frame_copy_and_marks_baseline(async_client, db, redis):
    frame = await new_frame(db, redis, 'Backend Name', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    frame.scenes = [{'id': 'scene-1', 'name': 'Backend scene', 'nodes': [], 'edges': []}]
    frame.last_successful_deploy = frame.to_dict()
    frame.last_successful_deploy_at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    db.add(frame)
    db.commit()

    remote_scenes = [{'id': 'scene-2', 'name': 'Frame scene', 'nodes': [], 'edges': []}]
    posted_payloads = []

    def remote_frame_payload():
        return {
            **frame.to_dict(),
            'id': 1,
            'name': 'Frame Name',
            'scenes': remote_scenes,
            'frame_sync': {
                'frame_config_modified_at': '2026-06-28T10:00:00Z',
                'scenes_modified_at': '2026-06-28T10:01:00Z',
            },
        }

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        assert headers and 'Cookie' in headers
        assert path == '/api/frames/1'
        if method == 'POST':
            posted_payloads.append(json.loads(body))
            return 200, b'{"message":"ok"}', {'content-type': 'application/json'}
        return 200, json.dumps({'frame': remote_frame_payload()}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post(
            f'/api/frames/{frame.id}/sync',
            json={'frame_json': 'frame', 'scenes_json': 'frame'},
        )

    assert response.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.name == 'Frame Name'
    assert updated_frame.scenes == _stamped(remote_scenes)
    assert updated_frame.last_successful_deploy_at is not None
    assert updated_frame.last_successful_deploy['name'] == 'Frame Name'
    assert updated_frame.last_successful_deploy['scenes'] == _stamped(remote_scenes)
    assert updated_frame.last_successful_deploy['frameos_version'] == frames_api.current_frameos_version()
    assert response.json()['sync']['has_changes'] is False
    assert posted_payloads[-1]['last_successful_deploy']['name'] == 'Frame Name'
    assert posted_payloads[-1]['last_successful_deploy']['frameos_version'] == frames_api.current_frameos_version()
    assert posted_payloads[-1]['frame_sync_mark_deployed'] is True
    assert posted_payloads[-1]['skip_runtime_reload'] is True


@pytest.mark.asyncio
async def test_api_frame_sync_apply_resolves_individual_items_and_keeps_both_scene_versions(async_client, db, redis):
    frame = await new_frame(db, redis, 'Backend Name', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    frame.rotate = 0
    frame.scenes = [
        {
            'id': 'scene-1',
            'name': 'Backend scene',
            'nodes': [{'id': 'node-1', 'type': 'event'}],
            'edges': [],
        }
    ]
    frame.last_successful_deploy = frame.to_dict()
    frame.last_successful_deploy_at = datetime(2026, 1, 1, tzinfo=timezone.utc)
    db.add(frame)
    db.commit()

    remote_frame = {
        **frame.to_dict(),
        'id': 1,
        'name': 'Frame Name',
        'rotate': 90,
        'scenes': [
            {
                'id': 'scene-1',
                'name': 'Frame scene',
                'nodes': [{'id': 'node-2', 'type': 'event'}],
                'edges': [],
            }
        ],
        'frame_sync': {
            'frame_config_modified_at': '2026-06-28T10:00:00Z',
            'scenes_modified_at': '2026-06-28T10:01:00Z',
        },
    }
    posted_payloads = []

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        assert headers and 'Cookie' in headers
        assert path == '/api/frames/1'
        if method == 'POST':
            payload = json.loads(body)
            posted_payloads.append(payload)
            for key, value in payload.items():
                if key != 'skip_runtime_reload':
                    remote_frame[key] = value
            return 200, b'{"message":"ok"}', {'content-type': 'application/json'}
        return 200, json.dumps({'frame': remote_frame}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post(
            f'/api/frames/{frame.id}/sync',
            json={
                'frame_json_choices': {'name': 'frame', 'rotate': 'backend'},
                'scenes_json_choices': {'scene-1': 'both'},
            },
        )

    assert response.status_code == 200
    db.expire_all()
    updated_frame = db.get(Frame, frame.id)
    assert updated_frame.name == 'Frame Name'
    assert updated_frame.rotate == 0
    assert len(updated_frame.scenes) == 2
    assert updated_frame.scenes[0]['id'] == 'scene-1'
    assert updated_frame.scenes[0]['name'] == 'Backend scene'
    assert updated_frame.scenes[1]['id'] != 'scene-1'
    assert updated_frame.scenes[1]['name'] == 'Frame scene (frame copy)'

    sync_write = next(payload for payload in posted_payloads if 'scenes' in payload)
    assert sync_write['rotate'] == 0
    assert sync_write['scenes'] == updated_frame.scenes
    assert remote_frame['name'] == 'Frame Name'
    assert remote_frame['rotate'] == 0
    assert remote_frame['scenes'] == updated_frame.scenes
    assert response.json()['sync']['has_changes'] is False
    assert updated_frame.last_successful_deploy_at is not None
    assert posted_payloads[-1]['frame_sync_mark_deployed'] is True


@pytest.mark.asyncio
async def test_api_frame_new(async_client):
    # Valid creation
    payload = {
        "name": "NewFrame",
        "frame_host": "myhost",
        "server_host": "myserver"
    }
    response = await async_client.post('/api/frames/new', json=payload)
    assert response.status_code == 200
    data = response.json()
    assert 'frame' in data
    assert data['frame']['name'] == "NewFrame"
    assert data['frame']['https_proxy']['enable'] is True
    assert data['frame']['https_proxy']['expose_only_port'] is True
    assert 'BEGIN CERTIFICATE' in data['frame']['https_proxy']['certs']['server']
    assert 'BEGIN EC PRIVATE KEY' in data['frame']['https_proxy']['certs']['server_key']
    assert 'BEGIN CERTIFICATE' in data['frame']['https_proxy']['certs']['client_ca']
    assert data['frame']['https_proxy']['server_cert_not_valid_after'] is not None
    assert data['frame']['https_proxy']['client_ca_cert_not_valid_after'] is not None


@pytest.mark.asyncio
async def test_api_frame_new_preserves_device_config(async_client):
    payload = {
        "name": "PartialFrame",
        "frame_host": "myhost",
        "server_host": "myserver",
        "device": "waveshare.EPD_13in3b",
        "device_config": {"partial": True},
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['device'] == 'waveshare.EPD_13in3b'
    assert frame['device_config']['partial'] is True


@pytest.mark.asyncio
async def test_api_frame_new_buildroot_defaults(async_client):
    payload = {
        "mode": "buildroot",
        "name": "BuildrootFrame",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "raspberry-pi-64",
        "timezone": "Europe/Brussels",
        "network": {"wifiSSID": "Test WiFi", "wifiPassword": "secret1234"},
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['mode'] == 'buildroot'
    assert frame['frame_host'] == f"frame{frame['id']}.local"
    assert frame['ssh_user'] == 'root'
    assert frame['assets_path'] == '/srv/assets'
    # HTTPS is on by default like on every other frame: the runtime serves
    # it itself, OpenSSL is in every Buildroot image.
    assert frame['https_proxy']['enable'] is True
    assert frame['https_proxy']['certs']['server']
    assert frame['buildroot']['platform'] == 'raspberry-pi-64'
    assert frame['timezone'] == 'Europe/Brussels'
    assert frame['network']['wifiSSID'] == 'Test WiFi'
    assert frame['network']['wifiPassword'] == 'secret1234'
    assert frame['agent']['agentEnabled'] is True
    assert frame['agent']['agentRunCommands'] is True
    assert frame['agent']['deployWithAgent'] is True
    assert frame['agent']['agentSharedSecret']
    assert frame['network']['wifiHotspot'] == 'bootOnly'


@pytest.mark.asyncio
async def test_api_frame_new_embedded_waveshare_13in3e6_preset(async_client):
    payload = {
        "mode": "embedded",
        "name": "WaveshareFrame",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "esp32-s3",
        "embedded": {"hardwarePreset": "waveshare_esp32_s3_epaper_13_3e6"},
        "network": {"wifiSSID": "", "wifiPassword": ""},
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['mode'] == 'embedded'
    assert frame['frame_port'] == 80
    assert frame['device'] == 'waveshare.EPD_13in3e'
    assert frame['embedded']['platform'] == 'esp32-s3'
    assert frame['embedded']['hardwarePreset'] == 'waveshare_esp32_s3_epaper_13_3e6'
    assert frame['embedded']['flashSize'] == '32MB'
    assert frame['device_config']['hardwarePreset'] == 'waveshare_esp32_s3_epaper_13_3e6'
    assert frame['device_config']['psramMB'] == 16
    assert frame['device_config']['pins'] == {
        'rst': 2,
        'dc': 11,
        'cs': 10,
        'cs2': 3,
        'busy': 12,
        'sck': 9,
        'mosi': 46,
        'pwr': 1,
    }
    assert frame['device_config']['sdCardAssets'] == {
        'enabled': True,
        'preset': 'waveshare_esp32_s3_epaper_13_3e6',
        'mountPath': '/srv/assets',
        'pins': {'cs': 15, 'sck': 6, 'miso': 5, 'mosi': 7, 'pwr': -1, 'det': -1},
        'maxFrequencyKHz': 20000,
    }


@pytest.mark.asyncio
async def test_api_frame_new_embedded_sticky_starts_rotated(async_client):
    """The reTerminal Sticky stands portrait on a landscape panel: a new frame
    starts at 270, and a later PATCH (which runs the preset again) keeps what
    the owner set."""
    payload = {
        "mode": "embedded",
        "name": "Sticky",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "esp32-s3",
        "embedded": {"hardwarePreset": "seeed_reterminal_sticky"},
        "network": {"wifiSSID": "", "wifiPassword": ""},
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['rotate'] == 270

    response = await async_client.post(f"/api/frames/{frame['id']}", json={"rotate": 0})
    assert response.status_code == 200
    response = await async_client.get(f"/api/frames/{frame['id']}")
    assert response.json()['frame']['rotate'] == 0


@pytest.mark.asyncio
async def test_api_frame_new_embedded_waveshare_photopainter_preset(async_client):
    payload = {
        "mode": "embedded",
        "name": "PhotoPainter",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "esp32-s3",
        "embedded": {"hardwarePreset": "waveshare_esp32_s3_photopainter"},
        "network": {"wifiSSID": "", "wifiPassword": ""},
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['mode'] == 'embedded'
    assert frame['device'] == 'waveshare.EPD_7in3e'
    assert frame['embedded']['platform'] == 'esp32-s3'
    assert frame['embedded']['hardwarePreset'] == 'waveshare_esp32_s3_photopainter'
    assert frame['embedded']['flashSize'] == '16MB'
    assert frame['device_config']['hardwarePreset'] == 'waveshare_esp32_s3_photopainter'
    assert frame['device_config']['psramMB'] == 8
    assert frame['device_config']['pins'] == {
        'rst': 12,
        'dc': 8,
        'cs': 9,
        'cs2': -1,
        'busy': 13,
        'sck': 10,
        'mosi': 11,
        'pwr': -1,
    }
    assert frame['device_config']['sdCardAssets'] == {
        'enabled': True,
        'preset': 'waveshare_esp32_s3_photopainter',
        'mountPath': '/srv/assets',
        'pins': {'cs': 38, 'sck': 39, 'miso': 40, 'mosi': 41, 'pwr': -1, 'det': -1},
        'maxFrequencyKHz': 20000,
    }


@pytest.mark.asyncio
async def test_api_frame_new_rpios_waveshare_photopainter_profile(async_client):
    payload = {
        "mode": "rpios",
        "name": "RPi PhotoPainter",
        "frame_host": "pi@photopainter.local",
        "server_host": "backend.local",
        "device": WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE,
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['mode'] == 'rpios'
    assert frame['device'] == WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_DEVICE
    assert frame['width'] == 800
    assert frame['height'] == 480
    assert frame['device_config']['pins'] == WAVESHARE_RPI_ZERO_PHOTOPAINTER_7IN3E_PINS
    assert frame['gpio_buttons'] is None


@pytest.mark.asyncio
async def test_api_frame_new_buildroot_accepts_root_password_and_ssh_keys(async_client):
    payload = {
        "mode": "buildroot",
        "name": "BuildrootFrame",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "raspberry-pi-64",
        "network": {"wifiSSID": "", "wifiPassword": ""},
        "ssh_pass": "secret-root-password",
        "ssh_keys": ["main", "main", "", "backup"],
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['mode'] == 'buildroot'
    assert frame['ssh_pass'] == 'secret-root-password'
    assert frame['ssh_keys'] == ["main", "backup"]


@pytest.mark.asyncio
async def test_api_frame_new_buildroot_preserves_empty_ssh_key_selection(async_client):
    payload = {
        "mode": "buildroot",
        "name": "BuildrootFrame",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "raspberry-pi-64",
        "network": {"wifiSSID": "", "wifiPassword": ""},
        "ssh_keys": [],
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    assert response.json()['frame']['ssh_keys'] == []


@pytest.mark.asyncio
async def test_api_frame_new_buildroot_rejects_unsupported_platform(async_client):
    payload = {
        "mode": "buildroot",
        "name": "BuildrootFrame",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "commodore-64",
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 400
    assert 'Unsupported Buildroot platform' in response.json()['detail']
    frames_response = await async_client.get('/api/frames')
    assert frames_response.json()['frames'] == []


@pytest.mark.asyncio
async def test_api_frame_new_buildroot_rejects_registered_but_disabled_platform(async_client):
    payload = {
        "mode": "buildroot",
        "name": "BuildrootFrame",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "luckfox-pico",
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 400
    assert 'not supported yet' in response.json()['detail']
    frames_response = await async_client.get('/api/frames')
    assert frames_response.json()['frames'] == []


@pytest.mark.asyncio
async def test_api_frame_new_buildroot_accepts_legacy_platform_keys(async_client):
    # "raspberry-pi-zero-w" and "raspberry-pi-zero-2-w" were canonical keys
    # before the unified 32-/64-bit images; they must stay accepted (clients
    # and frames created back then still send them) and get canonicalized on
    # create.
    for index, (legacy, canonical) in enumerate([
        ("raspberry-pi-zero-w", "raspberry-pi-32"),
        ("raspberry-pi-zero-2-w", "raspberry-pi-64"),
    ]):
        payload = {
            "mode": "buildroot",
            "name": f"BuildrootFrame{index}",
            "frame_host": "",
            "server_host": "backend.local",
            "platform": legacy,
        }

        response = await async_client.post('/api/frames/new', json=payload)

        assert response.status_code == 200
        frames_response = await async_client.get('/api/frames')
        frames = frames_response.json()['frames']
        assert len(frames) == index + 1
        assert frames[index]['buildroot']['platform'] == canonical


@pytest.mark.asyncio
async def test_api_frame_new_buildroot_allows_missing_wifi(async_client):
    payload = {
        "mode": "buildroot",
        "name": "BuildrootFrame",
        "frame_host": "",
        "server_host": "backend.local",
        "platform": "raspberry-pi-64",
        "network": {"wifiSSID": "", "wifiPassword": ""},
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['mode'] == 'buildroot'
    assert frame['network']['wifiSSID'] == ''
    assert frame['network']['wifiPassword'] == ''
    frames_response = await async_client.get('/api/frames')
    assert len(frames_response.json()['frames']) == 1


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_enqueue(async_client, db, monkeypatch):
    import app.tasks.buildroot_image as buildroot_image_module

    create_response = await async_client.post(
        '/api/frames/new',
        json={
            "mode": "buildroot",
            "name": "BuildrootFrame",
            "frame_host": "",
            "server_host": "backend.local",
            "platform": "raspberry-pi-64",
            "network": {"wifiSSID": "Test WiFi", "wifiPassword": "secret1234"},
        },
    )
    frame_id = create_response.json()['frame']['id']
    captured: list[tuple[int, str | None, str | None]] = []

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append((id, request_id, queue_job_id))

    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    response = await async_client.post(f'/api/frames/{frame_id}/buildroot/sd_image')

    assert response.status_code == 200
    assert captured[0][0] == frame_id
    assert captured[0][1]
    assert captured[0][2] == f"buildroot_sd_image:{frame_id}:{captured[0][1]}"
    db.expire_all()
    frame = db.get(Frame, frame_id)
    assert frame.buildroot['platform'] == 'raspberry-pi-64'
    assert frame.buildroot['sdImage']['status'] == 'queued'
    assert frame.buildroot['sdImage']['queueJobId'] == captured[0][2]
    assert frame.agent['agentEnabled'] is True
    assert frame.agent['agentRunCommands'] is True
    assert frame.agent['deployWithAgent'] is True


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_accepts_configured_build_host(async_client, db, redis, monkeypatch):
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.network = {
        **(frame.network or {}),
        'wifiSSID': 'Test WiFi',
        'wifiPassword': 'secret1234',
    }
    frame.buildroot = {'platform': 'raspberry-pi-64'}
    db.add(Settings(project_id=frame.project_id, key='buildEnvironment', value={'provider': 'buildHost'}))
    db.add(
        Settings(
            project_id=frame.project_id,
            key='buildHost',
            value={
                'enabled': True,
                'host': 'builder.local',
                'user': 'ubuntu',
                'sshKey': 'dummy-key',
            },
        )
    )
    db.add(frame)
    db.commit()
    captured: list[int] = []

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append(id)

    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image preparation started'
    assert captured == [frame.id]


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_allows_precompiled_when_build_environment_is_none(
    async_client, db, redis, monkeypatch
):
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.buildroot = {'platform': 'raspberry-pi-64'}
    frame.scenes = [{'id': 'scene-1', 'settings': {'execution': 'interpreted'}}]
    db.add(Settings(project_id=frame.project_id, key='buildEnvironment', value={'provider': 'none'}))
    db.add(frame)
    db.commit()
    captured: list[int] = []

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append(id)

    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image preparation started'
    assert captured == [frame.id]


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_status_allows_precompiled_when_base_manifest_is_unavailable(
    async_client, db, redis, monkeypatch
):
    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.buildroot = {'platform': 'raspberry-pi-64'}
    frame.scenes = []
    db.add(frame)
    db.commit()

    async def fake_resolve_buildroot_base_entry(*_args, **_kwargs):
        raise RuntimeError('base manifest unavailable')

    monkeypatch.setattr(frames_api, "resolve_buildroot_base_entry", fake_resolve_buildroot_base_entry)

    response = await async_client.get(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['sdImage']['status'] == 'idle'


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_status_marks_inactive_build_failed(async_client, db, redis, monkeypatch):
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=20)).isoformat()
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'building',
            'requestId': 'request123',
            'queueJobId': 'buildroot_sd_image:1:request123',
            'startedAt': stale_at,
            'lastHeartbeatAt': stale_at,
        },
    }
    db.add(frame)
    db.commit()

    async def fake_resolve_buildroot_base_entry(*_args, **_kwargs):
        return None

    async def fake_queue_job_active(*_args, **_kwargs):
        return False

    monkeypatch.setattr(frames_api, "resolve_buildroot_base_entry", fake_resolve_buildroot_base_entry)
    monkeypatch.setattr(buildroot_image_module, "_buildroot_sd_image_queue_job_active", fake_queue_job_active)

    response = await async_client.get(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    sd_image = response.json()['sdImage']
    assert sd_image['status'] == 'error'
    assert 'stopped updating' in sd_image['error']
    db.expire_all()
    stored = db.get(Frame, frame.id).buildroot['sdImage']
    assert stored['status'] == 'error'
    assert 'completedAt' in stored


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_does_not_publish_previous_error(async_client, db, redis, monkeypatch):
    import app.api.frames as frames_api_module
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.network = {
        **(frame.network or {}),
        'wifiSSID': 'Test WiFi',
        'wifiPassword': 'secret1234',
    }
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'error',
            'error': "name 'systemd_dir' is not defined",
        },
    }
    db.add(frame)
    db.commit()
    pre_start_update_frame_calls: list[str | None] = []

    async def fail_if_endpoint_publishes_before_start(_db, _redis, frame):
        pre_start_update_frame_calls.append((frame.buildroot or {}).get('sdImage', {}).get('status'))
        raise AssertionError('api_frame_buildroot_sd_image should not publish stale sdImage before queuing')

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        pass

    monkeypatch.setattr(frames_api_module, "update_frame", fail_if_endpoint_publishes_before_start)
    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['sdImage']['status'] == 'queued'
    assert pre_start_update_frame_calls == []
    db.expire_all()
    assert db.get(Frame, frame.id).buildroot['sdImage']['status'] == 'queued'


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_recovers_legacy_building_state(async_client, db, redis, monkeypatch):
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.network = {
        **(frame.network or {}),
        'wifiSSID': 'Test WiFi',
        'wifiPassword': 'secret1234',
    }
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'building',
            'startedAt': datetime.now(timezone.utc).isoformat(),
        },
    }
    db.add(frame)
    db.commit()
    captured: list[tuple[int, str | None, str | None]] = []

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append((id, request_id, queue_job_id))

    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image preparation started'
    assert captured[0][0] == frame.id
    db.expire_all()
    frame = db.get(Frame, frame.id)
    assert frame.buildroot['sdImage']['status'] == 'queued'
    assert frame.buildroot['sdImage']['requestId'] == captured[0][1]
    assert frame.buildroot['sdImage']['queueJobId'] == captured[0][2]


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_keeps_active_build(async_client, db, redis, monkeypatch):
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'building',
            'requestId': 'request123',
            'queueJobId': 'buildroot_sd_image:1:request123',
            'startedAt': datetime.now(timezone.utc).isoformat(),
        },
    }
    db.add(frame)
    db.commit()
    captured: list[int] = []

    async def fake_queue_job_active(_redis, _sd_image):
        return True

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append(id)

    monkeypatch.setattr(buildroot_image_module, "_buildroot_sd_image_queue_job_active", fake_queue_job_active)
    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image preparation already running'
    assert captured == []


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_post_returns_ready_image(async_client, db, redis, tmp_path, monkeypatch):
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    image_path = tmp_path / 'frameos-test.img'
    image_path.write_bytes(b'frameos image')
    frame.mode = 'buildroot'
    current_base_entry = {
        'object_key': 'buildroot-images/current.img.gz',
        'sha256': 'current-sha256',
    }
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'frameos-test.img',
            'path': str(image_path),
            'downloadUrl': f'/api/frames/{frame.id}/buildroot/sd_image/download',
            'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
            'baseImage': {
                'objectKey': current_base_entry['object_key'],
                'sha256': current_base_entry['sha256'],
            },
        },
    }
    set_buildroot_sd_image_config_fingerprint(frame)
    db.add(frame)
    db.commit()
    captured: list[int] = []

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append(id)

    async def fake_resolve_buildroot_base_entry(_platform, frameos_version=None):
        return current_base_entry

    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)
    monkeypatch.setattr(buildroot_image_module, "resolve_buildroot_base_entry", fake_resolve_buildroot_base_entry)

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image already ready'
    assert response.json()['sdImage']['status'] == 'ready'
    assert captured == []


@pytest.mark.asyncio
async def test_api_frame_update_clears_ready_buildroot_sd_image_on_config_change(async_client, db, redis, tmp_path):
    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    image_path = tmp_path / 'frameos-test.img'
    image_path.write_bytes(b'frameos image')
    frame.mode = 'buildroot'
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'frameos-test.img.gz',
            'path': str(image_path),
            'customizationVersion': 2,
        },
    }
    db.add(frame)
    db.commit()

    response = await async_client.post(f'/api/frames/{frame.id}', json={'name': 'RenamedBuildrootFrame'})

    assert response.status_code == 200
    db.expire_all()
    frame = db.get(Frame, frame.id)
    assert frame.name == 'RenamedBuildrootFrame'
    assert 'sdImage' not in frame.buildroot


@pytest.mark.asyncio
async def test_api_frame_update_keeps_buildroot_sd_image_for_unrelated_metadata(async_client, db, redis, tmp_path):
    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    image_path = tmp_path / 'frameos-test.img'
    image_path.write_bytes(b'frameos image')
    frame.mode = 'buildroot'
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'frameos-test.img.gz',
            'path': str(image_path),
            'customizationVersion': 2,
        },
    }
    db.add(frame)
    db.commit()

    response = await async_client.post(f'/api/frames/{frame.id}', json={'terminal_history': ['ls']})

    assert response.status_code == 200
    db.expire_all()
    frame = db.get(Frame, frame.id)
    assert frame.buildroot['sdImage']['status'] == 'ready'


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_force_regenerates_ready_image(async_client, db, redis, tmp_path, monkeypatch):
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    image_path = tmp_path / 'frameos-test.img'
    image_path.write_bytes(b'frameos image')
    frame.mode = 'buildroot'
    frame.network = {
        **(frame.network or {}),
        'wifiSSID': 'Test WiFi',
        'wifiPassword': 'secret1234',
    }
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'frameos-test.img',
            'path': str(image_path),
            'downloadUrl': f'/api/frames/{frame.id}/buildroot/sd_image/download',
        },
    }
    db.add(frame)
    db.commit()
    captured: list[tuple[int, str | None, str | None]] = []

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append((id, request_id, queue_job_id))

    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image?force=1')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image preparation started'
    assert captured[0][0] == frame.id
    db.expire_all()
    frame = db.get(Frame, frame.id)
    assert frame.buildroot['sdImage']['status'] == 'queued'
    assert frame.buildroot['sdImage']['requestId'] == captured[0][1]


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_regenerates_stale_customization_version(
    async_client,
    db,
    redis,
    tmp_path,
    monkeypatch,
):
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    image_path = tmp_path / 'frameos-test.img.gz'
    image_path.write_bytes(b'old image')
    frame.mode = 'buildroot'
    frame.network = {
        **(frame.network or {}),
        'wifiSSID': 'Test WiFi',
        'wifiPassword': 'secret1234',
    }
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'frameos-test.img.gz',
            'path': str(image_path),
            'customizationVersion': 3,
        },
    }
    set_buildroot_sd_image_config_fingerprint(frame)
    db.add(frame)
    db.commit()
    captured: list[tuple[int, str | None, str | None]] = []

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append((id, request_id, queue_job_id))

    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    status_response = await async_client.get(f'/api/frames/{frame.id}/buildroot/sd_image')
    assert status_response.status_code == 200
    assert status_response.json()['sdImage']['status'] == 'stale'

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image preparation started'
    assert captured[0][0] == frame.id


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_regenerates_stale_base_image(
    async_client,
    db,
    redis,
    tmp_path,
    monkeypatch,
):
    import app.api.frames as frames_api_module
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    image_path = tmp_path / 'frameos-test.img.gz'
    image_path.write_bytes(b'old image')
    frame.mode = 'buildroot'
    frame.network = {
        **(frame.network or {}),
        'wifiSSID': 'Test WiFi',
        'wifiPassword': 'secret1234',
    }
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'frameos-test.img.gz',
            'path': str(image_path),
            'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
            'baseImage': {
                'objectKey': 'buildroot-images/old.img.gz',
                'sha256': 'old-sha256',
            },
        },
    }
    set_buildroot_sd_image_config_fingerprint(frame)
    db.add(frame)
    db.commit()
    current_base_entry = {
        'object_key': 'buildroot-images/current.img.gz',
        'sha256': 'current-sha256',
    }
    captured: list[tuple[int, str | None, str | None]] = []

    async def fake_resolve_buildroot_base_entry(_platform, frameos_version=None):
        return current_base_entry

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append((id, request_id, queue_job_id))

    monkeypatch.setattr(frames_api_module, "resolve_buildroot_base_entry", fake_resolve_buildroot_base_entry)
    monkeypatch.setattr(buildroot_image_module, "resolve_buildroot_base_entry", fake_resolve_buildroot_base_entry)
    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    status_response = await async_client.get(f'/api/frames/{frame.id}/buildroot/sd_image')
    assert status_response.status_code == 200
    assert status_response.json()['sdImage']['status'] == 'stale'
    assert status_response.json()['sdImage']['error'] == 'The generated image was built with an older Buildroot base image'

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image preparation started'
    assert captured[0][0] == frame.id


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_regenerates_stale_config_fingerprint(
    async_client,
    db,
    redis,
    tmp_path,
    monkeypatch,
):
    import app.api.frames as frames_api_module
    import app.tasks.buildroot_image as buildroot_image_module

    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    image_path = tmp_path / 'frameos-test.img.gz'
    image_path.write_bytes(b'old image')
    frame.mode = 'buildroot'
    frame.network = {
        **(frame.network or {}),
        'wifiSSID': 'Test WiFi',
        'wifiPassword': 'secret1234',
    }
    current_base_entry = {
        'object_key': 'buildroot-images/current.img.gz',
        'sha256': 'current-sha256',
    }
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'frameos-test.img.gz',
            'path': str(image_path),
            'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
            'baseImage': {
                'objectKey': current_base_entry['object_key'],
                'sha256': current_base_entry['sha256'],
            },
        },
    }
    set_buildroot_sd_image_config_fingerprint(frame)
    frame.buildroot = {
        **frame.buildroot,
        'sdImage': {**frame.buildroot['sdImage'], 'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION - 1},
    }
    db.add(frame)
    db.commit()
    captured: list[tuple[int, str | None, str | None]] = []

    async def fake_resolve_buildroot_base_entry(_platform, frameos_version=None):
        return current_base_entry

    async def fake_buildroot_sd_image(id, _redis, *, request_id=None, queue_job_id=None):
        captured.append((id, request_id, queue_job_id))

    monkeypatch.setattr(frames_api_module, "resolve_buildroot_base_entry", fake_resolve_buildroot_base_entry)
    monkeypatch.setattr(buildroot_image_module, "resolve_buildroot_base_entry", fake_resolve_buildroot_base_entry)
    monkeypatch.setattr(buildroot_image_module, "buildroot_sd_image", fake_buildroot_sd_image)

    status_response = await async_client.get(f'/api/frames/{frame.id}/buildroot/sd_image')
    assert status_response.status_code == 200
    assert status_response.json()['sdImage']['status'] == 'stale'
    assert status_response.json()['sdImage']['error'] == 'The generated image was built with an older SD image customization version'

    response = await async_client.post(f'/api/frames/{frame.id}/buildroot/sd_image')

    assert response.status_code == 200
    assert response.json()['message'] == 'Buildroot SD card image preparation started'
    assert captured[0][0] == frame.id


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_download(async_client, db, redis, tmp_path, monkeypatch):
    # The download route only serves files under the builder's artifact dir.
    monkeypatch.setenv('FRAMEOS_ARTIFACT_DIR', str(tmp_path))
    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    image_path = tmp_path / 'frameos-test.img'
    image_path.write_bytes(b'frameos image')
    frame.mode = 'buildroot'
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'frameos-test.img',
            'path': str(image_path),
            'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
        },
    }
    set_buildroot_sd_image_config_fingerprint(frame)
    db.add(frame)
    db.commit()

    response = await async_client.get(f'/api/frames/{frame.id}/buildroot/sd_image/download')

    assert response.status_code == 200
    assert gzip.decompress(response.content) == b'frameos image'
    assert image_path.with_suffix('.img.gz').is_file()
    assert response.headers['content-type'].startswith('application/gzip')
    assert 'frameos-test.img.gz' in response.headers['content-disposition']


@pytest.mark.asyncio
async def test_api_frame_buildroot_sd_image_download_refuses_paths_outside_artifact_dir(async_client, db, redis, tmp_path, monkeypatch):
    # `buildroot.sdImage.path` is client-writable frame state (update, import,
    # backup restore): a path outside the artifact dir must never be served.
    monkeypatch.setenv('FRAMEOS_ARTIFACT_DIR', str(tmp_path / 'artifacts'))
    (tmp_path / 'artifacts').mkdir()
    secret = tmp_path / 'secret.env'
    secret.write_bytes(b'SECRET_KEY=x')
    frame = await new_frame(db, redis, 'BuildrootFrame', 'frame.local', 'backend.local')
    frame.mode = 'buildroot'
    frame.buildroot = {
        'platform': 'raspberry-pi-64',
        'sdImage': {
            'status': 'ready',
            'filename': 'x.img',
            'path': str(secret),
            'customizationVersion': BUILDROOT_SD_IMAGE_CUSTOMIZATION_VERSION,
        },
    }
    set_buildroot_sd_image_config_fingerprint(frame)
    db.add(frame)
    db.commit()
    response = await async_client.get(f'/api/projects/{frame.project_id}/frames/{frame.id}/buildroot/sd_image/download')
    assert response.status_code == 404
    assert not secret.with_suffix('.env.gz').exists()



@pytest.mark.asyncio
async def test_api_frame_new_missing_fields(async_client):
    # Missing frame_host
    payload = {
        "name": "BadFrame"
    }
    response = await async_client.post('/api/frames/new', json=payload)
    assert response.status_code == 422
    assert "Field required" in json.dumps(response.json()['detail'])


@pytest.mark.asyncio
async def test_api_frame_import(async_client, db, redis):
    existing_frame = await new_frame(
        db,
        redis,
        'ExistingFrame',
        'existinghost',
        'existingserver',
        project_id=async_client.project_id,
    )
    other_user = User(email='other-import@example.com')
    other_user.set_password('password')
    db.add(other_user)
    db.commit()
    other_project = ensure_default_project_for_user(db, other_user)

    payload = {
        "name": "ImportedFrame",
        "frame_host": "importhost",
        "server_host": "importserver",
        "project_id": other_project.id,
        "server_api_key": existing_frame.server_api_key,
    }
    resp = await async_client.post('/api/frames/import', json=payload)
    assert resp.status_code == 200
    data = resp.json()
    assert data['frame']['name'] == "ImportedFrame"
    imported_frame = db.query(Frame).filter_by(id=data['frame']['id']).one()
    assert imported_frame.project_id == async_client.project_id
    assert imported_frame.server_api_key != existing_frame.server_api_key

    restored_payload = {
        "name": "RestoredFrame",
        "frame_host": "restorehost",
        "server_host": "restoreserver",
        "project_id": other_project.id,
        "server_api_key": "restored-server-api-key",
    }
    restored_resp = await async_client.post('/api/frames/import', json=restored_payload)
    assert restored_resp.status_code == 200
    restored_data = restored_resp.json()
    restored_frame = db.query(Frame).filter_by(id=restored_data['frame']['id']).one()
    assert restored_frame.project_id == async_client.project_id
    assert restored_frame.server_api_key == restored_payload["server_api_key"]


@pytest.mark.asyncio
async def test_api_frame_delete(async_client, db, redis):
    frame = await new_frame(db, redis, 'DeleteMe', 'localhost', 'localhost')
    resp = await async_client.delete(f'/api/frames/{frame.id}')
    assert resp.status_code == 200
    assert resp.json()['message'] == "Frame deleted successfully"


@pytest.mark.asyncio
async def test_api_frame_delete_not_found(async_client):
    resp = await async_client.delete('/api/frames/999999')
    assert resp.status_code == 404
    assert resp.json()['detail'] == 'Frame not found'

@pytest.mark.asyncio
async def test_api_frame_get_image_with_cookie_no_token(no_auth_client, db, redis):
    frame = await new_frame(db, redis, 'CookieImageFrame', 'localhost', 'localhost')
    cache_key = frames_api._frame_image_cache_key(frame.id)
    await redis.set(cache_key, b'cookie_cached_image_data')

    user = User(email='cookieframe@example.com')
    user.set_password('testpassword')
    db.add(user)
    db.commit()

    login_resp = await no_auth_client.post('/api/login', data={'username': 'cookieframe@example.com', 'password': 'testpassword'})
    assert login_resp.status_code == 200

    response = await no_auth_client.get(f'/api/projects/{frame.project_id}/frames/{frame.id}/image?t=-1')
    assert response.status_code == 200
    assert response.content == b'cookie_cached_image_data'


@pytest.mark.asyncio
async def test_api_frame_get_image_no_scene_id(async_client, db, redis):
    """When the frame returns a 200 image but no x-scene-id header and no
    cached active scene, the endpoint should still return the image without
    crashing (no NameError on `now`/`width`/`height`)."""
    frame = await new_frame(db, redis, 'NoSceneFrame', 'example.com', 'localhost')
    await redis.delete(f"frame:{frame.id}:active_scene")

    fake_png = b'\x89PNG\r\n\x1a\n' + b'\x00' * 100

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET"):
        # Return 200 with image bytes but NO x-scene-id header
        return 200, fake_png, {}

    with patch('app.api.frames._fetch_frame_http_bytes', side_effect=mock_fetch):
        response = await async_client.get(f'/api/frames/{frame.id}/image')
    assert response.status_code == 200
    assert response.content == fake_png


@pytest.mark.asyncio
async def test_api_frame_upload_image_updates_cache_and_scene(async_client, db, redis):
    frame = await new_frame(db, redis, 'UsbImageFrame', 'example.com', 'localhost')
    frame.scenes = [{'id': 'scene-1', 'name': 'Scene 1', 'nodes': [], 'edges': []}]
    db.add(frame)
    db.commit()

    image = Image.new('RGB', (4, 3), (255, 255, 255))
    png_buffer = io.BytesIO()
    image.save(png_buffer, format='PNG')
    png = png_buffer.getvalue()

    with patch('app.api.frames.publish_message', new_callable=AsyncMock) as publish:
        response = await async_client.post(
            f'/api/frames/{frame.id}/image?scene_id=scene-1',
            content=png,
            headers={'Content-Type': 'image/png'},
        )

    assert response.status_code == 200, response.text
    assert response.json()['message'] == 'Frame image updated'
    assert response.json()['sceneId'] == 'scene-1'
    assert await redis.get(frames_api._frame_image_cache_key(frame.id)) == png

    stored_scene_image = (
        db.query(SceneImage)
        .filter_by(project_id=frame.project_id, frame_id=frame.id, scene_id='scene-1')
        .first()
    )
    assert stored_scene_image is not None
    assert stored_scene_image.image == png
    assert stored_scene_image.width == 4
    assert stored_scene_image.height == 3

    published_events = [call.args[1] for call in publish.await_args_list]
    assert published_events == ['new_scene_image', 'frame_rendered']


@pytest.mark.asyncio
async def test_api_frame_generate_tls_material_includes_validity_dates(async_client, db, redis):
    frame = await new_frame(db, redis, 'TlsFrame', 'localhost', 'localhost')

    response = await async_client.post(f'/api/frames/{frame.id}/tls/generate')
    assert response.status_code == 200

    data = response.json()
    assert 'BEGIN CERTIFICATE' in data['certs']['server']
    assert 'BEGIN EC PRIVATE KEY' in data['certs']['server_key']
    assert 'BEGIN CERTIFICATE' in data['certs']['client_ca']
    assert data['server_cert_not_valid_after'] is not None
    assert data['client_ca_cert_not_valid_after'] is not None
    assert data['server_cert_not_valid_after'].endswith('+00:00')
    assert data['client_ca_cert_not_valid_after'].endswith('+00:00')


# ---------------------------------------------------------------------------
# Adoption: POST /api/frames/adopt takes over a running standalone frame.
# ---------------------------------------------------------------------------

def _adopt_request_body(**overrides):
    return {
        'frame_host': '10.0.0.42',
        'frame_port': 8787,
        'admin_username': 'admin',
        'admin_password': 'secret',
        'server_host': 'backend.local',
        'server_port': 8989,
        **overrides,
    }


def _standalone_device_payload():
    """What a standalone Pi's GET /api/frames/1 answers an admin session."""
    return {
        'id': 1,
        'project_id': 0,
        'name': 'Kitchen frame',
        'mode': 'rpios',
        'frame_host': '10.0.0.42',
        'frame_port': 8787,
        'frame_access': 'private',
        'frame_access_key': 'device-web-key',
        'server_host': '',
        'server_port': 8989,
        'server_api_key': '',
        'server_send_logs': True,
        'width': 800,
        'height': 480,
        'device': 'pimoroni.inky_impression_13',
        'device_config': {'color': 'multi'},
        'interval': 300.0,
        'metrics_interval': 60.0,
        'rotate': 90,
        'scaling_mode': 'cover',
        'status': 'ready',
        'version': '2026.8.31',
        'scenes': [{'id': 'scene-1', 'name': 'Device scene', 'nodes': [], 'edges': []}],
    }


def _adopt_mock_fetch(device_payload, posted_payloads, login_calls=None):
    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            if login_calls is not None:
                login_calls.append(json.loads(body))
            return _sync_admin_login_response()
        if path == '/event/restart':
            # The control verb: no admin cookie, the real fetch adds the
            # serverApiKey bearer itself (app/utils/frame_http._auth_headers).
            assert method == 'POST'
            posted_payloads.append({'__event__': 'restart'})
            return 200, b'{"status":"ok"}', {'content-type': 'application/json'}
        assert headers and 'Cookie' in headers
        assert path.startswith('/api/frames/1')
        if method == 'POST':
            posted_payloads.append(json.loads(body))
            return 200, b'{"message":"ok"}', {'content-type': 'application/json'}
        return 200, json.dumps({'frame': device_payload}).encode(), {'content-type': 'application/json'}
    return mock_fetch


@pytest.mark.asyncio
async def test_api_frame_adopt_imports_config_scenes_and_writes_back_credentials(async_client, db, redis):
    posted_payloads = []
    login_calls = []
    mock_fetch = _adopt_mock_fetch(_standalone_device_payload(), posted_payloads, login_calls)

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())

    assert response.status_code == 200, response.text
    frame_id = response.json()['frame']['id']
    db.expire_all()
    frame = db.get(Frame, frame_id)

    # Imported from the device.
    assert frame.name == 'Kitchen frame'
    assert frame.frame_host == '10.0.0.42'
    assert frame.device == 'pimoroni.inky_impression_13'
    assert frame.width == 800 and frame.height == 480
    assert frame.rotate == 90
    # The device's frame.json still says `interval` (from before): not taken.
    assert not hasattr(frame, 'interval')
    # Imported scenes are stamped with an execution mode on the way in.
    assert frame.scenes == _stamped(_standalone_device_payload()['scenes'])
    # The device's web access key is taken over, so existing ?k= links keep working.
    assert frame.frame_access_key == 'device-web-key'
    assert frame.frame_access == 'private'
    # The admin credentials the caller supplied are stored for future syncs.
    assert frame.frame_admin_auth == {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    # The device serves plain HTTP: the row must not point the write-back at
    # the TLS proxy new_frame enables by default.
    assert frame.https_proxy['enable'] is False
    assert frame.frame_port == 8787
    assert frame.ssh_port == 22
    assert login_calls[0] == {'username': 'admin', 'password': 'secret'}
    # Backend-side identity was minted, not copied from the (empty) device fields.
    assert frame.server_host == 'backend.local'
    assert frame.server_port == 8989
    assert frame.server_api_key
    assert frame.status == 'ready'

    # The write-back marks the device backend-managed with the minted key.
    credentials_push = posted_payloads[0]
    assert credentials_push['server_host'] == 'backend.local'
    assert credentials_push['server_port'] == 8989
    assert credentials_push['server_api_key'] == frame.server_api_key
    assert credentials_push['server_send_logs'] is True
    assert 'skip_runtime_reload' not in credentials_push
    # The device already had a web access key: nothing to hand it.
    assert 'frame_access_key' not in credentials_push

    # The sync baseline is recorded so the sync panel opens clean.
    assert frame.last_successful_deploy_at is not None
    assert frame.last_successful_deploy['name'] == 'Kitchen frame'
    assert posted_payloads[-2]['frame_sync_mark_deployed'] is True
    # Last of all the runtime is restarted, so the log shipper (bound at
    # process start) picks up the backend it was just given.
    assert posted_payloads[-1] == {'__event__': 'restart'}
    logs = (await async_client.get(f'/api/frames/{frame_id}/logs')).json()['logs']
    assert any('restarting FrameOS' in entry['line'] for entry in logs)


@pytest.mark.asyncio
async def test_api_frame_adopt_hands_a_keyless_card_the_backend_access_key(async_client, db, redis):
    """A fresh generic card is `private` with no web access key (nothing on
    the device mints one): its /image answers 401 to the key new_frame
    minted, so the backend showed "Unable to fetch image" and stored no
    snapshots (2026-09-08 bench). The write-back hands it the backend's key."""
    posted = []
    payload = {**_standalone_device_payload(), 'frame_access_key': ''}
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=_adopt_mock_fetch(payload, posted))):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    assert response.status_code == 200, response.text
    db.expire_all()
    frame = db.get(Frame, response.json()['frame']['id'])
    assert frame.frame_access == 'private'
    assert frame.frame_access_key  # the minted one stayed
    assert posted[0]['frame_access_key'] == frame.frame_access_key


@pytest.mark.asyncio
async def test_api_frame_adopt_leaves_a_runtime_whose_logs_follow_the_reload_running(async_client, db, redis):
    """From 2026.9.13 the runtime's log shipper takes the reloaded config's
    backend, so the write-back's reload is all it needs. The restart only
    raced that reload: on a Pi Zero it came before the runtime held the new
    serverApiKey and got a 401 (2026-11-24 bench)."""
    posted = []
    payload = {**_standalone_device_payload(), 'version': '2026.11.14+1ea54241'}
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=_adopt_mock_fetch(payload, posted))):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    assert response.status_code == 200, response.text
    assert {'__event__': 'restart'} not in posted
    assert posted[-1]['frame_sync_mark_deployed'] is True
    logs = (await async_client.get(f"/api/frames/{response.json()['frame']['id']}/logs")).json()['logs']
    assert not any('could not be restarted' in entry['line'] for entry in logs)


@pytest.mark.asyncio
async def test_api_frame_adopt_reports_a_failed_restart_on_the_frame_log(async_client, db, redis):
    posted = []
    inner = _adopt_mock_fetch(_standalone_device_payload(), posted)

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/event/restart':
            return 401, b'Unauthorized', {}
        return await inner(frame_obj, redis_obj, path=path, method=method, body=body, headers=headers)

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    # The adoption itself is complete; the frame's log says what to do.
    assert response.status_code == 200, response.text
    frame_id = response.json()['frame']['id']
    logs = (await async_client.get(f'/api/frames/{frame_id}/logs')).json()['logs']
    failure = [entry for entry in logs if 'could not be restarted' in entry['line']]
    assert failure and failure[0]['type'] == 'stderr'
    assert 'HTTP 401' in failure[0]['line']


@pytest.mark.asyncio
async def test_api_frame_get_and_list_serve_the_secret_fingerprints(async_client, db, redis):
    """The deploy baseline holds fingerprints, not secrets, and the browser
    pairs them with the row's *current* fingerprints from its GET. The
    response model used to drop `secret_fingerprints` (and the service-key
    `settings_fingerprints`), so after a page load every secret read as
    changed since the deploy: Frame access key / Frame admin auth / HTTPS
    proxy / Server API key sat in "Pending changes" on a freshly adopted
    card that had nothing to deploy (2026-09-08 bench)."""
    posted = []
    payload = {**_standalone_device_payload(), 'mode': 'buildroot', 'buildroot': {'platform': 'raspberry-pi-64'}}
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=_adopt_mock_fetch(payload, posted))):
        adopted = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    assert adopted.status_code == 200, adopted.text
    frame_id = adopted.json()['frame']['id']
    db.expire_all()
    expected = db.get(Frame, frame_id).to_dict()
    assert expected['secret_fingerprints']  # the row has secrets to fingerprint

    got = (await async_client.get(f'/api/frames/{frame_id}')).json()['frame']
    assert got['secret_fingerprints'] == expected['secret_fingerprints']
    assert got['settings_fingerprints'] == expected.get('settings_fingerprints')
    # An untouched adopted card: the baseline's fingerprints pair with the live ones.
    assert got['last_successful_deploy']['secret_fingerprints'] == got['secret_fingerprints']

    listed = next(f for f in (await async_client.get('/api/frames')).json()['frames'] if f['id'] == frame_id)
    assert listed['secret_fingerprints'] == expected['secret_fingerprints']


@pytest.mark.asyncio
async def test_api_frame_adopt_does_not_relay_the_page_that_answered(async_client, db, redis):
    """The host is typed: whatever answers there (a router, a NAS) is not
    read back to the caller, as the frame's own sync load is not."""
    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        return 500, b'<html>internal build 4711</html>', {'content-type': 'text/html'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    assert response.status_code == 502
    assert response.json()['detail'] == 'Frame admin login failed: 500'


@pytest.mark.asyncio
async def test_api_frame_adopt_reports_login_failure_and_creates_nothing(async_client, db, redis):
    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return 401, b'{"detail":"Unauthorized"}', {'content-type': 'application/json'}
        raise AssertionError(f'unexpected path {path}')

    frames_before = db.query(Frame).count()
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())

    assert response.status_code == 502
    assert 'admin login failed' in response.json()['detail']
    assert db.query(Frame).count() == frames_before


@pytest.mark.asyncio
async def test_api_frame_adopt_rolls_back_when_the_write_back_fails(async_client, db, redis):
    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        if method == 'POST':
            return 500, b'{"detail":"disk full"}', {'content-type': 'application/json'}
        return 200, json.dumps({'frame': _standalone_device_payload()}).encode(), {'content-type': 'application/json'}

    frames_before = db.query(Frame).count()
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())

    assert response.status_code == 502
    assert db.query(Frame).count() == frames_before


@pytest.mark.asyncio
async def test_api_frame_adopt_carries_the_device_mode_and_buildroot_platform(async_client, db, redis):
    payload = {**_standalone_device_payload(), 'mode': 'buildroot', 'buildroot': {'platform': 'raspberry-pi-5'}}
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=_adopt_mock_fetch(payload, []))):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    assert response.status_code == 200, response.text
    db.expire_all()
    frame = db.get(Frame, response.json()['frame']['id'])
    assert frame.mode == 'buildroot'
    assert frame.buildroot['platform'] == 'raspberry-pi-5'
    assert frame.buildroot['adopted'] is True
    assert frame.ssh_user == 'root'
    assert frame.assets_path == '/srv/assets'

    # A card from before the device reported its board: the common image. And
    # the image's placeholder name gives way to the card's hostname.
    payload = {**_standalone_device_payload(), 'name': 'FrameOS Setup', 'frame_host': 'frame-b6232a.local',
               'mode': 'buildroot', 'buildroot': {}}
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=_adopt_mock_fetch(payload, []))):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body(frame_host='10.0.0.43'))
    assert response.status_code == 200, response.text
    db.expire_all()
    frame = db.get(Frame, response.json()['frame']['id'])
    assert frame.mode == 'buildroot'
    assert frame.buildroot['platform'] == 'raspberry-pi-64'
    assert frame.name == 'frame-b6232a'


@pytest.mark.asyncio
async def test_api_frame_adopt_turns_unexpected_failures_into_a_502_and_rolls_back(async_client, db, redis):
    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        if method == 'POST':
            raise RuntimeError('redis went away')
        return 200, json.dumps({'frame': _standalone_device_payload()}).encode(), {'content-type': 'application/json'}

    frames_before = db.query(Frame).count()
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    assert response.status_code == 502
    assert 'redis went away' in response.json()['detail']
    assert db.query(Frame).count() == frames_before

    async def failing_read(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        raise RuntimeError('name resolution exploded')

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=failing_read)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    assert response.status_code == 502
    assert 'name resolution exploded' in response.json()['detail']
    assert db.query(Frame).count() == frames_before


@pytest.mark.asyncio
async def test_api_frame_adopt_keeps_the_web_port_and_follows_the_device_tls(async_client, db, redis):
    posted = []
    payload = {**_standalone_device_payload(), 'frame_port': 9000,
               'https_proxy': {'enable': True, 'port': 8444, 'expose_only_port': True}}
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=_adopt_mock_fetch(payload, posted))):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body(frame_port=9000))
    assert response.status_code == 200, response.text
    db.expire_all()
    frame = db.get(Frame, response.json()['frame']['id'])
    assert frame.frame_host == '10.0.0.42'
    assert frame.frame_port == 9000
    assert frame.ssh_port == 22
    assert frame.https_proxy['enable'] is True
    assert frame.https_proxy['port'] == 8444


@pytest.mark.asyncio
async def test_api_frame_adopt_accepts_host_port_and_schemes_and_refuses_localhost(async_client, db, redis):
    posted = []
    mock = _adopt_mock_fetch(_standalone_device_payload(), posted)
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body(
            frame_host='http://10.0.0.42:8787/', server_host='homeassistant.local:8616'))
    assert response.status_code == 200, response.text
    db.expire_all()
    frame = db.get(Frame, response.json()['frame']['id'])
    assert frame.frame_host == '10.0.0.42'
    assert frame.frame_port == 8787
    assert frame.server_host == 'homeassistant.local'
    assert frame.server_port == 8616
    assert posted[0]['server_host'] == 'homeassistant.local'
    assert posted[0]['server_port'] == 8616

    frames_before = db.query(Frame).count()
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body(server_host='localhost:8989'))
    assert response.status_code == 400
    assert 'cannot reach this backend at localhost' in response.json()['detail']
    assert db.query(Frame).count() == frames_before


@pytest.mark.asyncio
async def test_api_frame_adopt_policy_checks_both_addresses_before_anything_is_written(async_client, db, redis):
    """The adoption target becomes the row's frame_host and the server address
    is written into the device: neither may smuggle a scheme, path, userinfo
    or a control character, and the server address must be one another
    machine can dial (no loopback, link-local, multicast, unspecified)."""
    posted = []
    mock = _adopt_mock_fetch(_standalone_device_payload(), posted)
    frames_before = db.query(Frame).count()
    for field, value, fragment in (
        ('server_host', '169.254.169.254:8989', 'link-local'),
        ('server_host', '127.0.0.2:8989', 'loopback'),
        ('server_host', '0.0.0.0:8989', 'cannot reach this backend'),
        ('server_host', 'backend.local\r\nX-Injected: 1', 'not a valid host'),
        ('server_host', 'user:pw@backend.local', 'not a valid host'),
        ('frame_host', '10.0.0.42;id', 'Not a valid frame host'),
        ('frame_host', 'frame local', 'Not a valid frame host'),
    ):
        with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock)):
            response = await async_client.post('/api/frames/adopt', json=_adopt_request_body(**{field: value}))
        assert response.status_code == 400, (field, value, response.text)
        assert fragment in response.json()['detail'], (field, value, response.json()['detail'])
    assert posted == []
    assert db.query(Frame).count() == frames_before

    # A LAN address and a plain host name are what people actually type.
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock)):
        response = await async_client.post('/api/frames/adopt', json=_adopt_request_body(server_host='10.0.0.5:8989'))
    assert response.status_code == 200, response.text
    assert posted[0]['server_host'] == '10.0.0.5'


@pytest.mark.asyncio
async def test_api_frame_server_host_is_policy_checked_on_update_create_and_import(async_client, db, redis):
    """`server_host` is what a frame is told to dial for every log batch and
    settings pull; the form and an import may not hand it an unroutable or
    smuggling value. `localhost` stays allowed here (single-machine dev)."""
    frame = await new_frame(db, redis, 'HostPolicy', 'localhost', 'localhost')

    for value, fragment in (
        ('169.254.169.254', 'link-local'),
        ('224.0.0.1', 'multicast'),
        ('0.0.0.0', 'unspecified'),
        ('backend.local\r\nHost: evil', 'not a valid host'),
        ('user:pw@backend.local', 'not a valid host'),
    ):
        response = await async_client.post(f'/api/frames/{frame.id}', json={'server_host': value})
        assert response.status_code == 400, (value, response.text)
        assert fragment in response.json()['detail'], (value, response.json()['detail'])
        db.expire_all()
        assert db.get(Frame, frame.id).server_host == 'localhost'

        response = await async_client.post('/api/frames/new', json={
            'name': 'Bad', 'frame_host': '10.0.0.9', 'server_host': value, 'mode': 'rpios',
        })
        assert response.status_code == 400, (value, response.text)

        response = await async_client.post('/api/frames/import', json={
            'name': 'Bad', 'frame_host': '10.0.0.9', 'server_host': value,
        })
        assert response.status_code == 400, (value, response.text)

    # The column is the bare host frame.json ships verbatim: a port or scheme
    # typed into the field moves to its own column (it used to reach the
    # device as "host:8443:8989", then to be refused) and wins over the
    # form's sibling fields, which only fill in what the text left out.
    response = await async_client.post(
        f'/api/frames/{frame.id}', json={'server_host': 'https://backend.local:8443', 'server_scheme': 'http'}
    )
    assert response.status_code == 200, response.text
    db.expire_all()
    stored = db.get(Frame, frame.id)
    assert (stored.server_host, stored.server_port, stored.server_scheme) == ('backend.local', 8443, 'https')
    response = await async_client.post(f'/api/frames/{frame.id}', json={'server_host': 'backend.local:9000'})
    assert response.status_code == 200, response.text
    db.expire_all()
    stored = db.get(Frame, frame.id)
    assert (stored.server_host, stored.server_port, stored.server_scheme) == ('backend.local', 9000, 'https')
    # A path is dropped, as the SPA's prefill drops the browser's: a frame
    # dials a host, never a path.
    response = await async_client.post(f'/api/frames/{frame.id}', json={'server_host': 'http://backend.local/api'})
    assert response.status_code == 200, response.text
    db.expire_all()
    stored = db.get(Frame, frame.id)
    assert (stored.server_host, stored.server_port, stored.server_scheme) == ('backend.local', 9000, 'http')

    for value in ('backend.local', '10.0.0.5', 'localhost', ''):
        response = await async_client.post(f'/api/frames/{frame.id}', json={'server_host': value})
        assert response.status_code == 200, (value, response.text)
        db.expire_all()
        assert db.get(Frame, frame.id).server_host == value
    assert db.query(Frame).filter(Frame.name == 'Bad').count() == 0

    # Create and import take the typed address form and split it themselves.
    response = await async_client.post('/api/frames/new', json={
        'name': 'Good', 'frame_host': '10.0.0.9', 'server_host': 'https://backend.example.com:8443', 'mode': 'rpios',
    })
    assert response.status_code == 200, response.text
    db.expire_all()
    created = db.get(Frame, response.json()['frame']['id'])
    assert (created.server_host, created.server_port) == ('backend.example.com', 8443)


@pytest.mark.asyncio
async def test_api_frame_device_upgrade_relays_the_frames_own_upgrade(async_client, db, redis):
    payload = {**_standalone_device_payload(), 'mode': 'buildroot', 'buildroot': {'platform': 'raspberry-pi-64'}}
    calls = []

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        calls.append((method, path, json.loads(body) if body and path != '/api/admin/login' else None))
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        if path.startswith('/api/upgrade/status'):
            return 200, json.dumps({'status': 'idle', 'current_version': '2026.9.10', 'update_available': True,
                                    'latest_version': '2026.9.11'}).encode(), {'content-type': 'application/json'}
        if path == '/api/upgrade':
            return 202, json.dumps({'status': 'starting', 'message': 'queued'}).encode(), {'content-type': 'application/json'}
        if method == 'POST':
            return 200, b'{"message":"ok"}', {'content-type': 'application/json'}
        return 200, json.dumps({'frame': payload}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        adopted = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
        assert adopted.status_code == 200, adopted.text
        frame_id = adopted.json()['frame']['id']

        status = await async_client.get(f'/api/frames/{frame_id}/device/upgrade?check=1')
        assert status.status_code == 200, status.text
        assert status.json()['update_available'] is True
        assert status.json()['latest_version'] == '2026.9.11'
        # An adopted generic card: admin login is the only access.
        assert status.json()['shell_access'] is False
        assert ('GET', '/api/upgrade/status?check=1', None) in calls

        started = await async_client.post(f'/api/frames/{frame_id}/device/upgrade', json={})
        assert started.status_code == 200, started.text
        assert started.json()['status'] == 'starting'
        assert ('POST', '/api/upgrade', {'dry_run': False}) in calls

        # The one login the backend has must stay: no disabling, no blank password.
        locked = await async_client.post(f'/api/frames/{frame_id}',
                                         json={'frame_admin_auth': {'enabled': False, 'user': 'admin', 'pass': 'secret'}})
        assert locked.status_code == 400
        assert 'only way this backend reaches the frame' in locked.json()['detail']
        blank = await async_client.post(f'/api/frames/{frame_id}',
                                        json={'frame_admin_auth': {'enabled': True, 'user': 'admin', 'pass': ''}})
        # A blank password is already refused by request validation (422).
        assert blank.status_code in (400, 422)
        # A frame with SSH is free to.
        db.expire_all()
        frame = db.get(Frame, frame_id)
        frame.ssh_pass = 'raspberry'
        db.commit()
        allowed = await async_client.post(f'/api/frames/{frame_id}',
                                          json={'frame_admin_auth': {'enabled': False, 'user': 'admin', 'pass': 'secret'}})
        assert allowed.status_code == 200, allowed.text


@pytest.mark.asyncio
async def test_api_frame_device_admin_session_is_cached_and_reopened_on_401(async_client, db, redis):
    """The deploy drawer polls an upgrade every 5 s and the device allows ten
    admin logins per five minutes: one login must serve every poll, and a
    session the device no longer honours is reopened once, not surfaced."""
    payload = {**_standalone_device_payload(), 'mode': 'buildroot', 'buildroot': {'platform': 'raspberry-pi-64'}}
    logins = []
    reject_next = {'count': 0}

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            logins.append(json.loads(body))
            return 200, b'{"status":"ok"}', {'set-cookie': f'frame_admin_session=s{len(logins)}; Path=/'}
        if path.startswith('/api/upgrade/status'):
            if reject_next['count'] > 0:
                reject_next['count'] -= 1
                return 401, b'{"detail":"Not authenticated"}', {'content-type': 'application/json'}
            assert headers and headers.get('Cookie', '').startswith('frame_admin_session=s')
            return 200, json.dumps({'status': 'running', 'current_version': '2026.9.11'}).encode(), {}
        if method == 'POST':
            return 200, b'{"message":"ok"}', {'content-type': 'application/json'}
        return 200, json.dumps({'frame': payload}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        adopted = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
        assert adopted.status_code == 200, adopted.text
        frame_id = adopted.json()['frame']['id']
        logins_after_adopt = len(logins)

        for _ in range(12):
            status = await async_client.get(f'/api/frames/{frame_id}/device/upgrade')
            assert status.status_code == 200, status.text
        assert len(logins) == logins_after_adopt, "twelve polls reused the session the adoption opened"

        reject_next['count'] = 1
        status = await async_client.get(f'/api/frames/{frame_id}/device/upgrade')
        assert status.status_code == 200, status.text
        assert len(logins) == logins_after_adopt + 1, "a 401 reopens the session exactly once"

        # A rotated password never reuses the old session.
        db.expire_all()
        frame = db.get(Frame, frame_id)
        frame.frame_admin_auth = {**frame.frame_admin_auth, 'pass': 'rotated'}
        db.commit()
        status = await async_client.get(f'/api/frames/{frame_id}/device/upgrade')
        assert status.status_code == 200, status.text
        assert logins[-1]['password'] == 'rotated'


@pytest.mark.asyncio
async def test_api_frame_device_upgrade_status_records_the_version_the_frame_reports(async_client, db, redis):
    """A frame upgrades itself; the row's deploy baseline learns the new
    version from the status it answers, so the drawer stops saying
    "2026.9.11 -> 2026.9.12" once the frame is on 2026.9.12. A fast deploy
    over the admin API must not overwrite it with the backend's version,
    whether or not the backend could also SSH in — a sync installs no
    FrameOS either way."""
    payload = {**_standalone_device_payload(), 'mode': 'buildroot', 'buildroot': {'platform': 'raspberry-pi-64'}}
    device_version = {'value': '2026.9.11'}

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        if path.startswith('/api/upgrade/status'):
            return 200, json.dumps({'status': 'success', 'current_version': device_version['value'],
                                    'update_available': False}).encode(), {}
        if method == 'POST':
            return 200, b'{"message":"ok"}', {'content-type': 'application/json'}
        return 200, json.dumps({'frame': payload}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        adopted = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
        assert adopted.status_code == 200, adopted.text
        frame_id = adopted.json()['frame']['id']
        db.expire_all()
        frame = db.get(Frame, frame_id)
        frame.last_successful_deploy = {**(frame.last_successful_deploy or {}), 'frameos_version': '2026.9.11'}
        db.commit()

        device_version['value'] = '2026.9.12'
        status = await async_client.get(f'/api/frames/{frame_id}/device/upgrade')
        assert status.status_code == 200, status.text
        db.expire_all()
        frame = db.get(Frame, frame_id)
        assert frame.last_successful_deploy['frameos_version'] == '2026.9.12'
        # The rest of the baseline is untouched by a version report.
        assert frame.last_successful_deploy['name'] == 'Kitchen frame'

        from app.api.frame_sync import _frame_sync_snapshot
        assert _frame_sync_snapshot(frame)['frameos_version'] == '2026.9.12'

        # The same for a frame the backend could deploy FrameOS to over SSH.
        frame.ssh_pass = 'raspberry'
        db.commit()
        assert _frame_sync_snapshot(frame)['frameos_version'] == '2026.9.12'
        device_version['value'] = '2026.9.13'
        status = await async_client.get(f'/api/frames/{frame_id}/device/upgrade')
        assert status.status_code == 200, status.text
        db.expire_all()
        frame = db.get(Frame, frame_id)
        assert frame.last_successful_deploy['frameos_version'] == '2026.9.13'

        # Only a baseline with no version at all takes the backend's own.
        from app.utils.versions import current_frameos_version
        frame.last_successful_deploy = {k: v for k, v in frame.last_successful_deploy.items() if k != 'frameos_version'}
        db.commit()
        assert _frame_sync_snapshot(frame)['frameos_version'] == current_frameos_version()


@pytest.mark.asyncio
async def test_push_backend_state_to_device_is_the_http_fast_deploy(async_client, db, redis):
    from app.api.frame_sync import push_backend_state_to_device

    payload = {**_standalone_device_payload(), 'mode': 'buildroot', 'buildroot': {'platform': 'raspberry-pi-64'}}
    posted = []
    mock = _adopt_mock_fetch(payload, posted)
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock)):
        adopted = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
    assert adopted.status_code == 200, adopted.text
    db.expire_all()
    frame = db.get(Frame, adopted.json()['frame']['id'])
    frame.name = 'Hallway'
    frame.scenes = [{'id': 'scene-2', 'name': 'Edited on the backend', 'nodes': [], 'edges': []}]
    frame.last_successful_deploy = None
    db.commit()

    posted.clear()
    pushed = await push_backend_state_to_device(frame, db, redis, mock)
    assert pushed['name'] == 'Hallway'
    assert pushed['server_host'] == 'backend.local'
    assert [scene['id'] for scene in pushed['scenes']] == ['scene-2']
    assert pushed['frame_admin_auth'] == {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    assert 'frame_host' not in pushed and 'ssh_pass' not in pushed
    # One POST with a reload, then the metadata echo.
    assert posted[0]['name'] == 'Hallway' and 'skip_runtime_reload' not in posted[0]
    assert posted[-1]['frame_sync_mark_deployed'] is True
    # The device keeps the baseline in frame.json: without the scene set it
    # already holds in scenes.json (the backend's own baseline keeps it).
    assert posted[-1]['last_successful_deploy']['name'] == 'Hallway'
    assert 'scenes' not in posted[-1]['last_successful_deploy']
    db.expire_all()
    frame = db.get(Frame, frame.id)
    assert frame.last_successful_deploy['name'] == 'Hallway'
    assert [scene['id'] for scene in frame.last_successful_deploy['scenes']] == ['scene-2']
    assert frame.status == 'ready'


@pytest.mark.asyncio
async def test_api_frame_adopt_validates_input(async_client, db, redis):
    response = await async_client.post(
        '/api/frames/adopt', json=_adopt_request_body(admin_username='  ')
    )
    assert response.status_code == 400

    response = await async_client.post(
        '/api/frames/adopt', json=_adopt_request_body(server_host=' ')
    )
    assert response.status_code == 400


@pytest.mark.asyncio
async def test_api_frame_adopt_keeps_minted_key_when_device_hides_secrets(async_client, db, redis):
    device_payload = _standalone_device_payload()
    device_payload['frame_access_key'] = ''
    posted_payloads = []
    mock_fetch = _adopt_mock_fetch(device_payload, posted_payloads)

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        response = await async_client.post(
            '/api/frames/adopt', json=_adopt_request_body(name='My adopted frame')
        )

    assert response.status_code == 200, response.text
    db.expire_all()
    frame = db.get(Frame, response.json()['frame']['id'])
    # The caller's name wins over the device's, and an empty device key does
    # not blank the minted one.
    assert frame.name == 'My adopted frame'
    assert frame.frame_access_key


@pytest.mark.asyncio
async def test_api_frame_new_ssh_connection_string_keeps_password(async_client):
    # The "Install over SSH" form sends user:pass@host and no ssh_pass field;
    # the parsed password must survive creation so Full Deploy can use it.
    payload = {
        "name": "SshFrame",
        "frame_host": "pi:s3cr:et@p@ss@192.168.1.20:2222",
        "server_host": "backend.local",
    }

    response = await async_client.post('/api/frames/new', json=payload)

    assert response.status_code == 200
    frame = response.json()['frame']
    assert frame['ssh_user'] == 'pi'
    assert frame['ssh_pass'] == 's3cr:et@p@ss'
    assert frame['frame_host'] == '192.168.1.20'
    assert frame['ssh_port'] == 2222


@pytest.mark.asyncio
async def test_api_frame_bootstrap_script_only_accepts_released_distros(async_client, no_auth_client, db, redis):
    # Raspberry Pi OS bullseye has no release tarball, and bookworm's binary
    # will not load there (glibc 2.34+ vs 2.31), so the installer refuses it
    # with a reason instead of 404ing on the download.
    frame = await new_frame(db, redis, 'BootstrapReleaseFrame', 'frame.local', 'backend.local')
    frame.device = 'framebuffer'
    frame.scenes = []
    db.add(frame)
    db.commit()

    command_response = await async_client.post(f'/api/frames/{frame.id}/frame_bootstrap')
    assert command_response.status_code == 200
    script_url = command_response.json()['script_url']
    script_path = urlparse(script_url).path
    script_response = await no_auth_client.get(script_path)
    assert script_response.status_code == 200
    script = script_response.text
    assert 'bookworm|trixie|24.04|26.04) ;;' in script
    assert 'bullseye|' not in script
    assert 'FrameOS releases are built for debian bookworm/trixie, ubuntu 24.04/26.04' in script
    syntax_check = subprocess.run(['sh', '-n'], input=script, capture_output=True, text=True)
    assert syntax_check.returncode == 0, syntax_check.stderr


@pytest.mark.asyncio
@pytest.mark.parametrize('keyword, installs', [('data/rstpSnapshot', True), ('data/clock', False)])
async def test_api_frame_bootstrap_script_installs_ffmpeg_where_a_scene_needs_it(
    async_client, no_auth_client, db, redis, keyword, installs
):
    frame = await new_frame(db, redis, 'BootstrapCameraFrame', 'frame.local', 'backend.local')
    frame.device = 'framebuffer'
    frame.scenes = [{'id': 'c', 'name': 'Camera', 'nodes': [{'id': 'n', 'type': 'app', 'data': {'keyword': keyword}}]}]
    db.add(frame)
    db.commit()

    command_response = await async_client.post(f'/api/frames/{frame.id}/frame_bootstrap')
    script = (await no_auth_client.get(urlparse(command_response.json()['script_url']).path)).text
    assert ('\ninstall_optional_packages ffmpeg\n' in script) is installs
    assert '\ninstall_packages hostapd\n' in script
    syntax_check = subprocess.run(['sh', '-n'], input=script, capture_output=True, text=True)
    assert syntax_check.returncode == 0, syntax_check.stderr


@pytest.mark.asyncio
async def test_api_frame_bootstrap_command_for_an_adopted_card_keeps_the_admin_api_path(async_client, no_auth_client, db, redis):
    """Moving a shell-less Buildroot frame to another device: the command is
    handed out (it used to 400 as "only Raspberry Pi OS"), the script's
    frame.json says rpios for the runtime on the new host, and the row keeps
    reaching the card on the wall over its admin API — the Remote flags flip
    only when the new device's Remote connects (ws/remote_ws.py)."""
    payload = {**_standalone_device_payload(), 'mode': 'buildroot', 'buildroot': {'platform': 'raspberry-pi-64'}}

    async def mock_fetch(frame_obj, redis_obj, *, path, method="GET", body=None, headers=None):
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        if method == 'POST':
            return 200, b'{"message":"ok"}', {'content-type': 'application/json'}
        return 200, json.dumps({'frame': payload}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)):
        adopted = await async_client.post('/api/frames/adopt', json=_adopt_request_body())
        assert adopted.status_code == 200, adopted.text
        frame_id = adopted.json()['frame']['id']

    command_response = await async_client.post(f'/api/frames/{frame_id}/frame_bootstrap')
    assert command_response.status_code == 200, command_response.text
    command_payload = command_response.json()
    assert command_payload['command'].startswith('curl -fsSL ')

    db.expire_all()
    frame = db.get(Frame, frame_id)
    assert frame.mode == 'buildroot'
    assert frame.agent['agentSharedSecret']
    assert frame.agent.get('agentEnabled') is not True
    assert frame.agent.get('agentRunCommands') is not True
    assert frame.agent.get('deployWithAgent') is not True
    assert frame_has_shell_access(frame) is False

    script_response = await no_auth_client.get(urlparse(command_payload['script_url']).path)
    assert script_response.status_code == 200, script_response.text
    assert '"mode": "rpios"' in script_response.text
    assert '"mode": "buildroot"' not in script_response.text

    # An rpios frame still gets its Remote switched on when the command is made.
    plain = await new_frame(db, redis, 'PlainBootstrapFrame', 'frame.local', 'backend.local')
    plain_response = await async_client.post(f'/api/frames/{plain.id}/frame_bootstrap')
    assert plain_response.status_code == 200, plain_response.text
    db.refresh(plain)
    assert plain.agent['agentEnabled'] is True
    assert frame_has_shell_access(plain) is True

    # An embedded frame cannot run a shell installer.
    embedded = await new_frame(db, redis, 'EmbeddedBootstrapFrame', 'frame.local', 'backend.local')
    embedded.mode = 'embedded'
    db.add(embedded)
    db.commit()
    refused = await async_client.post(f'/api/frames/{embedded.id}/frame_bootstrap')
    assert refused.status_code == 400
    assert 'embedded' in refused.json()['detail']


@pytest.mark.asyncio
async def test_api_frame_get_carries_the_pinned_host_key_fingerprint(async_client, db, redis):
    """FrameBase dropped ssh_host_key / ssh_host_key_fingerprint /
    nim_scene_count / project_id, so the TOFU fingerprint the frame page
    shows was absent on every fresh page load."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ed25519

    from app.utils.ssh_host_keys import host_key_fingerprint

    frame = await new_frame(db, redis, 'PinnedFrame', 'localhost', 'localhost')
    public = ed25519.Ed25519PrivateKey.generate().public_key().public_bytes(
        serialization.Encoding.OpenSSH, serialization.PublicFormat.OpenSSH
    ).decode()
    frame.ssh_host_key = public
    db.commit()

    response = await async_client.get(f'/api/frames/{frame.id}')
    assert response.status_code == 200
    data = response.json()['frame']
    assert data['ssh_host_key'] == public
    assert data['ssh_host_key_fingerprint'] == host_key_fingerprint(public)
    assert data['ssh_host_key_fingerprint'].startswith('SHA256:')
    assert data['project_id'] == async_client.project_id
    assert data['nim_scene_count'] == 0

    listed = (await async_client.get('/api/frames')).json()['frames'][0]
    assert listed['ssh_host_key_fingerprint'] == host_key_fingerprint(public)


@pytest.mark.asyncio
async def test_api_frame_logs_full_download_is_capped_to_the_retained_window_and_streamed(async_client, db, monkeypatch):
    from app.api import frames as frames_module

    frame = Frame(
        project_id=async_client.project_id,
        name="CappedLogFrame",
        mode="rpios",
        frame_host="localhost",
        frame_port=8787,
        ssh_user="pi",
        ssh_port=22,
        server_host="localhost",
        server_port=8989,
        status="uninitialized",
        metrics_interval=60,
        scenes=[],
        apps=[],
        scaling_mode="contain",
        rotate=0,
        assets_path="/srv/assets",
        save_assets=True,
        upload_fonts="",
    )
    db.add(frame)
    db.commit()
    db.refresh(frame)
    base_timestamp = datetime(2026, 5, 8, 8, 0, 0)
    db.add_all(
        Log(frame_id=frame.id, type='stdout', line=f'line {index}', timestamp=base_timestamp + timedelta(seconds=index))
        for index in range(12)
    )
    db.commit()

    # The cap keeps the NEWEST rows (the prune deletes the oldest), and a page
    # smaller than the cap proves the download is assembled page by page.
    monkeypatch.setattr(frames_module, "FULL_LOG_DOWNLOAD_MAX_ROWS", 7)
    monkeypatch.setattr(frames_module, "FULL_LOG_DOWNLOAD_PAGE_ROWS", 3)
    selects: list[str] = []

    from sqlalchemy import event
    from app.database import engine

    def record(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("SELECT") and "FROM log" in statement:
            selects.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        response = await async_client.get(f'/api/frames/{frame.id}/logs/full')
    finally:
        event.remove(engine, "before_cursor_execute", record)

    assert response.status_code == 200
    lines = response.text.splitlines()
    assert [line.rsplit(' ', 1)[-1] for line in lines] == [str(index) for index in range(5, 12)]
    assert all("LIMIT" in statement.upper() for statement in selects), selects
    # One SELECT for the window floor, then ceil(7 / 3) = 3 pages.
    assert len(selects) == 4, selects


@pytest.mark.asyncio
async def test_api_frame_metrics_reboot_markers_are_bounded_to_the_returned_window(async_client, db, redis):
    from app.api import frames as frames_module

    frame = await new_frame(db, redis, 'WindowedRebootsFrame', 'localhost', 'localhost')
    old_boot = datetime(2026, 6, 1, 0, 0, 0)          # days before any sample: outside the window
    lead_boot = datetime(2026, 6, 2, 2, 30, 0)        # 35 min before the first sample: inside the lead
    mid_boot = datetime(2026, 6, 2, 3, 6, 30)         # between two samples
    later_boot = datetime(2026, 6, 3, 12, 0, 0)       # after the last sample
    db.add_all(
        [
            Metrics(frame_id=frame.id, timestamp=datetime(2026, 6, 2, 3, 5, 0), metrics={"load": [0.1]}),
            Metrics(frame_id=frame.id, timestamp=datetime(2026, 6, 2, 3, 6, 0), metrics={"load": [0.2]}),
            Metrics(frame_id=frame.id, timestamp=datetime(2026, 6, 2, 3, 7, 0), metrics={"load": [0.3]}),
        ]
        + [
            Log(frame_id=frame.id, type='webhook', line=json.dumps({"event": "bootup"}), timestamp=stamp)
            for stamp in (old_boot, lead_boot, mid_boot, later_boot)
        ]
        # Not a boot: must never be parsed into a marker, and the marker query
        # must not select it (it is not a webhook line).
        + [Log(frame_id=frame.id, type='stdout', line='{"event": "bootup"}', timestamp=mid_boot)]
    )
    db.commit()

    selects: list[str] = []
    from sqlalchemy import event
    from app.database import engine

    def record(conn, cursor, statement, parameters, context, executemany):
        if "FROM log" in statement:
            selects.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        response = await async_client.get(f'/api/frames/{frame.id}/metrics')
        recent = await async_client.get(f'/api/frames/{frame.id}/metrics/recent?since=2026-06-02T03:06:10Z')
        without = await async_client.get(f'/api/frames/{frame.id}/metrics?reboots=0')
    finally:
        event.remove(engine, "before_cursor_execute", record)

    assert response.status_code == 200
    stamps = [marker['timestamp'] for marker in response.json()['reboots']]
    assert stamps == [
        lead_boot.replace(tzinfo=timezone.utc).isoformat(),
        mid_boot.replace(tzinfo=timezone.utc).isoformat(),
    ]
    assert recent.status_code == 200
    assert [marker['timestamp'] for marker in recent.json()['reboots']] == [
        mid_boot.replace(tzinfo=timezone.utc).isoformat(),
    ]
    assert without.status_code == 200
    assert without.json()['reboots'] == []
    assert len(without.json()['metrics']) == 3

    # Every log query the markers ran was bounded: filtered to webhook lines
    # or to one boot's context window, and LIMITed.
    assert selects, "the markers should have queried the log table"
    assert all("LIMIT" in statement.upper() for statement in selects), selects
    assert frames_module.REBOOT_MARKERS_MAX >= 1


@pytest.mark.asyncio
async def test_api_frame_metrics_reboot_markers_never_exceed_the_marker_cap(async_client, db, redis, monkeypatch):
    from app.api import frames as frames_module

    monkeypatch.setattr(frames_module, "REBOOT_MARKERS_MAX", 3)
    frame = await new_frame(db, redis, 'ManyRebootsFrame', 'localhost', 'localhost')
    db.add_all(
        Log(
            frame_id=frame.id,
            type='webhook',
            line=json.dumps({"event": "bootup"}),
            timestamp=datetime(2026, 6, 2, 3, 0, 0) + timedelta(minutes=index),
        )
        for index in range(10)
    )
    db.commit()

    response = await async_client.get(f'/api/frames/{frame.id}/metrics')

    assert response.status_code == 200
    stamps = [marker['timestamp'] for marker in response.json()['reboots']]
    # The newest three, oldest first.
    assert stamps == [
        (datetime(2026, 6, 2, 3, 0, 0) + timedelta(minutes=index)).replace(tzinfo=timezone.utc).isoformat()
        for index in (7, 8, 9)
    ]


# ---------------------------------------------------------------------------
# Assets: a folder at a time, and thumbnails over the admin API
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_api_frame_assets_folder_runs_a_bounded_find_over_ssh(async_client, db, redis):
    frame = await new_frame(db, redis, 'FolderAssetsFrame', 'localhost', 'localhost')
    commands: list[str] = []

    async def fake_exec(db_, redis_, frame_, ssh, command, output=None, **kwargs):
        commands.append(command)
        output.extend([
            "directory|4096|1000|/srv/assets/photos/trip",
            "regular file|123|2000|/srv/assets/photos/cat.jpg",
            "regular file|45|2001|/srv/assets/photos/cat.jpg.frameos.json",
            "",
        ])
        return 0

    with patch("app.api.frames.get_ssh_connection", new=AsyncMock(return_value=object())), patch(
        "app.api.frames.remove_ssh_connection", new=AsyncMock()
    ), patch("app.api.frames.exec_command", new=AsyncMock(side_effect=fake_exec)), patch(
        "app.api.frames._load_frame_assets", new=AsyncMock()
    ) as load_all:
        response = await async_client.get(f'/api/frames/{frame.id}/assets?folder=photos')

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["folder"] == "photos"
    assert [a["path"] for a in payload["assets"]] == [
        "/srv/assets/photos/cat.jpg",
        "/srv/assets/photos/cat.jpg.frameos.json",
        "/srv/assets/photos/trip",
    ]
    assert payload["assets"][2]["is_dir"] is True
    # The whole tree is never walked for one folder.
    load_all.assert_not_awaited()
    assert len(commands) == 1
    assert commands[0].startswith("find /srv/assets/photos -mindepth 1 -maxdepth 1 ")

    # The root is "" and a folder outside the assets directory is refused.
    with patch("app.api.frames.get_ssh_connection", new=AsyncMock(return_value=object())), patch(
        "app.api.frames.remove_ssh_connection", new=AsyncMock()
    ), patch("app.api.frames.exec_command", new=AsyncMock(side_effect=fake_exec)):
        response = await async_client.get(f'/api/frames/{frame.id}/assets?folder=')
    assert response.status_code == 200
    assert commands[-1].startswith("find /srv/assets -mindepth 1 -maxdepth 1 ")
    response = await async_client.get(f'/api/frames/{frame.id}/assets?folder=../etc')
    assert response.status_code == 400


@pytest.mark.asyncio
async def test_api_frame_assets_folder_cuts_the_folder_out_of_a_device_listing(async_client, db, redis):
    frame = await new_frame(db, redis, 'FolderDeviceFrame', 'localhost', 'localhost')
    listing = AssetListing(assets=[
        {"path": "/srv/assets/fonts", "size": 0, "mtime": 1, "is_dir": True},
        {"path": "/srv/assets/photos", "size": 0, "mtime": 1, "is_dir": True},
        {"path": "/srv/assets/photos/cat.jpg", "size": 5, "mtime": 2, "is_dir": False},
        {"path": "/srv/assets/photos/trip", "size": 0, "mtime": 1, "is_dir": True},
        {"path": "/srv/assets/photos/trip/beach.jpg", "size": 7, "mtime": 2, "is_dir": False},
    ])
    with patch("app.api.frames._use_remote", new=AsyncMock(return_value=True)), patch(
        "app.api.frames._load_frame_assets", new=AsyncMock(return_value=listing)
    ):
        root = await async_client.get(f'/api/frames/{frame.id}/assets?folder=')
        photos = await async_client.get(f'/api/frames/{frame.id}/assets?folder=photos')
    assert [a["path"] for a in root.json()["assets"]] == ["/srv/assets/fonts", "/srv/assets/photos"]
    assert [a["path"] for a in photos.json()["assets"]] == ["/srv/assets/photos/cat.jpg", "/srv/assets/photos/trip"]
    assert photos.json()["folder"] == "photos"


@pytest.mark.asyncio
async def test_api_frame_asset_thumb_asks_the_runtime_over_the_admin_api(async_client, db, redis):
    frame = await new_frame(db, redis, 'ThumbFrame', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    db.add(frame)
    db.commit()
    calls: list[str] = []

    async def mock_fetch(frame_obj, redis_obj, *, path, method='GET', body=None, headers=None, timeout=None):
        calls.append(path)
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        assert headers and 'Cookie' in headers
        assert path == '/api/frames/1/asset?path=photos%2Fcat.jpg&thumb=1'
        return 200, b'PNG-THUMB', {'content-type': 'image/png'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)), patch(
        'app.utils.admin_api_assets._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)
    ), patch('app.api.frames.get_ssh_connection', new=AsyncMock(side_effect=AssertionError('no SSH for a thumbnail'))):
        response = await async_client.get(
            f'/api/projects/{async_client.project_id}/frames/{frame.id}/asset?path=photos/cat.jpg&thumb=1'
        )

    assert response.status_code == 200, response.text
    assert response.content == b'PNG-THUMB'
    assert response.headers['content-type'] == 'image/png'
    assert calls[-1] == '/api/frames/1/asset?path=photos%2Fcat.jpg&thumb=1'


@pytest.mark.asyncio
async def test_api_frame_asset_thumb_falls_back_to_ssh_when_the_admin_api_is_down(async_client, db, redis):
    frame = await new_frame(db, redis, 'ThumbFallbackFrame', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    db.add(frame)
    db.commit()
    original = io.BytesIO()
    Image.new('RGB', (40, 30), (10, 20, 30)).save(original, format='PNG')

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=ConnectionError('refused'))), patch(
        'app.utils.admin_api_assets._fetch_frame_http_bytes', new=AsyncMock(side_effect=ConnectionError('refused'))
    ), patch('app.api.frames._remote_file_md5', new=AsyncMock(return_value=('abc123', True))), patch(
        'app.api.frames._remote_download_file', new=AsyncMock(return_value=original.getvalue())
    ):
        await redis.delete('asset:thumb:png:abc123', '/srv/assets/photos/cat.png')
        response = await async_client.get(
            f'/api/projects/{async_client.project_id}/frames/{frame.id}/asset?path=photos/cat.png&thumb=1'
        )

    assert response.status_code == 200, response.text
    assert response.headers['content-type'] == 'image/png'
    with Image.open(io.BytesIO(response.content)) as thumbnail:
        assert thumbnail.format == 'PNG'


@pytest.mark.asyncio
async def test_api_frame_asset_thumb_without_an_admin_session_goes_straight_to_ssh(async_client, db, redis):
    frame = await new_frame(db, redis, 'ThumbSshFrame', 'localhost', 'localhost')
    await redis.delete('asset-md5:/srv/assets/photos/cat.png', 'asset:thumb:png:def456')
    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=AssertionError('no admin API'))), patch(
        'app.api.frames._remote_file_md5', new=AsyncMock(return_value=('def456', True))
    ), patch('app.api.frames._remote_download_file', new=AsyncMock(side_effect=[Exception('no cached thumb'), b'x'])), patch(
        'app.api.frames.render_thumbnail_png', new=lambda data: b'PNG-FROM-ORIGINAL'
    ):
        response = await async_client.get(
            f'/api/projects/{async_client.project_id}/frames/{frame.id}/asset?path=photos/cat.png&thumb=1'
        )
    assert response.status_code == 200, response.text
    assert response.content == b'PNG-FROM-ORIGINAL'


@pytest.mark.asyncio
async def test_api_frame_assets_folder_prefers_the_admin_api_and_cuts_an_old_runtimes_full_listing(
    async_client, db, redis
):
    frame = await new_frame(db, redis, 'FolderAdminFrame', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    db.add(frame)
    db.commit()
    paths: list[str] = []

    async def mock_fetch(frame_obj, redis_obj, *, path, method='GET', body=None, headers=None, timeout=None):
        paths.append(path)
        if path == '/api/admin/login':
            return _sync_admin_login_response()
        assert headers and 'Cookie' in headers
        assert path == '/api/frames/1/assets?folder=photos'
        # A runtime from before `folder=`: everything, absolute paths.
        return 200, json.dumps({'assets': [
            {'path': '/srv/assets/fonts', 'size': 0, 'mtime': 1, 'is_dir': True},
            {'path': '/srv/assets/photos', 'size': 0, 'mtime': 1, 'is_dir': True},
            {'path': '/srv/assets/photos/cat.jpg', 'size': 5, 'mtime': 2, 'is_dir': False},
            {'path': '/srv/assets/photos/trip', 'size': 0, 'mtime': 1, 'is_dir': True},
            {'path': '/srv/assets/photos/trip/beach.jpg', 'size': 7, 'mtime': 2, 'is_dir': False},
        ]}).encode(), {'content-type': 'application/json'}

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)), patch(
        'app.utils.admin_api_assets._fetch_frame_http_bytes', new=AsyncMock(side_effect=mock_fetch)
    ), patch('app.api.frames.get_ssh_connection', new=AsyncMock(side_effect=AssertionError('no SSH for a listing'))):
        response = await async_client.get(f'/api/frames/{frame.id}/assets?folder=photos')

    assert response.status_code == 200, response.text
    assert [a['path'] for a in response.json()['assets']] == ['/srv/assets/photos/cat.jpg', '/srv/assets/photos/trip']
    assert paths[-1] == '/api/frames/1/assets?folder=photos'


@pytest.mark.asyncio
async def test_api_frame_assets_folder_falls_back_to_ssh_when_the_admin_api_is_down(async_client, db, redis):
    frame = await new_frame(db, redis, 'FolderFallbackFrame', 'localhost', 'localhost')
    frame.frame_admin_auth = {'enabled': True, 'user': 'admin', 'pass': 'secret'}
    db.add(frame)
    db.commit()

    async def fake_exec(db_, redis_, frame_, ssh, command, output=None, **kwargs):
        output.append("regular file|5|2|/srv/assets/photos/cat.jpg")
        return 0

    with patch('app.api.frames._fetch_frame_http_bytes', new=AsyncMock(side_effect=ConnectionError('refused'))), patch(
        'app.utils.admin_api_assets._fetch_frame_http_bytes', new=AsyncMock(side_effect=ConnectionError('refused'))
    ), patch('app.api.frames.get_ssh_connection', new=AsyncMock(return_value=object())), patch(
        'app.api.frames.remove_ssh_connection', new=AsyncMock()
    ), patch('app.api.frames.exec_command', new=AsyncMock(side_effect=fake_exec)):
        response = await async_client.get(f'/api/frames/{frame.id}/assets?folder=photos')

    assert response.status_code == 200, response.text
    assert [a['path'] for a in response.json()['assets']] == ['/srv/assets/photos/cat.jpg']


@pytest.mark.asyncio
async def test_api_frames_carry_the_firmware_update_and_the_queued_verbs(async_client, db, redis):
    """The two fields the shared workspace reads to say "updating firmware
    42%" / "update queued" on a backend frame, as it does on a cloud one.
    Both ride the response model (which drops what it does not list)."""
    from app.utils.frame_commands import enqueue_frame_command

    frame = await new_frame(db, redis, 'OtaFrame', 'localhost', 'localhost')
    frame.mode = 'embedded'
    frame.embedded = {'platform': 'esp32-s3'}
    frame.firmware_update = {
        'at': '2026-10-12T09:30:00+00:00',
        'detail': '1048576/2500000',
        'plane': 'backend',
        'status': 'progress',
        'version': '2026.10.6',
    }
    db.add(frame)
    db.commit()
    enqueue_frame_command(db, frame, 'notify_update_available', detail='2026.10.6')

    response = await async_client.get('/api/frames')
    assert response.status_code == 200
    listed = response.json()['frames'][0]
    assert listed['firmware_update'] == frame.firmware_update
    assert listed['pending_command_types'] == ['notify_update_available']

    response = await async_client.get(f'/api/frames/{frame.id}')
    assert response.status_code == 200
    got = response.json()['frame']
    assert got['firmware_update'] == frame.firmware_update
    assert got['pending_command_types'] == ['notify_update_available']

    # The deploy baseline the planner stores never carries the telemetry.
    plain = await new_frame(db, redis, 'PlainFrame', 'localhost', 'localhost')
    response = await async_client.get(f'/api/frames/{plain.id}')
    assert response.json()['frame']['pending_command_types'] == []
    assert response.json()['frame']['firmware_update'] is None



@pytest.mark.asyncio
async def test_an_imported_frame_goes_through_the_settings_forms_checks(async_client, db):
    """A frame file is somebody's JSON: the import applies what the settings
    form's save applies, and what a device reported about itself is never
    taken from it."""
    base = {"name": "Imported", "frame_host": "10.0.0.9", "server_host": "10.0.0.2"}
    refused = [
        # A reboot schedule becomes a root cron line.
        {"reboot": {"enabled": "true", "crontab": "* * * * * root id\n* * * * *"}},
        # The assets folder must be inside the asset roots.
        {"assets_path": "/etc"},
    ]
    for extra in refused:
        response = await async_client.post("/api/frames/import", json={**base, **extra})
        assert response.status_code == 400, (extra, response.text)
    assert db.query(Frame).filter(Frame.name == "Imported").count() == 0

    response = await async_client.post("/api/frames/import", json={
        **base,
        "server_host": "https://backend.local:8443",
        "embedded": {"platform": "esp32-s3", "lastBoot": {"ip": "203.0.113.9"}, "storage": {"x": 1}},
        "https_proxy": {"enable": True, "port": "99999"},
    })
    assert response.status_code == 200, response.text
    frame = db.get(Frame, response.json()["frame"]["id"])
    assert (frame.server_host, frame.server_port, frame.server_scheme) == ("backend.local", 8443, "https")
    assert "lastBoot" not in (frame.embedded or {}) and "storage" not in (frame.embedded or {})
    assert frame.https_proxy["port"] == 8443
