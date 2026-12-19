## The recording mark (docs/audio.md "Privacy"): a red dot in a white ring,
## where `panel_shape.recordingMarkAt` puts it, drawn over a finished picture
## by the host that shows it: a Pi's runner over what goes to its panel, the
## browser's preview over what goes to the page (wasm_main.nim). Never into a
## picture that is kept or stored, so no snapshot has it. The ESP32's copy is
## fos_panel_draw.c `record_mark_place`.

import pixie
import frameos/panel_shape

proc paintRecordingMark*(image: Image, round: bool) =
  ## The mark over `image`, whatever is under it.
  if image.isNil or image.width <= 0 or image.height <= 0:
    return
  let (x, y, r) = recordingMarkAt(image.width, image.height, round)
  let at = vec2(x, y)
  let ctx = newContext(image)
  ctx.fillStyle = rgba(255, 255, 255, 255)
  ctx.fillCircle(circle(at, r * 1.4'f32))
  ctx.fillStyle = rgba(220, 0, 0, 255)
  ctx.fillCircle(circle(at, r))
