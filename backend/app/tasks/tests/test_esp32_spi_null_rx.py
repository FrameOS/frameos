"""ESP-IDF's SPI master and a DMA buffer there is no memory for (main/fos_spi_null_rx.h)."""
import shutil
import subprocess
from pathlib import Path

import pytest

ESP32 = Path(__file__).resolve().parents[4] / "embedded" / "esp32"
HEADER = ESP32 / "main" / "fos_spi_null_rx.h"


def test_a_copy_from_null_copies_nothing(tmp_path):
    cc = shutil.which("cc") or shutil.which("gcc")
    if cc is None:
        pytest.skip("no C compiler")
    source = tmp_path / "copy.c"
    # Included as spi_master.c includes it: string.h comes again after it.
    source.write_text(
        """
#include <string.h>
int main(void)
{
    char to[8] = "before!";
    if (memcpy(to, NULL, sizeof(to)) != to || strcmp(to, "before!") != 0) return 1;
    if (memcpy(to, "after!!", sizeof(to)) != to || strcmp(to, "after!!") != 0) return 2;
    return 0;
}
"""
    )
    binary = tmp_path / "copy"
    subprocess.run(
        [cc, "-O2", "-Wall", "-Wextra", "-Werror", "-include", str(HEADER), "-o", str(binary), str(source)],
        check=True,
    )
    assert subprocess.run([str(binary)]).returncode == 0


def test_spi_master_is_compiled_with_it():
    cmake = (ESP32 / "CMakeLists.txt").read_text()
    assert "src/gpspi/spi_master.c" in cmake
    assert '"-include" "${CMAKE_CURRENT_LIST_DIR}/main/fos_spi_null_rx.h"' in cmake
