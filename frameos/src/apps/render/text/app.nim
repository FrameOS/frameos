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

proc cornersOf(self: App, image: Image): int =
  ## The glass's corners where this run draws the panel's whole canvas (as
  ## `context.cornerRadius` says them, in the canvas's pixels); 0 elsewhere.
  if self.frameConfig.isNil or
      image.width != self.frameConfig.renderWidth() or image.height != self.frameConfig.renderHeight():
    return 0
  glassCorners(self.frameConfig.device, image.width, image.height)

proc run*(self: App, context: ExecutionContext) =
  # What `frameos.text` draws too (utils/text.nim drawTextIn).
  let lay = self.layouts.drawTextIn(context.image, self.toOptions(context.image.width, context.image.height),
    self.appConfig.offsetX, self.appConfig.offsetY, self.roundCanvas(context.image),
    corners = self.cornersOf(context.image))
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

    # The picture is utils/text textPicture: an app's own frameos.text with
    # no canvas is made by the same call (the layout just set is the one it draws).
    let lay = self.layout.get()
    result = self.layouts.textPicture(self.toOptions(lay.width, lay.height), lay.width, lay.height,
      self.appConfig.offsetX, self.appConfig.offsetY)
    self.logStroke(lay)
