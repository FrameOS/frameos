## The settings of the app around the runtime, where there is one: an Android
## frame's (docs/android-frame.md "The panel's own settings"), which hold what
## only Android's side knows and where a new frame gets its scenes. The app
## opens them on a hold in the corner, which nothing on the picture says, so
## the runtime's own pages have a button for them too: the index scene's
## Settings and the frame page's App settings.
##
## The driver that has the connection to the app sets the hook
## (drivers/androidFrame, linked into that runtime: a driver built as a .so has
## its own copy of this module, as with panel_gravity.nim).

import ./frame_settings_hooks

var openAppSettingsHook*: proc() {.nimcall, gcsafe, raises: [].}
  ## Asks the app to show its settings. nil where there is no such app.

proc hasAppSettings*(): bool =
  ## Not while a scene runs on an event from the HTTP write door, which opens
  ## no page of the frame's own (frame_settings_hooks.nim).
  not openAppSettingsHook.isNil and not framePageWithheld

proc openAppSettings*(): bool =
  ## False where there is no app to ask.
  result = hasAppSettings()
  if result:
    openAppSettingsHook()
