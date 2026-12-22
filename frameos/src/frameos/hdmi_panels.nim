## HDMI panels that have to be told their mode (docs/hdmi-panels.md). They are
## the `framebuffer` device in every way (the frameBuffer driver, /dev/fb0) but
## two: a Pi's firmware does not find their resolution by itself, so setup
## writes the maker's timings into config.txt, and the frame knows their glass
## (a round one shows only its circle: `panel_shape.panelIsRound`).
##
## A device is `hdmi.<maker>_<inches>_<size>`, its inches written as a panel's
## are ("5in0"), which is where the render scale reads them. A new panel is a
## row here, in the backend's `HDMI_PANELS` (app/drivers/devices.py) and in the
## SPA's (frontend/src/utils/hdmiPanels.ts); test_hdmi_panels.py holds the
## three together.

import std/strutils

type HdmiPanel* = object
  device*: string
  label*: string
  width*, height*: int
  round*: bool
  bootLines*: seq[string] ## config.txt, the maker's own lines

const
  HdmiDevicePrefix* = "hdmi."
  HdmiPanels*: seq[HdmiPanel] = @[
    # https://www.waveshare.com/wiki/5inch_1080x1080_LCD
    HdmiPanel(device: "hdmi.waveshare_5in0_1080x1080", label: "Waveshare 5\" 1080x1080 Round LCD (HDMI)",
      width: 1080, height: 1080, round: true, bootLines: @[
        "hdmi_pixel_freq_limit=356000000",
        "hdmi_timings=1080 0 68 32 100 1080 0 12 4 16 0 0 0 60 0 85500000 0"]),
    # https://docs.waveshare.com/7inch_1080x1080_LCD/User-Guide-Rpi
    HdmiPanel(device: "hdmi.waveshare_7in0_1080x1080", label: "Waveshare 7\" 1080x1080 Round LCD (HDMI)",
      width: 1080, height: 1080, round: true, bootLines: @[
        "hdmi_pixel_freq_limit=200000000",
        "hdmi_timings=1080 0 80 20 80 1080 0 10 10 14 0 0 0 60 0 84210000 0"]),
    # https://docs.waveshare.com/8.2inch_1080x1080_LCD/User-Guide-Rpi
    HdmiPanel(device: "hdmi.waveshare_8in2_1080x1080", label: "Waveshare 8.2\" 1080x1080 Round LCD (HDMI)",
      width: 1080, height: 1080, round: true, bootLines: @[
        "hdmi_timings=1080 0 40 8 132 1080 0 17 3 68 0 0 0 60 0 88000000 3"]),
  ]
  BlockBegin* = "# FrameOS HDMI panel: begin (written by FrameOS setup)"
  BlockEnd* = "# FrameOS HDMI panel: end"

proc isHdmiDevice*(device: string): bool =
  ## Whether the frame draws on an HDMI output through /dev/fb0: the plain
  ## `framebuffer` or a panel named here. A panel this runtime does not know
  ## yet is one too: it shows what it can, which beats a frame with no driver.
  device == "framebuffer" or device.startsWith(HdmiDevicePrefix)

proc findHdmiPanel*(device: string): tuple[found: bool, panel: HdmiPanel] =
  for panel in HdmiPanels:
    if panel.device == device:
      return (true, panel)

proc hdmiPanelIsRound*(device: string): bool =
  if not device.startsWith(HdmiDevicePrefix):
    return false
  for panel in HdmiPanels:
    if panel.device == device:
      return panel.round

proc hdmiPanelBlock*(device: string): seq[string] =
  ## The lines between the two marks, marks included; empty for any device
  ## that needs none.
  let (found, panel) = findHdmiPanel(device)
  if not found:
    return
  # [all]: the lines hold whatever [pi4]-like filter the file ends in.
  # hotplug forced, or a panel that wakes slower than the Pi gets no signal.
  # 16 bits a pixel: the runner draws straight into the panel's own format
  # (panel_canvas.nim), a third of the time a 32 bit frame took.
  result = @[BlockBegin, "[all]", "hdmi_force_hotplug=1", "hdmi_group=2", "hdmi_mode=87", "framebuffer_depth=16"]
  result.add(panel.bootLines)
  result.add(BlockEnd)

proc lineFrom(lines: seq[string], line: string, first: int): int =
  for i in first ..< lines.len:
    if lines[i] == line:
      return i
  -1

proc applyHdmiPanel*(content: string, device: string): tuple[content: string, changed: bool] =
  ## config.txt with this device's block and no other's. Only what stands
  ## between the marks is ever taken out: timings somebody wrote by hand stay.
  ## The block goes last, where its lines win over theirs.
  let wanted = hdmiPanelBlock(device)
  var kept, held: seq[string]
  let lines = content.splitLines()
  var i = 0
  while i < lines.len:
    if lines[i] == BlockBegin:
      let last = lineFrom(lines, BlockEnd, i)
      if last >= 0:
        held.add(lines[i .. last])
        i = last + 1
        continue
      # A mark with no end (a file cut short, an edit): only the mark goes.
      held.add(lines[i])
      inc i
      continue
    kept.add(lines[i])
    inc i
  if held == wanted:
    return (content, false)
  var text = kept.join("\n").strip(leading = false, chars = {'\n', '\r'}) & "\n"
  if wanted.len > 0:
    text &= "\n" & wanted.join("\n") & "\n"
  (text, true)
