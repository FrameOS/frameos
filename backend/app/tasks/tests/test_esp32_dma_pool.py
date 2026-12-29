from __future__ import annotations

import re
from pathlib import Path

# The internal RAM kept for DMA is no malloc()'s (main/fos_dma_pool.c). ESP-IDF
# 5.5.7 and 6.1 give the pool MALLOC_CAP_DEFAULT, and nothing in a build says so:
# no setting changed. The override has to stay linked, and its caps as they are.

ESP32_DIR = Path(__file__).resolve().parents[4] / "embedded" / "esp32"
NAME = "esp_psram_extram_reserve_dma_pool"


def test_the_pool_is_not_open_to_malloc():
    source = (ESP32_DIR / "main" / "fos_dma_pool.c").read_text()
    code = re.sub(r"//[^\n]*", "", source)
    caps = re.search(r"caps\[\] = \{([^}]*)\}", code)
    assert caps, "fos_dma_pool.c hands the pool's caps over as a table"
    assert "MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL" in caps.group(1)
    assert "MALLOC_CAP_DEFAULT" not in code


def test_the_override_is_linked_and_its_call_checked():
    cmake = (ESP32_DIR / "main" / "CMakeLists.txt").read_text()
    assert '"fos_dma_pool.c"' in cmake
    assert f"-Wl,--wrap={NAME}" in cmake
    assert f"-u __wrap_{NAME}" in cmake
    # An ESP-IDF that calls something else fails the configure.
    assert re.search(rf'NOT fos_app_startup MATCHES "{NAME}', cmake)
