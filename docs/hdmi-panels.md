# HDMI panels by name

Most HDMI screens are the `framebuffer` device: the Pi asks the screen what it
can show and `/dev/fb0` has that size. Some small LCDs do not get through that
way. Waveshare's round 1080x1080 ones came up at 1600x900 on a Zero 2 W and
stayed black, and Waveshare says to set the resolution by hand. Those are
devices of their own:

| Device | Panel |
| --- | --- |
| `hdmi.waveshare_5in0_1080x1080` | Waveshare 5" 1080x1080 round |
| `hdmi.waveshare_7in0_1080x1080` | Waveshare 7" 1080x1080 round |
| `hdmi.waveshare_8in2_1080x1080` | Waveshare 8.2" 1080x1080 round |

They use the `frameBuffer` driver and act as `framebuffer` does everywhere
(`isHdmiDevice`: the boot screen, the loading mark, display power, tty1). What
the name adds:

- **The mode.** `frameos setup` and `driver-setup` put the maker's lines in
  `config.txt` between `# FrameOS HDMI panel: begin` and `: end`, and ask for a
  reboot. Choosing another device takes the block out again (`setupHdmiPanel`
  runs for every device). Timings somebody wrote by hand outside the marks are
  never touched; the block stands after them and wins.
- **16 bits a pixel** (`framebuffer_depth=16`, in the same block). The runner
  then draws into one kept RGB565 canvas and the driver writes the rows that
  changed, with nothing to convert (`panel_canvas.nim`). A doorbell's video
  over the whole 5" panel on a Zero 2 W took 82 ms a frame at 32 bits and 26
  at 16 (2026-12-22). Gradients FrameOS draws are dithered; a video's may show
  faint steps.
- **The glass.** `panelIsRound` is true, so `app.frame.round`, the scene list,
  the settings, the keyboard and edge swipes keep to the circle.
- **Touch.** Over the panel's USB cable, through evdev as any USB touch screen.
  A frame never given an event map gets the HyperPixels' edge swipes. It still
  waits for its network at boot and raises its setup hotspot, as HDMI does:
  the USB cable may not be plugged in.
- **The size**, for the forms and the render scale (`5in0` is 5.0").

The first runtime that knows them is 2026.12.8. The cloud does not offer them
to an older frame or for an older image: that runtime would load no driver.

`hdmi_timings` is read by the Pi's firmware, which drives HDMI on our images
for a Pi before the 5. Where the kernel does (`dtoverlay=vc4-kms-v3d`: every
Pi 5, and Raspberry Pi OS by default) the lines do nothing and the mode is what
the panel reports. The 5" was seen working on a Zero 2 W with these lines
(2026-12-22); the 7", the 8.2" and any of them under KMS are untested.

The rows live in `frameos/src/frameos/hdmi_panels.nim`,
`backend/app/drivers/devices.py` (`HDMI_PANELS`) and
`frontend/src/utils/hdmiPanels.ts`, held together by
`backend/app/drivers/tests/test_hdmi_panels.py`.
