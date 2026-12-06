from __future__ import annotations

import re
import subprocess
from pathlib import Path

# The firmware's one registry component (espressif/esp_websocket_client, the
# cloud socket) was named by a range ("^1.2.0") and resolved when an image was
# built: a signed release compiled whatever the registry served that day. The
# component manager's lock is committed now. It names the exact version and
# the hash of its files, the manager checks the download against it, and it
# is in the Docker build context too, where the release image is built from.
#
# The ESP32-S31 builds on ESP-IDF 6.1 with registry components of its own
# (esp_tinyusb, and cJSON, which 6.x moved out of IDF), so it has a lock of
# its own, named in CMakeLists.txt; each lock holds what its build solved.
# The S3 has one of its own too: TinyUSB for the USB disk (docs/usb-disk.md),
# in the display component's manifest, which the S31 has no use for.

REPO_ROOT = Path(__file__).resolve().parents[4]
ESP32_DIR = REPO_ROOT / "embedded" / "esp32"
LOCK = ESP32_DIR / "dependencies.lock"
S31_LOCK = ESP32_DIR / "dependencies.lock.esp32s31"
LOCKS = (LOCK, S31_LOCK)
MANIFEST = ESP32_DIR / "main" / "idf_component.yml"
MANIFESTS = (MANIFEST, ESP32_DIR / "components" / "frameos_display" / "idf_component.yml")


def _registry_dependencies() -> list[str]:
    names = [
        name
        for manifest in MANIFESTS
        for name in re.findall(r"^  ([a-z0-9_]+/[a-z0-9_]+):", manifest.read_text(), re.M)
    ]
    assert names, "no registry component in the manifests: this test and the lock can go"
    return names


def _s3_only_dependencies() -> set[str]:
    """Components a manifest names for the ESP32-S3 alone (`if: "target ==
    esp32s3"`): in the S3's lock and never the S31's."""
    only = set()
    for manifest in MANIFESTS:
        for name, block in re.findall(r"^  ([a-z0-9_]+/[a-z0-9_]+):\n((?:    .*\n)+)", manifest.read_text(), re.M):
            if re.search(r'^\s+- if: "target == esp32s3"$', block, re.M):
                only.add(name)
    return only


def test_the_lock_is_in_the_tree_and_in_the_build_context():
    for lock in LOCKS:
        assert lock.is_file(), f"embedded/esp32/{lock.name} is not committed"
        if (REPO_ROOT / ".git").exists():
            ignored = subprocess.run(["git", "check-ignore", "-q", str(lock)], cwd=REPO_ROOT)
            assert ignored.returncode != 0, f"git still ignores {lock.name}"
    assert "dependencies.lock" not in (ESP32_DIR / ".gitignore").read_text()
    assert "dependencies.lock" not in (REPO_ROOT / ".dockerignore").read_text()
    assert S31_LOCK.name in (ESP32_DIR / "CMakeLists.txt").read_text(), "the S31 build does not read its lock"


def test_every_registry_component_is_pinned_by_version_and_hash():
    locks = {lock.name: lock.read_text() for lock in LOCKS}
    for name in _registry_dependencies():
        found = []
        for lock_name, lock in locks.items():
            block = re.search(rf"^  {re.escape(name)}:\n((?:    .*\n)+)", lock, re.M)
            if not block:
                continue
            found.append(lock_name)
            assert re.search(r"^    component_hash: [0-9a-f]{64}$", block.group(1), re.M), f"{name}: no hash"
            assert re.search(r"^    version: \d+\.\d+\.\d+\S*$", block.group(1), re.M), f"{name}: no exact version"
            assert f"- {name}" in lock.split("direct_dependencies:")[1]
        assert found, f"{name} is in no lock"
    # Every component the S3 builds with is one the S31 builds with (its
    # extras are the S31's alone), at the same version.
    s3_only = _s3_only_dependencies()
    assert "espressif/tinyusb" in s3_only
    assert set(re.findall(r"^  (\S+/\S+):", locks[LOCK.name], re.M)) - s3_only <= set(
        re.findall(r"^  (\S+/\S+):", locks[S31_LOCK.name], re.M)
    )
    for name in s3_only:
        assert re.search(rf"^  {re.escape(name)}:", locks[LOCK.name], re.M), f"{name} is not in the S3's lock"
        assert not re.search(rf"^  {re.escape(name)}:", locks[S31_LOCK.name], re.M), f"{name} is in the S31's lock"


def test_both_locks_were_solved_from_this_manifest():
    # The manager re-solves a lock whose manifest_hash is not the manifest's,
    # and a re-solve takes whatever the registry serves that day: a change to
    # idf_component.yml refreshes both locks (embedded/esp32/README.md).
    hashes = {lock.name: re.search(r"^manifest_hash: ([0-9a-f]{64})$", lock.read_text(), re.M) for lock in LOCKS}
    assert all(hashes.values()), hashes
    assert len({match.group(1) for match in hashes.values() if match}) == 1, "one lock is for another manifest"
