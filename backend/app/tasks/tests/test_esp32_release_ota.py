from __future__ import annotations

from pathlib import Path

# Reads the firmware for the rules of an update on a frame no plane holds.
#
# An ESP32 flashed standalone has no backend and no cloud to ask for a
# release, so its Updates page asks the cloud it would link to for the public
# manifest (fos_ota.c release_source; docs/scene-settings.md "Update",
# cloud/docs/cloud-frames.md "Signed OTA"). fos_ota.c is ESP-IDF from top to
# bottom and has no host build, so what must stay true of that path is read
# off the source: it sends nobody's credential, it runs only when somebody at
# the frame asks, and the page offers it.

REPO_ROOT = Path(__file__).resolve().parents[4]
MAIN_DIR = REPO_ROOT / "embedded" / "esp32" / "main"


def _body(source: str, signature: str) -> str:
    start = source.index(signature + "\n{")
    return source[start : source.index("\n}\n", start)]


def test_a_frame_no_plane_holds_asks_the_public_manifest_as_nobody():
    ota = (MAIN_DIR / "fos_ota.c").read_text()
    source = _body(ota, "static bool release_source(ota_source_t *src)")
    # Where it would link to, and where its Scene store asks for scenes.
    assert "fos_cloud_link_server()" in source
    # The cloud's public route (its app/api/frames/firmware/manifest, pinned
    # by the cloud's own release-ota.test.ts), told the layout and the version
    # it runs: the version is what picks a required stop
    # (docs/upgrade-stops.md).
    assert '"%s/api/frames/firmware/manifest?platform=%s&version=%s"' in source
    assert "fos_ota_platform(), esp_app_get_description()->version" in source
    # No credential is made up for it, and an empty one is no header at all:
    # on the manifest and on the download.
    assert "auth" not in source
    assert ".auth = src->auth[0] ? src->auth : NULL," in ota
    assert "first_party && src->auth[0] ? src->auth : NULL" in ota
    # The signature is checked as on every path: one run, whoever is asked.
    assert ota.count("ota_run_signed(&src)") == 2


def test_no_frame_is_standalone_while_a_plane_holds_it():
    ota = (MAIN_DIR / "fos_ota.c").read_text()
    standalone = _body(ota, "static bool standalone(void)")
    # The frame page's own test of "Managed by" (fos_frame_settings.c manager).
    assert "!fos_config()->backend_url[0] && fos_cloud_state() == FOS_CLOUD_NONE" in standalone
    # A backend's frame keeps the backend's path whatever else is set.
    request = _body(ota, "esp_err_t fos_ota_request(const char **plane_out)")
    assert "if (!backend_ready() && (fos_cloud_frame_id()[0] || standalone())) {" in request
    assert _body(ota, "static const char *source_name(void)").count("backend_ready() ?") == 1


def test_a_frame_no_plane_holds_is_never_updated_by_a_timer():
    """The daily check and the check at boot are a backend's: a frame that
    is nobody's asks for a release only when somebody at the frame does."""
    ota = (MAIN_DIR / "fos_ota.c").read_text()
    timed = _body(ota, "static esp_err_t ota_check_and_apply_locked(void)")
    assert "backend_source(&src)" in timed
    assert "release_source" not in timed
    # Its two callers: the page's check, and the run somebody asked for (the
    # page's Install, the console's `ota`).
    assert ota.count("release_source(&src)") == 2
    assert "release_source(&src)" in _body(ota, "static void ota_check_task(void *arg)")
    assert "release_source(&src)" in _body(ota, "static esp_err_t cloud_ota_run(void)")


def test_the_frame_page_offers_the_update_whoever_holds_the_frame():
    ota = (MAIN_DIR / "fos_ota.c").read_text()
    has = _body(ota, "bool fos_ota_has_source(void)")
    assert "standalone()" in has
    # Not on a flash layout with no slot to take an image.
    assert "ota_supported() &&" in has
    page = (MAIN_DIR / "fos_frame_settings.c").read_text()
    assert page.count("if (fos_ota_has_source()) {") == 1
    facts = page[page.index("if (fos_ota_has_source()) {") :]
    assert "updateState" in facts[: facts.index("\n    }\n")]
