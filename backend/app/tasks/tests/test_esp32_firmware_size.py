from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

# embedded/esp32/tools/firmware_size.py, which writes the per-subsystem split in
# the PR comment's "ESP32 firmware size". Its Nim object names carry the path
# of whichever toolchain built them; a stdlib path the rules miss lands in
# "FrameOS core (Nim)" (#748's choosenim runner image did that to ~190 KB).

REPO_ROOT = Path(__file__).resolve().parents[4]
TOOL = REPO_ROOT / "embedded" / "esp32" / "tools" / "firmware_size.py"


@pytest.fixture(scope="module")
def firmware_size():
    spec = importlib.util.spec_from_file_location("firmware_size", TOOL)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["firmware_size"] = module
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    ("mangled", "name", "group"),
    [
        # choosenim (CI's runner image)
        ("@m..@s..@s..@s.choosenim@stoolchains@snim-2.2.4@slib@ssystem", "nim/lib/system.nim", "Nim stdlib"),
        (
            "@m..@s.choosenim@stoolchains@snim-2.2.4@slib@spure@scollections@stables",
            "nim/lib/pure/collections/tables.nim",
            "Nim stdlib",
        ),
        # the Docker image's /opt/nim
        ("@m..@s..@sopt@snim@slib@spure@sjson", "nim/lib/pure/json.nim", "Nim stdlib"),
        # nixpkgs (the flox shell), whose names are ROT13'd on top
        ("@z..@f..@favk@ffgber@fnop-avz-hajenccrq-2.2.4@favz@fyvo@ffgq@fflapvb", "nim/lib/std/syncio.nim", "Nim stdlib"),
        # nimble packages, the hash dropped
        (
            "@m..@s.nimble@spkgs2@schrono-0.3.1-0123456789abcdef0123456789abcdef01234567@schrono",
            "pkgs/chrono-0.3.1/chrono.nim",
            "Nim packages (chrono, zippy, chroma, qrgen, ...)",
        ),
        # the runtime itself
        ("@mframeos@sinterpreter", "frameos/interpreter.nim", "FrameOS core (Nim)"),
    ],
)
def test_nim_objects_land_in_their_subsystem(firmware_size, mangled: str, name: str, group: str) -> None:
    archive, decoded = firmware_size._decode_name(f"libframeos_nim.a:{mangled}.nim.c.obj")
    assert archive == "libframeos_nim.a"
    assert decoded == name
    assert firmware_size._group_for(archive, decoded) == group


# ESP-IDF 6 (the ESP32-S31's) ships esp-idf-size 2.x, which has no `--format
# json`: `json2`, by memory type and section, keyed by the archive's path.
# The tool reads it into the first format's shape, so the ESP32-S31's size
# document has the tables the others have.


def _json2_entry(name: str, **sections: int) -> dict:
    memory: dict[str, dict[str, dict]] = {"Flash": {}, "DIRAM": {}, "LP SRAM": {}}
    for section, size in sections.items():
        section = "." + section.replace("__", ".")
        kind = "Flash" if section.startswith(".flash") else "LP SRAM" if section.startswith(".rtc") else "DIRAM"
        memory[kind][section] = {"size": size, "size_diff": 0, "abbrev_name": "." + section.rsplit(".", 1)[-1]}
    return {
        "abbrev_name": name,
        "size": sum(sections.values()),
        "size_diff": 0,
        "memory_types": {
            kind: {"size": sum(s["size"] for s in held.values()), "size_diff": 0, "sections": held}
            for kind, held in memory.items()
        },
    }


JSON2_SUMMARY = {
    "version": "1.2",
    "total_size": 3852386,
    "layout": [
        {
            "name": "Flash",
            "total": 0,
            "used": 3725818,
            "free": 0,
            "parts": {
                ".text": {"size": 3118574},
                ".rodata": {"size": 606700},
                ".init_array": {"size": 288},
                ".appdesc": {"size": 256},
            },
        },
        {
            "name": "DIRAM",
            "total": 503744,
            "used": 200916,
            "free": 302828,
            "parts": {".text": {"size": 106076}, ".bss": {"size": 74384}, ".data": {"size": 20456}},
        },
        {"name": "LP SRAM", "total": 32768, "used": 860, "free": 31908, "parts": {".rtc_noinit": {"size": 496}}},
    ],
}

NIM_OBJECT = "@m..@s..@s..@s..@sroot@s.nimble@spkgs2@schrono-0.3.1-0123456789abcdef0123456789abcdef01234567@schrono.nim.c.obj"
JSON2_FILES = {
    f"esp-idf/frameos_nim/libframeos_nim.a:{NIM_OBJECT}": _json2_entry(
        NIM_OBJECT, flash__text=700, flash__rodata=40, dram0__data=8, dram0__bss=64
    ),
    "esp-idf/main/libmain.a:fos_client.c.obj": _json2_entry(
        "fos_client.c.obj", flash__text=900, flash__rodata=100, iram0__text=30, rtc_noinit=16, rtc__data=4
    ),
    "esp-idf/esp_stdio/libesp_stdio.a:stdio_vfs.c.obj": _json2_entry(
        "stdio_vfs.c.obj", flash__text=844, flash__rodata=173415, flash__init_array=8
    ),
    # efuse's own code: on ESP-IDF 5 its archive is where the string pool is.
    "esp-idf/efuse/libefuse.a:esp_efuse_api.c.obj": _json2_entry("esp_efuse_api.c.obj", flash__text=1402),
    "/opt/esp/idf/components/esp_wifi/lib/esp32s31/libpp.a:pp.o": _json2_entry(
        "pp.o", flash__text=42000, flash__rodata_noload=1885, iram0__text=14000, dram0__bss=1234
    ),
    "esp-idf/mbedtls/mbedtls/tf-psa-crypto/core/libtfpsacrypto.a:psa_crypto.c.obj": _json2_entry(
        "psa_crypto.c.obj", flash__text=5000
    ),
}
# Two archives of one name, the component's and Mbed TLS's own.
JSON2_ARCHIVES = {
    "esp-idf/mbedtls/libmbedtls.a": _json2_entry("libmbedtls.a", flash__text=300, flash__rodata=20),
    "esp-idf/mbedtls/mbedtls/library/libmbedtls.a": _json2_entry("libmbedtls.a", flash__text=42000, dram0__bss=8),
    "esp-idf/frameos_nim/libframeos_nim.a": _json2_entry(
        "libframeos_nim.a", flash__text=1149402, flash__rodata=242169, dram0__data=2854, dram0__bss=7931, iram0__text=30
    ),
}


def test_json2_is_read_into_the_first_formats_shape(firmware_size) -> None:
    files = firmware_size._entries_from_json2(JSON2_FILES)
    # Keyed by the archive's name, the object's beside it: nothing cut at `.a`.
    assert set(files) == {
        f"libframeos_nim.a:{NIM_OBJECT}",
        "libmain.a:fos_client.c.obj",
        "libesp_stdio.a:stdio_vfs.c.obj",
        "libefuse.a:esp_efuse_api.c.obj",
        "libpp.a:pp.o",
        "libtfpsacrypto.a:psa_crypto.c.obj",
    }
    # What the image holds: code and data wherever they run, nothing that is
    # zeroed or left alone at boot.
    assert files[f"libframeos_nim.a:{NIM_OBJECT}"] == {
        ".flash.text": 700,
        ".flash.rodata": 40,
        ".dram0.data": 8,
        ".dram0.bss": 64,
        "flash_total": 748,
    }
    assert files["libmain.a:fos_client.c.obj"]["flash_total"] == 900 + 100 + 30 + 4
    assert files["libpp.a:pp.o"]["flash_total"] == 42000 + 14000
    archives = firmware_size._entries_from_json2(JSON2_ARCHIVES)
    assert archives["libmbedtls.a"] == {".flash.text": 42300, ".flash.rodata": 20, ".dram0.bss": 8, "flash_total": 42320}
    # The figure esp-idf-size 1.x gave the same archive's sections.
    assert archives["libframeos_nim.a"]["flash_total"] == 1149402 + 242169 + 2854 + 30

    summary = firmware_size._summary_from_json2(JSON2_SUMMARY)
    assert summary == {
        "flash_code": 3118574,
        "flash_rodata": 606700,
        "flash_other": 544,
        "used_flash_non_ram": 3725818,
        "total_size": 3852386,
        "used_iram": 0,
        "iram_total": 0,
        "used_diram": 200916,
        "diram_total": 503744,
        "used_dram": 0,
        "dram_total": 0,
    }


def _fake_esp_idf_size(formats: tuple[str, ...]):
    """`python -m esp_idf_size` as a version that knows only `formats`."""
    asked: list[list[str]] = []

    class Result:
        def __init__(self, returncode: int, stdout: str) -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = ""

    def run(cmd, check=False, **_kwargs):
        import json
        import subprocess

        asked.append(cmd)
        chosen = cmd[cmd.index("--format") + 1]
        if chosen not in formats:
            if check:
                raise subprocess.CalledProcessError(2, cmd)
            return Result(2, "")
        if chosen == "json":
            doc: dict = {"flash_code": 1} if "--files" not in cmd and "--archives" not in cmd else {}
        elif "--files" in cmd:
            doc = JSON2_FILES
        elif "--archives" in cmd:
            doc = JSON2_ARCHIVES
        else:
            doc = JSON2_SUMMARY
        return Result(0, json.dumps(doc))

    return run, asked


def test_measure_writes_the_tables_from_json2(firmware_size, tmp_path: Path, monkeypatch) -> None:
    import argparse
    import json

    (tmp_path / "frameos_esp32.map").write_text("")
    (tmp_path / "frameos_esp32.bin").write_bytes(b"\0" * 1024)
    run, asked = _fake_esp_idf_size(("json2",))
    monkeypatch.setattr(firmware_size.subprocess, "run", run)
    out = tmp_path / "firmware-size.json"
    args = argparse.Namespace(
        build_dir=str(tmp_path),
        map=None,
        platform="esp32-s31",
        version="test",
        git_sha="",
        app_slot_bytes=4128768,
        flash_bytes=16777216,
        out=str(out),
    )
    assert firmware_size.measure(args) == 0
    doc = json.loads(out.read_text())
    assert doc["sections"]["flash_code"] == 3118574
    assert doc["groups"]["Nim packages (chrono, zippy, chroma, qrgen, ...)"] == {"flash": 748, "text": 700, "rodata": 40}
    assert doc["groups"]["fos_* firmware shell (C)"]["flash"] == 1034
    # ESP-IDF 6's names: the string pool's archive, and Mbed TLS 4's crypto.
    assert doc["groups"]["String pool (attributed to esp_stdio)"]["flash"] == 844 + 173415 + 8
    # One archive holds the pool: efuse's is ESP-IDF's own code here.
    assert "String pool (attributed to efuse)" not in doc["groups"]
    assert doc["groups"]["ESP-IDF misc"]["flash"] == 1402
    assert doc["groups"]["mbedTLS + certificates"]["flash"] == 5000
    assert doc["groups"]["Wi-Fi stack"]["flash"] == 56000
    assert doc["archives"] == {"libframeos_nim.a": 1394455, "libmbedtls.a": 42320}
    assert doc["files"][0] == {
        "name": "stdio_vfs.c.obj",
        "archive": "libesp_stdio.a",
        "group": "String pool (attributed to esp_stdio)",
        "flash": 174267,
    }
    # The first format is asked for first, and `json2` only where it is refused.
    assert [cmd[cmd.index("--format") + 1] for cmd in asked] == ["json", "json2"] * 3


def test_one_archive_of_an_image_holds_the_string_pool(firmware_size) -> None:
    # ESP-IDF 5 (the S3): the pool is attributed to efuse's archive.
    idf5 = firmware_size._pool_archive(["libefuse.a:esp_efuse_api.c.obj", "libmain.a:fos_client.c.obj"])
    assert firmware_size._group_for("libefuse.a", "esp_efuse_api.c.obj", idf5) == "String pool (attributed to efuse)"
    # ESP-IDF 6 (the S31): to esp_stdio's, and efuse's archive is efuse.
    idf6 = firmware_size._pool_archive(["libefuse.a:esp_efuse_api.c.obj", "libesp_stdio.a:stdio_vfs.c.obj"])
    assert firmware_size._group_for("libesp_stdio.a", "stdio_vfs.c.obj", idf6) == "String pool (attributed to esp_stdio)"
    assert firmware_size._group_for("libefuse.a", "esp_efuse_api.c.obj", idf6) == "ESP-IDF misc"
    # Nothing else's group depends on it.
    assert firmware_size._group_for("libmain.a", "fos_client.c.obj", idf6) == "fos_* firmware shell (C)"


def test_the_first_format_is_still_read_as_it_is(firmware_size, tmp_path: Path, monkeypatch) -> None:
    run, asked = _fake_esp_idf_size(("json", "json2"))
    monkeypatch.setattr(firmware_size.subprocess, "run", run)
    assert firmware_size._run_esp_idf_size(tmp_path / "frameos_esp32.map") == {"flash_code": 1}
    assert [cmd[cmd.index("--format") + 1] for cmd in asked] == ["json"]


def _size_doc(tmp_path: Path, platform: str, app: int, shell: int) -> str:
    import json

    doc = {
        "schema": 1,
        "platform": platform,
        "app_bytes": app,
        "merged_bytes": app + 65536,
        "app_slot_bytes": 4128768,
        "groups": {"fos_* firmware shell (C)": {"flash": shell, "text": shell, "rodata": 0}},
        "details": {"fos_* firmware shell (C)": {"fos_client.c": shell}},
        "files": [{"name": "fos_client.c.obj", "archive": "libmain.a", "group": "fos_* firmware shell (C)", "flash": shell}],
    }
    path = tmp_path / f"{platform}-{app}.json"
    path.write_text(json.dumps(doc))
    return str(path)


def _render(firmware_size, tmp_path: Path, current: list[str], baseline: list[str]) -> str:
    import argparse

    out = tmp_path / "comment.md"
    args = argparse.Namespace(
        current=current, baseline=baseline, baseline_label="v1", intro="", footer="", top=30, detail_top=12, out=str(out)
    )
    assert firmware_size.render(args) == 0
    return out.read_text()


def test_the_comment_breaks_down_each_chip_once(firmware_size, tmp_path: Path) -> None:
    # CI hands over the S3's image, the same code in the 32 MB layout, and the
    # ESP32-S31's: the S3's tables once, and the S31's own, which until its
    # document had any were not there to show.
    current = [
        _size_doc(tmp_path, "esp32-s3", 3400000, 344000),
        _size_doc(tmp_path, "esp32-s3-32mb", 3400000, 344000),
        _size_doc(tmp_path, "esp32-s31", 3850000, 367000),
    ]
    baseline = [
        _size_doc(tmp_path, "esp32-s3", 3410000, 345000),
        _size_doc(tmp_path, "esp32-s3-32mb", 3410000, 345000),
        _size_doc(tmp_path, "esp32-s31", 3852000, 369000),
    ]
    text = _render(firmware_size, tmp_path, current, baseline)
    assert text.count("### Breakdown by subsystem") == 2
    assert text.index("### Breakdown by subsystem — `esp32-s3`\n") < text.index("### Breakdown by subsystem — `esp32-s31`\n")
    assert "Breakdown by subsystem — `esp32-s3-32mb`" not in text
    s31 = text[text.index("### Breakdown by subsystem — `esp32-s31`") :]
    assert "| fos_* firmware shell (C) | 367,000 | 369,000 | -2,000 (-0.5%) |" in s31
    assert "| `fos_client.c.obj` | -2,000 | 367,000 | 369,000 |" in s31
    # The largest objects are listed for the first image alone.
    assert text.count("<summary>Largest ") == 1 and "<summary>Largest " not in s31
    # Every image is in the totals, as before.
    for platform in ("esp32-s3", "esp32-s3-32mb", "esp32-s31"):
        assert f"| **{platform}** app (OTA image) |" in text


def test_the_first_images_tables_are_the_last_to_go(firmware_size, tmp_path: Path, monkeypatch) -> None:
    current = [_size_doc(tmp_path, "esp32-s3", 3400000, 344000), _size_doc(tmp_path, "esp32-s31", 3850000, 367000)]
    whole = _render(firmware_size, tmp_path, current, [])
    monkeypatch.setattr(firmware_size, "COMMENT_ROOM", len(whole) - 1)
    text = _render(firmware_size, tmp_path, current, [])
    assert "### Breakdown by subsystem — `esp32-s3`\n" in text
    assert "Breakdown by subsystem — `esp32-s31`" not in text
    assert "| **esp32-s31** app (OTA image) |" in text
