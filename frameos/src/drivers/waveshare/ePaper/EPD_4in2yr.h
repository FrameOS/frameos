/*****************************************************************************
* | File      	:   EPD_4in2yr.h
* | Function    :   4.2inch e-paper black/white/yellow/red, 400x300: the
* |                 Good Display GDEY042F51-class glass of the PicPak.
* | Info        :   UC81xx-class controller, 2 bits per pixel (00 black,
* |                 01 white, 10 yellow, 11 red), one data plane written
* |                 with command 0x10, refreshed with 0x12.
* |
* | Written for FrameOS (Claude, Anthropic). The register values are the
* | PicPak's own (its panel ID 0x060401), as documented by the open-picpak
* | project, https://github.com/gottz/open-picpak (documentation/device.md
* | and firmware/main/epd.c at commit 7b76daa, MPL-2.0). The driver structure
* | follows EPD_7in5yr.c in this directory.
*----------------
* |	This version:   V1.0
* | Date        :   2026-12-21
******************************************************************************/
#ifndef __EPD_4IN2YR_H_
#define __EPD_4IN2YR_H_

#include "DEV_Config.h"


#define EPD_4IN2YR_WIDTH       400
#define EPD_4IN2YR_HEIGHT      300


#define  EPD_4IN2YR_BLACK   0x0
#define  EPD_4IN2YR_WHITE   0x1
#define  EPD_4IN2YR_YELLOW  0x2
#define  EPD_4IN2YR_RED     0x3

void EPD_4IN2YR_Init(void);
void EPD_4IN2YR_Clear(UBYTE color);
void EPD_4IN2YR_Display(UBYTE *Image);
void EPD_4IN2YR_Sleep(void);

#endif
