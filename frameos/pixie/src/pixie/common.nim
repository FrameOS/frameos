import bumpy, chroma, system/memory, vmath
from std/unicode import Rune, isWhiteSpace

var renderBreathe*: proc() {.nimcall, gcsafe, raises: [].}
  ## Called from pixie's long loops (a scanline of a fill, a strip of a masked
  ## paint, a blit, a resample) so a host whose render must let other work run
  ## can: on an ESP32 a render of tens of seconds never blocked, and the idle
  ## task on its core tripped the task watchdog (FrameOS: the hardware bench,
  ## reTerminal E1003, 2026-11-15). nil everywhere else; set once at start.

func clamp*(x, a, b: int): int {.inline.} =
  ## system's `clamp` for an int, where the C compiler can see it. The
  ## generic one is a single proc for the whole program, so each use was a
  ## call with three arguments (170 of them in an ESP32 image, paths' and
  ## images' loops among them); seen, it is a MIN and a MAX. The statements
  ## are system's own, so the answer is the same for any `a` and `b`.
  if x < a: a
  elif x > b: b
  else: x

template breathe*() =
  ## One call: nothing unless a host set `renderBreathe`.
  {.cast(gcsafe).}:
    let hook = renderBreathe
    if not hook.isNil:
      hook()

type RowsProc* = proc(ctx: pointer, worker, first, last: int32) {.cdecl, gcsafe, raises: [].}
  ## Rows [first, last) of a job, on worker 0 (the caller) or 1.

var
  rowsRunner*: proc(fn: RowsProc, ctx: pointer, rows, blockRows: int32) {.cdecl, gcsafe, raises: [].}
    ## A host with a second core for pixel rows sets this once at start
    ## (FrameOS on an ESP32: fos_rows.c, which hands a job's rows out in
    ## blocks to the caller and to a task on the other core). nil: every row
    ## on the caller. A job runs on a task the Nim runtime knows nothing
    ## about: plain values and pointers, no allocation, nothing that raises.
  rowsWorkers*: int32 = 1 ## how many workers a job gets, for its per-worker scratch
  blockCopier*: proc(dst, src: pointer, bytes: csize_t): bool {.cdecl, gcsafe, raises: [].}
    ## A host with a faster way to copy a block of pixel rows sets this once
    ## at start (FrameOS on an ESP32: fos_dma_copy.c, a DMA copy between two
    ## pictures in PSRAM). False: not taken, the caller copies. nil: always
    ## the caller. See `copyPixelRows`.

proc runRows*(fn: RowsProc, ctx: pointer, rows, blockRows: int, shared: bool) {.raises: [].} =
  ## `fn` over rows [0, rows): shared between the workers when the host has
  ## them and the job says its rows may run anywhere, else on the caller.
  {.cast(gcsafe).}:
    let runner = rowsRunner
    if shared and not runner.isNil and rowsWorkers > 1:
      runner(fn, ctx, rows.int32, blockRows.int32)
    else:
      fn(ctx, 0, 0, rows.int32)

# A proc no loop over pixels waits on (a path's setup, a picture turned once,
# a blend mode nothing draws a frame with), in a module the firmware compiles
# at -O2 for its loops: GCC compiles a cold function for size. Every other
# host compiles it as it did.
#
# The compiler also takes a call of a cold function for one that seldom
# happens, in the proc that makes it: a branch that leads to the call is laid
# out as the unlikely one, and where the call is on every way through, what
# comes after it is compiled for size too. So a proc that a loop's proc calls
# on its way to the loop is not marked (paths.nim's `onWholePixels` before
# `fillWholePixels`' rows), nor one it calls inside the loop.
const rarelyDecl* = "__attribute__((cold)) $# $#$#"
when defined(frameosEmbedded):
  {.pragma: rarely, codegenDecl: rarelyDecl.}
else:
  {.pragma: rarely.}

# Small per-pixel helpers: inlined where a loop calls them even when the
# caller is compiled for size (the ESP32 firmware is -Os, where gcc called
# these: a dozen calls a pixel in a gradient filled into a 4-bit grey
# canvas, 13 s of a 15 s render on the reTerminal E1003, 2026-11-16).
{.pragma: hotInline, inline, codegenDecl: "static inline __attribute__((always_inline)) $# $#$#".}

type
  PixieError* = object of CatchableError ## Raised if an operation fails.

  BlendMode* = enum
    NormalBlend
    DarkenBlend
    MultiplyBlend
    # BlendLinearBurn
    ColorBurnBlend
    LightenBlend
    ScreenBlend
    # BlendLinearDodge
    ColorDodgeBlend
    OverlayBlend
    SoftLightBlend
    HardLightBlend
    DifferenceBlend
    ExclusionBlend
    HueBlend
    SaturationBlend
    ColorBlend
    LuminosityBlend

    MaskBlend         ## Special blend mode that is used for masking
    OverwriteBlend    ## Special blend mode that just copies pixels
    SubtractMaskBlend ## Inverse mask
    ExcludeMaskBlend

  ImageDimensions* = object
    width*, height*: int

  ScaledDecodeFit* = enum
    ## How a scaled decode maps the source onto the target image.
    fitStretch ## fill the whole target, ignoring aspect ratio
    fitCover   ## fill the whole target, cropping the source centered
    fitContain ## fit the whole source centered, leaving target borders untouched
    fitCenter  ## the source 1:1, centered: the middle of a larger one, a
               ## smaller one whole, leaving target borders untouched
    # The source 1:1 like fitCenter, anchored at an edge or a corner instead:
    # the part of a larger source on that side, a smaller one whole on it.
    fitTopLeft, fitTopCenter, fitTopRight, fitCenterLeft, fitCenterRight,
    fitBottomLeft, fitBottomCenter, fitBottomRight

  PixelFormat* = enum
    ## How an image stores its pixels. Everything in pixie composites in
    ## premultiplied RGBA (`ColorRGBX`); the storage format only decides what
    ## those values are packed into on the way in and out of memory.
    pfRgbx   ## 32-bit premultiplied RGBA — the format every image had before
    pfRgb565 ## 16-bit packed RGB (5/6/5), no alpha; reads back fully opaque
    pfGray8  ## 8-bit luma, no alpha; reads back as an opaque grey. A canvas
             ## for a greyscale panel: a quarter of RGBX's memory, half of
             ## 565's, and nothing a grey panel can show is lost
    pfGray4  ## 4-bit grey in two pixels a byte, the left one in the high
             ## nibble, 15 = white: what a sixteen-grey panel takes. Half of
             ## gray8's memory. Every store is dithered (see `Image`)

  Image* {.acyclic.} = ref object
    ## Image object that holds bitmap data in premultiplied alpha RGBA format.
    ##
    ## Or — since `pfRgb565` exists — in a 16-bit RGB format that halves the
    ## memory and drops alpha. A 565 image is a *presentation surface*: a
    ## final canvas that opaque geometry and decoded pictures are composited
    ## onto and that a display driver then reads. Everything that draws onto
    ## an image works on one (solid fills, antialiased paths and text, image
    ## draws with any blend mode, gradients, opacity), and so does reading
    ## pixels back, copying and viewing. What does NOT work is using one as
    ## an *alpha mask* or as a filter scratch buffer — `shadow`, `spread`,
    ## `blur`, `minifyBy2`/`magnifyBy2`, `invert`, `ceil`, `rotate90` and
    ## the opaque/transparent predicates raise `PixieError` rather than
    ## guess, because those operations are defined by an alpha channel a 565
    ## image does not have. Drawing a 565 image onto another image works
    ## (it reads back opaque); scaling one is done through an RGBX copy.
    ##
    ## `pfGray8` is the same kind of presentation surface with one byte of
    ## luma per pixel (BT.601 weights, `rgbxToGray8`). Everything said about
    ## 565 holds for it. Blending onto it blends the grey backdrop with the
    ## colour source and keeps the luma of the result, so for every blend
    ## mode whose channels are independent (normal, multiply, screen,
    ## overlay, ...) it is exactly the grey of what an RGBX canvas would
    ## hold; only the modes that read the backdrop's hue (hue, saturation,
    ## color, luminosity) see a backdrop that has none.
    ##
    ## `pfGray4` holds sixteen greys and dithers every store: the luma of
    ## what is written goes through a 4x4 ordered matrix keyed on the pixel's
    ## place in the owner's buffer (`grayLevel16Ordered`), so a view's stores
    ## line up with the canvas around it, a gradient keeps some 240 steps over
    ## each 4x4 cell, and the sixteen exact levels (black and white among
    ## them) stay flat and read back as they were written. A pixel is half a
    ## byte: an index is still a pixel index (`dataIndex`), its byte is
    ## `index shr 1`, and an owner's `stride` is rounded up to even so a row
    ## starts on a byte. Rows go through `copyPixelRow`, `zeroPixelRow` and
    ## `pixelRowsEqual`, never `bytesPerPixel`.
    ##
    ## Premultiplied colour written into a 565 image keeps its premultiplied
    ## RGB and forgets the alpha, which is exactly what a display driver that
    ## reads `.r/.g/.b` off an RGBA canvas saw anyway: a half-transparent
    ## pixel over nothing reads as a half-dark one. Reads come back with
    ## alpha 255, so compositing onto a 565 image is compositing onto an
    ## opaque backdrop, which is what a canvas filled with a background
    ## colour is.
    ##
    ## `{.acyclic.}` is load-bearing, not an optimisation. `root` makes this
    ## type look cyclic to ORC, but a view's `root` always points at an owner
    ## (see `subImageView`), never at another view, so no cycle can form.
    ## Without the pragma every non-final decref registers the image with the
    ## cycle collector's root list, and FrameOS hands Images across a shared
    ## library boundary (driver .so files carry their own ORC runtime): the
    ## .so registers the object in ITS root list, the host later unregisters
    ## it from ITS OWN, and the host dies in `unregisterCycle`. Marking the
    ## type acyclic keeps it on plain refcounts, which are safe to share.
    ##
    ## An image either **owns** its pixels or is a **view** into another
    ## image's. A view shares the owner's buffer and addresses a rectangle
    ## inside it, so handing a caller a sub-region costs nothing and writes
    ## through to the original — which is what lets a tiled render draw its
    ## cells in place instead of copying each one out and back.
    ##
    ## `stride` is the distance between rows in the shared buffer, so it equals
    ## `width` for an owner and the owner's `width` for a view. Everything that
    ## addresses pixels through `dataIndex` is therefore correct for both.
    ## Anything that walks the buffer flat, assuming rows are contiguous across
    ## the whole image, is correct only for an owner — see `isContiguous`.
    width*, height*: int
    stride*: int  ## elements between vertically adjacent pixels
    origin*: int  ## index of (0, 0) within the shared buffer
    format*: PixelFormat ## how `pixels` / `pixels16` are laid out
    ditherStores*: bool ## 565 only: offset each store by a per-pixel
                        ## fraction of one step before rounding, so smooth
                        ## gradients survive quantisation for a later
                        ## error-diffusion pass. See rgbxToRgb565Dithered.
    scratchColumns*: bool ## an owner whose columns outside the views made of
                          ## it are nobody's (FrameOS's scroll layer rings): a
                          ## block copy may write them (`copyPixelRows`).
                          ## Beside the format and ditherStores, in what was
                          ## padding: there are many images.
    storage: seq[ColorRGBX] ## owned pixels; empty for a view or a 565 image
    storage16: seq[uint16]  ## owned 565 pixels; empty for a view, an RGBX
                            ## image, or a 565 image over a borrowed buffer
    storage8: seq[uint8]    ## owned luma pixels, like storage16 for pfGray8
    root: Image             ## the owner whose buffer this views; nil if owner
    pixels: ptr UncheckedArray[ColorRGBX] ## the RGBX buffer, owned or borrowed
    pixels16: ptr UncheckedArray[uint16]  ## the 565 buffer, owned or borrowed
    pixels8: ptr UncheckedArray[uint8]    ## the luma or 4-bit buffer, owned or borrowed

  ImageSourceProc* = proc(
    dst: pointer, maxBytes: int
  ): int {.gcsafe, raises: [].}
    ## Pull callback for streamed decodes: fill `dst` with up to `maxBytes`
    ## sequential input bytes, returning how many were written (<= 0 on EOF
    ## or read error — the decode then fails with a catchable PixieError).

proc failPixie*(msg: string) {.noinline, noreturn, raises: [PixieError].} =
  ## Every failure is one call: a raise written where it happens is the
  ## error object made and filled in there, 60 bytes and more a site.
  raise newException(PixieError, msg)

proc failPixie*(
  msg: string, numbers: openArray[int64], name = ""
) {.noinline, noreturn, raises: [PixieError].} =
  ## A failure that says sizes is one call too: `msg` with each '#' the next
  ## of `numbers` and each '@' `name`. Its words are put together here, not
  ## where it is raised: five `$` and their joins were 450 bytes a site.
  var
    text = newStringOfCap(msg.len + name.len + 12 * numbers.len)
    next = 0
  for c in msg:
    if c == '#' and next < numbers.len:
      text.addInt numbers[next]
      inc next
    elif c == '@':
      text.add name
    else:
      text.add c
  failPixie(text)

proc runeAfter*(s: string, i: var int): Rune =
  ## The rune that starts at `s[i]`, and `i` moved past it, read the way
  ## std/unicode's `fastRuneAt` reads one: a byte under 128 is itself; a lead
  ## of two to six ones takes the bytes after it, whatever they are, and is
  ## U+FFFD and one byte where the text ends before them; any other byte (one
  ## that continues a rune, FE, FF) is itself. std's writes the six cases out,
  ## 594 bytes of the ESP32 image a copy, where this is 250.
  let lead = s[i].uint32
  var
    value = lead
    bytes = 1
  if lead > 127:
    for count in 2 .. 6:
      # `count` ones and a zero at the top of the lead.
      if lead shr (7 - count) == (2'u32 shl count) - 2:
        if i <= s.len - count:
          bytes = count
          value = lead and ((1'u32 shl (7 - count)) - 1)
          for more in 1 ..< count:
            value = value shl 6 or (s[i + more].uint32 and 0x3F)
        else:
          value = 0xFFFD
        break
  i += bytes
  cast[Rune](value) # 31 bits at most: one of the lead's and five times six

proc stripped*(s: string, leading = true, trailing = true): string =
  ## `s` without the white space of any script at its ends: what std/unicode's
  ## `strip` gives, which is what `s.strip()` means in a module that imports
  ## strutils and unicode both (the SVG reader's attributes). These are its
  ## loops as they stand there, with the rune reader they write out three
  ## times called instead: std's was 2.1 KB of the ESP32 image, the biggest
  ## function of Nim's library in it. The spaces are `isWhiteSpace`'s, the
  ## same 25 runes as the list std's `strip` goes by, which it keeps to
  ## itself. tests/test_stripped.nim holds this to std's on every text it can
  ## make, its oddities included (a space of several bytes at the end stays).
  ## One text differs: bytes that are no UTF-8 and read as spaces to the end
  ## going forward and as something else going back leave std's with -1 bytes
  ## to keep, a RangeDefect; here nothing is left.
  var
    first = 0 # where what stays starts
    last = s.len - 1 # and where it ends
  if leading:
    var i = 0
    while i < s.len:
      let start = i
      let rune = runeAfter(s, i)
      first = i
      if not rune.isWhiteSpace:
        first = start
        break
  if trailing:
    var i = last
    while i >= 0:
      var after = i
      var rune = runeAfter(s, after)
      # A rune is read forward, so the one that ends here is looked for:
      # the earliest start whose rune reaches this byte.
      var before = i - 1
      while before >= 0:
        var beforeEnd = before
        let earlier = runeAfter(s, beforeEnd)
        if beforeEnd < after:
          break
        i = before
        rune = earlier
        dec before
      if not rune.isWhiteSpace:
        last = after - 1
        break
      dec i
  if last >= first:
    result = s[first .. last]

const OneToOneFits* = {fitCenter, fitTopLeft, fitTopCenter, fitTopRight,
  fitCenterLeft, fitCenterRight, fitBottomLeft, fitBottomCenter, fitBottomRight}
  ## The fits that draw the source at scale 1.

proc oneToOneAnchor*(fit: ScaledDecodeFit): tuple[x, y: int] =
  ## Where a 1:1 fit pins the source, in halves of the free space: 0 the
  ## left/top edge, 1 the middle, 2 the right/bottom edge.
  case fit
  of fitTopLeft: (0, 0)
  of fitTopCenter: (1, 0)
  of fitTopRight: (2, 0)
  of fitCenterLeft: (0, 1)
  of fitCenterRight: (2, 1)
  of fitBottomLeft: (0, 2)
  of fitBottomCenter: (1, 2)
  of fitBottomRight: (2, 2)
  else: (1, 1)

proc oneToOneRects*(
  srcWidth, srcHeight, targetWidth, targetHeight: int, fit: ScaledDecodeFit
): tuple[srcX, srcY, srcW, srcH, dstX, dstY, dstW, dstH: int] =
  ## A 1:1 fit's source window and its place on the target: the part of a
  ## larger source that shows, a smaller source whole, pinned where the fit
  ## says. Integer halves, like a `div 2` placement of the drawn image.
  let
    anchor = fit.oneToOneAnchor()
    w = min(srcWidth, targetWidth)
    h = min(srcHeight, targetHeight)
  (
    (srcWidth - w) * anchor.x div 2, (srcHeight - h) * anchor.y div 2, w, h,
    (targetWidth - w) * anchor.x div 2, (targetHeight - h) * anchor.y div 2, w, h
  )

proc scaledFitRects*(
  srcWidth, srcHeight, targetWidth, targetHeight: int, fit: ScaledDecodeFit
): tuple[srcX, srcY, srcW, srcH, dstX, dstY, dstW, dstH: int] =
  ## Computes the source crop and target placement rectangles for a fit mode.
  result = (0, 0, srcWidth, srcHeight, 0, 0, targetWidth, targetHeight)
  case fit
  of fitStretch:
    discard
  of fitCover:
    if srcWidth.int64 * targetHeight.int64 >
        targetWidth.int64 * srcHeight.int64:
      let cropW = max(1, (
        srcHeight.int64 * targetWidth.int64 div
        max(1'i64, targetHeight.int64)).int)
      result.srcX = (srcWidth - cropW) div 2
      result.srcW = cropW
    else:
      let cropH = max(1, (
        srcWidth.int64 * targetHeight.int64 div
        max(1'i64, targetWidth.int64)).int)
      result.srcY = (srcHeight - cropH) div 2
      result.srcH = cropH
  of fitContain:
    if srcWidth.int64 * targetHeight.int64 >
        targetWidth.int64 * srcHeight.int64:
      let fitH = max(1, (
        targetWidth.int64 * srcHeight.int64 div
        max(1'i64, srcWidth.int64)).int)
      result.dstY = (targetHeight - fitH) div 2
      result.dstH = fitH
    else:
      let fitW = max(1, (
        targetHeight.int64 * srcWidth.int64 div
        max(1'i64, srcHeight.int64)).int)
      result.dstX = (targetWidth - fitW) div 2
      result.dstW = fitW
  of OneToOneFits:
    result = oneToOneRects(srcWidth, srcHeight, targetWidth, targetHeight, fit)

template data*(image: Image): ptr UncheckedArray[ColorRGBX] =
  ## The pixels this image addresses — its own, or its owner's when it is a
  ## view. Indexed with `dataIndex`, never with a flat running counter unless
  ## `isContiguous` says that is safe.
  ##
  ## Only meaningful for a `pfRgbx` image. Code that can be handed a 565 image
  ## goes through `getPixel`/`setPixel` (or `unsafe[]`), which branch on the
  ## format, and the flat kernels check `image.format` before touching this.
  image.pixels

template data16*(image: Image): ptr UncheckedArray[uint16] =
  ## The 565 pixels of a `pfRgb565` image, addressed like `data`.
  image.pixels16

template data8*(image: Image): ptr UncheckedArray[uint8] =
  ## The luma pixels of a `pfGray8` image, addressed like `data`.
  image.pixels8

template dataIndex*(image: Image, x, y: int): int =
  image.origin + image.stride * y + x

proc ownerOf*(image: Image): Image {.inline.} =
  ## The image whose pixels `image` is a view of, or `image` itself when it
  ## owns them: where in it the view sits is `origin` against `stride`.
  if image.root.isNil: image else: image.root

template isRgbx*(image: Image): bool =
  image.format == pfRgbx

template isRgb565*(image: Image): bool =
  image.format == pfRgb565

template isGray8*(image: Image): bool =
  image.format == pfGray8

proc rgbxToGray8*(c: ColorRGBX): uint8 {.hotInline, raises: [].} =
  ## The luma of a premultiplied RGBX colour: BT.601 weights in 256ths
  ## (77 + 150 + 29 = 256), rounded. Alpha is dropped as for 565: a
  ## translucent pixel lands as the darker grey of its premultiplied RGB.
  ## Idempotent with `gray8ToRgbx`: a grey expands and packs back to itself.
  ((c.r.uint32 * 77 + c.g.uint32 * 150 + c.b.uint32 * 29 + 128) shr 8).uint8

proc gray8ToRgbx*(l: uint8): ColorRGBX {.inline, raises: [].} =
  ## An opaque grey.
  ColorRGBX(r: l, g: l, b: l, a: 255)

const OrderedThresholds4x4* = [0'u8, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]
  ## A 4x4 Bayer matrix by `(y and 3) * 4 + (x and 3)`.

proc grayLevel16Ordered*(gray, threshold: uint8): uint8 {.hotInline, raises: [].} =
  ## One of sixteen greys for an 8-bit grey, against its OrderedThresholds4x4
  ## entry. The sixteen exact levels (multiples of 17, black and white among
  ## them) stay flat. Integers: an S3 does double-precision floats in software,
  ## and Floyd-Steinberg over a 10.3" panel's 2.6 Mpx took 49 s. And no error
  ## to carry: a pixel's level depends on it alone, so a small change to the
  ## picture is a small change on the wire.
  let value = gray.uint32 * 15 + threshold.uint32 * 16 + 8
  uint8(((value + 1) * 257) shr 16) # value / 255, exactly

proc gray4Level*(data: ptr UncheckedArray[uint8], index: int): uint8 {.inline, raises: [].} =
  ## The level (0..15) of the pixel at a `dataIndex` of a `pfGray4` buffer.
  let packed = data[index shr 1]
  if (index and 1) == 0: packed shr 4 else: packed and 15

proc gray4Put*(data: ptr UncheckedArray[uint8], index: int, level: uint8) {.hotInline, raises: [].} =
  ## Stores a level (0..15), leaving the other pixel of its byte alone.
  let at = index shr 1
  if (index and 1) == 0:
    data[at] = (data[at] and 0x0F) or (level shl 4)
  else:
    data[at] = (data[at] and 0xF0) or level

proc gray4ToRgbx*(level: uint8): ColorRGBX {.inline, raises: [].} =
  ## An opaque grey: 17 times the level, so 0 is black and 15 white.
  gray8ToRgbx(level * 17)

template packRgb565*(r8, g8, b8: uint8): uint16 =
  ## `rgbxToRgb565`'s arithmetic, for a loop that must not call it.
  uint16((((r8.uint32 * 249 + 1014) shr 11) shl 11) or
    (((g8.uint32 * 253 + 505) shr 10) shl 5) or ((b8.uint32 * 249 + 1014) shr 11))

proc rgbxToRgb565*(c: ColorRGBX): uint16 {.inline, raises: [].} =
  ## Packs a premultiplied RGBX colour into 5/6/5, rounding each channel to
  ## nearest. Alpha is dropped; the premultiplied RGB is what survives, so a
  ## translucent pixel lands as the darker colour a driver reading the RGBA
  ## canvas's RGB would have seen.
  ##
  ## The multiply-shift forms are exact `round(v * 31 / 255)` and
  ## `round(v * 63 / 255)` for every byte, and they are idempotent with
  ## `rgb565ToRgbx`: expanding then re-packing a 565 value gives it back, so
  ## a read-modify-write that changes nothing changes nothing.
  packRgb565(c.r, c.g, c.b)

template expandRgb565*(p: uint16, r, g, b: untyped) =
  ## The three channels `rgb565ToRgbx` gives, as uint32s named `r`, `g`, `b`
  ## at the call site: for a loop that must not call it (an -O2 row store).
  let
    pp = p.uint32
    r5 = (pp shr 11) and 31
    g6 = (pp shr 5) and 63
    b5 = pp and 31
    r = (r5 shl 3) or (r5 shr 2)
    g = (g6 shl 2) or (g6 shr 4)
    b = (b5 shl 3) or (b5 shr 2)

proc rgb565ToRgbx*(p: uint16): ColorRGBX {.inline, raises: [].} =
  ## Expands a 5/6/5 pixel to an opaque RGBX colour, replicating the top bits
  ## into the low bits so 0 stays 0 and full scale stays 255.
  expandRgb565(p, r, g, b)
  result.r = r.uint8
  result.g = g.uint8
  result.b = b.uint8
  result.a = 255

proc readGray*(image: Image, index: int): ColorRGBX {.noinline, raises: [].} =
  ## A grey image's pixel. Out of line on purpose, with `storeGray`: getPixel
  ## and setPixel are templates, and a grey image's slow paths (a decode, a
  ## blend through the accessors) are not worth their code at every call site.
  if image.format == pfGray8: gray8ToRgbx(image.pixels8[index])
  else: gray4ToRgbx(gray4Level(image.pixels8, index))

template getPixel*(image: Image, index: int): ColorRGBX =
  ## The pixel at a `dataIndex`, whatever the storage format.
  (if image.format == pfRgbx: image.pixels[index]
   elif image.format >= pfGray8: image.readGray(index)
   else: rgb565ToRgbx(image.pixels16[index]))

template packRgb565Dithered*(r8, g8, b8: uint8, index: int): uint16 =
  ## `rgbxToRgb565Dithered`'s arithmetic (the reasons are there), for a loop
  ## that must not call it: the gradient's row store (paths.nim).
  let
    cell = (index.uint32 * 0x9E3779B1'u32) shr 28
    off5 = cell.int - 8
    off6 = (cell.int - 8) div 2
  template pack5(v: uint8, off: int, dst: untyped) =
    var dst = (v.uint32 * 249 + 1014) shr 11
    if ((dst shl 3) or (dst shr 2)) != v.uint32:
      dst = (clamp(v.int + off, 0, 255).uint32 * 249 + 1014) shr 11
  template pack6(v: uint8, off: int, dst: untyped) =
    var dst = (v.uint32 * 253 + 505) shr 10
    if ((dst shl 2) or (dst shr 4)) != v.uint32:
      dst = (clamp(v.int + off, 0, 255).uint32 * 253 + 505) shr 10
  pack5(r8, off5, r5)
  pack6(g8, off6, g6)
  pack5(b8, off5, b5)
  uint16((r5 shl 11) or (g6 shl 5) or b5)

proc rgbxToRgb565Dithered*(c: ColorRGBX, index: int): uint16 {.inline, raises: [].} =
  ## `rgbxToRgb565` with a per-pixel rounding offset chosen by the pixel
  ## index, for canvases that will be error-diffused afterwards.
  ##
  ## Rounding every pixel to the nearest 5/6-bit level turns a smooth
  ## gradient into plateaus — a 480-row sky holds 11 blue levels instead of
  ## 90 — and a Floyd–Steinberg pass over plateaus settles into one uniform
  ## texture per plateau, so the plateau edges show on the panel as lines.
  ## Offsetting each pixel by a position-dependent fraction of one 565 step
  ## before rounding keeps the local mean of the stored colour equal to the
  ## true colour; the diffusion pass then sees a gradient again.
  ##
  ## Idempotence is kept the way the plain pack keeps it: a channel that is
  ## already an exact 565 representative (what `rgb565ToRgbx` expands to)
  ## is stored without any offset, so a read-modify-write that changes
  ## nothing still changes nothing, and a blend can be repeated over the
  ## canvas without the stored colour drifting.
  # A multiplicative hash of the index, not a Bayer cell: the store only
  # knows the flat index, and any pattern keyed on it alone lines up row
  # over row whenever the width is a multiple of the pattern's period (800
  # and 1200 both are), which prints vertical stripes. Sixteen hash buckets
  # give offsets of -8..+7 eight-bit units (one 5-bit step is 8.2, one
  # 6-bit step 4.05, so the 6-bit offset is halved); the mean offset is
  # -0.5, well inside a step.
  packRgb565Dithered(c.r, c.g, c.b, index)

template greyRowStore*(image: Image, start: int, body: untyped) =
  ## Inside `body`, `store(luma)` and `backdrop()` address the pixel at `idx`,
  ## which `body` advances with `step()`, for either grey: a 4-bit store is
  ## dithered by its place in the row.
  let
    data {.inject.} = image.data8
    four = image.format == pfGray4
    cell = ((start div image.stride) and 3) * 4
  var
    idx {.inject.} = start
    column = start mod image.stride
  template store(value: uint8) {.used.} =
    if four: gray4Put(data, idx, grayLevel16Ordered(value, OrderedThresholds4x4[cell + (column and 3)]))
    else: data[idx] = value
  template backdrop(): ColorRGBX {.used.} =
    (if four: gray4ToRgbx(gray4Level(data, idx)) else: gray8ToRgbx(data[idx]))
  template step() {.used.} =
    inc idx
    inc column
  body

proc storeGray4*(image: Image, index: int, luma: uint8) {.noinline, raises: [].} =
  ## An 8-bit grey dithered into a `pfGray4` image at a `dataIndex`. A loop
  ## over a row knows its place and calls `grayLevel16Ordered` itself.
  let
    row = index div image.stride
    column = index mod image.stride
  gray4Put(image.pixels8, index,
    grayLevel16Ordered(luma, OrderedThresholds4x4[(row and 3) * 4 + (column and 3)]))

proc storeGray*(image: Image, index: int, color: ColorRGBX) {.noinline, raises: [].} =
  ## A premultiplied pixel into a grey image, `readGray`'s other half.
  if image.format == pfGray8: image.pixels8[index] = rgbxToGray8(color)
  else: image.storeGray4(index, rgbxToGray8(color))

template setPixel*(image: Image, index: int, color: ColorRGBX) =
  ## Stores a premultiplied pixel at a `dataIndex`, whatever the storage format.
  if image.format == pfRgbx:
    image.pixels[index] = color
  elif image.format >= pfGray8:
    image.storeGray(index, color)
  elif image.ditherStores:
    image.pixels16[index] = rgbxToRgb565Dithered(color, index)
  else:
    image.pixels16[index] = rgbxToRgb565(color)

template bytesPerPixel*(image: Image): int =
  (case image.format
   of pfRgbx: 4
   of pfRgb565: 2
   of pfGray8: 1
   of pfGray4: raiseAssert "a pfGray4 pixel is half a byte: use copyPixelRow / zeroPixelRow")

template bitsPerPixel*(image: Image): int =
  (case image.format
   of pfRgbx: 32
   of pfRgb565: 16
   of pfGray8: 8
   of pfGray4: 4)

template pixelAddr*(image: Image, index: int): pointer =
  ## The address of the pixel at a `dataIndex`, whatever the storage format:
  ## what a row copy or a row compare starts from.
  (case image.format
   of pfRgbx: cast[pointer](image.pixels[index].addr)
   of pfRgb565: cast[pointer](image.pixels16[index].addr)
   of pfGray8: cast[pointer](image.pixels8[index].addr)
   of pfGray4: cast[pointer](image.pixels8[index shr 1].addr))

template bufferPointer*(image: Image): pointer =
  ## The start of the pixel buffer this image addresses, whatever its format.
  ## Two images share memory (one is a view of the other, or of the same
  ## owner) exactly when this is equal — the identity question "does this
  ## value alias my canvas?" asked in a way that is not fooled by one side
  ## being RGBX and the other 565.
  (case image.format
   of pfRgb565: cast[pointer](image.pixels16)
   of pfGray8, pfGray4: cast[pointer](image.pixels8)
   of pfRgbx: cast[pointer](image.pixels))

template byteSize*(image: Image): int =
  ## Bytes the image's own pixels occupy: width * height * bytesPerPixel,
  ## or a pfGray4 image's rows of whole bytes.
  (if image.format == pfGray4: ((image.width + 1) div 2) * image.height
   else: image.width * image.height * image.bytesPerPixel)

proc bufferBytes*(image: Image): int =
  ## The bytes of the buffer the image owns, or of the owner it views.
  if image.root.isNil: image.byteSize else: image.root.byteSize

template requireRgbx*(image: Image, what: string) =
  ## Guard for operations that are only defined on an RGBA image — the ones
  ## whose meaning is the alpha channel. Raising is the honest answer: a 565
  ## image has no alpha to spread, mask, or test, and silently treating it as
  ## opaque would make a mask-based effect produce a rectangle.
  if image.format != pfRgbx:
    failPixie(what & " needs an RGBA image, not a " &
      $image.format & " one")

template isContiguous*(image: Image): bool =
  ## True when the image's rows sit back to back in the buffer, which is what a
  ## whole-image flat loop needs. Always true for an owner; true for a view only
  ## when it is full width.
  image.stride == image.width

template forEachSpan*(image: Image, body: untyped) =
  ## Runs `body` over every run of pixels that IS contiguous in the buffer,
  ## injecting `spanStart` (an index into `image.data`) and `spanLen`.
  ##
  ## An image that owns its pixels is one span, so a whole-image operation
  ## written this way costs exactly what it did before the views existed — one
  ## call, one loop, the same SIMD. A view is one span per row. This is the
  ## seam that lets flat operations stay fast and become correct at once.
  block:
    if image.stride == image.width:
      let spanStart {.inject.} = image.origin
      let spanLen {.inject.} = image.width * image.height
      body
    else:
      for spanRow in 0 ..< image.height:
        let spanStart {.inject.} = image.origin + image.stride * spanRow
        let spanLen {.inject.} = image.width
        body

template dataLen*(image: Image): int =
  ## Number of pixels the image addresses. Only the extent of a flat walk when
  ## `isContiguous`.
  image.width * image.height

proc copyGray4Levels*(
  dst: ptr UncheckedArray[uint8], dstIndex: int,
  src: ptr UncheckedArray[uint8], srcIndex, count: int
) {.raises: [].} =
  ## `count` pixels of 4-bit grey from one pixel index to another: whole bytes
  ## where the two start on the same half of a byte, level by level where not.
  if count <= 0:
    return
  var
    d = dstIndex
    s = srcIndex
    left = count
  if (d and 1) != (s and 1):
    for _ in 0 ..< left:
      gray4Put(dst, d, gray4Level(src, s))
      inc d
      inc s
    return
  if (d and 1) == 1:
    gray4Put(dst, d, gray4Level(src, s))
    inc d
    inc s
    dec left
  let bytes = left shr 1
  if bytes > 0:
    copyMem(dst[d shr 1].addr, src[s shr 1].addr, bytes)
  if (left and 1) == 1:
    gray4Put(dst, d + bytes * 2, gray4Level(src, s + bytes * 2))

proc copyPixelRow*(dst: Image, dstIndex: int, src: Image, srcIndex, count: int) {.raises: [].} =
  ## `count` pixels from a `dataIndex` of `src` to one of `dst`, the same format.
  if dst.format == pfGray4:
    copyGray4Levels(dst.pixels8, dstIndex, src.pixels8, srcIndex, count)
  elif count > 0:
    copyMem(dst.pixelAddr(dstIndex), src.pixelAddr(srcIndex), count * dst.bytesPerPixel)

type RowCopy = object
  dst, src: ptr UncheckedArray[uint8]
  dstStride, srcStride, rowBytes: int

proc copyRows(ctx: pointer, worker, first, last: int32) {.cdecl, gcsafe, raises: [].} =
  let job = cast[ptr RowCopy](ctx)
  for r in first ..< last:
    copyMem(job.dst[r * job.dstStride].addr, job.src[r * job.srcStride].addr, job.rowBytes)

proc copyPixelRows*(dst: Image, x, y: int, src: Image, sx, sy, width, rows: int) {.raises: [].} =
  ## `rows` rows of `width` pixels from (`sx`, `sy`) of `src` to (`x`, `y`) of
  ## `dst`, the same format. Where the rows are whole rows of both buffers,
  ## back to back, they are one block, which a host's `blockCopier` may take;
  ## other rows enough to matter are shared between the host's workers
  ## (`rowsRunner`: an ESP32's second core, where the first shares its time
  ## with an RGB panel's refills).
  if width <= 0 or rows <= 0:
    return
  if dst.format == pfGray4:
    for r in 0 ..< rows:
      dst.copyPixelRow(dst.dataIndex(x, y + r), src, src.dataIndex(sx, sy + r), width)
    return
  let bpp = dst.bytesPerPixel
  let copier = blockCopier
  if width == dst.stride and width == src.stride and rows > 1:
    if not copier.isNil and copier(dst.pixelAddr(dst.dataIndex(x, y)), src.pixelAddr(src.dataIndex(sx, sy)),
        csize_t(width * rows * bpp)):
      return
  elif rows > 1 and not copier.isNil and dst.stride == src.stride and (dst.stride - width) * 8 <= dst.stride:
    # Rows a little narrower than the buffers', at the same column of both
    # (a box that scrolls in a layout's window, its ring as wide as the
    # panel): the whole rows are one block if the source's columns around
    # them are scratch, given the destination's own pixels there first, so
    # the block puts back what was there.
    let
      owner = if src.root.isNil: src else: src.root
      stride = dst.stride
      di = dst.dataIndex(x, y)
      si = src.dataIndex(sx, sy)
      col = di mod stride
    if owner.scratchColumns and si mod stride == col and si - col >= 0 and
        si - col + rows * stride <= owner.width * owner.height and di - col >= 0:
      let
        d = cast[ptr UncheckedArray[uint8]](dst.pixelAddr(di - col))
        s = cast[ptr UncheckedArray[uint8]](src.pixelAddr(si - col))
        rowBytes = stride * bpp
        left = col * bpp
        right = (col + width) * bpp
      for r in 0 ..< rows:
        let at = r * rowBytes
        if left > 0:
          copyMem(s[at].addr, d[at].addr, left)
        if right < rowBytes:
          copyMem(s[at + right].addr, d[at + right].addr, rowBytes - right)
      if copier(d, s, csize_t(rows * rowBytes)):
        return
  var job = RowCopy(dst: cast[ptr UncheckedArray[uint8]](dst.pixelAddr(dst.dataIndex(x, y))),
    src: cast[ptr UncheckedArray[uint8]](src.pixelAddr(src.dataIndex(sx, sy))),
    dstStride: dst.stride * bpp, srcStride: src.stride * bpp, rowBytes: width * bpp)
  runRows(copyRows, job.addr, rows, 16, shared = rows * width * bpp >= 64 * 1024)

proc fillGray4*(image: Image, luma: uint8, start, len: int) {.raises: [].}

proc zeroPixelRow*(image: Image, index, count: int) {.raises: [].} =
  ## Clears `count` pixels from a `dataIndex` (black, or transparent on RGBX).
  if count <= 0:
    return
  if image.format == pfGray4:
    image.fillGray4(0, index, count) # black is a level the matrix leaves flat
  else:
    zeroMem(image.pixelAddr(index), count * image.bytesPerPixel)

proc pixelRowsEqual*(a: Image, aIndex: int, b: Image, bIndex, count: int): bool {.raises: [].} =
  ## The same `count` pixels at these `dataIndex`es of two images of one format.
  if a.format != pfGray4:
    return equalMem(a.pixelAddr(aIndex), b.pixelAddr(bIndex), count * a.bytesPerPixel)
  for i in 0 ..< count:
    if gray4Level(a.pixels8, aIndex + i) != gray4Level(b.pixels8, bIndex + i):
      return false
  true

proc fillGray4*(image: Image, luma: uint8, start, len: int) {.raises: [].} =
  ## `len` pixels from a `dataIndex` set to an 8-bit grey, dithered. Runs on
  ## over the end of a row when rows are back to back. A level the matrix
  ## leaves flat is one memset; any other is two bytes repeated, the matrix
  ## having a period of four pixels.
  let
    data = image.pixels8
    stride = image.stride
  var
    index = start
    left = len
  while left > 0:
    let
      x = index mod stride
      cell = ((index div stride) and 3) * 4
      count = min(left, stride - x)
      stop = index + count
    var levels: array[4, uint8]
    for i in 0 ..< 4:
      levels[i] = grayLevel16Ordered(luma, OrderedThresholds4x4[cell + i])
    let
      first = (levels[0] shl 4) or levels[1]
      second = (levels[2] shl 4) or levels[3]
    var
      i = index
      column = x
    if (i and 1) == 1:
      gray4Put(data, i, levels[column and 3])
      inc i
      inc column
    let bytes = (stop - i) shr 1
    if bytes > 0:
      if first == second:
        nimSetMem(data[i shr 1].addr, first.cint, bytes)
      else:
        var
          at = i shr 1
          useFirst = (column and 3) == 0
        for _ in 0 ..< bytes:
          data[at] = if useFirst: first else: second
          useFirst = not useFirst
          inc at
      i += bytes * 2
      column += bytes * 2
    if i < stop:
      gray4Put(data, i, levels[column and 3])
    index = stop
    left -= count

type RowBoxSampler* = object
  ## The shared sampler for row-streamed scaled decodes (PNG, BMP, PPM).
  ## Full source scanlines are fed in as they decode, and each target pixel
  ## of the fitted rect becomes the rounded average of its exact source
  ## footprint — a proper area filter on downscale axes, so thin strokes
  ## dim instead of disappearing the way nearest decimation swallowed them.
  ## Axes at 1:1 reduce to the identity and upscale axes keep the exact
  ## former nearest replication, byte for byte. Rows may arrive top-down or
  ## bottom-up (BMP), as long as the rows inside one vertical footprint are
  ## contiguous. Peak memory: two target-width accumulator rows.
  srcX, srcY, srcW, srcH: int
  dstX, dstY, dstW, dstH: int
  boxX, boxY: bool
  colCount: seq[uint32]  ## source columns per target column, when boxX
  line: seq[uint64]      ## one scanline folded to target width (RGBX sums)
  sums: seq[uint64]      ## the vertical accumulator, when boxY
  currentTy: int         ## relative target row being accumulated; -1 = none
  rowsInBox: int

proc initRowBoxSampler*(
  srcWidth, srcHeight, targetWidth, targetHeight: int, fit: ScaledDecodeFit
): RowBoxSampler =
  let rects = scaledFitRects(srcWidth, srcHeight, targetWidth, targetHeight, fit)
  result.srcX = rects.srcX
  result.srcY = rects.srcY
  result.srcW = rects.srcW
  result.srcH = rects.srcH
  result.dstX = rects.dstX
  result.dstY = rects.dstY
  result.dstW = rects.dstW
  result.dstH = rects.dstH
  result.boxX = rects.srcW >= rects.dstW
  result.boxY = rects.srcH >= rects.dstH
  result.currentTy = -1
  result.line = newSeq[uint64](rects.dstW * 4)
  if result.boxX:
    result.colCount = newSeq[uint32](rects.dstW)
    for sx in 0 ..< rects.srcW:
      inc result.colCount[(sx.int64 * rects.dstW.int64).int div rects.srcW]
  if result.boxY:
    result.sums = newSeq[uint64](rects.dstW * 4)

proc wantsRow*(sampler: RowBoxSampler, sy: int): bool {.inline.} =
  ## Whether this source row contributes at all — callers skip the pixel
  ## conversion (or the read itself) for rows outside the crop.
  sy >= sampler.srcY and sy < sampler.srcY + sampler.srcH

proc foldRowX(sampler: var RowBoxSampler, row: openArray[ColorRGBX]) =
  if sampler.boxX:
    for i in 0 ..< sampler.line.len:
      sampler.line[i] = 0
    for sx in 0 ..< sampler.srcW:
      let
        tx = (sx.int64 * sampler.dstW.int64).int div sampler.srcW
        px = row[sampler.srcX + sx]
        base = tx * 4
      sampler.line[base + 0] += px.r
      sampler.line[base + 1] += px.g
      sampler.line[base + 2] += px.b
      sampler.line[base + 3] += px.a
  else:
    for tx in 0 ..< sampler.dstW:
      let
        px = row[sampler.srcX + (tx * sampler.srcW) div sampler.dstW]
        base = tx * 4
      sampler.line[base + 0] = px.r
      sampler.line[base + 1] = px.g
      sampler.line[base + 2] = px.b
      sampler.line[base + 3] = px.a

proc writeSampledRow(
  sampler: RowBoxSampler, target: Image, ty: int,
  values: seq[uint64], rows: int
) =
  let outY = sampler.dstY + ty
  for tx in 0 ..< sampler.dstW:
    let
      area = uint64(rows) *
        (if sampler.boxX: sampler.colCount[tx].uint64 else: 1'u64)
      base = tx * 4
      half = area div 2
    # One write point for every row-streamed decode, so a 565 target costs
    # the decoders nothing: the accumulator is 8-bit-per-channel all the way
    # to here and only the final store packs.
    target.setPixel(target.dataIndex(sampler.dstX + tx, outY), ColorRGBX(
      r: ((values[base + 0] + half) div area).uint8,
      g: ((values[base + 1] + half) div area).uint8,
      b: ((values[base + 2] + half) div area).uint8,
      a: ((values[base + 3] + half) div area).uint8
    ))

proc flushBoxRow(sampler: var RowBoxSampler, target: Image) =
  if sampler.currentTy < 0 or sampler.rowsInBox == 0:
    return
  sampler.writeSampledRow(target, sampler.currentTy, sampler.sums, sampler.rowsInBox)
  for i in 0 ..< sampler.sums.len:
    sampler.sums[i] = 0
  sampler.rowsInBox = 0
  sampler.currentTy = -1

proc feedRow*(
  sampler: var RowBoxSampler, target: Image, sy: int, row: openArray[ColorRGBX]
) =
  ## Folds one full source scanline (premultiplied pixels) into the target.
  if not sampler.wantsRow(sy):
    return
  let rel = sy - sampler.srcY
  sampler.foldRowX(row)
  if sampler.boxY:
    let ty = (rel.int64 * sampler.dstH.int64).int div sampler.srcH
    if ty != sampler.currentTy:
      sampler.flushBoxRow(target)
      sampler.currentTy = ty
    for i in 0 ..< sampler.sums.len:
      sampler.sums[i] += sampler.line[i]
    inc sampler.rowsInBox
  else:
    let
      tyLo = ((rel.int64 * sampler.dstH.int64 + sampler.srcH - 1) div
        sampler.srcH).int
      tyHi = min(sampler.dstH, ((int64(rel + 1) * sampler.dstH.int64 +
        sampler.srcH - 1) div sampler.srcH).int)
    for ty in tyLo ..< tyHi:
      sampler.writeSampledRow(target, ty, sampler.line, 1)

proc finish*(sampler: var RowBoxSampler, target: Image) =
  ## Flushes the last vertical footprint; a truncated stream still leaves
  ## every row that fully arrived written.
  sampler.flushBoxRow(target)


proc newImage*(width, height: int): Image {.raises: [PixieError].} =
  ## Creates a new image with the parameter dimensions.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")

  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.storage = newSeq[ColorRGBX](width * height)
  result.pixels = cast[ptr UncheckedArray[ColorRGBX]](result.storage[0].addr)

proc newImage565*(width, height: int): Image {.raises: [PixieError].} =
  ## Creates a new 16-bit RGB (5/6/5) image, half the memory of `newImage`.
  ## Starts black (which is also what "transparent" packs to). See the notes
  ## on `Image` for what a 565 image can and cannot do.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.format = pfRgb565
  result.storage16 = newSeq[uint16](width * height)
  result.pixels16 = cast[ptr UncheckedArray[uint16]](result.storage16[0].addr)

proc newImageGray8*(width, height: int): Image {.raises: [PixieError].} =
  ## Creates a new 8-bit luma image, a quarter of the memory of `newImage`.
  ## Starts black. See the notes on `Image` for what it can and cannot do.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.format = pfGray8
  result.storage8 = newSeq[uint8](width * height)
  result.pixels8 = cast[ptr UncheckedArray[uint8]](result.storage8[0].addr)

proc newImageGray8Over*(
  width, height: int, buffer: pointer
): Image {.raises: [PixieError].} =
  ## `newImage565Over` for a luma buffer of `width * height` bytes.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  if buffer.isNil:
    failPixie("newImageGray8Over needs a buffer")
  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.format = pfGray8
  result.pixels8 = cast[ptr UncheckedArray[uint8]](buffer)

proc newImageGray4Over*(
  width, height: int, buffer: pointer
): Image {.raises: [PixieError].} =
  ## `newImage565Over` for a 4-bit buffer of `(width + 1) div 2 * height` bytes.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  if buffer.isNil:
    failPixie("newImageGray4Over needs a buffer")
  result = Image()
  result.width = width
  result.height = height
  result.stride = (width + 1) and not 1
  result.origin = 0
  result.format = pfGray4
  result.pixels8 = cast[ptr UncheckedArray[uint8]](buffer)

proc newImageGray4*(width, height: int): Image {.raises: [PixieError].} =
  ## Creates a new sixteen-grey image, half the memory of `newImageGray8`.
  ## Starts black. See the notes on `Image`.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  var storage = newSeq[uint8](((width + 1) div 2) * height)
  result = newImageGray4Over(width, height, storage[0].addr)
  result.storage8 = move storage

proc newImage565Over*(
  width, height: int, buffer: pointer
): Image {.raises: [PixieError].} =
  ## A 565 image over memory the caller owns — `width * height * 2` bytes at
  ## `buffer`, which must outlive the image and everything viewed from it.
  ##
  ## This is how a device keeps one canvas for its whole uptime: allocate the
  ## block once at boot, before anything can fragment the heap, and hand it
  ## to pixie every render instead of asking the allocator for a multi-MB
  ## contiguous run each time. The image is an owner as far as views are
  ## concerned (it is what `root` points at) but frees nothing.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  if buffer.isNil:
    failPixie("newImage565Over needs a buffer")
  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.format = pfRgb565
  result.pixels16 = cast[ptr UncheckedArray[uint16]](buffer)

proc newImageAligned*(format: PixelFormat, width, height, align: int): Image {.raises: [PixieError].} =
  ## A new image (pfRgbx or pfRgb565) whose pixels start at an address that is
  ## a multiple of `align` bytes (a power of two, at most 256): what a DMA
  ## asks of a buffer it reads or writes (`blockCopier`).
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  if align <= 0 or align > 256 or (align and (align - 1)) != 0:
    failPixie("An alignment is a power of two up to 256")
  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.format = format
  case format
  of pfRgb565:
    result.storage16 = newSeq[uint16](width * height + align div 2)
    let base = cast[uint](result.storage16[0].addr)
    let skip = int((uint(align) - (base and uint(align - 1))) and uint(align - 1)) div 2
    result.pixels16 = cast[ptr UncheckedArray[uint16]](result.storage16[skip].addr)
  of pfRgbx:
    result.storage = newSeq[ColorRGBX](width * height + align div 4)
    let base = cast[uint](result.storage[0].addr)
    let skip = int((uint(align) - (base and uint(align - 1))) and uint(align - 1)) div 4
    result.pixels = cast[ptr UncheckedArray[ColorRGBX]](result.storage[skip].addr)
  else:
    failPixie("newImageAligned makes RGBX and 565 pictures")

proc newImageOver*(
  width, height: int, buffer: pointer
): Image {.raises: [PixieError].} =
  ## `newImage565Over` for an RGBX buffer of `width * height * 4` bytes.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  if buffer.isNil:
    failPixie("newImageOver needs a buffer")
  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.pixels = cast[ptr UncheckedArray[ColorRGBX]](buffer)

proc newImageLike*(image: Image, width, height: int): Image {.raises: [PixieError].} =
  ## A fresh image in the same storage format as `image`.
  case image.format
  of pfRgb565: newImage565(width, height)
  of pfGray8: newImageGray8(width, height)
  of pfGray4: newImageGray4(width, height)
  of pfRgbx: newImage(width, height)

proc newImageFrom*(
  width, height: int, data: sink seq[ColorRGBX]
): Image {.raises: [PixieError].} =
  ## Wraps an existing buffer as an image that owns it, without copying.
  ##
  ## Decoders build their pixels in a seq and hand it over; that move is worth
  ## keeping, so this exists rather than making them copy into a fresh image.
  if width <= 0 or height <= 0:
    failPixie("Image width and height must be > 0")
  if data.len < width * height:
    failPixie("Buffer is too small for #x#", [width.int64, height.int64])
  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.storage = data
  result.pixels = cast[ptr UncheckedArray[ColorRGBX]](result.storage[0].addr)

proc toContiguousSeq*(image: Image): seq[ColorRGBX] {.raises: [].} =
  ## The image's pixels as a packed, owned buffer, rows back to back.
  ##
  ## For encoders and anything else that needs to hand a plain array to a
  ## library. It is a copy on purpose: `image.data` is a pointer now, so
  ## `var copy = image.data` aliases rather than copies, and a caller that then
  ## mutates `copy` would be scribbling on the image it was asked to read.
  result = newSeq[ColorRGBX](image.width * image.height)
  if image.width * image.height > 0:
    if image.format == pfRgb565:
      # A 565 image expands to opaque RGBX on the way out: this is the seam
      # every encoder reaches the pixels through, so a 565 canvas can still
      # be saved as a PNG for a preview without the encoders knowing.
      for y in 0 ..< image.height:
        let
          src = image.dataIndex(0, y)
          dst = y * image.width
        for x in 0 ..< image.width:
          result[dst + x] = rgb565ToRgbx(image.pixels16[src + x])
      return
    if image.format >= pfGray8:
      for y in 0 ..< image.height:
        let
          src = image.dataIndex(0, y)
          dst = y * image.width
        for x in 0 ..< image.width:
          result[dst + x] = image.readGray(src + x)
      return
    for y in 0 ..< image.height:
      copyMem(
        result[y * image.width].addr,
        image.data[image.dataIndex(0, y)].addr,
        image.width * 4
      )

proc toRgbxImage*(image: Image): Image {.raises: [], rarely.} =
  ## An RGBX copy of any image. For an RGBX image this is `copy`; for a 565
  ## image it is the expansion a filter or scaler that only knows RGBA needs.
  result = Image()
  result.width = image.width
  result.height = image.height
  result.stride = image.width
  result.origin = 0
  result.storage = newSeq[ColorRGBX](image.width * image.height)
  result.pixels = cast[ptr UncheckedArray[ColorRGBX]](result.storage[0].addr)
  if image.format == pfRgb565:
    for y in 0 ..< image.height:
      let
        src = image.dataIndex(0, y)
        dst = y * image.width
      for x in 0 ..< image.width:
        result.pixels[dst + x] = rgb565ToRgbx(image.pixels16[src + x])
  elif image.format >= pfGray8:
    for y in 0 ..< image.height:
      let
        src = image.dataIndex(0, y)
        dst = y * image.width
      for x in 0 ..< image.width:
        result.pixels[dst + x] = image.readGray(src + x)
  else:
    for y in 0 ..< image.height:
      copyMem(
        result.pixels[y * image.width].addr,
        image.pixels[image.dataIndex(0, y)].addr,
        image.width * 4
      )

proc toRgb565Image*(image: Image): Image {.raises: [], rarely.} =
  ## A 565 copy of any image — the quantising direction.
  result = Image()
  result.width = image.width
  result.height = image.height
  result.stride = image.width
  result.origin = 0
  result.format = pfRgb565
  result.storage16 = newSeq[uint16](image.width * image.height)
  result.pixels16 = cast[ptr UncheckedArray[uint16]](result.storage16[0].addr)
  for y in 0 ..< image.height:
    let
      src = image.dataIndex(0, y)
      dst = y * image.width
    if image.format == pfRgb565:
      copyMem(result.pixels16[dst].addr, image.pixels16[src].addr, image.width * 2)
    else:
      for x in 0 ..< image.width:
        result.pixels16[dst + x] = rgbxToRgb565(image.getPixel(src + x))

proc toGray8Image*(image: Image): Image {.raises: [], rarely.} =
  ## A luma copy of any image — the quantising direction, like toRgb565Image.
  result = Image()
  result.width = image.width
  result.height = image.height
  result.stride = image.width
  result.origin = 0
  result.format = pfGray8
  result.storage8 = newSeq[uint8](image.width * image.height)
  result.pixels8 = cast[ptr UncheckedArray[uint8]](result.storage8[0].addr)
  for y in 0 ..< image.height:
    let
      src = image.dataIndex(0, y)
      dst = y * image.width
    if image.format == pfGray8:
      copyMem(result.pixels8[dst].addr, image.pixels8[src].addr, image.width)
    else:
      for x in 0 ..< image.width:
        result.pixels8[dst + x] = rgbxToGray8(image.getPixel(src + x))

proc toGray4Image*(image: Image): Image {.raises: [], rarely.} =
  ## A sixteen-grey copy of any image, dithered when it quantises.
  result = Image()
  result.width = image.width
  result.height = image.height
  result.stride = (image.width + 1) and not 1
  result.origin = 0
  result.format = pfGray4
  result.storage8 = newSeq[uint8](((image.width + 1) div 2) * image.height)
  result.pixels8 = cast[ptr UncheckedArray[uint8]](result.storage8[0].addr)
  for y in 0 ..< image.height:
    let
      src = image.dataIndex(0, y)
      dst = result.dataIndex(0, y)
    if image.format == pfGray4:
      copyGray4Levels(result.pixels8, dst, image.pixels8, src, image.width)
    else:
      for x in 0 ..< image.width:
        result.storeGray4(dst + x, rgbxToGray8(image.getPixel(src + x)))

proc newImageFromUnchecked*(
  width, height: int, data: sink seq[ColorRGBX]
): Image {.raises: [].} =
  ## `newImageFrom` for callers whose dimensions are already validated and
  ## whose signature promises not to raise — the decoders, which checked the
  ## header long before they got here. Wrong arguments are a programming error,
  ## not a malformed file, so they assert rather than raise.
  doAssert width > 0 and height > 0
  doAssert data.len >= width * height
  result = Image()
  result.width = width
  result.height = height
  result.stride = width
  result.origin = 0
  result.storage = data
  result.pixels = cast[ptr UncheckedArray[ColorRGBX]](result.storage[0].addr)

proc view*(image: Image, x, y, w, h: int): Image {.raises: [PixieError], rarely.} =
  ## A window onto part of `image`, sharing its pixels. Writes through.
  ##
  ## Views of views are flattened onto the original owner, so nesting costs one
  ## object and no extra indirection however deep it goes.
  if w <= 0 or h <= 0:
    failPixie("View width and height must be > 0")
  if x < 0 or y < 0 or x + w > image.width or y + h > image.height:
    failPixie("View #x# at #,# does not fit inside #x#",
      [w.int64, h.int64, x.int64, y.int64, image.width.int64, image.height.int64])
  result = Image()
  result.width = w
  result.height = h
  result.stride = image.stride
  result.origin = image.dataIndex(x, y)
  result.format = image.format
  result.ditherStores = image.ditherStores
  result.root = if image.root.isNil: image else: image.root
  result.pixels = image.pixels
  result.pixels16 = image.pixels16
  result.pixels8 = image.pixels8

template isView*(image: Image): bool =
  ## True when the image borrows another's pixels rather than owning them.
  not image.root.isNil

proc copy*(image: Image): Image {.raises: [].} =
  ## Copies the image data into a new image, in the same storage format. A
  ## view copies out, so the result always owns its pixels.
  if image.format == pfRgb565:
    return image.toRgb565Image()
  if image.format == pfGray8:
    return image.toGray8Image()
  if image.format == pfGray4:
    return image.toGray4Image()
  result = Image()
  result.width = image.width
  result.height = image.height
  result.stride = image.width
  result.origin = 0
  result.storage = newSeq[ColorRGBX](image.width * image.height)
  result.pixels = cast[ptr UncheckedArray[ColorRGBX]](result.storage[0].addr)
  for y in 0 ..< image.height:
    copyMem(
      result.pixels[result.dataIndex(0, y)].addr,
      image.pixels[image.dataIndex(0, y)].addr,
      image.width * 4
    )

proc mix*(a, b: ColorRGBX, t: float32): ColorRGBX {.inline, raises: [].} =
  ## Linearly interpolate between a and b using t.
  let x = round(t * 255).uint32
  result.r = ((a.r.uint32 * (255 - x) + b.r.uint32 * x + 127) div 255).uint8
  result.g = ((a.g.uint32 * (255 - x) + b.g.uint32 * x + 127) div 255).uint8
  result.b = ((a.b.uint32 * (255 - x) + b.b.uint32 * x + 127) div 255).uint8
  result.a = ((a.a.uint32 * (255 - x) + b.a.uint32 * x + 127) div 255).uint8

proc `*`*(color: ColorRGBX, opacity: float32): ColorRGBX {.raises: [].} =
  if opacity == 0:
    rgbx(0, 0, 0, 0)
  else:
    let
      x = round(opacity * 255).uint32
      r = ((color.r * x + 127) div 255).uint8
      g = ((color.g * x + 127) div 255).uint8
      b = ((color.b * x + 127) div 255).uint8
      a = ((color.a * x + 127) div 255).uint8
    rgbx(r, g, b, a)

proc `*`*(rgbx: ColorRGBX, opacity: uint8): ColorRGBX {.inline.} =
  if opacity == 0:
    discard
  elif opacity == 255:
    result = rgbx
  else:
    result = rgbx(
      ((rgbx.r.uint32 * opacity + 127) div 255).uint8,
      ((rgbx.g.uint32 * opacity + 127) div 255).uint8,
      ((rgbx.b.uint32 * opacity + 127) div 255).uint8,
      ((rgbx.a.uint32 * opacity + 127) div 255).uint8
    )

proc snapToPixels*(rect: Rect): Rect {.raises: [].} =
  let
    xMin = rect.x
    xMax = rect.x + rect.w
    yMin = rect.y
    yMax = rect.y + rect.h
  result.x = floor(xMin)
  result.w = ceil(xMax) - result.x
  result.y = floor(yMin)
  result.h = ceil(yMax) - result.y
