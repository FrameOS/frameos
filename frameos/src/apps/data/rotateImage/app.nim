import pixie
import std/math
import frameos/types
import frameos/utils/app_images
import frameos/utils/image

type
  AppConfig* = object
    image*: Image
    rotationDegree*: float
    scalingMode*: string

  App* = ref object of AppRoot
    appConfig*: AppConfig

proc get*(self: App, context: ExecutionContext): Image =
  let originalImage = self.appConfig.image

  # 180 degrees preserves the dimensions, so it is the one rotation that can
  # honour `forwardsTarget` (declared in config.json, gated on this config):
  # when the planner cleared this node to mutate in place, the image below is
  # one the chain allocated for itself, and two in-place flips ARE the
  # rotation — no bounding-box image, no draw. 90/270 change the output's
  # dimensions and stay on the allocating path; that native-resolution
  # intermediate is the hole the value-pipeline doc still lists as open.
  if floorMod(self.appConfig.rotationDegree, 360.0) == 180.0 and
      self.mayMutateImageInPlace(context):
    originalImage.flipHorizontal()
    originalImage.flipVertical()
    return originalImage

  # The turn itself is utils/image rotatedImage: an app's own
  # frameos.copyImage(picture, {rotate}) is made by the same call.
  rotatedImage(originalImage, self.appConfig.rotationDegree)
