import std/[json, math]
import pixie, options
import frameos/apps
import frameos/types
import frameos/render_scale
import frameos/panel_shape
import frameos/utils/text
import frameos/utils/image

type
  AppConfig* = object
    inputImage*: Option[Image]
    text*: string
    richText*: string
    position*: string
    vAlign*: string
    offsetX*: float
    offsetY*: float
    padding*: float
    font*: string
    fontColor*: Color
    fontSize*: float
    borderColor*: Color
    borderWidth*: int
    overflow*: string

  App* = ref object of AppRoot
    appConfig*: AppConfig
    layout*: Option[TextLayoutResult]
    layouts: TextLayouts
      ## The text as it was set last time (utils/text.nim layoutIn).

proc scale(self: App): float =
  ## The render scale in effect for the scene (render_scale.nim): the text's
  ## sizes and offsets are larger by it, as a JSX scene's are. The runner's
  ## own text (no scene) sizes itself by apps.panelScale.
  nodeRenderScale(self.scene, self.frameConfig)

proc toOptions(self: App, width, height: int): TextRenderOptions =
  TextRenderOptions(
    text: self.appConfig.text,
    richTextMode: self.appConfig.richText,
    position: self.appConfig.position,
    vAlign: self.appConfig.vAlign,
    padding: self.appConfig.padding,
    font: self.appConfig.font,
    fontColor: self.appConfig.fontColor,
    fontSize: self.appConfig.fontSize,
    borderColor: self.appConfig.borderColor,
    borderWidth: self.appConfig.borderWidth,
    overflow: self.appConfig.overflow,
    assetsPath: self.frameConfig.assetsPath,
    scale: self.scale()
  )

proc ensureLayout(self: App, maxWidth, maxHeight: int) =
  self.layout = some(self.layouts.layoutIn(self.toOptions(maxWidth, maxHeight), maxWidth, maxHeight))

proc logStroke(self: App, lay: TextLayoutResult) =
  if self.frameConfig.debug and lay.borderTypeset.isSome and lastApproxStroke.path.len > 0:
    self.log(%*{"event": "text:outline", "path": lastApproxStroke.path,
                "scratchBytes": lastApproxStroke.scratchBytes,
                "availableBytes": lastApproxStroke.availableBytes})

proc renderText*(self: App, context: ExecutionContext, image: Image, offsetX, offsetY: float): Image =
  let lay = self.layout.get()
  drawText(lay, image, offsetX = offsetX, offsetY = offsetY)
  self.logStroke(lay)
  image

proc offsets(self: App): (float, float) =
  ## The offsets at the render scale, like the sizes.
  let scale = self.layout.get().opts.scale
  let k = if scale > 0: scale else: 1.0
  (self.appConfig.offsetX * k, self.appConfig.offsetY * k)

proc roundCanvas(self: App, image: Image): bool =
  ## This run draws a round panel's whole canvas: not a window, a split's
  ## panel or a layout's hole, which are rooms of their own (app_runtime's
  ## `context.round`).
  not self.frameConfig.isNil and panelIsRound(self.frameConfig.device) and
    image.width == self.frameConfig.renderWidth() and image.height == self.frameConfig.renderHeight()

proc run*(self: App, context: ExecutionContext) =
  # What `frameos.text` draws too (utils/text.nim drawTextIn).
  let lay = self.layouts.drawTextIn(context.image, self.toOptions(context.image.width, context.image.height),
    self.appConfig.offsetX, self.appConfig.offsetY, self.roundCanvas(context.image))
  if not lay.isNil:
    self.layout = some(lay)
    self.logStroke(lay)

proc get*(self: App, context: ExecutionContext): Image =
  if self.appConfig.inputImage.isSome:
    let img = self.appConfig.inputImage.get()
    self.ensureLayout(img.width, img.height)
    let (ox, oy) = self.offsets()
    return self.renderText(context, img, ox, oy)
  else:
    if context.hasImage:
      self.ensureLayout(context.image.width, context.image.height)
    else:
      self.ensureLayout(self.frameConfig.renderWidth(), self.frameConfig.renderHeight())

    let lay = self.layout.get()
    # Compute a tightly-cropped image size around the laid out text (ignoring padding),
    # same behavior as before but via utils helpers.
    let br = layoutBounds(lay.textTypeset)
    let tl = layoutBoundsTopLeft(lay.textTypeset)
    let border = lay.scaledBorder()
    # Bounded: a huge font size or border is a scene-supplied allocation.
    let (outW, outH) = boundedRequestedDimensions((br.x - tl.x).int + border, (br.y - tl.y).int + border)
    let output = newImage(outW, outH)

    # Offset so that the top-left of the layout sits at ~border/2 inset.
    let (dx, dy) = self.offsets()
    let ox = ceil(border.float / 2) - tl.x + dx
    let oy = ceil(border.float / 2) - tl.y + dy
    discard self.renderText(context, output, ox, oy)
    return output
