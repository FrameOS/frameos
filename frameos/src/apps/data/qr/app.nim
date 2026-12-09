import pixie
import frameos/apps
import frameos/types
import frameos/render_scale
import frameos/utils/url
import frameos/utils/image

type
  AppConfig* = object
    codeType*: string
    code*: string
    size*: float
    sizeUnit*: string
    alRad*: float
    moRad*: float
    moSep*: float
    padding*: int
    qrCodeColor*: Color
    backgroundColor*: Color

  App* = ref object of AppRoot
    appConfig*: AppConfig

proc frameUrlCode*(self: App, ipAddress: string): string =
  ## The link a "Frame Control URL" / "Frame Image URL" code holds. A phone
  ## scans it, so it names the address the phone can reach (url.nim
  ## `linkHost`), with the frame's access key when it takes one.
  frameLink(self.frameConfig, self.appConfig.codeType == "Frame Control URL", ipAddress)

proc get*(self: App, context: ExecutionContext): Image =
  let code =
    if self.appConfig.codeType in ["Frame Control URL", "Frame Image URL"]:
      self.frameUrlCode(primaryIpAddress())
    else:
      self.appConfig.code

  # Pixels are larger by the render scale (render_scale.nim), a share of the
  # canvas is not.
  let size =
    if self.appConfig.sizeUnit == "percent":
      self.appConfig.size / 100.0 * min(if context.hasImage: context.image.width else: self.frameConfig.renderWidth(),
        if context.hasImage: context.image.height else: self.frameConfig.renderHeight()).float
    else:
      self.appConfig.size * nodeRenderScale(self.scene, self.frameConfig)

  # (utils/image.nim: what frameos.qrImage makes too.)
  result = qrPicture(code, size, self.appConfig.sizeUnit == "pixels per dot", self.appConfig.padding,
    self.appConfig.qrCodeColor, self.appConfig.backgroundColor,
    self.appConfig.alRad, self.appConfig.moRad, self.appConfig.moSep)
