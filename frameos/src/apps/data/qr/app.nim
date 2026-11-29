import pixie
import frameos/apps
import frameos/types
import frameos/render_scale
import frameos/utils/qr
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
  let host = linkHost(self.frameConfig, ipAddress)
  if self.appConfig.codeType == "Frame Control URL":
    authenticatedFrameUrl(self.frameConfig, "/c", host = host)
  else:
    authenticatedFrameUrl(self.frameConfig, "/", requireWriteAccess = false, host = host)

proc get*(self: App, context: ExecutionContext): Image =
  let code =
    if self.appConfig.codeType in ["Frame Control URL", "Frame Image URL"]:
      self.frameUrlCode(primaryIpAddress())
    else:
      self.appConfig.code

  let qr = qrEncode(code)

  # Pixels are larger by the render scale (render_scale.nim), a share of the
  # canvas is not.
  let scale = nodeRenderScale(self.scene, self.frameConfig)
  let width = case self.appConfig.sizeUnit
    of "percent": self.appConfig.size / 100.0 * min(if context.hasImage: context.image.width else: self.frameConfig.renderWidth(),
            if context.hasImage: context.image.height else: self.frameConfig.renderHeight()).float
    of "pixels per dot": self.appConfig.size * scale * (qr.size + self.appConfig.padding * 2).float
    else: self.appConfig.size * scale

  # A scene-supplied size is bounded like any other requested raster.
  let boundedWidth = boundedRequestedDimensions(width.int, width.int).width
  result = qr.qrImage(
    boundedWidth,
    self.appConfig.padding,
    dark = self.appConfig.qrCodeColor,
    light = self.appConfig.backgroundColor,
    alRad = self.appConfig.alRad,
    moRad = self.appConfig.moRad,
    moSep = self.appConfig.moSep
  )
