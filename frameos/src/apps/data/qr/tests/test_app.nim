import std/unittest
import pixie

import ../app
import frameos/types

proc makeFrameConfig(
  width = 20,
  height = 16,
  rotate = 0,
  frameAccess = "private",
  frameAccessKey = "secret",
  frameHost = "frame.local",
  framePort = 9999
): FrameConfig =
  FrameConfig(
    width: width,
    height: height,
    rotate: rotate,
    frameAccess: frameAccess,
    frameAccessKey: frameAccessKey,
    frameHost: frameHost,
    framePort: framePort,
    httpsProxy: HttpsProxyConfig(enable: false, port: 0, exposeOnlyPort: false)
  )

proc makeApp(config: AppConfig, frameConfig: FrameConfig): App =
  App(appConfig: config, frameConfig: frameConfig)

proc darkPixelCount(image: Image): int =
  for px in image:
    if px.r < 128'u8 and px.g < 128'u8 and px.b < 128'u8 and px.a > 0:
      inc result

suite "data/qr app":
  test "percent size unit uses minimum context image dimension":
    let app = makeApp(
      AppConfig(
        codeType: "Text",
        code: "frameos",
        size: 50,
        sizeUnit: "percent",
        padding: 0,
        qrCodeColor: parseHtmlColor("#000000"),
        backgroundColor: parseHtmlColor("#ffffff")
      ),
      makeFrameConfig()
    )
    let context = ExecutionContext(image: newImage(18, 10), hasImage: true)

    let outputImage = app.get(context)
    check outputImage.width == 5
    check outputImage.height == 5

  test "pixels per dot size unit scales by qr module size and padding":
    let app = makeApp(
      AppConfig(
        codeType: "Text",
        code: "frameos",
        size: 3,
        sizeUnit: "pixels per dot",
        padding: 2,
        qrCodeColor: parseHtmlColor("#000000"),
        backgroundColor: parseHtmlColor("#ffffff")
      ),
      makeFrameConfig()
    )

    let outputImage = app.get(ExecutionContext(hasImage: false))
    check outputImage.width == outputImage.height
    check outputImage.width > 12

  test "pixels are larger by the scene's render scale, a share of the canvas is not":
    proc sized(unit: string, size: float, scale: float): int =
      let app = makeApp(AppConfig(codeType: "Text", code: "frameos", size: size, sizeUnit: unit, padding: 1,
        qrCodeColor: parseHtmlColor("#000000"), backgroundColor: parseHtmlColor("#ffffff")), makeFrameConfig())
      if scale > 0:
        app.scene = FrameScene(frameConfig: app.frameConfig, renderScaleSetting: scale)
      app.get(ExecutionContext(image: newImage(400, 400), hasImage: true)).width
    check sized("pixels per dot", 3, 2.0) == 2 * sized("pixels per dot", 3, 0)
    check sized("pixels", 60, 2.0) == 120
    check sized("percent", 25, 2.0) == sized("percent", 25, 0)

  test "absolute size unit uses direct pixel size":
    let app = makeApp(
      AppConfig(
        codeType: "Text",
        code: "frameos",
        size: 11,
        sizeUnit: "pixels",
        padding: 0,
        qrCodeColor: parseHtmlColor("#000000"),
        backgroundColor: parseHtmlColor("#ffffff")
      ),
      makeFrameConfig()
    )

    let outputImage = app.get(ExecutionContext(hasImage: false))
    check outputImage.width == 11
    check outputImage.height == 11

  test "frame control and image URL code types produce different qr patterns":
    let baseConfig = AppConfig(
      codeType: "Frame Control URL",
      code: "ignored",
      size: 200,
      sizeUnit: "pixels",
      padding: 0,
      qrCodeColor: parseHtmlColor("#000000"),
      backgroundColor: parseHtmlColor("#ffffff")
    )
    let frameConfig = makeFrameConfig()

    let controlImage = makeApp(baseConfig, frameConfig).get(ExecutionContext(hasImage: false))

    var imageConfig = baseConfig
    imageConfig.codeType = "Frame Image URL"
    let imageUrlImage = makeApp(imageConfig, frameConfig).get(ExecutionContext(hasImage: false))

    # The two URLs name the machine's own address, so two different codes can
    # have as many dark pixels as each other (a CI runner's did): compare the
    # patterns themselves.
    check controlImage.width == imageUrlImage.width
    check controlImage.data != imageUrlImage.data
    check darkPixelCount(controlImage) > 0
    check darkPixelCount(imageUrlImage) > 0

  test "frame URL codes name the frame's address and its key":
    var config = AppConfig(codeType: "Frame Control URL", size: 10, sizeUnit: "pixels")
    let app = makeApp(config, makeFrameConfig(frameAccessKey = "secret"))
    check app.frameUrlCode("192.168.1.23") == "http://192.168.1.23:9999/c?k=secret"
    check app.frameUrlCode("") == "http://frame.local:9999/c?k=secret"
    config.codeType = "Frame Image URL"
    check makeApp(config, makeFrameConfig(frameAccessKey = "secret")).frameUrlCode("192.168.1.23") ==
      "http://192.168.1.23:9999/?k=secret"

  test "a frame with no key gets no empty k= in its code":
    let app = makeApp(AppConfig(codeType: "Frame Control URL", size: 10, sizeUnit: "pixels"),
      makeFrameConfig(frameAccessKey = ""))
    check app.frameUrlCode("192.168.1.23") == "http://192.168.1.23:9999/c"
