## A short seeded run of the damage repaint's property (damage_fuzz.nim): the
## canvas a frame leaves is the canvas a whole render of its list gives.
## `FRAMEOS_DAMAGE_SEED` and `FRAMEOS_DAMAGE_SEQUENCES` run another part of
## it, `FRAMEOS_DAMAGE_MASKS=0` without pixie's coverage cache
## (tools/damage_fuzz.sh runs it for long).

import std/[os, strutils, strformat, times]
import ./damage_fuzz

const Found = [
  # Sequences that found a stale pixel on main (2026-12-30), one for each
  # thing that was wrong. A sequence is what its seed makes, so a change to
  # the generator (damage_fuzz.nim) makes other sequences of these: then the
  # long run is what holds the fixes.
  (seed: 182'i64, what: "a turned box's sliver, begun left of a view, painted the view's first column"),
  (1323'i64, "opaque boxes joined on half a row hid the row they share"),
  (1080'i64, "text an eighth of a pixel off a quarter, in a view at a negative place, a quarter pixel off"),
  (2746'i64, "a stretched picture lost the column its edge ends in, in a repaint's box"),
  (1793'i64, "the frame before a box moved: what lies over it not repainted where its pixels went"),
  (2687'i64, "a box that moved had held an item, gone since, that lay outside it"),
  (2449'i64, "a box moved across the canvas's edge: its text a pixel from where a new layout puts it"),
  (1366'i64, "a row kept its layout though a child's narrowest width changed"),
  (1239'i64, "a box that scrolls under a turned box, drawn as a layer where it was laid out"),
  (5273'i64, "a text that changed before a row that does not move exactly, left where a scroll moved it"),
  (10017'i64, "a layer whose box grew at the same scroll showed its backdrop in the new rows"),
  (181088'i64, "a box that moved under a clip: its text, hanging out of it, cut away where it is now"),
  (182605'i64, "a clip under a scaled box, on half a pixel: a repaint's box cut it a row from the whole render"),
  (184227'i64, "a text's narrowest width read off lines set narrower than its longest word"),
  (152684'i64, "a kept layout took answers its last pass had only kept, their children's never asked"),
  (433730'i64, "a text brought in front of another it lies over: the glyphs it had, so no damage"),
  (7448'i64, "boxes that overlap added up to the frame: a canvas drawn into outside them kept its pixels"),
  (516306'i64, "a box moved under a clip on half a pixel: its last row neither moved nor drawn"),
  (785966'i64, "a layer's box grew while its scroll went back: the row that came into sight above it never drawn"),
  (1004538'i64, "and grew by more than its scroll went back: the rows that came into sight below it never drawn"),
  (752404'i64, "a canvas shown at four times its size, drawn into: the damage two pixels short of what it blends into"),
]

const Since = [
  # Found on the fixes, not on main: what one of them had left half done.
  # (Main rounds an eighth away from zero, so there the same coin is tossed
  # right of zero and this sequence passes.)
  (seed: 885833'i64, what: "a glyph an eighth of a pixel off a quarter but for the last bit of a float: " &
    "on either quarter, by the view it is drawn into"),
]

const BothWays = 853309'i64
  ## Not a stale pixel: a cross's bar, 2.4 px thick, with both edges on a line
  ## its rows are sampled at to the last bit of a float. Filled (its first
  ## sight) it covers thirteen of those lines, blended from its mask twelve,
  ## and no frame of the sequence is the whole render as pixie draws it now.
  ## Each is the nearer of that and the render with no mask kept.

let
  seed = parseBiggestInt(getEnv("FRAMEOS_DAMAGE_SEED", "1"))
  sequences = parseInt(getEnv("FRAMEOS_DAMAGE_SEQUENCES", "40"))
  masks = getEnv("FRAMEOS_DAMAGE_MASKS") != "0"
  began = epochTime()
shotsDir = getEnv("FRAMEOS_DAMAGE_SHOTS")
itemsToo = getEnv("FRAMEOS_DAMAGE_ITEMS").len > 0
var failed = run(seed, sequences, masks = masks)
if not existsEnv("FRAMEOS_DAMAGE_SEED"):
  for found in Found:
    if run(found.seed, 1) > 0:
      echo "  seed ", found.seed, " found on main: ", found.what
      inc failed
  for found in Since:
    if run(found.seed, 1) > 0:
      echo "  seed ", found.seed, " found on the fixes: ", found.what
      inc failed
  if run(BothWays, 1) > 0:
    echo "  seed ", BothWays, ": a shape's first fill and its mask, a sample line apart"
    inc failed
echo &"damage repaint: {sequences} sequences from seed {seed}, {stats.frames} frames in " &
  &"{epochTime() - began:.1f} s: {stats.whole} drawn whole, {stats.moved} with pixels moved, " &
  &"{stats.layered} layers drawn, {stats.dropped} given up, {stats.turned} sequence(s) left at a path turned moving, " &
  &"{stats.eitherWay} frame(s) held to the render without masks too"
if getEnv("FRAMEOS_DAMAGE_VERBOSE").len > 0:
  for format, counts in stats.off:
    echo "  ", format, ", frames by the most a pixel was off: ", counts
doAssert failed == 0, $failed & " sequence(s) left a frame that is not its whole render"
