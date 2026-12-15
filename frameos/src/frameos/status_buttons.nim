## What the status screens' buttons do (utils/status_screen.nim draws them):
## the index scene's and an ESP32's with no scene to show (Scenes, Settings),
## and a Pi's setup hotspot's (Set up Wi-Fi here). Each opens a built-in scene
## the way a key or a swipe does, so what comes of it, Back included, is the
## dispatcher's. Settings in an app (an Android frame's) is the app's own
## settings (app_settings.nim): a frame with no scenes gets its first ones
## there.

import std/json
when not defined(frameosEmbedded):
  import ./app_settings
import ./channels
import ./events_gen
import ./utils/status_screen

{.push boundChecks: off, overflowChecks: off, rangeChecks: off.}

proc pressStatusButton*(buttons: openArray[StatusButton], x, y: int): bool =
  ## A tap at (x, y), in the canvas's pixels. False where there is no button.
  let index = statusButtonAt(buttons, x, y)
  result = index >= 0
  if result:
    when not defined(frameosEmbedded):
      if buttons[index].kind == sbSettings and openAppSettings():
        return
    if buttons[index].kind == sbScenes: sendEvent(evSceneSwitcher, newJObject(), eoScene)
    else: sendEvent(evSceneSettings, %*{"page": "frame"}, eoScene)

{.pop.}
