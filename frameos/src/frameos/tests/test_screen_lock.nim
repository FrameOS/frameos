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
  test "the Sticky held upright: its keys' tabs on the right edge, UP above DOWN, the padlock beside them":
    # On the panel unrotated the keys are along its top edge; turned 270
    # degrees that is the right edge of the 480x800 picture, the panel's x
    # going down it.
    let svg = screenLockSvg(480, 800, 800, 480, 270, "", parseJson(StickyKeys))
    let t = 480 div 20
    check svg.children.len == 4
    check svg.children[0].attr("fill") == "rgba(255,255,255,0.5)"
    check svg.children[1].attr("fill") == "#000"
    check svg.tabAt(1) == ($(480 - t), $(int(0.26 * 799) - t * 3 div 2))
    check svg.tabAt(2) == ($(480 - t), $(int(0.38 * 799) - t * 3 div 2))
    # Left of the tabs, level with the keys' middle: 48 px, twice its box.
    let middle = (int(0.26 * 799) + int(0.38 * 799)) div 2
    check svg.children[3].attr("transform") ==
      "translate(" & $(480 - (t + t div 2) - 48) & " " & $(middle - 24) & ") scale(2)"

  test "the tabs and the padlock turn with the frame":
    # Unrotated the top edge is the top edge: the padlock under the tabs.
    let svg = screenLockSvg(800, 480, 800, 480, 0, "", parseJson(StickyKeys))
    let t = 480 div 20
    check svg.tabAt(1) == ($(int(0.26 * 799) - t * 3 div 2), "0")
    check svg.children[3].attr("transform").endsWith(" " & $(t + t div 2) & ") scale(2)")
    # Upside down, the bottom edge.
    let turned = screenLockSvg(800, 480, 800, 480, 180, "", parseJson(StickyKeys))
    check turned.tabAt(1)[1] == $(480 - t)

  test "no keys: the fade alone":
    check screenLockSvg(100, 50, 100, 50, 0, "", nil).children.len == 1
    check screenLockSvg(100, 50, 100, 50, 0, "", parseJson("""[1, [0.5]]""")).children.len == 1

  test "drawn over a picture: faded half way to white, the tabs and the padlock black":
    let image = newImage(480, 800)
    image.fill(rgba(0, 0, 0, 255))
    drawScreenLock(image, stickyConfig(), parseJson(StickyKeys))
    let faded = image[100, 700]
    check faded.r in 120'u8 .. 135'u8
    check faded.g == faded.r and faded.b == faded.r
    # Inside UP's tab.
    check image[480 - 480 div 40, int(0.26 * 799)].r == 0
    # The padlock's body: black where the fade is grey.
    let middle = (int(0.26 * 799) + int(0.38 * 799)) div 2
    check image[480 - 36 - 24, middle + 12].r == 0
