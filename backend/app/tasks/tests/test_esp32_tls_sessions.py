from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_tls_sessions.c — the table of TLS
# sessions a frame can resume (fos_tls_sessions.h) — and reads the glue for
# what stands on it. Same arrangement as test_esp32_http_chunks.py: a host
# test nothing invokes is a host test that does not exist.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
COMPONENT = ESP32_DIR / "components" / "frameos_nim"
INCLUDE = COMPONENT / "include"
HEADER = INCLUDE / "fos_tls_sessions.h"
TEST_SOURCE = ESP32_DIR / "main" / "tests" / "test_fos_tls_sessions.c"
GLUE = COMPONENT / "frameos_nim_glue.c"


def test_sources_exist():
    assert HEADER.is_file(), f"missing {HEADER}"
    assert TEST_SOURCE.is_file(), f"missing {TEST_SOURCE}"


def test_tls_sessions_is_pure():
    # The table holds pointers it never reads: no mbedTLS, no IDF, no lock.
    source = HEADER.read_text()
    assert "esp_" not in source, "fos_tls_sessions.h must not pull in IDF headers or calls"
    assert "freertos" not in source
    assert "#include \"mbedtls" not in source


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
def test_fos_tls_sessions_host_tests_pass(tmp_path: Path):
    binary = tmp_path / "test_fos_tls_sessions"
    compile_result = subprocess.run(
        ["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-I", str(INCLUDE), str(TEST_SOURCE), "-o", str(binary)],
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert compile_result.returncode == 0, "TLS session host tests do not compile:\n" + compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=60)
    assert run_result.returncode == 0, "TLS session host tests failed:\n" + run_result.stdout[-4000:]
    summary = re.search(r"(\d+) checks, (\d+) failures", run_result.stdout)
    assert summary is not None
    assert int(summary.group(2)) == 0
    assert int(summary.group(1)) >= 60


def _open_request() -> str:
    glue = GLUE.read_text()
    start = glue.index("static esp_http_client_handle_t http_open_request(\n    const char *method, const char *url, const char *log_url,\n    const void *body")
    start = glue.index("{", glue.index("char *err_buf, size_t err_buf_len", start))
    return glue[start:]


def test_every_connect_of_a_scene_request_offers_and_keeps_its_hosts_session():
    # The first connect and each redirect hop: begin, the connect, end, in
    # that order and nothing else between, so no record outlives its connect
    # (one that did would keep the next host's session under this host's name).
    body = _open_request()
    opens = [m.start() for m in re.finditer(r"http_open_with_retry\(client, body_len, log_url\)", body)]
    assert len(opens) == 2, "http_open_request connects in two places: the request and a redirect hop"
    for at in opens:
        before = body[:at].rstrip()
        line = before[before.rindex("\n") + 1 :]
        previous = before[: before.rindex("\n")].rstrip()
        previous = previous[previous.rindex("\n") + 1 :]
        assert "http_open_with_retry" not in previous
        assert "tls_resume_begin(" in previous, "a connect without tls_resume_begin() before it: " + line
        after = body[at:].split("\n")[1]
        assert "tls_resume_end(err == ESP_OK);" in after, "a connect without tls_resume_end() after it"


def test_a_redirect_hop_gets_the_session_of_its_own_host():
    # Never the session of the host that sent it on: the hop's URL is the
    # one its key is made of.
    body = _open_request()
    assert "tls_resume_begin(url);" in body
    assert "tls_resume_begin(redirect_url_ok ? redirect_url : NULL);" in body
    glue = GLUE.read_text()
    begin = glue[glue.index("static void tls_resume_begin(const char *url)") :]
    begin = begin[: begin.index("\n}\n")]
    # https alone, and under the host and port the URL itself names.
    assert 'strncasecmp(url, "https://", 8) != 0' in begin
    assert "fos_netguard_parse_url(url, host, sizeof(host), &port)" in begin
    assert "fos_tls_session_key(host, port, key, sizeof(key))" in begin


def test_only_a_marked_task_goes_past_the_real_handshake():
    # The wrap is in front of every TLS handshake of the firmware (the cloud
    # link, OTA, the frame's own HTTPS server): all of them are the real call
    # and nothing else.
    glue = GLUE.read_text()
    wrap = glue[glue.index("int __wrap_mbedtls_ssl_handshake(mbedtls_ssl_context *ssl)") :]
    wrap = wrap[: wrap.index("\n}\n")]
    assert "if (mine == NULL) return tls_handshake(ssl);" in wrap
    assert wrap.index("if (mine == NULL) return") < wrap.index("mbedtls_ssl_set_session")
    # Offered once a connect: a retry after a handshake that failed with it
    # starts from nothing.
    assert "if (mine->offer != NULL && !mine->offered) {" in wrap
    cmake = (COMPONENT / "CMakeLists.txt").read_text()
    assert '"-Wl,--wrap=mbedtls_ssl_handshake"' in cmake


def test_a_session_the_server_takes_frees_the_receive_buffers_its_skipped_states_left():
    # ESP-IDF's dynamic buffers free a handshake message's receive buffer by
    # the state before the current one, which a resumed handshake skips
    # twice: after the server's hello and after its Finished. Left as they
    # were, the next message was read into a block of the last one's size
    # (heap asserts on a reTerminal E1003, 2026-11-24). A connection that
    # offered a session is stepped by the glue, which frees both.
    glue = GLUE.read_text()
    steps = glue[glue.index("static int tls_handshake_resuming(mbedtls_ssl_context *ssl, bool *taken)") :]
    steps = steps[: steps.index("\n}\n")]
    assert "mbedtls_ssl_handshake_step(ssl)" in steps
    assert "before == MBEDTLS_SSL_SERVER_HELLO &&" in steps
    assert "MBEDTLS_SSL_SERVER_CHANGE_CIPHER_SPEC" in steps and "MBEDTLS_SSL_NEW_SESSION_TICKET" in steps
    assert "before == MBEDTLS_SSL_SERVER_FINISHED && state == MBEDTLS_SSL_CLIENT_CHANGE_CIPHER_SPEC" in steps
    assert steps.index("mbedtls_ssl_handshake_step(ssl)") < steps.index("esp_mbedtls_free_rx_buffer(ssl)")
    wrap = glue[glue.index("int __wrap_mbedtls_ssl_handshake(mbedtls_ssl_context *ssl)") :]
    wrap = wrap[: wrap.index("\n}\n")]
    assert "mine->offer != NULL && !mine->tls13 ? tls_handshake_resuming(ssl, &mine->taken) : tls_handshake(ssl)" in wrap
    # The buffers it stands on are the ones the image is built with.
    assert "CONFIG_MBEDTLS_DYNAMIC_BUFFER=y" in (ESP32_DIR / "sdkconfig.defaults").read_text()


def test_a_server_that_did_not_take_the_session_is_not_kept():
    # GitHub and DuckDuckGo answer an offered session with a full handshake:
    # their sessions held two of the four slots and put Hacker News's and
    # Wikipedia's out (the E1003, 2026-11-24). A host that has taken one is
    # kept through a refusal: Cloudflare's edge takes about half the tickets
    # offered to maps.frameos.net, and dropping its session made the connect
    # after every refusal a full handshake too (the Map sample, 2026-12-03).
    glue = GLUE.read_text()
    end = glue[glue.index("static void tls_resume_end(bool connected)") :]
    end = end[: end.index("\n}\n")]
    assert "bool resumes = mine->taken || mine->resumes;" in end
    assert "if (connected && spare != NULL && (offer == NULL || resumes)) {" in end
    assert "fos_tls_sessions_put(&s_tls_resume->kept, mine->key, spare, now_ms, resumes)" in end
    begin = glue[glue.index("static void tls_resume_begin(const char *url)") :]
    begin = begin[: begin.index("\n}\n")]
    assert "fos_tls_sessions_take(&s_tls_resume->kept, key, now_ms, &stale, &mine->resumes)" in begin
    steps = glue[glue.index("static int tls_handshake_resuming(mbedtls_ssl_context *ssl, bool *taken)") :]
    steps = steps[: steps.index("\n}\n")]
    assert "if (resumed) *taken = true;" in steps


def test_no_connection_is_kept_open_for_it():
    # A session is ~40 KB of internal RAM while its connection is open; what
    # is kept is the session's own data, in PSRAM.
    glue = GLUE.read_text()
    section = glue[glue.index("TLS sessions resumed (fos_tls_sessions.h)") : glue.index("int __real_mbedtls_ssl_handshake")]
    assert "heap_caps_calloc(1, size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)" in section
    assert "esp_http_client_init" not in section and "keep_alive" not in section
    sdkconfig = (ESP32_DIR / "sdkconfig.defaults").read_text()
    # mbedTLS's own client ticket support is what the wrap stands on; ESP-TLS's
    # switch (which keeps a session inside one client only) stays off.
    assert "CONFIG_MBEDTLS_CLIENT_SSL_SESSION_TICKETS is not set" not in sdkconfig
    assert "CONFIG_ESP_TLS_CLIENT_SESSION_TICKETS=y" not in sdkconfig


def _function(glue: str, signature: str) -> str:
    body = glue[glue.index(signature) :]
    return body[: body.index("\n}\n")]


def test_only_a_host_that_refused_tls_12_is_offered_13():
    # Garmin's Personal API speaks TLS 1.3 alone and answered the 1.2 hello
    # with a "protocol version" alert, which a scene read as "Could not
    # connect" (2026-12-15). Everybody else keeps 1.2, whose sessions resume:
    # offered both, a server takes 1.3, and the hosts of the README's table
    # would pay a full handshake at every request again.
    glue = GLUE.read_text()
    defaults = _function(glue, "int __wrap_mbedtls_ssl_config_defaults(mbedtls_ssl_config *conf, int endpoint, int transport, int preset)\n{")
    assert "endpoint == MBEDTLS_SSL_IS_CLIENT" in defaults
    assert "if (!tls13) mbedtls_ssl_conf_max_tls_version(conf, MBEDTLS_SSL_VERSION_TLS1_2);" in defaults
    refused = _function(glue, "static bool tls_refused_version(mbedtls_ssl_context *ssl, int ret)")
    assert "MBEDTLS_ERR_SSL_FATAL_ALERT_MESSAGE" in refused
    assert "== MBEDTLS_SSL_SERVER_HELLO" in refused
    assert "MBEDTLS_SSL_ALERT_MSG_PROTOCOL_VERSION" in refused
    # Once a connect, and at once: not after the second a refused connect waits.
    again = _function(glue, "static bool tls_try_13(void)")
    assert "mine->refused && !mine->tls13" in again
    retry = _function(glue, "static esp_err_t http_open_with_retry(")
    assert retry.index("tls_try_13()") < retry.index("vTaskDelay(")
    # Remembered once it worked.
    end = _function(glue, "static void tls_resume_end(bool connected)")
    assert "if (connected && mine->tls13) fos_tls13_hosts_add(&s_tls_resume->tls13, mine->key);" in end


def test_tls_13_holds_its_lock_around_psa():
    # PSA's key store is one for the image and no thread's: MBEDTLS_THREADING_C
    # is off, and the render task and the request task both connect.
    # Recursive: mbedTLS calls psa_crypto_init() inside the handshake too, and a
    # plain lock hung the render task there (a reTerminal E1002, 2026-12-15).
    glue = GLUE.read_text()
    for signature, call in (
        ("psa_status_t __wrap_psa_crypto_init(void)\n{", "__real_psa_crypto_init()"),
        ("static int tls_handshake(mbedtls_ssl_context *ssl)", "mbedtls_ssl_handshake_step(ssl)"),
    ):
        body = _function(glue, signature)
        assert body.index("tls13_lock();") < body.index(call)
        assert body.index(call) < body.index("tls13_unlock();")
    assert "#define tls13_lock() _lock_acquire_recursive(&s_tls13_lock)" in glue
    assert "#define tls13_unlock() _lock_release_recursive(&s_tls13_lock)" in glue
    assert "CONFIG_MBEDTLS_THREADING_C=y" not in (ESP32_DIR / "sdkconfig.defaults").read_text()
    # ESP-IDF 6 (the ESP32-S31) turns mbedTLS's own locks on, and the glue
    # takes none there: a build without them must not pass.
    assert "#if !CONFIG_MBEDTLS_THREADING_C\n#error" in glue


def test_a_tls_13_connection_reads_into_a_whole_record_buffer():
    # ESP-IDF's dynamic receive buffer is as big as the record that comes next,
    # and TLS 1.3 reads two into one: the one-byte "change cipher spec" after
    # the server's hello is skipped, and the certificates after it went over
    # the end of the block (heap corruption at every connect to Garmin).
    glue = GLUE.read_text()
    steps = _function(glue, "static int tls_handshake(mbedtls_ssl_context *ssl)")
    assert steps.index("mbedtls_ssl_handshake_step(ssl)") < steps.index("esp_mbedtls_dynamic_set_rx_buf_static(ssl)")
    # Right after the hello, at the end of its record: before it ESP-IDF has no
    # buffer to replace (a null copied from). A server that chose 1.2 may have
    # more in that record, which the new buffer would not hold.
    assert "before == MBEDTLS_SSL_SERVER_HELLO &&" in steps
    assert "mbedtls_ssl_get_version_number(ssl) == MBEDTLS_SSL_VERSION_TLS1_3 &&\n" in steps


def test_a_session_ticket_is_read_past():
    # A ticket is read by a step of the handshake in a state of its own, which
    # comes after HANDSHAKE_OVER in mbedTLS's enum: a loop that ends at
    # mbedtls_ssl_is_handshake_over() never takes that step, and every read
    # meets the same ticket again. It hung a reTerminal E1002 on
    # api.github.com (2026-12-15), and on ESP-IDF 6.1 failed every host that
    # sends one, Garmin's included.
    glue = GLUE.read_text()
    steps = _function(glue, "static int tls_handshake(mbedtls_ssl_context *ssl)")
    assert "while (ret == 0 && ssl->MBEDTLS_PRIVATE(state) != MBEDTLS_SSL_HANDSHAKE_OVER) {" in steps
    assert "mbedtls_ssl_is_handshake_over(ssl)" not in steps
    # On ESP-IDF 5.5 none is signalled at all: ESP-TLS there reads on without
    # end while one is pending, which one mbedTLS refuses stays.
    signal = _function(
        glue, "void __wrap_mbedtls_ssl_conf_tls13_enable_signal_new_session_tickets(mbedtls_ssl_config *conf, int signal)"
    )
    assert "__real_" not in signal


def test_the_image_has_tls_13_for_a_client_and_no_more():
    # The server's half, pre-shared keys, PSA's key files and all of PSA a
    # handshake does not ask for stay out: 41 KB of flash as ESP-IDF's switch
    # alone gives it.
    sdkconfig = (ESP32_DIR / "sdkconfig.defaults").read_text()
    assert "CONFIG_MBEDTLS_SSL_PROTO_TLS1_3=y" in sdkconfig
    for off in ("MBEDTLS_SSL_TLS1_3_KEXM_PSK", "MBEDTLS_SSL_TLS1_3_KEXM_PSK_EPHEMERAL", "MBEDTLS_FS_IO"):
        assert f"# CONFIG_{off} is not set" in sdkconfig
    cmake = (COMPONENT / "CMakeLists.txt").read_text()
    for wrapped in (
        "mbedtls_ssl_config_defaults",
        "mbedtls_ssl_conf_tls13_enable_signal_new_session_tickets",
        "psa_crypto_init",
    ):
        assert f'"-Wl,--wrap={wrapped}"' in cmake
    project = (ESP32_DIR / "CMakeLists.txt").read_text()
    assert "fos_mbedtls_config.h" in project
    # ESP-IDF wraps the server's step itself since 5.5.7: its wrap is given the
    # glue's refusal for the real one, and a second wrap fails the link.
    assert "--wrap=mbedtls_ssl_tls13_handshake_server_step" not in cmake
    assert '"__real_mbedtls_ssl_tls13_handshake_server_step=fos_tls13_no_server_step"' in project
    assert "return MBEDTLS_ERR_SSL_BAD_CONFIG;" in _function(
        GLUE.read_text(), "int fos_tls13_no_server_step(mbedtls_ssl_context *ssl)"
    )
    config = (ESP32_DIR / "fos_mbedtls_config.h").read_text()
    assert "RSA" not in re.sub(r"/\*.*?\*/", "", config, flags=re.S)
    # Boards that run no scene.
    for chip in ("esp32", "esp32c3"):
        assert "# CONFIG_MBEDTLS_SSL_PROTO_TLS1_3 is not set" in (ESP32_DIR / f"sdkconfig.defaults.{chip}").read_text()


def test_the_esp32_s31_has_it_too_on_esp_idf_6():
    # mbedTLS 4 has no signal to switch off, and its own locks around PSA: a
    # wrap of either fails the link.
    assert "CONFIG_MBEDTLS_SSL_PROTO_TLS1_3 is not set" not in (ESP32_DIR / "sdkconfig.defaults.esp32s31").read_text()
    cmake = (COMPONENT / "CMakeLists.txt").read_text()
    tls13 = cmake[cmake.index("if(CONFIG_MBEDTLS_SSL_PROTO_TLS1_3)") :]
    idf5 = tls13[tls13.index("if(IDF_VERSION_MAJOR LESS 6)") : tls13.index("endif()")]
    assert "mbedtls_ssl_config_defaults" not in idf5
    for wrapped in ("mbedtls_ssl_conf_tls13_enable_signal_new_session_tickets", "psa_crypto_init"):
        assert f'"-Wl,--wrap={wrapped}"' in idf5


def test_the_esp32_s31_trusts_the_roots_esp_idf_6_dropped():
    # ESP-IDF 6.1's common roots are without Comodo's AAA, which Garmin's
    # Chinese hosts' chain ended at on 5.5: SSL.com's own are among the extra
    # roots. One list for every chip: a second one named in a chip's own
    # defaults would take the place of the first, and its hosts with it.
    assert "SSL.com TLS ECC Root CA 2022" in (ESP32_DIR / "extra_ca_roots.pem").read_text()
    for defaults in ESP32_DIR.glob("sdkconfig*defaults.*"):
        assert "CERTIFICATE_BUNDLE_PATH" not in defaults.read_text(), defaults.name
