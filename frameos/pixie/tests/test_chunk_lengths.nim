## A chunk's length in an image file is an unsigned 32-bit number, and an int
## is 32 bits on a board, in wasm and on a 32-bit Pi: past 2 GB it is negative
## there, which "is it past the end of the file" let through. A PNG of 90 bytes
## crashed such a build (a palette of -3 bytes was a copy of 4 GB: 2026-12-28).
## These files are refused in every entry point; on a 64-bit host
## they always were, so the ones to run this on are the 32-bit ones.

import pixie, pixie/fileformats/png, std/strutils

proc bigEndian(v: uint32): string =
  for shift in [24, 16, 8, 0]:
    result.add char((v shr shift) and 0xff)

proc refused(body: proc () {.raises: [PixieError].}): bool =
  try:
    body()
  except PixieError:
    result = true

proc pull(data: string): ImageSourceProc =
  var pos = 0
  result = proc (dst: pointer, maxBytes: int): int {.gcsafe, raises: [].} =
    doAssert maxBytes >= 0
    let n = min(maxBytes, data.len - pos)
    if n > 0:
      copyMem(dst, data[pos].unsafeAddr, n)
      pos += n
    n

let whole = readFile("tests/fileformats/png/pngsuite/basn3p08.png")

for kind in ["PLTE", "IDAT"]:
  let at = whole.find(kind) - 4
  doAssert at > 0
  for length in [0x40000001'u32, 0x7FFFFFFE'u32, 0x80000000'u32, 0xFFFFFFF0'u32, 0xFFFFFFFD'u32]:
    let data = whole[0 ..< at] & bigEndian(length) & whole[at + 4 .. ^1]
    let what = kind & " of " & $length
    doAssert refused(proc () = discard decodeImage(data)), what
    doAssert refused(proc () = decodePngScaledInto(data, newImage(8, 8), fitStretch)), what
    doAssert refused(proc () =
      decodePngStreamScaledInto(pull(data), data.len, newImage(8, 8), fitStretch)), what

echo "chunk lengths past 2 GB: refused"
