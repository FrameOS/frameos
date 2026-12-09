import pixie
import frameos/apps
import frameos/types
import frameos/utils/image

type
  AppConfig* = object
    color*: Color
    width*: int
    height*: int
    opacity*: float
    renderNext*: NodeId

  App* = ref object of AppRoot
    appConfig*: AppConfig

proc get*(self: App, context: ExecutionContext): Image =
  let width = if self.appConfig.width != 0:
                self.appConfig.width
              elif context.hasImage:
                context.image.width
              else:
                self.frameConfig.renderWidth()
  let height = if self.appConfig.height != 0:
                 self.appConfig.height
                elif context.hasImage:
                  context.image.height
                else:
                  self.frameConfig.renderHeight()
  # The picture itself is utils/image filledImage: an app's own
  # frameos.picture is made by the same call.
  let image = filledImage(width, height, self.appConfig.color, self.appConfig.opacity)
  if self.appConfig.renderNext != 0.NodeId:
    var nextContext = ExecutionContext(
        scene: context.scene,
        image: image,
        hasImage: true,
        event: context.event,
        payload: context.payload,
        parent: context,
        nextSleep: context.nextSleep
    )
    self.scene.execNode(self.appConfig.renderNext, nextContext)
    if nextContext.nextSleep != context.nextSleep:
      context.nextSleep = nextContext.nextSleep
  return image
