## The one rule that makes temp files work on Android: the app's TMPDIR wins
## over the platform default (Nim answers /data/local/tmp there, which an app
## may not write to).

import std/[os, unittest]

import ../temp_dir

suite "frameosTempDir":
  test "TMPDIR wins over the platform's default":
    let previous = getEnv("TMPDIR")
    let dir = getCurrentDir() / "test-temp-dir-tmpdir"
    createDir(dir)
    try:
      putEnv("TMPDIR", dir)
      check frameosTempDir() == dir
    finally:
      if previous.len > 0: putEnv("TMPDIR", previous)
      else: delEnv("TMPDIR")
      removeDir(dir)
