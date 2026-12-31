import json
import math
import strutils

## EXIF from JPEG bytes: the common photographer fields as JSON, and a
## one-line summary of them.
##
## **The reading is C** (fos_exif.c, one file every host compiles): the APP1
## segment found, the TIFF directories walked, every read of an offset
## checked against the block it is in, so malformed input never raises:
## reading stops and what was read so far stays. It hands back which fields
## it found, in the order they were first found, a text where it lies in
## `data`. This module makes the JSON of them.

const utilsDir = currentSourcePath().rsplit({'/', '\\'}, 1)[0]
{.passC: "-I" & utilsDir.}
{.compile: "fos_exif.c".} # the firmware's CMake has it of its own (components/frameos_nim)

const
  ExifScanBytes* = 256 * 1024 ## fos_exif.c reads no further: `readExifHead` reads no more
  ExifKeys = ["make", "model", "artist", "copyright", "dateTimeOriginal", "lensModel", # texts
    "orientation", "iso", # whole numbers
    "exposureTime", # a fraction of a second, or seconds
    "fNumber", "focalLength", "gpsLatitude", "gpsLongitude"] # numbers
  LastText = 5
  LastWhole = 7
  Exposure = 8

# The fields are the header's, in its order.
{.emit: ["/*INCLUDESECTION*/\n#include \"fos_exif.h\"\n",
  "_Static_assert(FOS_EXIF_KEYS == 13 && FOS_EXIF_LENS == 5 && FOS_EXIF_ISO == 7 && FOS_EXIF_EXPOSURE == 8 && ",
  "FOS_EXIF_MAKE == 0 && FOS_EXIF_MODEL == 1 && FOS_EXIF_ARTIST == 2 && FOS_EXIF_COPYRIGHT == 3 && FOS_EXIF_DATE == 4 && ",
  "FOS_EXIF_ORIENTATION == 6 && FOS_EXIF_FNUMBER == 9 && FOS_EXIF_FOCAL == 10 && FOS_EXIF_LATITUDE == 11 && ",
  "FOS_EXIF_LONGITUDE == 12, \"utils/exif.nim and utils/fos_exif.h say different things\");\n"].}

type
  ExifValue {.importc: "fos_exif_value_t", header: "fos_exif.h", bycopy.} = object
    text: cstring
    a, b: uint32
    number: cdouble
  ExifFound {.importc: "fos_exif_t", header: "fos_exif.h", bycopy.} = object
    count: uint8
    order: array[ExifKeys.len, uint8]
    value: array[ExifKeys.len, ExifValue]

proc fos_exif_read(data: pointer, len: csize_t, found: ptr ExifFound) {.
  importc, header: "fos_exif.h", cdecl, gcsafe, raises: [].}

proc formatNumber(value: float): string =
  let rounded = round(value * 10.0) / 10.0
  if rounded == round(rounded):
    $rounded.int64
  else:
    formatFloat(rounded, ffDecimal, 1)

proc formatExposureTime(num, den: int64): string =
  if num <= 0 or den <= 0:
    return ""
  if num >= den:
    return formatNumber(num.float / den.float)
  "1/" & $round(den.float / num.float).int64

proc parseExif*(data: string): JsonNode =
  ## Extract EXIF metadata from JPEG bytes. Only the first 256KB is
  ## scanned: EXIF lives in the APP1 segment at the start of the file.
  ## Returns an empty object when there is no (valid) EXIF data.
  result = newJObject()
  var found {.noinit.}: ExifFound
  fos_exif_read(data.cstring, data.len.csize_t, addr found)
  for i in 0 ..< found.count.int:
    let key = found.order[i].int
    let value = addr found.value[key]
    var node: JsonNode
    if key <= LastText:
      var text = newString(value.a.int)
      copyMem(addr text[0], value.text, text.len)
      node = %text
    elif key <= LastWhole:
      node = %value.a.int64
    elif key == Exposure:
      node = %formatExposureTime(value.a.int64, value.b.int64)
    else:
      node = %value.number.float
    result[ExifKeys[key]] = node

proc exifSummary*(exif: JsonNode): string =
  ## Human-readable one-liner from parseExif output, e.g.
  ## "Canon EOS R5 · RF35mm F1.8 · 35mm f/1.8 1/250s ISO 400".
  if exif.isNil or exif.kind != JObject:
    return ""
  var parts: seq[string]
  let make = exif{"make"}.getStr("").strip()
  let model = exif{"model"}.getStr("").strip()
  var camera = model
  if make != "" and (model == "" or not model.toLowerAscii().startsWith(make.toLowerAscii())):
    camera = (make & " " & model).strip()
  if camera != "":
    parts.add(camera)
  let lens = exif{"lensModel"}.getStr("").strip()
  if lens != "":
    parts.add(lens)
  var shot: seq[string]
  if exif.hasKey("focalLength"):
    shot.add(formatNumber(exif["focalLength"].getFloat()) & "mm")
  if exif.hasKey("fNumber"):
    shot.add("f/" & formatNumber(exif["fNumber"].getFloat()))
  if exif.hasKey("exposureTime"):
    shot.add(exif["exposureTime"].getStr() & "s")
  if exif.hasKey("iso"):
    shot.add("ISO " & $exif["iso"].getBiggestInt())
  if shot.len > 0:
    parts.add(shot.join(" "))
  parts.join(" · ")

proc readExifHead*(path: string): string =
  ## First 256KB of a JPEG file: enough for the EXIF segment without
  ## re-reading whole multi-megabyte files.
  let lowerPath = path.toLowerAscii()
  if not (lowerPath.endsWith(".jpg") or lowerPath.endsWith(".jpeg")):
    return ""
  var file: File
  if not open(file, path):
    return ""
  defer: file.close()
  try:
    result = newString(ExifScanBytes)
    let bytesRead = file.readBuffer(addr result[0], result.len)
    result.setLen(max(bytesRead, 0))
  except CatchableError:
    result = ""

proc mergeParsedExif*(metadata: JsonNode, data: string) =
  ## Merge parseExif fields and a summary into an app metadata object.
  ## Keys already present under metadata["exif"] (e.g. from exiftool) win.
  if metadata.isNil or metadata.kind != JObject:
    return
  let exif = parseExif(data)
  if exif.len == 0:
    return
  if not metadata.hasKey("exif") or metadata["exif"].kind != JObject:
    metadata["exif"] = newJObject()
  for key, value in exif.pairs:
    if not metadata["exif"].hasKey(key):
      metadata["exif"][key] = value
  let summary = exifSummary(exif)
  if summary != "":
    metadata["exifSummary"] = %summary
