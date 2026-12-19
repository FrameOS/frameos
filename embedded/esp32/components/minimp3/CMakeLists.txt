## minimp3 (vendored, unmodified) — https://github.com/lieff/minimp3 at
## 1e6bba12c4. CC0 1.0, see LICENSE.
##
## The MP3 decoder of the sound player (main/fos_audio_player.c, docs/audio.md
## "ESP32"). About 20 KB of flash at -Os on the S3 (12.1 KB of code, 7.9 KB of
## tables); its state is 6.6 KB (in PSRAM) and a frame's scratch 16 KB on the
## decoder task's stack.
idf_component_register(
    SRCS
        "minimp3.c"
    INCLUDE_DIRS
        "."
)
