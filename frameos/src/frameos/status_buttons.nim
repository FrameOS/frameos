## What the status screens' buttons do (utils/status_screen.nim draws them):
## the index scene's and an ESP32's with no scene to show (Scenes, Settings),
## and a Pi's setup hotspot's (Set up Wi-Fi here). Each opens a built-in scene
## the way a key or a swipe does, so what comes of it, Back included, is the
## dispatcher's.

import std/json
import ./channels
import ./events_gen
import ./utils/status_screen

proc pressStatusButton*(buttons: openArray[StatusButton], x, y: int): bool =
  ## A tap at (x, y), in the canvas's pixels. False where there is no button.
  let index = statusButtonAt(buttons, x, y)
  if index < 0:
    return false
  let payload = newJObject()
  if buttons[index].kind != sbScenes:
    payload["page"] = newJString("frame")
  sendEvent(if buttons[index].kind == sbScenes: evSceneSwitcher else: evSceneSettings, payload, eoScene)
  true
