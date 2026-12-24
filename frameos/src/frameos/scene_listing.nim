## The frame's scenes as its host lists them, in its scene list's order: what
## the scene switcher (system/apps/sceneSwitcher, a system app) shows,
## `app.frame.scenes` hands a desktop, and the scene settings read. One
## listing per host (`sceneSwitcherListing`: runner's scene_switcher_linux.nim,
## an ESP32's catalog, the browser's payload), one shape for every reader
## (`listingItem`).

import std/[json, tables]
from pixie import Image
from frameos/events import isSceneSettings
from frameos/types import FrameConfig
from frameos/events_gen import SceneSwitcherId

{.push overflowChecks: off, rangeChecks: off, boundChecks: off.}

type
  SwitcherEntry* = object
    id*, name*: string
    windowSize*: string ## its own size in a desktop's window, "" for none: 800x480 (app.frame.scenes)
    icon*: string ## its icon, one path in 0 0 24 24 (scene_icon.nim), "" for none
    category*: string ## its category by its name ("Photos"), as the scene has it, "" for none
    opens*: string ## the file types it opens ("pdf", "txt md"), as the scene has it, "" for none

  SwitcherListing* = proc (): seq[SwitcherEntry] {.nimcall, gcsafe, raises: [Exception].}
    ## The frame's scenes in its scene list's order, with their names.

  SwitcherThumbnail* = proc (frameConfig: FrameConfig, sceneId: string,
      width, height: int): Image {.nimcall, gcsafe, raises: [Exception].}
    ## A scene's last picture, `width` x `height` or smaller in that shape, or
    ## nil. Kept by a Linux host (scene_switcher_linux.nim); nothing has drawn
    ## it since the switcher drew names alone (2026-11-21).
  SwitcherThumbnailPass* = proc (start: bool): bool {.nimcall, gcsafe, raises: [Exception].}
    ## Around a render's pictures: `start` before the first, then after the
    ## last, whether one was left out for time.

var
  sceneSwitcherListing*: SwitcherListing
  sceneSwitcherThumbnail*: SwitcherThumbnail
  sceneSwitcherThumbnailPass*: SwitcherThumbnailPass

proc putText(node: JsonNode, key, text: string, always = false) =
  ## `node[key] = text`, where there is any text (or `always`).
  if always or text.len > 0:
    node.fields[key] = newJString(text)

proc listingItem*(entry: SwitcherEntry): JsonNode =
  ## The scene as `app.frame.scenes` lists it (docs/scene-layouts.md
  ## "Windows"): `{id, name}`, and its window size, icon, category and the
  ## file types it opens where it has them. One builder for every host, so
  ## their listings stay alike.
  result = newJObject()
  result.putText("id", entry.id, always = true)
  result.putText("name", entry.name, always = true)
  result.putText("windowSize", entry.windowSize)
  result.putText("icon", entry.icon)
  result.putText("category", entry.category)
  result.putText("opens", entry.opens)

proc listEntries*(): seq[SwitcherEntry] =
  ## The host's scene list, empty without a host or when it fails.
  if not sceneSwitcherListing.isNil:
    try:
      result = sceneSwitcherListing()
    except Exception:
      result = @[]

proc listing*(): JsonNode =
  ## The host's scene list as `app.frame.scenes` has it.
  result = newJArray()
  for entry in listEntries():
    result.elems.add listingItem(entry)

proc isBuiltInScene*(sceneId: string): bool =
  ## A scene the runtime holds itself: no slot, no file. The switcher and the
  ## scene settings (system apps, system/apps.nim; the settings on a desktop
  ## one a scene, `settingsWindowId`).
  sceneId == SceneSwitcherId or isSceneSettings(sceneId)

{.pop.}
