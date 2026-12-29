from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import textwrap
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SETUP_SCRIPT = ROOT / "scripts" / "frameos-setup.sh"
BASE_IMAGE = os.environ.get("FRAMEOS_SETUP_TEST_IMAGE", "python:3.12-slim-bookworm")
# The installer verifies the release signature with the openssl CLI, which
# the slim Python image lacks; the tests run in a derived image that adds it
# (built once per run, cached by Docker afterwards).
IMAGE = "frameos-setup-test:openssl"
VERSION = "2026.6.8"
TARGET = "debian-bookworm-amd64"


def _openssl() -> str | None:
    """An OpenSSL 3 (or 1.1) CLI on the host, for signing the fake release:
    LibreSSL (macOS's default) has no `pkeyutl -rawin`."""
    for candidate in [
        shutil.which("openssl"),
        "/opt/homebrew/opt/openssl@3/bin/openssl",
        "/usr/local/opt/openssl@3/bin/openssl",
    ]:
        if candidate and Path(candidate).is_file():
            version = subprocess.run([candidate, "version"], capture_output=True, text=True).stdout
            if version.startswith("OpenSSL 3") or version.startswith("OpenSSL 1.1"):
                return candidate
    return None


def _ensure_test_image() -> None:
    exists = subprocess.run(
        ["docker", "image", "inspect", IMAGE], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    if exists.returncode == 0:
        return
    dockerfile = f"FROM {BASE_IMAGE}\nRUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*\n"
    subprocess.run(
        ["docker", "build", "--platform", "linux/amd64", "-t", IMAGE, "-"],
        input=dockerfile.encode("utf-8"),
        check=True,
        stdout=subprocess.DEVNULL,
    )


class FrameOSSetupScriptTest(unittest.TestCase):
    def setUp(self) -> None:
        if not shutil.which("docker"):
            self.skipTest("docker is required for setup script container tests")
        docker_info = subprocess.run(
            ["docker", "info"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if docker_info.returncode != 0:
            self.skipTest("docker daemon is required for setup script container tests")
        self.openssl = _openssl()
        if self.openssl is None:
            self.skipTest("an OpenSSL 3 CLI is required to sign the fake release")
        _ensure_test_image()
        self.tmp = tempfile.TemporaryDirectory(prefix="frameos-setup-test-")
        self.tmp_path = Path(self.tmp.name)
        self.releases_dir = self.tmp_path / "releases"
        self.out_dir = self.tmp_path / "out"
        self._write_fake_release_archive()
        self._write_stubs()

    def tearDown(self) -> None:
        self._restore_tmp_permissions()
        self.tmp.cleanup()

    def test_standalone_install_writes_frame_json_and_starts_frameos_only(self) -> None:
        result = self._run_setup(
            {
                "FRAMEOS_NAME": "Standalone Frame",
                "FRAMEOS_DEVICE": "waveshare.EPD_7in3e",
                "FRAMEOS_WIDTH": "800",
                "FRAMEOS_HEIGHT": "480",
                "FRAMEOS_ROTATE": "90",
                "FRAMEOS_FRAME_PORT": "8787",
                "FRAMEOS_TIME_ZONE": "Europe/Brussels",
                "FRAMEOS_ADMIN_AUTH_ENABLED": "true",
                "FRAMEOS_ADMIN_USER": "admin",
                "FRAMEOS_ADMIN_PASSWORD": "admin-secret",
                "FRAMEOS_BACKEND_ENABLED": "false",
                "FRAMEOS_FRAME_ACCESS_KEY": "local-access-key",
                "FRAMEOS_NETWORK_CHECK": "false",
                "FRAMEOS_WIFI_HOTSPOT": "disabled",
                "FRAMEOS_SAVE_ASSETS": "true",
            }
        )

        self.assertIn("Backend: not configured; FrameOS will run standalone.", result.stdout)
        frame_json = self._installed_frame_json()
        self.assertEqual(frame_json["name"], "Standalone Frame")
        self.assertEqual(frame_json["device"], "waveshare.EPD_7in3e")
        self.assertEqual(frame_json["width"], 800)
        self.assertEqual(frame_json["height"], 480)
        self.assertEqual(frame_json["rotate"], 90)
        self.assertNotIn("interval", frame_json)  # a frame renders on its scenes' intervals
        self.assertEqual(frame_json["metricsInterval"], 60.0)
        self.assertEqual(frame_json["timeZone"], "Europe/Brussels")
        self.assertEqual(frame_json["frameAdminAuth"], {
            "enabled": True,
            "user": "admin",
            "pass": "admin-secret",
        })
        self.assertEqual(frame_json["agent"]["agentEnabled"], False)
        self.assertEqual(frame_json["agent"]["agentRunCommands"], False)
        self.assertEqual(frame_json["serverSendLogs"], False)

        systemctl_calls = self._stub_log("systemctl.log")
        self.assertIn("enable frameos.service", systemctl_calls)
        self.assertIn("restart --no-block frameos.service", systemctl_calls)
        self.assertIn("disable --now frameos-remote.service", systemctl_calls)
        self.assertNotIn("restart frameos-remote.service", systemctl_calls)

        checks = self._container_checks()
        self.assertTrue(checks["frameos_service_installed"])
        self.assertFalse(checks["agent_service_installed"])
        service = self._installed_frameos_service()
        self.assertIn("Type=notify", service)
        self.assertIn("TimeoutStartSec=300", service)
        self.assertIn("WatchdogSec=900", service)
        self.assertRegex(service, r"MemoryHigh=\d+K")
        self.assertRegex(service, r"MemoryMax=\d+K")
        self.assertIn("MemorySwapMax=64M", service)
        self.assertIn("ExecStopPost=-+/bin/sh -lc 'mkdir -p \"/tmp/out/srv/frameos/runtime\"", service)
        self.assertIn("/tmp/out/srv/frameos/runtime/frameos-last-exit", service)
        self.assertNotIn("TTYPath=/dev/tty1", service)

    def test_old_release_binary_gets_a_simple_service_type(self) -> None:
        # Releases before 2026.6.14 never send READY=1. With Type=notify,
        # systemd would time the start out after five minutes and kill a
        # perfectly healthy frame — after every restart, forever. The installer
        # probes the binary for NOTIFY_SOCKET and falls back to Type=simple.
        self._write_fake_release_archive(notify_capable=False)
        self._run_setup(
            {
                "FRAMEOS_NAME": "Old Release Frame",
                "FRAMEOS_DEVICE": "web_only",
                "FRAMEOS_WIDTH": "800",
                "FRAMEOS_HEIGHT": "480",
                "FRAMEOS_FRAME_PORT": "8787",
                "FRAMEOS_BACKEND_ENABLED": "false",
                "FRAMEOS_FRAME_ACCESS_KEY": "local-access-key",
                "FRAMEOS_NETWORK_CHECK": "false",
                "FRAMEOS_WIFI_HOTSPOT": "disabled",
                "FRAMEOS_SAVE_ASSETS": "true",
            }
        )
        service = self._installed_frameos_service()
        self.assertIn("Type=simple", service)
        self.assertNotIn("Type=notify", service)
        self.assertNotIn("WatchdogSec", service)
        self.assertNotIn("TimeoutStartSec", service)

    def test_framebuffer_install_claims_tty1(self) -> None:
        self._run_setup(
            {
                "FRAMEOS_NAME": "Framebuffer Frame",
                "FRAMEOS_DEVICE": "framebuffer",
                "FRAMEOS_WIDTH": "1920",
                "FRAMEOS_HEIGHT": "1080",
                "FRAMEOS_FRAME_PORT": "8787",
                "FRAMEOS_BACKEND_ENABLED": "false",
                "FRAMEOS_FRAME_ACCESS_KEY": "local-access-key",
                "FRAMEOS_NETWORK_CHECK": "false",
                "FRAMEOS_WIFI_HOTSPOT": "disabled",
            }
        )

        service = self._installed_frameos_service()
        self.assertIn("After=network.target getty@tty1.service", service)
        self.assertIn("Conflicts=getty@tty1.service", service)
        self.assertIn("RestartSec=5", service)
        self.assertIn("Type=notify", service)
        self.assertIn("TimeoutStartSec=300", service)
        self.assertIn("WatchdogSec=900", service)
        self.assertRegex(service, r"MemoryHigh=\d+K")
        self.assertRegex(service, r"MemoryMax=\d+K")
        self.assertIn("MemorySwapMax=64M", service)
        self.assertIn("ExecStopPost=-+/bin/sh -lc 'mkdir -p \"/tmp/out/srv/frameos/runtime\"", service)
        self.assertIn("/tmp/out/srv/frameos/runtime/frameos-last-exit", service)
        self.assertIn("TTYPath=/dev/tty1", service)
        self.assertIn("StandardInput=tty-force", service)
        self.assertIn("TTYReset=yes", service)
        self.assertIn(
            "ExecStopPost=-+/bin/systemd-run --quiet --collect --on-active=10 /bin/sh -lc '/bin/systemctl show -p ActiveState --value frameos.service 2>/dev/null | /bin/grep -xq -e active -e activating -e reloading && exit 0; /bin/systemctl reset-failed getty@tty1.service; /bin/systemctl start getty@tty1.service'",
            service,
        )
        self.assertNotIn("--on-active=3 /bin/systemctl reset-failed getty@tty1.service", service)
        self.assertNotIn("--on-active=4 /bin/systemctl start getty@tty1.service", service)
        self.assertNotIn("python3 -c", service)
        self.assertNotIn("TTYVHangup=yes", service)
        self.assertNotIn("TTYVTDisallocate=yes", service)

    def test_photopainter_install_writes_waveshare_pin_overrides(self) -> None:
        self._run_setup(
            {
                "FRAMEOS_NAME": "PhotoPainter Frame",
                "FRAMEOS_DEVICE": "waveshare.rpi_zero_photopainter_7in3e",
                "FRAMEOS_WIDTH": "800",
                "FRAMEOS_HEIGHT": "480",
                "FRAMEOS_FRAME_PORT": "8787",
                "FRAMEOS_BACKEND_ENABLED": "false",
                "FRAMEOS_FRAME_ACCESS_KEY": "local-access-key",
                "FRAMEOS_NETWORK_CHECK": "false",
                "FRAMEOS_WIFI_HOTSPOT": "disabled",
            }
        )

        frame_json = self._installed_frame_json()
        self.assertEqual(frame_json["device"], "waveshare.rpi_zero_photopainter_7in3e")
        self.assertEqual(frame_json["width"], 800)
        self.assertEqual(frame_json["height"], 480)
        self.assertEqual(frame_json["deviceConfig"]["pins"], {
            "rst": 17,
            "dc": 25,
            "cs": 8,
            "busy": 24,
            "sclk": 11,
            "mosi": 10,
            "pwr": 27,
        })
        self.assertEqual(frame_json["gpioButtons"], [])

    def test_existing_frame_json_defaults_enable_backend_agent(self) -> None:
        existing_dir = self.out_dir / "srv" / "frameos" / "current"
        existing_dir.mkdir(parents=True)
        (existing_dir / "frame.json").write_text(
            json.dumps(
                {
                    "name": "Existing Frame",
                    "device": "web_only",
                    "width": 1024,
                    "height": 600,
                    "framePort": 8888,
                    "frameAccessKey": "existing-access",
                    "frameAdminAuth": {
                        "enabled": True,
                        "user": "owner",
                        "pass": "existing-admin-pass",
                    },
                    "serverHost": "backend.example",
                    "serverPort": 9443,
                    "serverApiKey": "server-api-key",
                    "serverSendLogs": True,
                    "agent": {
                        "agentEnabled": True,
                        "agentRunCommands": True,
                        "agentSharedSecret": "agent-shared-secret",
                    },
                    "network": {
                        "networkCheck": True,
                        "wifiHotspot": "bootOnly",
                        "wifiHotspotSsid": "Existing-Setup",
                        "wifiHotspotPassword": "existing-wifi-pass",
                    },
                    "schedule": {"events": [{"id": "keep-me"}]},
                }
            )
            + "\n",
            encoding="utf-8",
        )

        result = self._run_setup({})

        self.assertIn("Backend: http://backend.example:9443", result.stdout)
        frame_json = self._installed_frame_json()
        self.assertEqual(frame_json["name"], "Existing Frame")
        self.assertEqual(frame_json["device"], "web_only")
        self.assertEqual(frame_json["framePort"], 8888)
        self.assertEqual(frame_json["frameAccessKey"], "existing-access")
        self.assertEqual(frame_json["frameAdminAuth"]["pass"], "existing-admin-pass")
        self.assertEqual(frame_json["serverHost"], "backend.example")
        self.assertEqual(frame_json["serverPort"], 9443)
        # No serverScheme in the old config and 9443 is not a TLS port, so the
        # prompt defaults to plain http and the answer is written out explicitly.
        self.assertEqual(frame_json["serverScheme"], "http")
        self.assertEqual(frame_json["serverApiKey"], "server-api-key")
        self.assertEqual(frame_json["serverSendLogs"], True)
        self.assertEqual(frame_json["agent"], {
            "agentEnabled": True,
            "agentRunCommands": True,
            "agentSharedSecret": "agent-shared-secret",
        })
        self.assertEqual(frame_json["network"]["wifiHotspot"], "bootOnly")
        self.assertEqual(frame_json["schedule"], {"events": [{"id": "keep-me"}]})

        systemctl_calls = self._stub_log("systemctl.log")
        self.assertIn("enable frameos-remote.service", systemctl_calls)
        self.assertIn("restart --no-block frameos-remote.service", systemctl_calls)

        checks = self._container_checks()
        self.assertTrue(checks["frameos_service_installed"])
        self.assertTrue(checks["agent_service_installed"])

    def test_cloud_claim_token_writes_pending_enrollment_and_disables_backend(self) -> None:
        result = self._run_setup(
            {
                "FRAMEOS_NAME": "Cloud Frame",
                "FRAMEOS_DEVICE": "web_only",
                "FRAMEOS_WIDTH": "800",
                "FRAMEOS_HEIGHT": "480",
                "FRAMEOS_FRAME_PORT": "8787",
                "FRAMEOS_ADMIN_AUTH_ENABLED": "true",
                "FRAMEOS_ADMIN_USER": "admin",
                "FRAMEOS_ADMIN_PASSWORD": "admin-secret",
                "FRAMEOS_FRAME_ACCESS_KEY": "local-access-key",
                "FRAMEOS_NETWORK_CHECK": "false",
                "FRAMEOS_WIFI_HOTSPOT": "disabled",
                # Deliberately NOT setting FRAMEOS_BACKEND_ENABLED: the claim
                # token must force it off without prompting.
                "FRAMEOS_CLAIM_TOKEN": "FRCT_test-claim-token",
                "FRAMEOS_CLOUD_URL": "https://cloud.example/",
            }
        )

        self.assertIn("Cloud: enrolling with https://cloud.example", result.stdout)
        self.assertIn("appears as PENDING in your account", result.stdout)

        frame_json = self._installed_frame_json()
        self.assertEqual(frame_json["agent"]["agentEnabled"], False)
        self.assertEqual(frame_json["serverHost"], "")
        self.assertEqual(frame_json["serverSendLogs"], False)

        # The state dir is 0700 and chowned to the in-container service user;
        # on a Linux host the test user can't traverse it until ownership is
        # restored. chown keeps the modes, so the assertions below still hold.
        self._restore_tmp_permissions()

        releases = sorted((self.out_dir / "srv" / "frameos" / "releases").glob("release_setup_*"))
        self.assertEqual(len(releases), 1)
        state_dir = releases[0] / "state"
        pending_path = state_dir / "cloud_enroll_pending.json"
        self.assertTrue(pending_path.is_file())
        pending = json.loads(pending_path.read_text(encoding="utf-8"))
        self.assertEqual(pending, {
            "claim_token": "FRCT_test-claim-token",
            # Trailing slash is stripped so the runtime's URL joining is safe.
            "provider_url": "https://cloud.example",
            "name": "Cloud Frame",
        })
        self.assertEqual(os.stat(state_dir).st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(pending_path).st_mode & 0o777, 0o600)

        systemctl_calls = self._stub_log("systemctl.log")
        self.assertIn("restart --no-block frameos.service", systemctl_calls)
        self.assertNotIn("restart frameos-remote.service", systemctl_calls)

    def test_install_hands_the_terminal_back_and_links_to_the_account(self) -> None:
        # frameos.service is Type=notify with TimeoutStartSec=300, so a plain
        # `systemctl restart` blocks until the new instance signals readiness —
        # up to five minutes of silence, which reads as a hung installer, and is
        # worst on a box already running FrameOS where the old instance still
        # holds the admin port. The start must be queued, not waited on.
        result = self._run_setup(
            {
                "FRAMEOS_CLAIM_TOKEN": "FRCT_unattended",
                "FRAMEOS_CLOUD_URL": "https://cloud.example",
                "FRAMEOS_NETWORK_CHECK": "false",
                "FRAMEOS_WIFI_HOTSPOT": "disabled",
            }
        )

        systemctl_calls = self._stub_log("systemctl.log")
        self.assertIn("restart --no-block frameos.service", systemctl_calls)

        # And the summary has to say where the frame turns up, since enrollment
        # only happens once the service is running — the user is otherwise left
        # with a finished install and no idea what to look at.
        self.assertIn("Cloud: enrolling with https://cloud.example", result.stdout)
        self.assertIn("https://cloud.example/frames", result.stdout)

        frame_json = self._installed_frame_json()
        self.assertTrue(frame_json["name"])
        self.assertTrue(frame_json["device"])
        self.assertEqual(frame_json["serverHost"], "")

    def test_prompts_are_asked_unless_unattended_is_requested(self) -> None:
        # A claim token does NOT imply unattended: a cloud install is still a
        # person at a terminal choosing a display and an admin password, and
        # reading /dev/tty works there even though stdin is the curl pipe.
        # Only FRAMEOS_UNATTENDED suppresses the questions.
        script = (ROOT / "scripts" / "frameos-setup.sh").read_text(encoding="utf-8")
        self.assertIn('case "$(printf \'%s\' "${FRAMEOS_UNATTENDED:-}"', script)
        self.assertNotIn("FRAMEOS_INTERACTIVE", script)

    def test_cloud_claim_token_refuses_explicit_backend(self) -> None:
        result = self._run_setup(
            {
                "FRAMEOS_NAME": "Conflicted Frame",
                "FRAMEOS_DEVICE": "web_only",
                "FRAMEOS_CLAIM_TOKEN": "FRCT_test-claim-token",
                "FRAMEOS_BACKEND_ENABLED": "true",
            },
            expect_failure=True,
        )
        self.assertIn("exactly one control plane", result.stdout + result.stderr)
        # Nothing was installed.
        self.assertFalse((self.out_dir / "srv" / "frameos" / "releases").exists())

    def test_cloud_claim_token_refuses_alternative_truthy_backend_spellings(self) -> None:
        # "True"/"on" used to be silently coerced to "false" instead of dying:
        # the point of the check is to refuse two control planes loudly.
        for truthy in ("True", "on", "YES"):
            with self.subTest(truthy=truthy):
                result = self._run_setup(
                    {
                        "FRAMEOS_NAME": "Conflicted Frame",
                        "FRAMEOS_DEVICE": "web_only",
                        "FRAMEOS_CLAIM_TOKEN": "FRCT_test-claim-token",
                        "FRAMEOS_BACKEND_ENABLED": truthy,
                    },
                    expect_failure=True,
                )
                self.assertIn("exactly one control plane", result.stdout + result.stderr)
                self.assertFalse((self.out_dir / "srv" / "frameos" / "releases").exists())

    def test_cloud_url_must_be_an_http_origin(self) -> None:
        result = self._run_setup(
            {
                "FRAMEOS_NAME": "Bad URL Frame",
                "FRAMEOS_DEVICE": "web_only",
                "FRAMEOS_CLAIM_TOKEN": "FRCT_test-claim-token",
                "FRAMEOS_CLOUD_URL": "cloud.example",
            },
            expect_failure=True,
        )
        self.assertIn("FRAMEOS_CLOUD_URL must be an http(s) origin", result.stdout + result.stderr)
        self.assertFalse((self.out_dir / "srv" / "frameos" / "releases").exists())

    def test_plain_http_cloud_url_warns_but_installs(self) -> None:
        result = self._run_setup(
            {
                "FRAMEOS_NAME": "Local Cloud Frame",
                "FRAMEOS_DEVICE": "web_only",
                "FRAMEOS_WIDTH": "800",
                "FRAMEOS_HEIGHT": "480",
                "FRAMEOS_FRAME_PORT": "8787",
                "FRAMEOS_FRAME_ACCESS_KEY": "local-access-key",
                "FRAMEOS_NETWORK_CHECK": "false",
                "FRAMEOS_WIFI_HOTSPOT": "disabled",
                "FRAMEOS_CLAIM_TOKEN": "FRCT_test-claim-token",
                "FRAMEOS_CLOUD_URL": "http://localhost:3000",
            }
        )

        self.assertIn("plain http", result.stdout + result.stderr)
        self._restore_tmp_permissions()
        releases = sorted((self.out_dir / "srv" / "frameos" / "releases").glob("release_setup_*"))
        self.assertEqual(len(releases), 1)
        pending = json.loads(
            (releases[0] / "state" / "cloud_enroll_pending.json").read_text(encoding="utf-8")
        )
        self.assertEqual(pending["provider_url"], "http://localhost:3000")

    def test_device_menu_prints_real_newlines(self) -> None:
        menu = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--volume",
                f"{ROOT}:/repo:ro",
                "--platform",
                "linux/amd64",
                IMAGE,
                "/bin/sh",
                "-lc",
                "awk '/^copy_scene_payloads\\(\\) /{exit} {print}' /repo/scripts/frameos-setup.sh > /tmp/functions.sh "
                "&& . /tmp/functions.sh "
                "&& printf '\\n' | choose_device web_only >/tmp/device",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=90,
        )
        if menu.returncode != 0:
            self.fail(
                "device menu container failed\n"
                f"return code: {menu.returncode}\n"
                f"stdout:\n{menu.stdout}\n"
                f"stderr:\n{menu.stderr}\n"
            )
        self.assertIn("Device choices:\n  1) web_only", menu.stderr)
        self.assertIn("4) pimoroni.inky_impression_7_2025", menu.stderr)
        self.assertIn("5) pimoroni.inky_impression_13_2025", menu.stderr)
        self.assertIn("6) waveshare.EPD_7in3e", menu.stderr)
        self.assertIn("7) waveshare.EPD_13in3e", menu.stderr)
        self.assertIn("8) waveshare.EPD_7in5_V2", menu.stderr)
        self.assertIn("9) waveshare.rpi_zero_photopainter_7in3e", menu.stderr)
        self.assertNotIn("\\nDevice choices", menu.stderr)
        self.assertNotIn("custom device key\\nDevice", menu.stderr)

    def _write_fake_release_archive(self, notify_capable: bool = True) -> None:
        artifact_root = self.tmp_path / "artifact" / f"frameos-{VERSION}-{TARGET}"
        if artifact_root.exists():
            shutil.rmtree(artifact_root)
        artifact_root.mkdir(parents=True)
        (artifact_root / "metadata.json").write_text(json.dumps({"slug": TARGET}) + "\n", encoding="utf-8")
        (artifact_root / "drivers").mkdir()
        (artifact_root / "drivers" / "driver-marker").write_text("driver\n", encoding="utf-8")
        (artifact_root / "scenes").mkdir()
        (artifact_root / "scenes" / "scene-marker").write_text("scene\n", encoding="utf-8")
        (artifact_root / "vendor").mkdir()
        (artifact_root / "vendor" / "vendor-marker").write_text("vendor\n", encoding="utf-8")
        # The installer greps the binary for NOTIFY_SOCKET to decide between
        # Type=notify and Type=simple; releases since 2026.6.14 contain the
        # string, older ones don't.
        notify_marker = "# sd_notify support marker: NOTIFY_SOCKET" if notify_capable else "# no sd_notify"
        self._write_executable(
            artifact_root / "frameos",
            f"""#!/bin/sh
            {notify_marker}
            echo "$@" >> /tmp/out/frameos-binary.log
            if [ "${{1:-}}" = "setup" ]; then
              exit "${{FRAMEOS_STUB_SETUP_EXIT:-0}}"
            fi
            exit 0
            """,
        )
        self._write_executable(
            artifact_root / "frameos_remote",
            """#!/bin/sh
            echo "$@" >> /tmp/out/frameos-remote-binary.log
            exit 0
            """,
        )

        release_version_dir = self.releases_dir / f"v{VERSION}"
        release_version_dir.mkdir(parents=True, exist_ok=True)
        archive_path = release_version_dir / f"frameos-{VERSION}-{TARGET}.tar.gz"
        with tarfile.open(archive_path, "w:gz") as archive:
            archive.add(artifact_root, arcname=artifact_root.name)
        self._sign_fake_release(archive_path)

    def _sign_fake_release(self, archive_path: Path) -> None:
        """A minisign-shaped signature (prehashed Ed25519 over BLAKE2b-512)
        from a throwaway key, the way the release workflow signs — the script
        verifies it with openssl against FRAMEOS_RELEASE_SIGNING_KEY_SPKI_OVERRIDE."""
        keys = self.tmp_path / "keys"
        keys.mkdir(exist_ok=True)
        private_pem = keys / "release.key"
        public_pem = keys / "release.pub"
        if not private_pem.exists():
            subprocess.run([self.openssl, "genpkey", "-algorithm", "ed25519", "-out", str(private_pem)], check=True)
            subprocess.run([self.openssl, "pkey", "-in", str(private_pem), "-pubout", "-out", str(public_pem)], check=True)
        def sign(message: bytes) -> bytes:
            message_path = keys / "message.bin"
            message_path.write_bytes(message)
            return subprocess.run(
                [self.openssl, "pkeyutl", "-sign", "-inkey", str(private_pem), "-rawin", "-in", str(message_path)],
                check=True,
                capture_output=True,
            ).stdout

        signature = sign(hashlib.blake2b(archive_path.read_bytes(), digest_size=64).digest())
        blob = b"ED" + b"\x01" * 8 + signature
        # The trusted comment names the asset and the global signature covers
        # signature || comment (tools/sign_firmware.py): the installer refuses
        # an archive that was not signed AS the one it asked for.
        comment = f"frameos {archive_path.name}"
        (archive_path.parent / (archive_path.name + ".minisig")).write_text(
            "untrusted comment: signature from the test key\n"
            + base64.b64encode(blob).decode("ascii")
            + f"\ntrusted comment: {comment}\n"
            + base64.b64encode(sign(signature + comment.encode())).decode("ascii")
            + "\n",
            encoding="utf-8",
        )
        pem_lines = [line for line in public_pem.read_text(encoding="utf-8").splitlines() if not line.startswith("-----")]
        self.signing_key_spki = "".join(pem_lines)

    def _write_stubs(self) -> None:
        stub_dir = self.out_dir / "stubbin"
        stub_dir.mkdir(parents=True)
        self._write_executable(
            stub_dir / "curl",
            """#!/bin/sh
            destination=""
            url=""
            while [ "$#" -gt 0 ]; do
              case "$1" in
                -o)
                  destination="$2"
                  shift 2
                  ;;
                -*)
                  shift
                  ;;
                *)
                  url="$1"
                  shift
                  ;;
              esac
            done
            case "$url" in
              file://*) cp "${url#file://}" "$destination" ;;
              *) echo "unsupported test URL: $url" >&2; exit 1 ;;
            esac
            """,
        )
        self._write_executable(
            stub_dir / "apt-get",
            """#!/bin/sh
            echo "$@" >> /tmp/out/apt-get.log
            exit 0
            """,
        )
        self._write_executable(
            stub_dir / "dpkg-query",
            """#!/bin/sh
            exit 1
            """,
        )
        self._write_executable(
            stub_dir / "systemctl",
            # is-active answers like a healthy systemd would. Without it the
            # installer's post-start poll finds nothing active and burns its
            # whole timeout on every test that installs.
            """#!/bin/sh
            echo "$@" >> /tmp/out/systemctl.log
            case "$1" in
              is-active) echo active ;;
              is-failed) echo inactive ;;
            esac
            exit 0
            """,
        )

    def _run_setup(
        self, env: dict[str, str], expect_failure: bool = False
    ) -> subprocess.CompletedProcess[str]:
        merged_env = {
            "FRAMEOS_RELEASE_VERSION": VERSION,
            "FRAMEOS_RELEASE_BASE_URL": "file:///tmp/releases",
            "FRAMEOS_RELEASE_SIGNING_KEY_SPKI_OVERRIDE": self.signing_key_spki,
            "FRAMEOS_DIR": "/tmp/out/srv/frameos",
            "FRAMEOS_AGENT_DIR": "/tmp/out/srv/frameos/remote",
            "FRAMEOS_ASSETS_DIR": "/tmp/out/srv/assets",
            # A sandbox path, not one of the device's asset roots.
            "FRAMEOS_ALLOW_ANY_ASSETS_PATH": "1",
            "FRAMEOS_NETWORK_CHECK_TIMEOUT_SECONDS": "30",
            "FRAMEOS_NETWORK_CHECK_URL": "https://networkcheck.frameos.net/",
            "FRAMEOS_WIFI_HOTSPOT_TIMEOUT_SECONDS": "300",
            "FRAMEOS_MAX_HTTP_RESPONSE_BYTES": "67108864",
            "FRAMEOS_DEBUG": "false",
            "FRAMEOS_SCALING_MODE": "contain",
            "FRAMEOS_FLIP": "",
            **env,
        }
        env_args = []
        for key, value in merged_env.items():
            env_args.extend(["--env", f"{key}={value}"])

        command = (
            "PATH=/tmp/out/stubbin:$PATH /repo/scripts/frameos-setup.sh "
            "&& python3 - <<'PY'\n"
            "import json, os\n"
            "checks = {\n"
            "  'frameos_service_installed': os.path.isfile('/etc/systemd/system/frameos.service'),\n"
            "  'agent_service_installed': os.path.isfile('/etc/systemd/system/frameos-remote.service'),\n"
            "}\n"
            "open('/tmp/out/container-checks.json', 'w').write(json.dumps(checks))\n"
            "PY"
        )
        result = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--volume",
                f"{ROOT}:/repo:ro",
                "--volume",
                f"{self.releases_dir}:/tmp/releases:ro",
                "--volume",
                f"{self.out_dir}:/tmp/out",
                "--platform",
                "linux/amd64",
                *env_args,
                IMAGE,
                "/bin/sh",
                "-lc",
                command,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=90,
        )
        if expect_failure:
            if result.returncode == 0:
                self.fail(
                    "setup container unexpectedly succeeded\n"
                    f"stdout:\n{result.stdout}\n"
                    f"stderr:\n{result.stderr}\n"
                )
            return result
        if result.returncode != 0:
            self.fail(
                "setup container failed\n"
                f"return code: {result.returncode}\n"
                f"stdout:\n{result.stdout}\n"
                f"stderr:\n{result.stderr}\n"
            )
        return result

    def _installed_frame_json(self) -> dict:
        releases = sorted((self.out_dir / "srv" / "frameos" / "releases").glob("release_setup_*"))
        self.assertEqual(len(releases), 1)
        # The service user's alone (it holds the frame's keys and passwords), so
        # the test user takes it over first; chown keeps the mode.
        self._restore_tmp_permissions()
        path = releases[0] / "frame.json"
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        return json.loads(path.read_text(encoding="utf-8"))

    def _installed_frameos_service(self) -> str:
        releases = sorted((self.out_dir / "srv" / "frameos" / "releases").glob("release_setup_*"))
        self.assertEqual(len(releases), 1)
        return (releases[0] / "frameos.service").read_text(encoding="utf-8")

    def _container_checks(self) -> dict[str, bool]:
        return json.loads((self.out_dir / "container-checks.json").read_text(encoding="utf-8"))

    def _stub_log(self, name: str) -> str:
        path = self.out_dir / name
        return path.read_text(encoding="utf-8") if path.exists() else ""

    def _restore_tmp_permissions(self) -> None:
        if not shutil.which("docker") or not hasattr(self, "tmp_path"):
            return
        subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--volume",
                f"{self.tmp_path}:/tmp/frameos-setup-test",
                "--platform",
                "linux/amd64",
                "--env",
                f"HOST_UID={os.getuid()}",
                "--env",
                f"HOST_GID={os.getgid()}",
                IMAGE,
                "/bin/sh",
                "-lc",
                'chown -R "$HOST_UID:$HOST_GID" /tmp/frameos-setup-test || true',
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=90,
        )

    @staticmethod
    def _write_executable(path: Path, contents: str) -> None:
        path.write_text(textwrap.dedent(contents).lstrip(), encoding="utf-8")
        path.chmod(0o755)


if __name__ == "__main__":
    unittest.main(verbosity=2)
