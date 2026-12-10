import strformat
import pixie
import options
import frameos/apps
import frameos/types
import frameos/utils/image
import frameos/utils/place_image
from frameos/utils/memory import runsAsEmbedded

type
  AppConfig* = object
    inputImage*: Option[Image]
    image*: Image
    placement*: string
    offsetX*: int
    offsetY*: int
    blendMode*: string

  App* = ref object of AppRoot
    appConfig*: AppConfig

proc clearTransientInputs(self: App) =
  self.appConfig.inputImage = none(Image)
  self.appConfig.image = nil

proc render*(self: App, context: ExecutionContext, image: Image) =
  try:
    # The draw itself is utils/place_image: a scene that is one app and an
    # app's own frameos.placeImage are drawn by the same call.
    placeImage(image, self.appConfig.image, self.scene, self.appConfig.placement,
      self.appConfig.offsetX, self.appConfig.offsetY, blendOf(self.appConfig.blendMode), context.fitByApp)
  except Exception as e:
    let message = &"Error rendering image: {e.msg}"
    self.logError(message)
    if runsAsEmbedded():
      renderErrorInto(image, image.width, image.height, message)
    else:
      let errorImage = renderError(image.width, image.height, message)
      scaleAndDrawImage(image, errorImage, self.appConfig.placement)

proc run*(self: App, context: ExecutionContext) =
  try:
    render(self, context, context.image)
  finally:
    self.clearTransientInputs()

proc get*(self: App, context: ExecutionContext): Image =
  try:
    result = if self.appConfig.inputImage.isSome:
      self.appConfig.inputImage.get()
    elif context.hasImage:
      newImage(context.image.width, context.image.height)
    else:
      newImage(self.frameConfig.renderWidth(), self.frameConfig.renderHeight())
    render(self, context, result)
  finally:
    self.clearTransientInputs()
