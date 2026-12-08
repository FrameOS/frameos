from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

# Runs embedded/esp32/main/tests/test_fos_settings_table.c: the firmware's
# one table of settings (embedded/esp32/settings-store.json, generated into
# fos_settings_store_gen.h with the cloud contract's ranges, enums and
# restarts) through the defaults, the console's `set`, both planes' pushes,
# the log line of what changed and the cloud hello's report. Same
# arrangement as test_esp32_cloud_contract.py next door.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
MAIN_DIR = ESP32_DIR / "main"
STORE = ESP32_DIR / "settings-store.json"
TABLE_SOURCE = MAIN_DIR / "fos_settings_table.c"
TABLE_TEST_SOURCE = MAIN_DIR / "tests" / "test_fos_settings_table.c"
CONTRACT = REPO_ROOT / "docs" / "cloud-frames-contract.json"


def cjson_dir() -> Path | None:
    idf_path = os.environ.get("IDF_PATH")
    candidates = [Path(idf_path) if idf_path else None, Path.home() / "esp" / "esp-idf"]
    for candidate in candidates:
        if candidate and (candidate / "components" / "json" / "cJSON" / "cJSON.c").is_file():
            return candidate / "components" / "json" / "cJSON"
    return None


def test_the_table_is_pure():
    """Host-tested: no IDF header or call in the walker."""
    source = TABLE_SOURCE.read_text()
    assert "esp_" not in source.replace("esp32", ""), "fos_settings_table.c must stay buildable without the IDF"
    assert "freertos" not in source and "nvs_" not in source


def test_no_setting_is_handled_by_name_where_the_table_walks():
    """The per-key code the table replaced must not come back beside it: a
    plane's push or the console names a table row's key only through the
    table (docs/greenfield.md step 5.3)."""
    store = json.loads(STORE.read_text())
    contract = json.loads(CONTRACT.read_text())["settings"]
    cloud = (MAIN_DIR / "fos_cloud.c").read_text()
    handler = cloud[cloud.index("static void ws_handle_set_settings(") : cloud.index("/* Ack a message we could not parse")]
    poll = (MAIN_DIR / "fos_settings.c").read_text()
    apply_frame = poll[poll.index("static bool apply_frame_settings(") : poll.index("static void log_settings_exit(")]
    console = (MAIN_DIR / "fos_console.c").read_text()
    cmd_set = console[console.index("static int cmd_set(") : console.index("static int cmd_wifi(")]
    for row in store["fields"]:
        if "customApply" in row.get("flags", []):
            continue
        setting = row.get("setting")
        if setting:
            assert f'"{setting}"' not in handler, f"fos_cloud.c applies {setting} by hand; it is a table row"
            frame = row.get("frame", re.sub(r"_(\w)", lambda m: m.group(1).upper(), setting))
            if frame:
                assert f'"{frame}"' not in apply_frame, f"fos_settings.c applies {frame} by hand; it is a table row"
        console_key = row.get("console")
        if console_key:
            assert f'else if (strcmp(key, "{console_key}") == 0' not in cmd_set, f"cmd_set sets {console_key} by hand"
    # Every esp32 key of the contract is a row's or named in byHand.
    esp32 = {name for name, spec in contract.items() if "esp32" in spec["profiles"]}
    carried = {row["setting"] for row in store["fields"] if row.get("setting")} | set(store.get("byHand", {}))
    assert esp32 == carried


@pytest.mark.skipif(shutil.which("cc") is None, reason="no C compiler on PATH")
@pytest.mark.skipif(cjson_dir() is None, reason="no ESP-IDF checkout (IDF_PATH) for cJSON")
@pytest.mark.parametrize("pin_max", [None, 61])
def test_fos_settings_table_passes(tmp_path: Path, pin_max: int | None):
    cjson = cjson_dir()
    assert cjson is not None
    binary = tmp_path / "test_fos_settings_table"
    compile_result = subprocess.run(
        [
            "cc", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
            *([f"-DFOS_GPIO_PIN_MAX={pin_max}"] if pin_max else []),
            "-I", str(MAIN_DIR), "-I", str(MAIN_DIR / "tests" / "host_shim"),
            "-I", str(ESP32_DIR / "components" / "frameos_display" / "include"), "-I", str(cjson),
            str(cjson / "cJSON.c"), str(TABLE_SOURCE), str(MAIN_DIR / "fos_config_parse.c"), str(TABLE_TEST_SOURCE),
            "-lm", "-o", str(binary),
        ],
        capture_output=True,
        text=True,
    )
    assert compile_result.returncode == 0, compile_result.stderr
    run_result = subprocess.run([str(binary)], capture_output=True, text=True)
    assert run_result.returncode == 0, run_result.stdout + run_result.stderr
    assert " 0 failures" in run_result.stdout
