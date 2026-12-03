from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_checkin.c, and reads the firmware for
# the rules the check-in leans on.
#
# A board without PSRAM (an ESP32-C3, a classic ESP32) does its TLS on internal
# RAM, one session at a time, so it keeps no cloud socket open beside its
# picture pulls: it checks in after each pass (fos_checkin.h,
# docs/cloud-frames.md "Hardware the cloud renders for"). fos_checkin.c holds
# the rules (when one is due, when it is through, the memory it dials on);
# fos_cloud.c the socket and the turn; fos_client.c when a pass opens, polls
# and closes it.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"
CHECKIN_SOURCE = MAIN_DIR / "fos_checkin.c"
CHECKIN_TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_checkin.c"


def test_checkin_rules_are_pure():
    source = CHECKIN_SOURCE.read_text() + (MAIN_DIR / "fos_checkin.h").read_text()
    assert "esp_" not in source, "fos_checkin must not pull in IDF headers or calls"
    assert "freertos" not in source


def test_a_pass_closes_the_checkin_before_its_pulls():
    """One TLS session at a time: the socket a check-in opened is down before
    the pass's picture pull and settings pull open theirs. The close is the
    first thing a pass does, before its clock starts and before any pull."""
    client = (MAIN_DIR / "fos_client.c").read_text()
    end = client.index("fos_cloud_checkin_end(FOS_CHECKIN_CLOSE_WAIT_MS);")
    cycle_start = client.index("int64_t cycle_start = esp_timer_get_time();")
    assert end < cycle_start
    between = client[end:cycle_start]
    assert ";" not in between.split("\n", 1)[1].strip(), (
        "something runs between the check-in's close and the pass's start"
    )
    # Opened from the pass's end and closed from the idle wait's slices.
    wait = client.index("int64_t wait_until_us = sleep_decided_us + wait_ms * 1000;")
    opened = client.index("fos_cloud_checkin_open((uint32_t)(wait_ms / 1000)")
    polled = client.index("fos_cloud_checkin_poll();")
    assert cycle_start < wait < opened < polled


def test_every_update_run_takes_the_links_turn():
    """An update's manifest and image are TLS too: on such a board they wait
    for a check-in's socket to go, and give the turn back on every path. The
    turn alone is not enough: a pass that closed the check-in goes on to its
    pull, so from the turn on the run is busy (the next pass yields) and a
    pull under way is waited out before the manifest is fetched."""
    ota = (MAIN_DIR / "fos_ota.c").read_text()
    assert ota.count("fos_cloud_link_turn_take(") == 1
    assert ota.count("fos_cloud_link_turn_give();") == 1
    take = ota[ota.index("static bool ota_link_take(const char *plane)") :]
    take = take[: take.index("\n}\n")]
    assert "fos_cloud_link_in_turns()" in take
    assert take.index("s_ota_busy = true;") < take.index("wait_for_render_idle(")
    give = ota[ota.index("static void ota_link_give(void)") :]
    give = give[: give.index("\n}\n")]
    assert give.index("s_ota_busy = false;") < give.index("fos_cloud_link_turn_give();")
    # The three runs: the periodic and boot check, the frame page's check,
    # the cloud's notice. Each gives the turn back once.
    assert ota.count("ota_link_take(") == 4
    assert ota.count("ota_link_give();") == 3


def test_a_checkin_waits_for_no_scene_ack_a_drawn_board_never_sends():
    """A board the cloud draws for writes the empty scene it is sent and never
    applies it (docs/server-rendering.md "Nothing to keep on the board"), so
    its scene_ack never comes: a check-in that waited for it would sit out
    its whole budget after every push."""
    cloud = (MAIN_DIR / "fos_cloud.c").read_text()
    busy = cloud[cloud.index("static bool checkin_busy(void)") :]
    busy = busy[: busy.index("}")]
    assert "s_scene_ack_pending && fos_client_renders_locally()" in busy


def test_the_hub_keeps_the_reason_a_checkin_announces():
    """The workspace tells a check-in from a sleep by the reason the hub
    stores (sleep_reason, 32 characters at most)."""
    cloud = (MAIN_DIR / "fos_cloud.c").read_text()
    assert '"checkin", false)' in cloud
    hub = (REPO_ROOT / "cloud" / "apps" / "frame-hub" / "src" / "hub.ts").read_text()
    assert "msg.reason.slice(0, 32)" in hub
    status = (REPO_ROOT / "frontend" / "src" / "decorators" / "frame.tsx").read_text()
    assert "checkin.reason === 'checkin'" in status


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_checkin_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_checkin"
    compile_result = subprocess.run(
        [
            "cc",
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-O2",
            "-I",
            str(MAIN_DIR),
            str(CHECKIN_SOURCE),
            str(CHECKIN_TEST_SOURCE),
            "-o",
            str(binary),
        ],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "check-in host tests do not compile:\n" + compile_result.stderr

    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=180)
    assert run_result.returncode == 0, "check-in host tests failed:\n" + run_result.stdout[-4000:]

    # Assert the count too: a binary that asserted nothing would also exit 0.
    summary = re.search(r"(\d+) checks, (\d+) failures", run_result.stdout)
    assert summary is not None, "could not find the check summary in the output:\n" + run_result.stdout[-4000:]
    assert int(summary.group(1)) >= 26
    assert int(summary.group(2)) == 0
