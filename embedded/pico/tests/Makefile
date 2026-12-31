# Host tests for the Pico firmware's portable modules: plain C, no pico-sdk,
# no hardware. `make -C embedded/pico/tests` builds and runs all of them
# under ASan + UBSan; CI runs the same (pull-request-tests.yml, pico-firmware).
#
# A module belongs here when it includes nothing from the SDK — keep it that
# way (the list below is FRAMEOS_PICO_PORTABLE_SOURCES in ../CMakeLists.txt).
#
# A toolchain without the sanitizer runtimes (some GCC builds): make SANITIZE=
CC ?= cc
SANITIZE ?= -fsanitize=address,undefined -fno-omit-frame-pointer
CFLAGS ?= -std=c11 -D_DEFAULT_SOURCE -O1 -g -Wall -Wextra -Werror -Wno-unused-parameter $(SANITIZE)
MONOCYPHER = ../../esp32/components/monocypher
INCLUDES = -I../src -I../../esp32/main -I../../../frameos/src/frameos/cloud -I$(MONOCYPHER)

PORTABLE = \
	../../esp32/main/fos_button_timing.c \
	../../esp32/main/fos_checkin.c \
	../../../frameos/src/frameos/cloud/fos_url_guard.c \
	../src/pk_args.c \
	../src/pk_base64.c \
	../src/pk_bmp.c \
	../src/pk_buttons.c \
	../src/pk_cloud_contract.c \
	../src/pk_cloud_session.c \
	../src/pk_cloud_store.c \
	../src/pk_config_keys.c \
	../src/pk_console_queue.c \
	../src/pk_fosb.c \
	../src/pk_hotspot.c \
	../src/pk_http_response.c \
	../src/pk_httpd_parse.c \
	../src/pk_json.c \
	../src/pk_log.c \
	../src/pk_settings_parse.c \
	../src/pk_sha1.c \
	../src/pk_state.c \
	../src/pk_status_screen.c \
	../src/pk_ws_frame.c

TESTS = \
	test_pk_args \
	test_pk_base64 \
	test_pk_bmp \
	test_pk_buttons \
	test_pk_cloud_contract \
	test_pk_cloud_session \
	test_pk_cloud_store \
	test_pk_config_keys \
	test_pk_console_queue \
	test_pk_datetime \
	test_pk_fosb \
	test_pk_hotspot \
	test_pk_http_response \
	test_pk_httpd_parse \
	test_pk_json \
	test_pk_log \
	test_pk_settings_parse \
	test_pk_state \
	test_pk_status_screen \
	test_pk_ws_frame

BUILD = build

.PHONY: all clean
all: $(TESTS:%=$(BUILD)/%.ok)

# The vendored Ed25519 (the ESP32 firmware's copy), built once: it is not
# ours to hold to -Werror, and it is most of a test's compile.
VENDORED = $(BUILD)/monocypher.o $(BUILD)/monocypher-ed25519.o
$(BUILD)/%.o: $(MONOCYPHER)/%.c
	@mkdir -p $(BUILD)
	$(CC) -std=c11 -O2 -g $(SANITIZE) -I$(MONOCYPHER) -c -o $@ $<

$(BUILD)/%: %.c pk_test.h $(PORTABLE) $(VENDORED) $(wildcard ../src/*.h)
	@mkdir -p $(BUILD)
	$(CC) $(CFLAGS) $(INCLUDES) -o $@ $< $(PORTABLE) $(VENDORED) -lm

# Run from this folder: the contract test reads the corpus in ../../../docs.
$(BUILD)/%.ok: $(BUILD)/%
	./$<
	@touch $@

clean:
	rm -rf $(BUILD)
