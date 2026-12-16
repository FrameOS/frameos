import std/options
import pixie

import frameos/apps
import frameos/types
import frameos/utils/http_client
import frameos/utils/image
from frameos/utils/memory import runsAsEmbedded
import frameos/utils/photo_card
from pixie/fileformats/jpeg import decodedJpeg
from frameos/panel_shape import panelIsRound

proc contextImage*(context: ExecutionContext): Image {.inline.} =
  if context != nil and context.hasImage and not context.image.isNil:
    return context.image
  nil

proc paintPendingBackground*(context: ExecutionContext) =
  ## The scene's background, owed since the render began
  ## (ExecutionContext.backgroundPending): painted now, before anything is
  ## drawn over it.
  if context.isNil or not context.backgroundPending:
    return
  context.backgroundPending = false
  if context.hasImage and not context.image.isNil:
    payBackground(context.image, context.backgroundColor)

proc takeOwedBackground*(context: ExecutionContext, target: Image): Option[Color] =
  ## For a producer that took the live canvas with `deferBackground`: the
  ## scene background it now owes `target` — to paint before its first paint,
  ## or to waive when that paint covers every pixel opaquely. The debt moves
  ## from the context to the caller. none() when nothing is owed there.
  if context.isNil or not context.backgroundPending or target.isNil or context.image.isNil or
      cast[pointer](target) != cast[pointer](context.image):
    return none(Color)
  context.backgroundPending = false
  some(context.backgroundColor)

proc contextImageWidth*(self: AppRoot, context: ExecutionContext): int {.inline.} =
  let image = context.contextImage()
  if not image.isNil:
    return image.width
  self.frameConfig.renderWidth()

proc contextImageHeight*(self: AppRoot, context: ExecutionContext): int {.inline.} =
  let image = context.contextImage()
  if not image.isNil:
    return image.height
  self.frameConfig.renderHeight()

const ErrorFrameMaxBytes = 512 * 1024
  ## What a device's standalone error frame may hold (renderErrorForContext).

proc renderErrorForContext*(self: AppRoot, context: ExecutionContext, message: string): Image =
  ## Error frame for image producers, a standalone image the consumer draws
  ## like a photo. On a device it is the canvas's shape at a whole fraction of
  ## its size, under ErrorFrameMaxBytes: a full-size RGBX frame beside the
  ## live canvas is what OOMs a 16 MB module (8.7 MB on a reTerminal E1003's
  ## 1848x1179 window, 2026-11-10). It used to be drawn into the live canvas
  ## and returned, which the node cache then served back as the next pass's
  ## "photo": render/zoomPan zoomed the canvas into itself, then showed black
  ## (2026-11-15). Small, it is kept for the node's cache period, so an
  ## erroring producer under a 24 fps animation runs (and logs) once a period.
  let width = self.contextImageWidth(context)
  let height = self.contextImageHeight(context)
  # The whole canvas of a round panel: the message inside its circle.
  let round = not self.frameConfig.isNil and panelIsRound(self.frameConfig.device) and
    width == self.frameConfig.renderWidth() and height == self.frameConfig.renderHeight()
  if runsAsEmbedded():
    var k = 1
    while (width div k) * (height div k) * 4 > ErrorFrameMaxBytes:
      inc k
    return renderError(max(1, width div k), max(1, height div k), message, round)
  renderError(width, height, message, round)

proc offeredDecodeTargetSize*(self: AppRoot, context: ExecutionContext):
    tuple[width, height: int] =
  ## The size of the target currently addressed to this node, without taking
  ## it — (0, 0) when there is none. For producers that can only claim a
  ## target of one specific size (the JS runtime's natural-size branches):
  ## taking first and checking after would consume the offer.
  if context.isNil:
    return (0, 0)
  if context.decodeTargetNodeId != 0.NodeId and
      (self.isNil or self.nodeId != context.decodeTargetNodeId):
    return (0, 0)
  if context.decodeTargetImage.isNil: (0, 0)
  else: (context.decodeTargetImage.width, context.decodeTargetImage.height)

proc addressedTarget*(self: AppRoot, context: ExecutionContext):
    tuple[width, height: int, fit: string] =
  ## What a JavaScript app reads as `context.targetWidth` / `targetHeight` /
  ## `targetFit`: the size the image it returns will be drawn at and the
  ## consumer's placement, from the decode target addressed to this node. (0, 0, "") when there
  ## is none. Nothing is taken:
  ## the app only asks its source for that size, and `fetchImage` claims the
  ## offer itself afterwards.
  let offered = self.offeredDecodeTargetSize(context)
  if offered.width > 0: (offered.width, offered.height, context.decodeTargetScalingMode)
  else: (0, 0, "")

proc takeDecodeTarget*(self: AppRoot, context: ExecutionContext, deferBackground = false):
    tuple[image: Image, scalingMode: string] =
  ## Consumes the target addressed to this node: the live canvas, or a box of
  ## it or of a picture of the app's own. Returns (nil, "") when there is none.
  ##
  ## Two things keep it from being a free-for-all. It is addressed: a target
  ## planned for one edge is not handed to whichever producer happens to run
  ## first under the same context. And it is one-shot: taken targets are
  ## cleared, so a sibling producer later in the same render cannot inherit it.
  if context.isNil:
    return (nil, "")
  if context.decodeTargetNodeId != 0.NodeId and
      (self.isNil or self.nodeId != context.decodeTargetNodeId):
    return (nil, "")
  let scalingMode = context.decodeTargetScalingMode
  if context.decodeTargetImage.isNil:
    return (nil, "")
  result = (context.decodeTargetImage, scalingMode)
  # The live canvas still owes the scene's background: painted before the
  # producer draws into it, unless the producer settles it itself
  # (`deferBackground` + takeOwedBackground).
  if not deferBackground:
    paintPendingBackground(context)
  context.decodeTargetImage = nil
  context.decodeTargetScalingMode = ""
  context.decodeTargetNodeId = 0.NodeId

proc scaledDecodeFit*(scalingMode: string): ScaledDecodeFit =
  ## Decode-time fit for a placement string, for decoding straight into a
  ## consumer-sized target on embedded builds.
  case scalingMode
  of "contain": fitContain
  of "stretch": fitStretch
  of "center": fitCenter
  of "top-left": fitTopLeft
  of "top-center": fitTopCenter
  of "top-right": fitTopRight
  of "center-left": fitCenterLeft
  of "center-right": fitCenterRight
  of "bottom-left": fitBottomLeft
  of "bottom-center": fitBottomCenter
  of "bottom-right": fitBottomRight
  else: fitCover

proc scaledDecodeFitForFrame*(frameConfig: FrameConfig): ScaledDecodeFit =
  ## The decode-time fit that best matches the frame's scaling mode when an
  ## image is decoded straight into a region-sized target on embedded builds.
  ## Hosts decode downloads at native resolution, so the fit only applies
  ## on embedded targets.
  ##
  ## Only a fallback: when a consumer is going to place the image itself, its
  ## placement decides, through context.decodeTargetScalingMode. The frame's
  ## mode says nothing about what a particular node wants.
  if frameConfig.isNil:
    return fitCover
  scaledDecodeFit(frameConfig.scalingMode)

proc downloadImageForTarget*(url: string, maxBytes: int, target: Image = nil,
    headers: seq[SimpleHttpHeader] = @[], fit = fitCover): Image =
  if not target.isNil:
    return downloadImageInto(url, target, maxBytes = maxBytes, headers = headers, fit = fit)
  downloadImage(url, maxBytes = maxBytes, headers = headers)

when defined(testing):
  ## Test seam for the download-based image producers (downloadImage,
  ## unsplash, googlePhotos, openaiImage, wikicommons, and the JavaScript
  ## apps' frameos.fetchImage). They all funnel through
  ## downloadImageWithDataForContext below, and without a seam here a test
  ## cannot observe what the interpreter handed them — which is exactly the
  ## invariant worth pinning, since an unhinted producer decodes at native
  ## resolution on embedded. Compiled out of real builds.
  type ContextDownloadHook* = proc(url: string, maxBytes: int, target: Image,
    fit: ScaledDecodeFit, boundWidth: int, boundHeight: int): tuple[image: Image, data: string]
  var contextDownloadHook*: ContextDownloadHook = nil
  var contextDownloadIntoKept* = false
    ## A fetch that keeps its picture at a size hands the hook the kept
    ## picture as its target, as a device's download decodes into it (a test
    ## whose stub decodes as a device does); without it the hook has none.

proc downloadImageWithDataForContext*(self: AppRoot, context: ExecutionContext, url: string,
    maxBytes = 0, headers: seq[SimpleHttpHeader] = @[], fallbackWidth = 0,
    fallbackHeight = 0): tuple[image: Image, data: string] =
  ## Downloads an image for an app that produces one.
  ##
  ## On embedded this can decode straight into a consumer-sized target, which
  ## keeps peak memory at the decode intermediates — but only when the
  ## interpreter has said so by setting a decode-target hint, because only the
  ## interpreter knows what the consumer will do with the result.
  ##
  ## It used to decode into context.image unconditionally, with the fit taken
  ## from the FRAME's scalingMode. That silently cropped: the XKCD scene asks
  ## render/image for `placement: "contain"`, and got cover, because the frame
  ## default (hardcoded "cover" on ESP32) decided instead of the node. The
  ## image arrived pre-cropped and already canvas-sized, so render/image drew
  ## it 1:1 and its placement did nothing. The same happened to any consumer
  ## that was not a full-frame draw at all. Hosts never had the bug: they skip
  ## decode-into-target entirely and let the consumer place the image.
  ##
  ## With no hint at all the download decodes at its native resolution — on
  ## embedded that is unbounded, so the interpreter is expected to hint every
  ## producer it routes into a canvas, cached or not.
  let byteLimit =
    if maxBytes > 0: maxBytes
    else: self.maxImageResponseBytes()

  let (decodeTarget, decodeScalingMode) = self.takeDecodeTarget(context)
  if cardPhoto(decodeTarget, decodeScalingMode): return (decodeTarget, "")
  decodedJpeg = (0, 0)
  defer:
    if not decodeTarget.isNil and result.image == decodeTarget: keepCardPhoto(decodeTarget, decodeScalingMode)

  when defined(testing):
    if contextDownloadHook != nil:
      return contextDownloadHook(url, byteLimit, decodeTarget,
        scaledDecodeFit(decodeScalingMode), 0, 0)

  if not decodeTarget.isNil:
    return downloadImageWithDataInto(
      url,
      decodeTarget,
      maxBytes = byteLimit,
      headers = headers,
      fit = scaledDecodeFit(decodeScalingMode)
    )

  downloadImageWithData(url, maxBytes = byteLimit, headers = headers)
