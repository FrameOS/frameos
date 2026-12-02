## The memory thumbnail cache (admin_api_assets_routes.nim): one 320px PNG a
## scene snapshot a frame keeps in RAM, and no more than its cap however many
## scenes the frame has browsed.
import std/unittest
import pixie

import ../routes/admin_api_assets_routes as assets

suite "the memory thumbnail cache":
  test "holds its cap, and the newest is still served":
    let png = newImage(8, 8).encodeImage(PngFormat)
    let last = "/scenes/scene-" & $(assets.MaxMemoryThumbs + 7) & ".png"
    for i in 0 ..< assets.MaxMemoryThumbs + 8:
      discard assets.memoryThumbPngForTest("/scenes/scene-" & $i & ".png", "gen", png)
    check assets.memoryThumbsHeldForTest() == assets.MaxMemoryThumbs
    # The oldest went, the last one is a cache hit (a miss would decode this
    # and raise: it is not a picture).
    check assets.memoryThumbPngForTest(last, "gen", "not a png").len > 0

echo "memory thumbnails: ok"
