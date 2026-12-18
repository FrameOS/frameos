## The firmware's pixel loops: a proc marked `{.hotLoop.}` (the packers in
## embedded_main.nim and utils/palette_pack.nim, the colour fit in
## utils/asset_colors.nim, utils/panel_damage.nim) is compiled at -O2 in an
## image built for size, by GCC's per-function optimize attribute.
##
## The modules these procs stand in are compiled without five of -Os's passes
## (FOS_COLD_OPTIONS, embedded/esp32/CMakeLists.txt), and an explicit `-fno-`
## on the command line holds inside an `optimize("O2")` function too: a loop
## marked hot lost its loop-invariant motion and the dominator optimizations
## with #1398 (the colour fit of an E1002's picture 75 -> 82 ms). So the
## attribute names the five again. test_esp32_hot_loops.py holds the two lists
## together.

const hotLoopDecl* =
  "__attribute__((optimize(\"O2\", \"forward-propagate\", \"tree-tail-merge\", " &
  "\"move-loop-invariants\", \"caller-saves\", \"tree-dominator-opts\"))) $# $#$#"
