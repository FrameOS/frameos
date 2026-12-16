## The photos of a scene of nodes on the frame's SD card
## (docs/graph-interpreter.md "On a board with no room for a second picture").
##
## A node's cache keeps its photo in memory where there is room. On a
## reTerminal E1004 there never is for one that fills the panel, and every
## render the cache held decoded it again: half a minute for a 12-megapixel
## JPEG, and another photo from an address that answers with one at random.
## Here the pixels the decode wrote are kept as a file, and the next render
## reads them into the same room.

import std/os
import pixie
from pixie/fileformats/jpeg import decodedJpeg
import frameos/spool
import frameos/utils/image
import frameos/utils/memory

type
  CardPhoto {.acyclic.} = ref object
    node, width, height: int ## whose photo, and the size of the room it was made for
    fit: string
    format: PixelFormat
    at: tuple[x, y, width, height: int] ## what of the room it covers
    file: Spool ## gone with it
    next: CardPhoto

  PhotoCards* = ref object
    ## A scene's, by node and by room: one photo may be shown in two.
    first: CardPhoto

var
  photoCards*: PhotoCards
    ## Where the fetch at hand finds its photo and leaves it, for
    ## `photoCardNode`; nil for every other. Set around one fetch
    ## (app_runtime.nim fetchImageJson).
  photoCardNode*: int
  photosWritten: int

const BlockBytes = 16 * 1024
  ## The file's buffer. An ESP32 writes and reads the card in such pieces from
  ## its internal memory, where malloc has blocks up to this size; out of
  ## PSRAM it goes a sector at a time.

when defined(frameosEmbedded):
  proc fos_nim_http_card_dir(): cstring {.importc, cdecl.}
  template photoCardDir(): string = $fos_nim_http_card_dir()
else:
  var photoCardDir* = ""
    ## The folder on the card; "" without one. No host has a use for it: a Pi
    ## keeps its photos in memory. (The tests' is set.)

proc setvbuf(file: File, buffer: pointer, mode: cint, size: csize_t): cint {.importc, header: "<stdio.h>".}
var IOFBF {.importc: "_IOFBF", header: "<stdio.h>".}: cint

proc openBuffered(file: var File, path: string, mode: FileMode): bool =
  result = file.open(path, mode)
  if result: discard setvbuf(file, nil, IOFBF, BlockBytes)

proc forgetCardPhotos*(cards: PhotoCards, node: int) =
  ## Its cache has run out: the next photo is another one.
  var kept: CardPhoto
  var at = cards.first
  while not at.isNil:
    let next = at.next
    if at.node != node:
      at.next = kept
      kept = at
    at = next
  cards.first = kept

proc rows(file: File, room: Image, at: tuple[x, y, width, height: int], write: bool): bool {.noinline.} =
  ## The rows of `at`, to the file or from it. Not in a sixteen-grey picture
  ## where one starts or ends within a byte (two pixels).
  let
    bits = room.bitsPerPixel
    first = (room.dataIndex(at.x, at.y)) * bits
    bytes = at.width * bits
  if ((first or bytes) and 7) != 0: return false
  var row = cast[uint](room.bufferPointer) + uint(first div 8)
  for y in 0 ..< at.height:
    let data = cast[pointer](row)
    if (if write: file.writeBuffer(data, bytes div 8) else: file.readBuffer(data, bytes div 8)) != bytes div 8:
      return false
    row += uint(room.stride * bits div 8)
  true

proc find(width, height: int, fit: string, format: PixelFormat): CardPhoto =
  if photoCards.isNil: return nil
  result = photoCards.first
  while not result.isNil and not (result.node == photoCardNode and result.width == width and
      result.height == height and result.format == format and result.fit == fit):
    result = result.next

proc shown(photo: CardPhoto, room: Image): bool =
  ## The photo read back into `room`.
  var file: File
  if file.openBuffered(photo.file.path, fmRead):
    result = file.rows(room, photo.at, write = false)
    file.close()
  if not result: photoCards.forgetCardPhotos(photoCardNode) # the card is gone

proc keep(room: Image, at: tuple[x, y, width, height: int], width, height: int, fit: string) =
  let dir = photoCardDir
  if dir.len == 0 or at.width * at.height == 0: return
  inc photosWritten
  # (A name the boot's sweep knows, main.c.)
  let path = dir / ("http-spill-photo" & $photosWritten & ".tmp")
  var file: File
  if not file.openBuffered(path, fmWrite): return
  let kept = newFileSpool(path, 0) # (gone with this proc when it was not all written: the card is full)
  let whole = file.rows(room, at, write = true)
  file.close()
  if whole:
    photoCards.first = CardPhoto(node: photoCardNode, width: width, height: height, fit: fit,
      format: room.format, at: at, file: kept, next: photoCards.first)

proc cardPhoto*(room: Image, fit: string): bool =
  ## The photo this node had in a room like this one, put back.
  if room.isNil: return false
  let photo = find(room.width, room.height, fit, room.format)
  not photo.isNil and photo.shown(room)

proc keepCardPhoto*(room: Image, fit: string) =
  ## The photo the download just decoded into `room`, for the next render.
  ## Only a JPEG, whose size says what of the room it covers, and which covers
  ## it: through the clear parts of another one sees what was there before.
  if photoCards.isNil or decodedJpeg.width == 0: return
  keep(room, drawnImageRect(room.width, room.height, decodedJpeg.width, decodedJpeg.height, fit),
    room.width, room.height, fit)

proc cardPicture*(width, height: int): Image =
  ## The photo this node had of its own, asked for at this size; nil for none.
  let photo = find(width, height, "", pfRgbx)
  if photo.isNil or not roomForImage(photo.at.width * photo.at.height * 4): return nil
  result = newImage(photo.at.width, photo.at.height)
  if not photo.shown(result): result = nil

proc keepCardPicture*(image: Image, width, height: int) =
  if photoCards.isNil or image.isNil: return
  keep(image, (0, 0, image.width, image.height), width, height, "")
