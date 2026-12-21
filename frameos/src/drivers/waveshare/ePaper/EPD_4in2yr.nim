{.compile: "EPD_4in2yr.c".}
## ***************************************************************************
##  | File      	:   EPD_4in2yr.nim
##  | Function    :   4.2inch e-paper black/white/yellow/red, 400x300: the
##  |                 Good Display GDEY042F51-class glass of the PicPak.
##  | Info        :   UC81xx-class controller, 2 bits per pixel.
##  |
##  | Written for FrameOS (Claude, Anthropic). The register values are the
##  | PicPak's own, as documented by the open-picpak project,
##  | https://github.com/gottz/open-picpak (commit 7b76daa, MPL-2.0). The
##  | wrapper follows EPD_7in5yr.nim in this directory.
## ----------------
##  |	This version:   V1.0
##  | Date        :   2026-12-21
## ****************************************************************************

import
  DEV_Config

const
  EPD_4IN2YR_WIDTH* = 400
  EPD_4IN2YR_HEIGHT* = 300
  EPD_4IN2YR_BLACK* = 0x0
  EPD_4IN2YR_WHITE* = 0x1
  EPD_4IN2YR_YELLOW* = 0x2
  EPD_4IN2YR_RED* = 0x3

proc EPD_4IN2YR_Init*() {.importc: "EPD_4IN2YR_Init".}
proc EPD_4IN2YR_Clear*(color: UBYTE) {.importc: "EPD_4IN2YR_Clear".}
proc EPD_4IN2YR_Display*(Image: ptr UBYTE) {.importc: "EPD_4IN2YR_Display".}
proc EPD_4IN2YR_Sleep*() {.importc: "EPD_4IN2YR_Sleep".}
