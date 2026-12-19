from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

# Runs the host tests of the ESP32's sound player's pure parts (docs/audio.md
# "ESP32"): the byte ring between its tasks (two threads), what a stream's
# bytes are (codecs, URLs, the request, an HTTP or ICY head, ICY metadata,
# playlists), an MP3's ID3 tag, a WAV played (IMA ADPCM decoded) and the
# player's arithmetic (samples, the codec's buffers owed, the pace). Pure C:
# a laptop compiler is all they need, and each runs again under
# AddressSanitizer where the compiler has it, because every one of them reads
# bytes off the network or a card.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"

SUITES = {
    "test_fos_audio_ring": (["fos_audio_ring.c"], ["-pthread"]),
    "test_fos_audio_stream": (["fos_audio_stream.c"], []),
    "test_fos_id3": (["fos_id3.c", "fos_audio_stream.c"], []),
    "test_fos_wav_read": (["fos_wav_read.c"], ["-lm"]),
    "test_fos_audio_pcm": (["fos_audio_pcm.c"], []),
}

PURE = ["fos_audio_ring.c", "fos_audio_stream.c", "fos_id3.c", "fos_wav_read.c", "fos_audio_pcm.c"]


def test_the_player_s_readers_are_pure():
    """No IDF, no FreeRTOS, no allocation: bytes in, values out."""
    for name in PURE:
        text = (MAIN_DIR / name).read_text()
        for word in ("ESP_PLATFORM", "esp_", "freertos", "malloc(", "calloc(", "heap_caps"):
            assert word not in text, f"{name}: {word}"


def _build_and_run(tmp_path: Path, name: str, extra: list[str]) -> None:
    sources, flags = SUITES[name]
    binary = tmp_path / name
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(MAIN_DIR)]
        + extra
        + [str(MAIN_DIR / s) for s in sources]
        + [str(MAIN_DIR / "tests" / f"{name}.c"), "-o", str(binary)]
        + flags,
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, f"{name} does not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=300)
    assert run_result.returncode == 0, f"{name} failed:\n" + (run_result.stdout + run_result.stderr)[-4000:]


def _has_asan(tmp_path: Path) -> bool:
    probe = tmp_path / "probe.c"
    probe.write_text("int main(void) { return 0; }\n")
    result = subprocess.run(
        ["cc", "-fsanitize=address,undefined", str(probe), "-o", str(tmp_path / "probe")],
        capture_output=True,
        text=True,
        timeout=60,
    )
    return result.returncode == 0


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.parametrize("name", sorted(SUITES))
def test_host_tests_pass(tmp_path: Path, name: str):
    _build_and_run(tmp_path, name, [])


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.parametrize("name", sorted(n for n in SUITES if n != "test_fos_audio_ring"))
def test_host_tests_pass_under_asan(tmp_path: Path, name: str):
    if not _has_asan(tmp_path):
        pytest.skip("no AddressSanitizer in this compiler")
    _build_and_run(tmp_path, name, ["-O1", "-g", "-fsanitize=address,undefined", "-fno-sanitize-recover=all"])


def test_the_recording_mark_goes_on_the_panel_and_never_into_an_image():
    # docs/audio.md "Privacy": a red mark at the top right while a scene's
    # recording hears. On the panel only (fos_panel_draw_record_mark, its host
    # test in test_fos_panel_draw.c), drawn after the snapshot is copied, like
    # the local network access code, and put away before anything reads the
    # buffer as an image.
    client = (MAIN_DIR / "fos_client.c").read_text()
    start = client.index("lan_overlay_t lan_overlay = {0};")
    block = client[start : client.index('ESP_LOGI(TAG, "render #%lu done', start)]
    asked = block.index("bool mark_due = fos_record_hearing();")
    copied = block.index("store_snapshot(buf", asked)
    drawn = block.index("record_mark_begin(&record_mark", asked)
    assert asked < copied < drawn
    assert block.count("notice_overlay_end(&record_mark);") == 2
    assert block.count("notice_overlay_forget(&record_mark);") == 2
    # A recording asks for a render when it starts hearing and when it ends.
    record = (MAIN_DIR / "fos_record.c").read_text()
    task = record[record.index("static void record_task(") : record.index("int32_t fos_record(")]
    assert task.count("fos_client_render_now();") == 2
