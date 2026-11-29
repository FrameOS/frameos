## The screen lock's look (screen_lock.nim): docs/buttons.md "The screen lock".

import std/[json, strutils, unittest]
import pixie
import pixie/fileformats/svg
import frameos/types
import frameos/screen_lock

const StickyKeys = """[[0.26, 0], [0.38, 0]]"""

proc stickyConfig(rotate = 270): FrameConfig =
  FrameConfig(width: 800, height: 480, rotate: rotate, flip: "")

proc attr(node: SvgNode, name: string): string =
  for (k, v) in node.attrs:
    if k == name: return v

proc tabAt(svg: SvgNode, i: int): (string, string) =
  (svg.children[i].attr("x"), svg.children[i].attr("y"))

suite "screen lock":
  test "the Sticky held upright: its keys' tabs on the right edge, UP above DOWN":
    # On the panel unrotated the keys are along its top edge; turned 270
    # degrees that is the right edge of the 480x800 picture, the panel's x
    # going down it.
    let svg = screenLockSvg(480, 800, 800, 480, 270, "", parseJson(StickyKeys))
    let t = 480 div 20
    check svg.children.len == 3
    check svg.children[0].attr("fill") == "rgba(0,0,0,0.5)"
    check svg.tabAt(1) == ($(480 - t), $(int(0.26 * 799) - t * 3 div 2))
    check svg.tabAt(2) == ($(480 - t), $(int(0.38 * 799) - t * 3 div 2))

  test "the tabs turn with the frame":
    # Unrotated the top edge is the top edge.
    let svg = screenLockSvg(800, 480, 800, 480, 0, "", parseJson(StickyKeys))
    let t = 480 div 20
    check svg.tabAt(1) == ($(int(0.26 * 799) - t * 3 div 2), "0")
    # Upside down, the bottom edge.
    let turned = screenLockSvg(800, 480, 800, 480, 180, "", parseJson(StickyKeys))
    check turned.tabAt(1)[1] == $(480 - t)

  test "no keys: the grey alone":
    check screenLockSvg(100, 50, 100, 50, 0, "", nil).children.len == 1
    check screenLockSvg(100, 50, 100, 50, 0, "", parseJson("""[1, [0.5]]""")).children.len == 1

  test "drawn over a picture: grey by half, the tabs white":
    let image = newImage(480, 800)
    image.fill(rgba(255, 255, 255, 255))
    drawScreenLock(image, stickyConfig(), parseJson(StickyKeys))
    let grey = image[240, 400]
    check grey.r in 120'u8 .. 135'u8
    check grey.g == grey.r and grey.b == grey.r
    # Inside UP's tab.
    let tab = image[480 - 480 div 40, int(0.26 * 799)]
    check tab.r == 255
