## minimp3 (vendored, unmodified) — https://github.com/lieff/minimp3 at
## 1e6bba12c4. CC0 1.0, see LICENSE. minimp3.c compiles it, and beside it
## FrameOS's window of a stream (fos_mp3.h, host-tested by
## main/tests/test_fos_mp3.c).
##
## The MP3 decoder of the sound player (main/fos_audio_player.c, docs/audio.md
## "ESP32"). 15.8 KB of the S3's image with fos_mp3_take, 19.1 KB before Layer III alone (see
## minimp3.c) and no inlining of what is called once; the two decode the same
## samples, bit for bit, in 2.4% fewer instructions under QEMU
## (docs/esp32-image-size.md "Sound on the codec boards").
## Its state is 6.6 KB (in PSRAM) and a frame's scratch 16 KB on the decoder
## task's stack.
idf_component_register(
    SRCS
        "minimp3.c"
    INCLUDE_DIRS
        "."
)
target_compile_options(${COMPONENT_LIB} PRIVATE -fno-inline-functions-called-once)
