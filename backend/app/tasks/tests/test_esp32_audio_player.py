from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

# Runs the host tests of the ESP32's sound player's pure parts (docs/audio.md
# "ESP32"): the byte ring between its tasks (two threads), what a stream's
# bytes are (codecs, URLs, the request, an HTTP or ICY head, ICY metadata,
# playlists), an MP3's ID3 tag, an MP3 decoded as its bytes come (the
# window, components/minimp3/fos_mp3.h), a WAV played (IMA ADPCM decoded) and the
# player's arithmetic (samples, the codec's buffers owed, the pace). Pure C:
# a laptop compiler is all they need, and each runs again under
# AddressSanitizer where the compiler has it, because every one of them reads
# bytes off the network or a card.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"
MINIMP3_DIR = REPO_ROOT / "embedded" / "esp32" / "components" / "minimp3"

SUITES = {
    "test_fos_audio_ring": (["fos_audio_ring.c"], ["-pthread"]),
    "test_fos_audio_stream": (["fos_audio_stream.c"], []),
    "test_fos_id3": (["fos_id3.c", "fos_audio_stream.c"], []),
    "test_fos_wav_read": (["fos_wav_read.c"], ["-lm"]),
    "test_fos_audio_pcm": (["fos_audio_pcm.c"], []),
    "test_fos_piezo": (["fos_piezo.c"], ["-lm"]),
    "test_fos_mp3": ([str(MINIMP3_DIR / "minimp3.c")], ["-I", str(MINIMP3_DIR)]),
}

PURE = ["fos_audio_ring.c", "fos_audio_stream.c", "fos_id3.c", "fos_wav_read.c", "fos_audio_pcm.c", "fos_piezo.c"]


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
    # docs/audio.md "Privacy": a red mark at the top right while the
    # microphone hears, for a scene's recording and the voice chat alike. On
    # the panel only (fos_panel_draw_record_mark, its host test in
    # test_fos_panel_draw.c), drawn after the snapshot is copied, like the
    # local network access code, and put away before anything reads the
    # buffer as an image.
    client = (MAIN_DIR / "fos_client.c").read_text()
    start = client.index("lan_overlay_t lan_overlay = {0};")
    block = client[start : client.index('ESP_LOGI(TAG, "render #%lu done', start)]
    asked = block.index("bool mark_due = fos_mic_active();")
    copied = block.index("store_snapshot(buf", asked)
    drawn = block.index("record_mark_begin(&record_mark", asked)
    assert asked < copied < drawn
    assert block.count("notice_overlay_end(&record_mark);") == 2
    assert block.count("notice_overlay_forget(&record_mark);") == 2
    assert "s_mark_on_glass = record_mark.drawn;" in block


def test_the_mark_follows_the_microphone_by_the_slow_glass_rule():
    # When the microphone opens or shuts, fos_record_mark_step (pure, its
    # cases in test_fos_panel_draw.c) decides: at once on an LCD or a partial
    # e-paper, with the next render on a glass that refreshes whole, and one
    # render to take it off there. Whoever opens the microphone says so.
    client = (MAIN_DIR / "fos_client.c").read_text()
    serve = client[client.index("static void serve_record_mark(void)") :]
    serve = serve[: serve.index("\n}\n")]
    assert "fos_record_mark_step(fos_mic_active(), s_mark_on_glass, cheap)" in serve
    assert "fos_display_fast() || fos_display_supports_partial()" in serve
    # Never asleep with it on the glass.
    assert "bool mark_owed = s_mark_on_glass && !fos_mic_active();" in client
    assert "!sounding && !mark_owed" in client
    record = (MAIN_DIR / "fos_record.c").read_text()
    task = record[record.index("static void record_task(") : record.index("int32_t fos_record(")]
    assert task.count("fos_client_hearing_changed();") == 2
    assert "fos_client_render_now" not in task
    voice = (MAIN_DIR / "fos_voice.c").read_text()
    stop = voice[voice.index("static void stop_capture(void)") :]
    stop = stop[: stop.index("\n}\n")]
    assert "fos_client_hearing_changed();" in stop
    assert voice.count("fos_client_hearing_changed();") >= 3
