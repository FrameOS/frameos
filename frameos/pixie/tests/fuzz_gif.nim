import pixie/common, pixie/fileformats/gif, random, strformat

randomize()

let plain = readFile("tests/fileformats/gif/sunflower.gif")

proc interlaced(gif: string): string =
  ## The same file saying its rows are interlaced: the rows land elsewhere,
  ## and the decoder's reordering of them runs (it once left the image
  ## reading pixels that had been let go, in every such file).
  result = gif
  var pos = 13
  if (result[10].uint8 and 0x80) != 0:
    pos += 3 * (1 shl ((result[10].int and 7) + 1))
  while pos < result.len and result[pos] == '\x21':
    pos += 2
    while result[pos] != '\0':
      pos += result[pos].int + 1
    inc pos
  doAssert result[pos] == '\x2c'
  result[pos + 9] = char(result[pos + 9].uint8 or 0x40)

let woven = plain.interlaced()
block:
  let img = newImage(decodeGif(woven))
  doAssert img.height > 0 and img.width > 0

for i in 0 ..< 10_000:
  let original = if i mod 2 == 0: plain else: woven
  var data = original
  let
    pos = rand(data.len - 1)
    value = rand(255).char
    # pos = 27355
    # value = '&'
  data[pos] = value
  echo &"{i} {pos} {value}"
  try:
    let img = newImage(decodeGif(data))
    doAssert img.height > 0 and img.width > 0
  except PixieError:
    discard

  data = data[0 ..< pos]
  try:
    let img = newImage(decodeGif(data))
    doAssert img.height > 0 and img.width > 0
  except PixieError:
    discard
