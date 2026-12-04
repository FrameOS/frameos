#!/usr/bin/env python3
"""Generate FrameOS driver registry sources from frame.json."""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


FRAMEOS_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = FRAMEOS_ROOT.parent
BACKEND_ROOT = REPO_ROOT / "backend"
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.codegen.drivers_nim import (  # noqa: E402
    compiled_drivers,
    write_driver_library_nim,
    write_drivers_nim,
)
from app.drivers.devices import drivers_for_frame  # noqa: E402
from app.drivers.waveshare import write_waveshare_driver_nim  # noqa: E402


@dataclass
class FrameStub:
    id: int = 0
    mode: str = "rpios"
    device: str = "framebuffer"
    device_config: dict[str, Any] = field(default_factory=dict)
    scenes: list[Any] = field(default_factory=list)
    gpio_buttons: list[Any] = field(default_factory=list)
    debug: bool = False
    rpios: dict[str, Any] | None = None
    reboot: dict[str, Any] | None = None
    ssh_pass: str | None = None
    ssh_port: int = 22


def load_frame_stub(config_path: Path) -> FrameStub:
    data: dict[str, Any] = {}
    if config_path.exists():
        with config_path.open("r", encoding="utf-8") as fh:
            data = json.loads(fh.read() or "{}")
    return FrameStub(
        device=str(data.get("device", "framebuffer")),
        device_config=dict(data.get("deviceConfig") or {}),
        scenes=list(data.get("scenes") or []),
        gpio_buttons=list(data.get("gpioButtons") or []),
        debug=bool(data.get("debug", False)),
        rpios=dict(data.get("rpios") or {}),
        reboot=dict(data.get("reboot") or {}),
    )


def generate_driver_sources(
    *,
    frameos_root: Path,
    config_path: Path,
    linked: bool = False,
) -> None:
    """The drivers a build of this frame.json loads: each a `.so` beside the
    binary, as a release ships them; `linked` builds them into the binary
    instead (the Android frame's runtime, android-frame/build-runtime-inner.sh).
    No frame gets a build of its own since 2026.12.0."""
    frame = load_frame_stub(config_path)
    drivers = drivers_for_frame(frame)
    if linked:
        from app.codegen.drivers_nim import write_linked_drivers_nim

        drivers_dir = frameos_root / "src" / "drivers"
        (drivers_dir / "drivers.nim").write_text(write_linked_drivers_nim(drivers), encoding="utf-8")
        if drivers.get("waveshare"):
            (drivers_dir / "waveshare" / "driver.nim").write_text(
                write_waveshare_driver_nim(drivers),
                encoding="utf-8",
            )
        shutil.rmtree(drivers_dir / "shared", ignore_errors=True)
        return

    drivers_dir = frameos_root / "src" / "drivers"
    (drivers_dir / "drivers.nim").write_text(
        write_drivers_nim(drivers),
        encoding="utf-8",
    )

    if drivers.get("waveshare"):
        (drivers_dir / "waveshare" / "driver.nim").write_text(
            write_waveshare_driver_nim(drivers),
            encoding="utf-8",
        )

    shared_dir = drivers_dir / "shared"
    shutil.rmtree(shared_dir, ignore_errors=True)
    shared_dir.mkdir(parents=True, exist_ok=True)
    for driver in compiled_drivers(drivers):
        (shared_dir / f"{driver.name}.nim").write_text(
            write_driver_library_nim(driver),
            encoding="utf-8",
        )


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--frameos-root", default=str(FRAMEOS_ROOT), help="Path to the frameos source tree")
    parser.add_argument("--config", default=str(FRAMEOS_ROOT / "frame.json"), help="Frame config JSON")
    parser.add_argument(
        "--linked",
        action="store_true",
        help="Build the drivers into the binary instead of as .so libraries (the Android frame)",
    )
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    generate_driver_sources(
        frameos_root=Path(args.frameos_root).resolve(),
        config_path=Path(args.config).resolve(),
        linked=args.linked,
    )
    print("Generated driver sources" + (" (linked)" if args.linked else ""))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
