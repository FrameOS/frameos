## A frame that guards its HTTP API with a key has a key.
##
## `frameAccess` defaults to `private` (config.nim), and in `private` and
## `protected` mode the frame's pages and its scene API open only with
## frame.json's `frameAccessKey` (server/auth.nim `hasAccess`), the key the
## control QR code (`data/qr`, "Frame Control URL") and the status screen's
## link carry. A self-hosted backend mints one per frame (`new_frame`) and
## deploys it; `scripts/frameos-setup.sh` mints one on a Raspberry Pi OS
## install. A card flashed from a generic release image has neither: the image
## is everyone's, so it can hold no key, and FrameOS Cloud drives the frame
## over its hub link and never needs the frame's HTTP key. Such a frame ran
## `private` with an empty key, which opens nothing: its control QR said
## `http://frame.local:8787/c?k=` and every scan was a 401 (2026-11-29, a
## cloud-managed Pi Zero 2 W).
##
## So the key is minted where per-device secrets are minted: on the device,
## once, at the runtime's start, like the admin session salt
## (server/auth.nim) and the cloud identity key pair (cloud/identity.nim),
## and written into frame.json so it stays across restarts. A backend that
## adopts the card takes this key over (backend `frame_sync.py`); a backend
## deploy writes its own over it. The key never goes into a log line.
##
## The owner reads it off the frame's own screen: the frame page's Local API
## section (docs/local-api.md, docs/scene-settings.md "Local API") shows it
## when asked, for a while. Whether it is on the screen now is kept here, for
## the runner, which stores no picture of it.

import std/[atomics, json, monotimes, os, strutils, sysrand, times]
import frameos/config
import frameos/types
import frameos/utils/system

const
  FrameAccessKeyBytes = 20
  AccessKeyShownSeconds* = 300
    ## How long the key stays on the frame page once asked for. The page draws
    ## again just after (system/apps/sceneSettings KEY_SHOWN).

var accessKeyShownUntil: Atomic[int64]
  ## Monotonic seconds; 0 while the key is not on the screen. A number, so any
  ## thread may ask.

proc monoSeconds(): int64 = (getMonoTime() - MonoTime()).inSeconds

proc showAccessKey*() = accessKeyShownUntil.store(monoSeconds() + AccessKeyShownSeconds)
proc hideAccessKey*() = accessKeyShownUntil.store(0)
proc accessKeyShowing*(): bool = accessKeyShownUntil.load() > monoSeconds()

type FrameAccessKeyMint* = object
  minted*: bool    ## the frame had no key and has one now
  persisted*: bool ## and it is in frame.json
  error*: string   ## why it is not, when it is not

proc frameAccessKeyMissing*(config: FrameConfig): bool =
  ## True for a frame whose HTTP API asks for a key it does not have.
  not config.isNil and config.frameAccess != "public" and config.frameAccessKey.len == 0

proc newFrameAccessKey*(): string =
  ## 40 hex characters from the system's secure random source.
  var bytes: array[FrameAccessKeyBytes, byte]
  if not urandom(bytes):
    raise newException(OSError, "No secure random source available")
  result = newStringOfCap(bytes.len * 2)
  for value in bytes:
    result.add(toHex(value.int, 2).toLowerAscii())

proc ensureFrameAccessKey*(config: FrameConfig, configPath = ""): FrameAccessKeyMint =
  ## Gives `config` a key when it guards its API with one it does not have,
  ## and writes it into frame.json. Run once, on the runtime's thread, before
  ## the server starts: nothing else writes frame.json yet. Never raises: a
  ## frame.json that cannot be written leaves the key in memory for this run
  ## (the frame works, the next start mints another), and says why.
  if not frameAccessKeyMissing(config):
    return
  let key =
    try:
      newFrameAccessKey()
    except CatchableError as e:
      result.error = e.msg
      return
  config.frameAccessKey = key
  result.minted = true
  let path = getConfigFilename(configPath)
  try:
    if path.endsWith(".gz"):
      result.error = "frame.json is compressed: " & path
      return
    if not fileExists(path):
      result.error = "no frame.json at " & path
      return
    let data = parseFile(path)
    if data.kind != JObject:
      result.error = "frame.json is not an object: " & path
      return
    if data{"frameAccessKey"}.getStr("").len > 0:
      # Written since the config was read: that key is the frame's.
      config.frameAccessKey = data["frameAccessKey"].getStr()
      result.minted = false
      return
    data["frameAccessKey"] = %key
    # Atomic and 0600 from the first byte, like every other frame.json write.
    writePrivateFile(path, pretty(data, indent = 4) & "\n")
    result.persisted = true
  except CatchableError as e:
    result.error = e.msg
