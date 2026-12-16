## The photos a scene of nodes keeps on the SD card (utils/photo_card.nim):
## the rows of a room written and read back, in every format a canvas has.
## What asks for them is in tests/test_graph_interpreter.nim.
import std/[os, sequtils, unittest]
import pixie
from pixie/fileformats/jpeg import decodedJpeg
import ../image
import ../photo_card

proc canvas(format: PixelFormat, width = 40, height = 30): Image =
  case format
  of pfRgbx: newImage(width, height)
  of pfRgb565: newImage565(width, height)
  of pfGray8: newImageGray8(width, height)
  of pfGray4: newImageGray4(width, height)

proc paint(image: Image, seed: int) =
  ## Each pixel its own, in steps a format of sixteen greys keeps apart.
  for y in 0 ..< image.height:
    for x in 0 ..< image.width:
      let v = uint8(((x * 7 + y * 3 + seed) mod 16) * 17)
      image[x, y] = rgba(v, v, v, 255)

proc same(a, b: Image): bool =
  for y in 0 ..< a.height:
    for x in 0 ..< a.width:
      if a[x, y] != b[x, y]: return false
  true

suite "photos on the SD card":
  setup:
    photoCardDir = getTempDir() / ("frameos-test-photo-card-" & $getCurrentProcessId())
    createDir(photoCardDir)
    photoCards = PhotoCards()
    photoCardNode = 7
  teardown:
    photoCards = nil
    decodedJpeg = (0, 0)
    removeDir(photoCardDir)

  proc files(): int = toSeq(walkDir(photoCardDir)).len

  test "a photo is put back in its room, and nothing around it is touched":
    for format in PixelFormat:
      checkpoint $format
      let canvas = canvas(format)
      let room = canvas.view(4, 6, 20, 16)
      decodedJpeg = (200, 100) # contained in 20x16: the rows 3 to 12
      canvas.paint(0)
      keepCardPhoto(room, "contain")
      let kept = canvas.copy()
      canvas.paint(5)
      let after = canvas.copy()
      check cardPhoto(room, "contain")
      let at = drawnImageRect(20, 16, 200, 100, "contain")
      check at.y > 0 and at.height < 16
      for y in 0 ..< canvas.height:
        for x in 0 ..< canvas.width:
          let inside = x in 4 + at.x ..< 4 + at.x + at.width and y in 6 + at.y ..< 6 + at.y + at.height
          check canvas[x, y] == (if inside: kept[x, y] else: after[x, y])
      photoCards.forgetCardPhotos(7)
      check files() == 0

  test "sixteen greys that start within a byte are not kept":
    let room = canvas(pfGray4).view(3, 0, 20, 16)
    decodedJpeg = (20, 16)
    keepCardPhoto(room, "cover")
    check not cardPhoto(room, "cover")
    check files() == 0

  test "another node, room, placement or format has none":
    let room = canvas(pfRgb565)
    decodedJpeg = (400, 300)
    keepCardPhoto(room, "cover")
    check cardPhoto(room, "cover")
    check not cardPhoto(room, "contain")
    check not cardPhoto(canvas(pfRgb565, 40, 28), "cover")
    check not cardPhoto(canvas(pfRgbx), "cover")
    photoCardNode = 8
    check not cardPhoto(room, "cover")
    # A photo's rooms are its node's: they go together, and no other's do.
    keepCardPhoto(room, "cover")
    photoCards.forgetCardPhotos(7)
    check files() == 1
    check cardPhoto(room, "cover")

  test "what may be clear is not kept, and nothing is without a card":
    let room = canvas(pfRgbx)
    keepCardPhoto(room, "cover") # (no JPEG's size)
    check files() == 0
    decodedJpeg = (40, 30)
    photoCardDir = getTempDir() / "no-such-card"
    keepCardPhoto(room, "cover")
    check not cardPhoto(room, "cover")

  test "a file that is gone or cut short is no photo":
    let room = canvas(pfRgbx)
    decodedJpeg = (40, 30)
    for spoil in 0 .. 1:
      keepCardPhoto(room, "cover")
      for (_, path) in toSeq(walkDir(photoCardDir)):
        if spoil == 0: removeFile(path) else: writeFile(path, "short")
      check not cardPhoto(room, "cover")
      check files() == 0

  test "a picture of its own comes back at the size it was decoded to":
    let picture = canvas(pfRgbx, 30, 20)
    picture.paint(3)
    picture[1, 1] = rgba(0, 0, 0, 0)
    keepCardPicture(picture, 60, 60)
    let back = cardPicture(60, 60)
    check not back.isNil and back.width == 30 and back.height == 20 and same(back, picture)
    check cardPicture(30, 20).isNil
