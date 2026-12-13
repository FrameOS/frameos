import json
import pixie
import options
import algorithm
import os
import strutils
import unicode
import strformat
import random
import frameos/utils/image
import frameos/utils/app_images
import frameos/utils/asset_colors
import frameos/utils/dither
import frameos/utils/exif
import frameos/utils/paths
import frameos/apps
import frameos/types
import frameos/hal/entropy

# What the runtime decodes: the ESP32 firmware is built without pixie's QOI
# and PPM codecs (-d:pixieNoQoi, -d:pixieNoPpm), so a folder there offers
# neither.
const imageExtensions = block:
  var exts = @[".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp", ".svg"]
  when not defined(pixieNoQoi):
    exts.add ".qoi"
  when not defined(pixieNoPpm):
    exts.add ".ppm"
  exts

type
  AppConfig* = object
    path*: string
    order*: string
    counterStateKey*: string
    metadataStateKey*: string
    search*: string

  App* = ref object of AppRoot
    appConfig*: AppConfig
    lastSearch*: string
    lastPath*: string
    images: seq[string]
    counter: int   ## the next image, in alphabetical order
    place: int64   ## where the round is, in random order (drawNext)
    lastImage*: Option[string]

# Function to check if a file is an image
proc isImage(file: string): bool =
  for ext in imageExtensions:
    if file.toLowerAscii().endsWith(ext):
      return true
  return false

proc compareImagePaths(a, b: string): int =
  result = cmpIgnoreCase(a, b)
  if result == 0:
    result = cmp(a, b)

proc sortImagesAlphabetically(images: var seq[string]) =
  images.sort(compareImagePaths)

# Random order goes in rounds: every image once, then all of them again in
# another order. Nothing holds the shuffled list. A round has a seed, the seed
# gives every filename a key, and the round shows the images by rising key. So
# where a round is fits in one number, the seed and the key of the image last
# shown, which the counter's state key keeps through a restart and a deep sleep
# (on a battery frame that is every image; each wake used to shuffle afresh and
# show the first of it). An image added or removed moves no other: a new one
# comes up in this round when its key is still ahead, else in the next.
const
  KeyBits = 32
  SeedBits = 21 # 53 bits with the key: what a JavaScript number holds exactly
  MaxSeed = (1 shl SeedBits) - 1

proc mixBits(value: uint32): uint32 =
  ## murmur3's finalizer.
  result = value
  result = (result xor (result shr 16)) * 0x85ebca6b'u32
  result = (result xor (result shr 13)) * 0xc2b2ae35'u32
  result = result xor (result shr 16)

proc shuffleKey(seed: uint32, name: string): uint32 =
  ## Where `name` comes in the round of `seed`: 1 or more, 0 is before them all.
  result = mixBits(seed)
  for c in name:
    result = (result xor uint32(ord(c))) * 16777619'u32
  result = max(mixBits(result), 1'u32)

proc drawNext(images: seq[string], place: int64): tuple[image, index: int, place: int64] =
  ## The image after `place`, how many of its round came before it, and the
  ## place to keep. Past the last one, and for a place that is none (0, a
  ## counter from before rounds), a new round starts, and not with the image
  ## just shown.
  var seed = if place > 0 and place shr (KeyBits + SeedBits) == 0: uint32(place shr KeyBits) else: 0'u32
  var last = uint32(place and 0xffffffff'i64)
  var shown = -1
  var rng: Rand
  for attempt in 0 .. 16:
    if seed != 0:
      result = (image: -1, index: 0, place: 0'i64)
      var lowest = high(uint32)
      for i, name in images:
        let key = shuffleKey(seed, name)
        if key <= last:
          inc result.index
          if key == last: shown = i
        elif result.image < 0 or key < lowest:
          result.image = i
          lowest = key
      result.place = (int64(seed) shl KeyBits) or int64(lowest)
      if result.image >= 0 and (last != 0 or result.image != shown or images.len == 1):
        return
    if attempt == 0:
      rng = initRandSafe()
    seed = uint32(rng.rand(1 .. MaxSeed))
    last = 0

proc lowerRunes(s: string): string =
  ## unicode's toLower a rune at a time: the ESP32 answers a Rune's from
  ## QuickJS's tables (fos_unicode_case.c), where a string's toLower would
  ## link std/unicode's own.
  for rune in s.runes:
    result.add(rune.toLower)

# Function to return all images in a folder
proc getImagesInFolder(folder: string, search: string): seq[string] =
  # If the scene points at one exact file, honor it even when the name looks
  # like OS junk: explicit beats implicit. Only enumeration filters.
  if fileExists(folder):
    if isImage(folder):
      return @[""]
    return @[]
  if not dirExists(folder):
    return @[]

  let searchQuery = lowerRunes(search)
  var images: seq[string] = @[]
  # walkDirRecNoJunk skips hidden/OS-junk files (`._IMG.jpg`, `.DS_Store`,
  # `Thumbs.db`, `*.crdownload`, …) and never descends into junk directories
  # (`.thumbs`, `.frameos`, `@eaDir`, `System Volume Information`, …).
  for file in walkDirRecNoJunk(folder, relative = true):
    if isImage(file) and (searchQuery == "" or lowerRunes(file).contains(searchQuery)):
      # An empty file is not an image, whatever it is called. The Waveshare
      # demo card ships a zero-byte `sys_decode.bmp`, and enumerating it meant
      # the rotation landed on an error frame every Nth render for a file that
      # never contained anything.
      var size = 0'i64
      try:
        size = getFileSize(folder / file)
      except CatchableError:
        size = 0
      if size <= 0:
        continue
      images.add(file)
  return images

proc error*(self: App, context: ExecutionContext, message: string,
    target: Image = nil): Image =
  self.logError(message)
  if not target.isNil:
    # Reuse the canvas the consumer draws onto: an error frame must not
    # allocate a second full-size image on memory-tight devices.
    renderErrorInto(target, target.width, target.height, message)
    return target
  # No target taken (a consumer that pans or zooms the photo): a standalone
  # frame, small on a device, that the node cache can keep.
  self.renderErrorForContext(context, message)

proc init*(self: App) =
  let folder = if self.appConfig.path == "": self.frameConfig.assetsPath else: self.appConfig.path
  self.images = getImagesInFolder(folder, self.appConfig.search)
  self.lastPath = self.appConfig.path
  self.lastSearch = self.appConfig.search
  self.counter = 0
  self.lastImage = none(string)
  if self.appConfig.search != "":
    self.log("Search query: " & self.appConfig.search)
  self.log("Found " & $self.images.len & " images in the folder: " & folder)
  if self.appConfig.order != "random":
    self.images.sortImagesAlphabetically()
  if self.appConfig.counterStateKey != "":
    # getBiggestInt: a round's place is more than an ESP32's int holds.
    self.place = self.scene.state{self.appConfig.counterStateKey}.getBiggestInt()
    if self.images.len > 0 and self.place in 0'i64 .. int64(high(int32)):
      self.counter = int(self.place) mod self.images.len

proc refreshImages(self: App) =
  let folder = if self.appConfig.path == "": self.frameConfig.assetsPath else: self.appConfig.path
  let previousImage = self.lastImage
  self.images = getImagesInFolder(folder, self.appConfig.search)
  self.lastPath = self.appConfig.path
  self.lastSearch = self.appConfig.search

  if self.images.len == 0 or self.appConfig.order == "random":
    return # drawNext needs no order
  self.images.sortImagesAlphabetically()

  if previousImage.isSome:
    let lastIndex = self.images.find(previousImage.get())
    if lastIndex >= 0:
      self.counter = (lastIndex + 1) mod self.images.len
    elif self.counter >= self.images.len:
      self.counter = self.counter mod self.images.len
  elif self.counter >= self.images.len:
    self.counter = self.counter mod self.images.len

proc decodeBoundsForContext(self: App, context: ExecutionContext):
    tuple[maxEdge: int, maxPixels: int] =
  ## Decode at full resolution whenever memory allows: downstream consumers
  ## (resize crops, transforms) need native detail, and pre-scaling to the
  ## context size degraded them — the context can even be a small split
  ## cell. The live memory budget in displayDecodeDimensions still scales
  ## oversized decodes down on constrained devices (ESP32, low-RAM Pi).
  (0, 0)

proc get*(self: App, context: ExecutionContext): Image =
  # Consume the decode-into-target hint up front so every path below —
  # including error frames — can reuse that target instead of allocating a
  # second full-size image.
  let (decodeTarget, decodeScalingMode) = self.takeDecodeTarget(context)
  # Without a target, the consumer's useful resolution (requestedBounds): a
  # render/zoomPan asks for its largest zoom times the canvas, which the node
  # cache keeps between frames where a native-resolution decode would not be.
  let (boundWidth, boundHeight) =
    if decodeTarget.isNil: self.takeDecodeBounds(context)
    else: (0, 0)

  if self.appConfig.search != self.lastSearch or self.appConfig.path != self.lastPath:
    # Re-init if the query changes. A scene's fields reach the app after its
    # first init, so this runs at every start too: only a change while images
    # were showing starts a new round.
    let showing = self.lastImage.isSome
    self.init()
    if showing:
      self.place = 0

  self.refreshImages()

  if self.images.len() == 0:
    if self.appConfig.search != "":
      return self.error(context, &"No images matching the search query \"{self.appConfig.search}\" found in the folder: {self.appConfig.path}", decodeTarget)
    return self.error(context, &"No images found in the folder: {self.appConfig.path}", decodeTarget)

  let folder = if self.appConfig.path == "": self.frameConfig.assetsPath else: self.appConfig.path
  # The node cache could not keep the photo it asked for last time and still
  # wants that one (an animation over it on a board short of memory): the same
  # photo again, the counter and its persisted copy untouched. Advancing is
  # the slideshow's schedule (the node's cache), never the frame rate.
  # So does a repaint: its scene is drawn again before it is due (a window
  # moved over a desktop, a panel nothing could keep a copy of), and shows
  # what it showed.
  let repainting = not self.scene.isNil and self.scene.repainting
  let lastIndex =
    if (context.remakingCachedValue or repainting) and self.lastImage.isSome: self.images.find(self.lastImage.get())
    else: -1
  let remaking = lastIndex >= 0
  var
    currentIndex = self.counter ## how many come before it in this order
    imageIndex = self.counter   ## where it is in self.images
  if remaking:
    imageIndex = lastIndex
  elif self.appConfig.order == "random":
    (imageIndex, currentIndex, self.place) = drawNext(self.images, self.place)
  let currentImage = self.images[imageIndex]
  var nextImage: Option[Image] = none(Image)
  let path = joinPath(folder, currentImage)
  if not remaking:
    self.log("Loading image: " & path)
    if self.appConfig.order != "random":
      self.counter = (self.counter + 1) mod len(self.images)
      self.place = self.counter
    if self.appConfig.counterStateKey != "":
      self.scene.state[self.appConfig.counterStateKey] = %self.place
  # A canvas handed over for an into-target decode is a fresh one each
  # render; a mark left on it by an earlier photo must not outlive it.
  unmarkImageGraded(decodeTarget)

  # A photo may carry its own colour profile (utils/asset_colors: the
  # `<image>.frameos.json` sidecar the Assets panel writes). Its palette
  # override is left for the panel dither — sticky until the next image or
  # the next scene, because this app's output is cached for minutes.
  let colorProfile = loadAssetColorProfile(path)
  if colorProfile.isSome and colorProfile.get().hasPaletteOverride():
    setRenderPaletteOverride(colorProfile.get().palette)
  else:
    clearRenderPaletteOverride()
  let adjustColors = colorProfile.isSome and colorProfile.get().hasAdjustments()

  # When the consumer draws this image full-frame onto the canvas, decode
  # straight into the canvas: peak memory stays at decode intermediates
  # instead of canvas + full decoded copy + compressed file.
  #
  # With a colour profile to apply, only a fit that covers the whole target
  # goes this way: `contain`, `center` and the anchored placements leave
  # earlier canvas content around the photo, and the adjustments must not
  # touch that.
  if not decodeTarget.isNil and not (adjustColors and decodeScalingMode notin ["cover", "stretch"]):
    try:
      if readImageIntoTarget(path, decodeTarget, decodeScalingMode):
        nextImage = some(decodeTarget)
    except CatchableError as e:
      return self.error(context, "An error occurred while loading the image: " & path & "\n" & e.msg, decodeTarget)

  if nextImage.isNone:
    try:
      let decodeBounds = self.decodeBoundsForContext(context)
      nextImage = some(readImageWithDisplayBounds(
        path,
        maxEdge = decodeBounds.maxEdge,
        maxPixels = decodeBounds.maxPixels,
        boundWidth = boundWidth,
        boundHeight = boundHeight
      ))
    except CatchableError as e:
      return self.error(context, "An error occurred while loading the image: " & path & "\n" & e.msg, decodeTarget)

  let image = nextImage.get()
  if adjustColors:
    try:
      applyAssetColors(image, colorProfile.get())
      # Explicit sliders stand; the consumer's automatic fit skips this one.
      markImageGraded(image)
      if not remaking:
        self.log("Applied the colour profile: " & sidecarPathFor(path))
    except CatchableError as e:
      self.logError("Could not apply the colour profile " & sidecarPathFor(path) & ": " & e.msg)
  if self.appConfig.metadataStateKey != "" and not remaking:
    var metadata = %*{
      "path": path,
      "filename": currentImage,
      "index": currentIndex,
      "total": self.images.len,
      "width": image.width,
      "height": image.height
    }
    addFileExif(metadata, path)
    self.scene.state[self.appConfig.metadataStateKey] = metadata

  self.lastImage = some(currentImage)
  return image
