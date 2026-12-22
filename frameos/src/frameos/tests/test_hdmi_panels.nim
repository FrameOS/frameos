import std/[json, os, strutils, times, unittest]
import ../device_event_map
import ../device_setup
import ../hdmi_panels
import ../loading_mark_panel
import ../panel_shape

const
  Five = "hdmi.waveshare_5in0_1080x1080"
  Seven = "hdmi.waveshare_7in0_1080x1080"
  Stock = "kernel=Image\ngpu_mem=32\nhdmi_blanking=1\n"

suite "HDMI panels by name":
  test "a panel's timings go into config.txt once":
    let first = applyHdmiPanel(Stock, Five)
    check first.changed
    check first.content.startsWith(Stock)
    let lines = first.content.splitLines()
    for line in ["[all]", "hdmi_group=2", "hdmi_mode=87", "framebuffer_depth=16", "hdmi_pixel_freq_limit=356000000",
                 "hdmi_timings=1080 0 68 32 100 1080 0 12 4 16 0 0 0 60 0 85500000 0"]:
      check line in lines
    check not applyHdmiPanel(first.content, Five).changed

  test "another panel's replace them, and any other device takes them out":
    let five = applyHdmiPanel(Stock, Five).content
    let seven = applyHdmiPanel(five, Seven)
    check seven.changed
    check seven.content.count("hdmi_timings=") == 1
    check "84210000" in seven.content
    for device in ["framebuffer", "pimoroni.hyperpixel2r", "waveshare.EPD_7in5_V2"]:
      check applyHdmiPanel(five, device) == (Stock, true)
      check not applyHdmiPanel(Stock, device).changed

  test "lines written by hand stay, the block after them, and lines added later stay too":
    let hand = Stock & "hdmi_timings=800 0 1\n"
    check not applyHdmiPanel(hand, "framebuffer").changed
    let applied = applyHdmiPanel(hand, Five).content
    check applied.find("hdmi_timings=800") < applied.find("hdmi_timings=1080")
    check applyHdmiPanel(applied & "dtparam=spi=on\n", "framebuffer").content == hand & "\ndtparam=spi=on\n"

  test "a begin mark with no end loses the mark alone":
    check applyHdmiPanel(BlockBegin & "\n" & Stock, "framebuffer").content == Stock

  test "setup asks for one reboot, and gives a host without config.txt none":
    let path = getTempDir() / ("frameos-hdmi-panel-" & $epochTime().int64 & ".txt")
    check not setupHdmiPanel(Five, path).rebootRequired
    check not fileExists(path)
    writeFile(path, Stock)
    defer: removeFile(path)
    check setupHdmiPanel(Five, path).rebootRequired
    check not setupHdmiPanel(Five, path).rebootRequired
    check setupHdmiPanel("framebuffer", path).rebootRequired
    check readFile(path) == Stock

  test "round, fast, no paper, with the edge swipes of a touch screen":
    for panel in HdmiPanels:
      check panelIsRound(panel.device)
      check panelIsFast(panel.device)
      check loadingMarkDevice(panel.device)
      check isHdmiDevice(panel.device)
      check deviceEventMap(panel.device) == deviceEventMap("pimoroni.hyperpixel2r")
    check not panelIsRound("framebuffer")
    check deviceEventMap("framebuffer") == deviceEventMap("pimoroni.hyperpixel2r")
    check deviceEventMap("web_only").isNil
    check not panelIsRound("hdmi.some_later_panel")
    check isHdmiDevice("hdmi.some_later_panel")
