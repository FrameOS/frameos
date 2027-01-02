from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# The cloud link's rules are one file for the ESP32's client, the Linux
# runtime's and the Pico's (frameos/src/frameos/cloud/fos_cloud_link.h, a header, and the
# provider URL rules beside it in fos_url_guard.c): cloud/docs/cloud-frames.md
# "One set of rules for both clients". This runs their host tests, under the sanitizers
# where the machine has them (the second one ends in a fuzz of the one reader
# of bytes the frame did not make), and reads both clients for a copy of a
# rule written out again.
#
# Same arrangement as test_esp32_netguard.py next door: host tests that
# nothing invokes are host tests that do not exist. The firmware job of
# e2e-docker.yml runs the same two programs.

REPO_ROOT = Path(__file__).resolve().parents[4]
CLOUD_DIR = REPO_ROOT / "frameos" / "src" / "frameos" / "cloud"
ESP32_MAIN = REPO_ROOT / "embedded" / "esp32" / "main"
TESTS_DIR = ESP32_MAIN / "tests"

LINK_HEADER = CLOUD_DIR / "fos_cloud_link.h"
GUARD_SOURCE = CLOUD_DIR / "fos_url_guard.c"
LINK_RULES_NIM = CLOUD_DIR / "link_rules.nim"

SANITIZE = ["-O1", "-g", "-fsanitize=address,undefined"]


def test_sources_exist():
    for path in (LINK_HEADER, GUARD_SOURCE, LINK_RULES_NIM,
                 TESTS_DIR / "test_fos_cloud_link.c", TESTS_DIR / "test_fos_url_guard.c"):
        assert path.is_file(), f"missing {path}"


def test_the_shared_files_are_plain_c():
    """Both hosts compile them: no ESP-IDF, no FreeRTOS, no allocation, no JSON library."""
    for path in (LINK_HEADER, GUARD_SOURCE, CLOUD_DIR / "fos_url_guard.h"):
        source = path.read_text()
        for word in ("esp_", "freertos", "cJSON", "malloc(", "calloc(", "ESP_LOG"):
            assert word not in source, f"{path.name} must stay plain C for every host: found {word}"


def test_both_hosts_compile_the_same_files():
    cmake = (ESP32_MAIN / "CMakeLists.txt").read_text()
    nim = LINK_RULES_NIM.read_text()
    assert '"../../../frameos/src/frameos/cloud/fos_url_guard.c"' in cmake, "the firmware does not list fos_url_guard.c"
    assert '"../../../frameos/src/frameos/cloud"' in cmake, "the firmware does not look for headers in frameos/cloud"
    assert '{.compile: "fos_url_guard.c".}' in nim, "link_rules.nim does not compile fos_url_guard.c"
    # The link's rules are a header: each host includes the one file.
    assert '#include "fos_cloud_link.h"' in (ESP32_MAIN / "fos_cloud.c").read_text()
    assert 'header: "fos_cloud_link.h"' in nim
    # fos_cloud_link.c is the runtime's way to the header and nothing the
    # firmware needs: listed there, it would be an object of its own again
    # (docs/esp32-image-size.md, +64 bytes).
    assert "fos_cloud_link.c" not in cmake


def test_a_cross_build_finds_every_header_the_nim_side_names():
    # A release of the runtime is cross-built from Nim's generated C, the C
    # files `{.compile.}` names and the headers THOSE include
    # (FrameDeployer._copy_external_compile_sources): a header only the Nim
    # side names is not copied, and the build fails far from here ("Deploy
    # E2E SSH": fos_cloud_link.h: No such file or directory).
    nim = LINK_RULES_NIM.read_text()
    compiled = re.findall(r'\{\.compile: "([^"]+)"\.\}', nim)
    assert compiled, "link_rules.nim compiles nothing"
    reached: set[str] = set()
    pending = list(compiled)
    while pending:
        name = pending.pop()
        if name in reached:
            continue
        reached.add(name)
        pending += re.findall(r'#\s*include\s+"([^"]+)"', (CLOUD_DIR / name).read_text())
    for header in set(re.findall(r'header: "([^"]+)"', nim)):
        assert header in reached, f"{header} is named by link_rules.nim and included by no file it compiles"
    # The firmware's own copies are gone, so there is nothing to drift from.
    assert not (ESP32_MAIN / "fos_url_guard.c").exists()
    assert not (ESP32_MAIN / "fos_url_guard.h").exists()


def _compile_and_run(tmp_path: Path, name: str, source: Path | None, *args: str) -> str:
    binary = tmp_path / name
    base = ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(CLOUD_DIR),
            *([str(source)] if source else []), str(TESTS_DIR / f"{name}.c"), "-o", str(binary)]
    result = subprocess.run(base[:5] + SANITIZE + base[5:], capture_output=True, text=True, timeout=180)
    if result.returncode != 0:
        # A machine without the sanitizer libraries still runs the checks; a
        # real error fails this second compile too.
        result = subprocess.run(base[:5] + ["-O2"] + base[5:], capture_output=True, text=True, timeout=180)
    assert result.returncode == 0, f"{name} does not compile:\n{result.stderr}"
    run = subprocess.run([str(binary), *args], capture_output=True, text=True, timeout=300,
                         env={"ASAN_OPTIONS": "detect_leaks=0"})
    assert run.returncode == 0, run.stdout + run.stderr
    assert re.search(r"\b0 failures\b", run.stdout), run.stdout
    return run.stdout


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_url_guard_host_tests_pass(tmp_path: Path):
    _compile_and_run(tmp_path, "test_fos_url_guard", GUARD_SOURCE)


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_cloud_link_host_tests_pass(tmp_path: Path):
    out = _compile_and_run(tmp_path, "test_fos_cloud_link", None)
    # The fuzz ran, and got ids out of what it made.
    assert re.search(r"fuzz: \d+ messages, [1-9]\d* ids both readers agree on", out), out


def _code(path: Path) -> str:
    """A source file without its comments, so a rule may still be named in one."""
    source = path.read_text()
    if path.suffix == ".nim":
        return "\n".join(line.split("#", 1)[0] for line in source.splitlines())
    source = re.sub(r"/\*.*?\*/", "", source, flags=re.S)
    return re.sub(r"//[^\n]*", "", source)


def test_no_client_writes_a_shared_rule_out_again():
    """What a status, a close code or a nonce means is asked of the shared C.

    A number of the protocol written into a client is how the two came to
    differ: the Linux runtime dropped a claim on a full account's 403 and
    ended a link code on a 429, where the firmware asked again."""
    firmware = _code(ESP32_MAIN / "fos_cloud.c")
    for needle, why in (
        ("close_status_code ==", "fos_cloud_close_rejected"),
        ("status == 428", "fos_cloud_poll_answer"),
        ("status == 429", "fos_cloud_poll_answer / fos_cloud_enroll_answer"),
        ("status_code == 401", "fos_cloud_dial_rejected"),
        ("raw_skip_value", "fos_cloud_message_id"),
    ):
        assert needle not in firmware, f"fos_cloud.c writes out a rule again ({needle}): ask {why}"

    hub = _code(CLOUD_DIR / "hub_client.nim")
    for needle, why in (
        ("closeCode ==", "closeRejected"),
        ("code == 401 or code == 403", "dialRejected"),
        ("backoff * 2", "redialDelayMs"),
    ):
        assert needle not in hub, f"hub_client.nim writes out a rule again ({needle}): ask link_rules.{why}"
    for name in ("redialDelayMs", "rejected()", "accepted()", "nonceOk(", "dialRejected(", "closeRejected(",
                 "unparseableReply("):
        assert name in hub, f"hub_client.nim no longer asks link_rules.{name}"

    assert "enrollAnswer(" in _code(CLOUD_DIR / "enrollment.nim")
    flow = _code(CLOUD_DIR / "device_flow.nim")
    assert "pollAnswer(" in flow and "pollIntervalSeconds(" in flow
    # The transport rule has no second reading in Nim: link_state asks the C.
    state = _code(CLOUD_DIR / "link_state.nim")
    assert "transportOk(" in state and "hostIsLocal(" in state
    assert "parseInt" not in state.split("proc providerHostIsLocal", 1)[1].split("proc requireProviderTransport", 1)[0]


def test_the_pico_asks_the_same_rules():
    """The Pico's client (embedded/pico) is the third, and a thin one: it
    compiles the same two files and asks them, never a copy of its own."""
    pico = REPO_ROOT / "embedded" / "pico"
    cmake = (pico / "CMakeLists.txt").read_text()
    assert "frameos/src/frameos/cloud/fos_url_guard.c" in cmake, "the Pico does not list fos_url_guard.c"
    assert "frameos/src/frameos/cloud" in cmake
    assert "fos_checkin.c" in cmake, "the Pico's check-in clock is the ESP32's file"
    assert not (pico / "src" / "fos_url_guard.c").exists()
    assert not (pico / "src" / "fos_cloud_link.h").exists()

    link = _code(pico / "src" / "pk_cloud.c")
    session = _code(pico / "src" / "pk_cloud_session.c")
    assert '#include "fos_cloud_link.h"' in (pico / "src" / "pk_cloud.c").read_text()
    for name in ("fos_cloud_enroll_answer(", "fos_cloud_dial_rejected(", "fos_cloud_close_rejected(",
                 "fos_cloud_rejected(", "fos_cloud_redial_delay(", "fos_url_transport_ok(",
                 "fos_ws_url_matches_provider(", "fos_checkin_due(", "fos_checkin_progress("):
        assert name in link, f"pk_cloud.c no longer asks {name}"
    for name in ("fos_cloud_nonce_ok(", "fos_cloud_message_id("):
        assert name in session, f"pk_cloud_session.c no longer asks {name}"
    for needle, why in (
        ("close_code ==", "fos_cloud_close_rejected"),
        ("code == 44", "fos_cloud_close_rejected"),
        ("status == 401", "fos_cloud_dial_rejected"),
        ("status == 400", "fos_cloud_enroll_answer"),
        ("status == 429", "fos_cloud_enroll_answer"),
        ("rejections >=", "fos_cloud_rejected"),
        ("rejections ==", "fos_cloud_rejected"),
    ):
        assert needle not in link, f"pk_cloud.c writes out a rule again ({needle}): ask {why}"
        assert needle not in session, f"pk_cloud_session.c writes out a rule again ({needle}): ask {why}"


def test_the_two_hosts_agree_on_the_constants():
    header = LINK_HEADER.read_text()
    nim = LINK_RULES_NIM.read_text()
    for c_name, nim_name in (("FOS_CLOUD_REJECTIONS_MAX", "CloudRejectionsMax"),
                             ("FOS_CLOUD_NONCE_MIN", "CloudNonceMinBytes"),
                             ("FOS_CLOUD_NONCE_MAX", "CloudNonceMaxBytes")):
        c_value = re.search(rf"#define {c_name} (\d+)", header)
        nim_value = re.search(rf"{nim_name}\* = (\d+)", nim)
        assert c_value and nim_value, (c_name, nim_name)
        assert c_value.group(1) == nim_value.group(1), f"{c_name} and {nim_name} differ"
    # The enum's order is what link_rules.ProviderAnswer converts by.
    order = re.search(r"typedef enum fos_cloud_answer \{(.*?)\}", header, flags=re.S)
    assert order
    names = re.findall(r"FOS_CLOUD_ANSWER_(\w+)", order.group(1))
    assert names == ["OK", "AGAIN", "REFUSED"], names
    assert re.search(r"paOk\b.*paAgain\b.*paRefused\b", nim, flags=re.S)
