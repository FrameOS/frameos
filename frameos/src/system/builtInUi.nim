## What a host asks of a panel for the frame's own screens: how they draw for
## it, and whether anything on it takes a tap. The scene switcher and the
## scene settings drew with the rest of this module until they became system
## apps (system/apps, docs/system-apps.md).

import std/json
import pixie
import frameos/types
import frameos/panel_shape

proc panelLook*(frameConfig: FrameConfig, canvas: Image = nil): tuple[paper, slow: bool] =
  ## How the switcher and the settings draw for the panel: in e-paper's look
  ## (black on white, an inverted highlight) where it draws in inks
  ## (panel_shape.panelIsPaper), and hearing taps alone, waiting for every
  ## thumbnail and going back later where a press costs a refresh
  ## (panelIsFast). A board says by its panel (panel_shape.boardPanelFormat),
  ## a Pi by its device; the canvas only where neither has (an ESP32's LCD
  ## canvas is its RGB565 buffer). One proc for both: the firmware pays for
  ## one.
  let lcd = not canvas.isNil and canvas.format == pfRgb565
  when defined(frameosEmbedded):
    (panelIsPaper("", lcd), not panelIsFast("", lcd))
  else:
    if frameConfig.isNil: (false, false)
    else: (panelIsPaper(frameConfig.device, lcd), not panelIsFast(frameConfig.device, lcd))


proc takesNoTaps*(frameConfig: FrameConfig, paper: bool): bool =
  ## Nothing on this frame takes a tap: e-paper whose event map binds its keys
  ## and nothing else. Every touch screen's preset binds the swipes in from
  ## its edges (fos_board.c's TOUCH_EDGE_SWIPES, device_event_map.nim, the
  ## SPA's table), so a map of keys alone is a board of keys alone: the
  ## reTerminal E1001, E1002 and E1004. A frame with no map, or any rule that
  ## is not a key's, may have a finger or a mouse, and keeps the buttons. A
  ## display that is only handed pictures (`panelHandedPictures`: a USB disk,
  ## an EMDX) takes no tap whatever its map, and never opens a list as home.
  if panelHandedPictures(if frameConfig.isNil: "" else: frameConfig.device):
    return true
  if not paper or frameConfig.isNil or frameConfig.eventMap.isNil or
      frameConfig.eventMap.kind != JArray or frameConfig.eventMap.len == 0:
    return false
  for rule in frameConfig.eventMap:
    if rule{"event"}.getStr() != "button":
      return false
  true

