import chroma, flatty/binny, ../common, ../decodebudget, ../images, std/math,
    std/strutils, vmath, zippy/bitstreams

# See: https://www.w3.org/Graphics/GIF/spec-gif89a.txt

const gifSignatures* = @["GIF87a", "GIF89a"]

type
  Gif* = ref object
    frames*: seq[Image]
    intervals*: seq[float32] # Floating point seconds
    duration*: float32

  ControlExtension = object
    fields: uint8
    delayTime: uint16
    transparentColorIndex: uint8

template failInvalid() =
  failPixie("Invalid GIF buffer, unable to load")

when defined(release):
  {.push checks: off.}

proc decodeGif*(data: string, firstFrameOnly = false): Gif {.raises: [PixieError].} =
  ## Decodes GIF data: every frame, or with `firstFrameOnly` the first and
  ## nothing after it (a still picture of it: `decodeImage`), so that the
  ## frames nobody draws are not all held at the size of the screen.
  if data.len < 13:
    failInvalid()

  if data[0 .. 5] notin gifSignatures:
    failPixie("Invalid GIF file signature")

  result = Gif()

  let
    screenWidth = data.readInt16(6).int
    screenHeight = data.readInt16(8).int
    globalFlags = data.readUint8(10).int
    hasGlobalColorTable = (globalFlags and 0b10000000) != 0
    globalColorTableSize = 2 ^ ((globalFlags and 0b00000111) + 1)
    bgColorIndex = data.readUint8(11).int

  if hasGlobalColorTable and bgColorIndex >= globalColorTableSize:
    failInvalid()

  var pos = 13

  if hasGlobalColorTable and pos + globalColorTableSize * 3 > data.len:
    failInvalid()

  var
    globalColorTable: seq[ColorRGBX]
    bgColor: ColorRGBX
  if hasGlobalColorTable:
    globalColorTable.setLen(globalColorTableSize)
    for i in 0 ..< globalColorTable.len:
      globalColorTable[i] = rgbx(
        data.readUint8(pos + 0),
        data.readUint8(pos + 1),
        data.readUint8(pos + 2),
        255
      )
      pos += 3
    bgColor = globalColorTable[bgColorIndex]

  proc skipSubBlocks() =
    while true: # Skip data sub-blocks
      if pos + 1 > data.len:
        failInvalid()

      let subBlockSize = data.readUint8(pos).int
      inc pos

      if subBlockSize == 0:
        break

      pos += subBlockSize
      if pos > data.len:
        failInvalid()

  var controlExtension: ControlExtension
  while true:
    if firstFrameOnly and result.frames.len > 0:
      break

    if pos + 1 > data.len:
      failInvalid()

    let blockType = data.readUint8(pos)
    inc pos

    case blockType:
    of 0x2c: # Image
      if pos + 9 > data.len:
        failInvalid()

      let
        imageLeftPos = data.readUint16(pos + 0).int
        imageTopPos = data.readUint16(pos + 2).int
        imageWidth = data.readUint16(pos + 4).int
        imageHeight = data.readUint16(pos + 6).int
        imageFlags = data.readUint8(pos + 8)
        hasLocalColorTable = (imageFlags and 0b10000000) != 0
        interlaced = (imageFlags and 0b01000000) != 0
        localColorTableSize = 2 ^ ((imageFlags and 0b00000111) + 1)

      pos += 9

      if imageWidth > screenWidth or imageHeight > screenHeight:
        failPixie("Invalid GIF frame dimensions")

      block:
        # What this frame takes while it is read: its color indexes, its
        # pixels (twice over when interlaced) and the frame of the screen's
        # size it becomes, beside the frames kept so far. A file of a few
        # bytes says any size it likes, and each of its blocks is a frame.
        let
          screenBytes = screenWidth.int64 * screenHeight.int64 * 4
          planBytes =
            imageWidth.int64 * imageHeight.int64 *
              (sizeof(int) + (if interlaced: 8 else: 4)) +
            (result.frames.len + 1).int64 * screenBytes
        if overDecodeBudget(planBytes):
          failPixie("GIF decode of " & $screenWidth & "x" & $screenHeight &
            " needs " & $(planBytes div 1024) &
            "K of decode buffers, over the " &
            $(decodeBudgetBytes() div 1024) & "K memory budget")

      if hasLocalColorTable and pos + localColorTableSize * 3 > data.len:
        failInvalid()

      var localColorTable: seq[ColorRGBX]
      if hasLocalColorTable:
        localColorTable.setLen(localColorTableSize)
        for i in 0 ..< localColorTable.len:
          localColorTable[i] = rgbx(
            data.readUint8(pos + 0),
            data.readUint8(pos + 1),
            data.readUint8(pos + 2),
            255
          )
          pos += 3

      if pos + 1 > data.len:
        failInvalid()

      let minCodeSize = data.readUint8(pos).int
      inc pos

      if minCodeSize < 2 or minCodeSize > 8:
        failInvalid()

      # The image data is contained in a sequence of sub-blocks
      var lzwDataBlocks: seq[(int, int)] # (offset, len)
      while true:
        if pos + 1 > data.len:
          failInvalid()

        let subBlockSize = data.readUint8(pos).int
        inc pos

        if subBlockSize == 0:
          break

        if pos + subBlockSize > data.len:
          failInvalid()

        lzwDataBlocks.add((pos, subBlockSize))

        pos += subBlockSize

      var lzwDataLen: int
      for (_, len) in lzwDataBlocks:
        lzwDataLen += len

      var
        lzwData = newString(lzwDataLen)
        i: int
      for (offset, len) in lzwDataBlocks:
        copyMem(lzwData[i].addr, data[offset].unsafeAddr, len)
        i += len

      let
        clearCode = 1 shl minCodeSize
        endCode = clearCode + 1
        # The frame's pixels are the most its codes may say, and a code is
        # 12 bits at most, so the table never needs more than 4096 entries:
        # a stream of codes past either grew both without end (upstream
        # pixie 1c7581f).
        pixelCount = imageWidth * imageHeight

      var
        b = BitStreamReader(
          src: cast[ptr UncheckedArray[uint8]](lzwData.cstring),
          len: lzwData.len
        )
        colorIndexes: seq[int]
        codeSize = minCodeSize + 1
        table = newSeq[(int, int)](endCode + 1)
        prev: tuple[offset, len: int]

      while true:
        let code = b.readBits(codeSize).int
        if b.bitsBuffered < 0:
          failInvalid()
        if code == endCode:
          break

        if code == clearCode:
          codeSize = minCodeSize + 1
          table.setLen(endCode + 1)
          prev = (0, 0)
          continue

        # Increase the code size if needed
        if table.len == (1 shl codeSize) - 1 and codeSize < 12:
          inc codeSize

        let start = colorIndexes.len
        if code < table.len: # If we have seen the code before
          if code < clearCode:
            if colorIndexes.len >= pixelCount:
              failInvalid()
            colorIndexes.add(code)
            if prev.len > 0 and table.len < 4096:
              table.add((prev.offset, prev.len + 1))
            prev = (start, 1)
          else:
            let (offset, len) = table[code]
            if len > pixelCount - colorIndexes.len:
              failInvalid()
            for i in 0 ..< len:
              colorIndexes.add(colorIndexes[offset + i])
            if table.len < 4096:
              table.add((prev.offset, prev.len + 1))
            prev = (start, len)
        else:
          if prev[1] == 0:
            failInvalid()
          if prev.len >= pixelCount - colorIndexes.len:
            failInvalid()
          for i in 0 ..< prev[1]:
            colorIndexes.add(colorIndexes[prev[0] + i])
          colorIndexes.add(colorIndexes[prev[0]])
          if table.len < 4096:
            table.add((start, prev.len + 1))
          prev = (start, prev.len + 1)

      if colorIndexes.len != pixelCount:
        failInvalid()

      var image = newImage(imageWidth, imageHeight)

      var transparentColorIndex = -1
      if (controlExtension.fields and 1) != 0: # Transparent index flag
        transparentColorIndex = controlExtension.transparentColorIndex.int

      let disposalMethod = (controlExtension.fields and 0b00011100) shr 2
      if disposalMethod == 2:
        let frame = newImage(screenWidth, screenHeight)
        frame.fill(bgColor)
        result.frames.add(frame)
      else:
        if hasLocalColorTable:
          for i, colorIndex in colorIndexes:
            if colorIndex >= localColorTable.len:
              # failInvalid()
              continue
            if colorIndex != transparentColorIndex:
              image.data[i] = localColorTable[colorIndex]
        else:
          for i, colorIndex in colorIndexes:
            if colorIndex >= globalColorTable.len:
              # failInvalid()
              continue
            if colorIndex != transparentColorIndex:
              image.data[i] = globalColorTable[colorIndex]

        if interlaced:
          # Just copyMem the rows into the right place. I've only ever seen
          # interlaced for the first frame so this is unlikely to be a hot path.
          let deinterlaced = newImage(image.width, image.height)
          var
            y: int
            i: int
          while i < image.height:
            copyMem(
              deinterlaced.data[deinterlaced.dataIndex(0, i)].addr,
              image.data[image.dataIndex(0, y)].addr,
              image.width * 4
            )
            i += 8
            inc y
          i = 4
          while i < image.height:
            copyMem(
              deinterlaced.data[deinterlaced.dataIndex(0, i)].addr,
              image.data[image.dataIndex(0, y)].addr,
              image.width * 4
            )
            i += 8
            inc y
          i = 2
          while i < image.height:
            copyMem(
              deinterlaced.data[deinterlaced.dataIndex(0, i)].addr,
              image.data[image.dataIndex(0, y)].addr,
              image.width * 4
            )
            i += 4
            inc y
          i = 1
          while i < image.height:
            copyMem(
              deinterlaced.data[deinterlaced.dataIndex(0, i)].addr,
              image.data[image.dataIndex(0, y)].addr,
              image.width * 4
            )
            i += 2
            inc y

          # The image itself, not its pixels' address: `data` is where an
          # image's pixels are, so handing that over left `image` reading
          # the pixels of an image let go at the end of this block.
          image = deinterlaced

        if imageWidth != screenWidth or imageHeight != screenHeight or
          imageTopPos != 0 or imageLeftPos != 0:
          let frame = newImage(screenWidth, screenHeight)
          frame.draw(
            image,
            translate(vec2(imageLeftPos.float32, imageTopPos.float32))
          )
          result.frames.add(frame)
        else:
          result.frames.add(image)

      result.intervals.add(controlExtension.delayTime.float32 / 100)

      # Reset the control extension since it only applies to one image
      controlExtension = ControlExtension()

    of 0x21: # Extension
      if pos + 1 > data.len:
        failInvalid()

      let extensionType = data.readUint8(pos + 0)
      inc pos

      case extensionType:
      of 0xf9:
        # Graphic Control Extension
        if pos + 1 > data.len:
          failInvalid()

        let blockSize = data.readUint8(pos).int
        inc pos

        if blockSize != 4:
          failInvalid()

        if pos + blockSize > data.len:
          failInvalid()

        controlExtension.fields = data.readUint8(pos + 0)
        controlExtension.delayTime = data.readUint16(pos + 1)
        controlExtension.transparentColorIndex = data.readUint8(pos + 3)

        pos += blockSize
        inc pos # Block terminator

      of 0xfe:
        # Comment
        skipSubBlocks()

      # of 0x01:
      #   # Plain Text

      of 0xff:
        # Application Specific
        if pos + 1 > data.len:
          failInvalid()

        let blockSize = data.readUint8(pos).int
        inc pos

        if blockSize != 11:
          failInvalid()

        if pos + blockSize > data.len:
          failInvalid()

        pos += blockSize

        skipSubBlocks()

      else:
        failPixie("Unexpected GIF extension type " & toHex(extensionType))

    of 0x3b: # Trailer
      break

    else:
      failPixie("Unexpected GIF block type " & toHex(blockType))

  for interval in result.intervals:
    result.duration += interval

proc decodeGifDimensions*(
  data: pointer, len: int
): ImageDimensions {.raises: [PixieError].} =
  ## Decodes the GIF dimensions.
  if len < 10:
    failInvalid()

  let data = cast[ptr UncheckedArray[uint8]](data)

  let startsWithSignature =
    equalMem(data, gifSignatures[0].cstring, 6) or
    equalMem(data, gifSignatures[1].cstring, 6)

  if not startsWithSignature:
    failPixie("Invalid GIF file signature")

  result.width = data.readInt16(6).int
  result.height = data.readInt16(8).int

proc decodeGifDimensions*(
  data: string
): ImageDimensions {.raises: [PixieError].} =
  decodeGifDimensions(data.cstring, data.len)

proc newImage*(gif: Gif): Image {.raises: [PixieError].} =
  # A file may be a screen and a trailer with no image between them.
  if gif.frames.len == 0:
    failPixie("GIF has no image")
  gif.frames[0].copy()

proc decodeGifImage*(data: string): Image {.raises: [PixieError].} =
  ## The GIF as a still picture: its first frame, that frame itself (no
  ## copy), and no frame after it read.
  let gif = decodeGif(data, firstFrameOnly = true)
  if gif.frames.len == 0:
    failPixie("GIF has no image")
  gif.frames[0]

when defined(release):
  {.pop.}
