import std/[json, os, strutils, unittest, times]
import ../types
import ../config
import ../frame_access_key
import ../utils/url

suite "frame access key":
  setup:
    let dir = getTempDir() / ("frameos-access-key-" & $epochTime())
    createDir(dir)
    let path = dir / "frame.json"
  teardown:
    removeDir(dir)

  test "a generic image's private frame gets a key, written into frame.json":
    # What a generic release image ships (tools/buildroot-images
    # ReleaseImageFrame): private, no key.
    writeFile(path, $(%*{"name": "FrameOS Setup", "frameHost": "frame.local", "framePort": 8787,
      "frameAccess": "private", "frameAccessKey": ""}))
    let config = parseFrameConfig(readFile(path))
    check frameAccessKeyMissing(config)
    let mint = ensureFrameAccessKey(config, path)
    check mint.minted
    check mint.persisted
    check mint.error == ""
    check config.frameAccessKey.len == 40
    check config.frameAccessKey.toLowerAscii() == config.frameAccessKey
    let data = parseFile(path)
    check data["frameAccessKey"].getStr == config.frameAccessKey
    check data["name"].getStr == "FrameOS Setup"
    when defined(posix):
      check getFilePermissions(path) == {fpUserRead, fpUserWrite}
    # The next start reads it back and mints nothing.
    let again = parseFrameConfig(readFile(path))
    check not frameAccessKeyMissing(again)
    check not ensureFrameAccessKey(again, path).minted
    check again.frameAccessKey == config.frameAccessKey
    # And the control QR's link opens the frame.
    check authenticatedFrameUrl(again, "/c") == "http://frame.local:8787/c?k=" & config.frameAccessKey

  test "no frameAccess at all is private, and gets a key too":
    writeFile(path, $(%*{"name": "x"}))
    let config = parseFrameConfig(readFile(path))
    check config.frameAccess == "private"
    check ensureFrameAccessKey(config, path).persisted
    check parseFile(path)["frameAccessKey"].getStr.len == 40

  test "protected mode guards writes with the key, so it gets one":
    writeFile(path, $(%*{"frameAccess": "protected"}))
    let config = parseFrameConfig(readFile(path))
    check ensureFrameAccessKey(config, path).minted

  test "a key a plane gave the frame is kept":
    writeFile(path, $(%*{"frameAccess": "private", "frameAccessKey": "backend-key"}))
    let before = readFile(path)
    let config = parseFrameConfig(before)
    check not ensureFrameAccessKey(config, path).minted
    check config.frameAccessKey == "backend-key"
    check readFile(path) == before

  test "a public frame needs no key":
    writeFile(path, $(%*{"frameAccess": "public"}))
    let before = readFile(path)
    let config = parseFrameConfig(before)
    check not frameAccessKeyMissing(config)
    check not ensureFrameAccessKey(config, path).minted
    check config.frameAccessKey == ""
    check readFile(path) == before

  test "a frame.json that cannot be written keeps the key for this run and says why":
    let config = parseFrameConfig($(%*{"frameAccess": "private"}))
    let mint = ensureFrameAccessKey(config, dir / "missing" / "frame.json")
    check mint.minted
    check not mint.persisted
    check mint.error.len > 0
    check config.frameAccessKey.len == 40

  test "two frames never share a key":
    check newFrameAccessKey() != newFrameAccessKey()
