// SPDX-License-Identifier: GPL-3.0-or-later
/*****************************************************************************
* | File      	:   EPD_3in97.c
* | Function    :   3.97inch e-paper — the Good Display GDEM0397T81P panel
* |                 used by the Seeed reTerminal Sticky.
* | Info        :   SSD16xx-class controller (SSD1677 family), 800x480 mono,
* |                 1 bit per pixel (0 black, 1 white). Same command set as
* |                 the Waveshare 4.26" (EPD_4in26).
* |
* | This driver was AI-generated (Claude, Anthropic) for FrameOS. The panel
* | register init sequence is derived from the EP397_800x480 support in the
* | bb_epaper library, https://github.com/bitbank2/bb_epaper,
* | SPDX-FileCopyrightText: 2024 BitBank Software, Inc. / Larry Bank,
* | licensed GPL-3.0-or-later. The driver structure follows the Waveshare
* | reference drivers in this directory (EPD_4in26.c).
*----------------
* |	This version:   V1.0
* | Date        :   2026-08-06
******************************************************************************/
#include "EPD_3in97.h"
#include "Debug.h"
#include "EPD_Waveform.h"

#include <stdlib.h>
#include <string.h>

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_3in97_Reset(void)
{
    // The controller wants RST low for tens of microseconds and is ready
    // when BUSY falls, which every caller waits for next. The reference
    // driver's 100 ms on each side were 200 ms of every wake from a park and
    // of every full refresh (the reTerminal Sticky, 2026-11-21).
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(10);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(2);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(10);
}

/******************************************************************************
function :	send command
parameter:
     Reg : Command register
******************************************************************************/
static void EPD_3in97_SendCommand(UBYTE Reg)
{
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Reg);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function :	send data
parameter:
    Data : Write data
******************************************************************************/
static void EPD_3in97_SendData(UBYTE Data)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Data);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void EPD_3in97_SendData2(UBYTE *pData, UDOUBLE len)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_Write_nByte(pData, len);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function :	Wait until the busy_pin goes LOW (HIGH: busy, LOW: idle)
parameter:
******************************************************************************/
static void EPD_3in97_ReadBusy(void)
{
    Debug("e-Paper busy\r\n");
    // Polled at the finest the delay gives (a tick on an ESP32, a
    // millisecond on a Pi), and nothing after: BUSY low is the controller
    // ready. 20 ms steps and 20 ms more after were up to 40 ms of every tap's
    // update and of each wait in an init.
    UDOUBLE start = DEV_Millis();
    while(1)
    {
        if(DEV_Digital_Read(EPD_BUSY_PIN)==0)
            break;
        if (DEV_Millis() - start >= EPD_BUSY_TIMEOUT_MS) {
            Debug("e-Paper busy timeout\r\n");
            break;
        }
        DEV_Delay_ms(1);
    }
    Debug("e-Paper busy release\r\n");
}

/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_3in97_TurnOnDisplay(void)
{
    EPD_3in97_SendCommand(0x22); // Display Update Control
    EPD_3in97_SendData(0xF7);
    EPD_3in97_SendCommand(0x20); // Activate Display Update Sequence
    EPD_3in97_ReadBusy();
}

static UBYTE EPD_3in97_AnalogOn = 0;

// A partial update was started and nobody has waited for it: the caller does
// not sit out the controller's ~0.5 s, it handles taps and draws the next
// frame meanwhile. The controller takes no command while BUSY is high, so
// every entry point below waits for it first.
static UBYTE EPD_3in97_UpdatePending = 0;

static void EPD_3in97_WaitPending(void)
{
    if (EPD_3in97_UpdatePending) {
        EPD_3in97_UpdatePending = 0;
        EPD_3in97_ReadBusy();
    }
}

/* FrameOS divergence: the Fastwave table and its rails are in the
 * controller's registers (an update on the OTP's loads its own again). */
static UBYTE EPD_3in97_FastLoaded = 0;

/* FrameOS divergence: the rails down, so that the next table's voltages are
 * the ones they come up at (the OTP's and Fastwave's differ). */
static void EPD_3in97_RailsDown(void)
{
    if (!EPD_3in97_AnalogOn) return;
    EPD_3in97_SendCommand(0x22);
    EPD_3in97_SendData(0x03);
    EPD_3in97_SendCommand(0x20);
    EPD_3in97_ReadBusy();
    EPD_3in97_AnalogOn = 0;
}

static void EPD_3in97_TurnOnDisplay_Partial(void)
{
    // The first update after an init reads the temperature, loads the partial
    // waveform and leaves the analog supply on; the ones after it only drive
    // the panel. EPD_3in97_Sleep turns the supply off. After a Fastwave
    // update the registers are Fastwave's: the rails go down and the OTP's
    // waveform is loaded again (FrameOS divergence).
    if (EPD_3in97_FastLoaded) EPD_3in97_RailsDown();
    EPD_3in97_FastLoaded = 0;
    EPD_3in97_SendCommand(0x22); // Display Update Control
    EPD_3in97_SendData(EPD_3in97_AnalogOn ? 0x0C : 0xFC);
    EPD_3in97_SendCommand(0x20); // Activate Display Update Sequence
    EPD_3in97_UpdatePending = 1;
    EPD_3in97_AnalogOn = 1;
}

/******************************************************************************
function :	Setting the display window
parameter:
******************************************************************************/
static void EPD_3in97_SetWindows(UWORD Xstart, UWORD Ystart, UWORD Xend, UWORD Yend)
{
    EPD_3in97_SendCommand(0x44); // SET_RAM_X_ADDRESS_START_END_POSITION
    EPD_3in97_SendData(Xstart & 0xFF);
    EPD_3in97_SendData((Xstart>>8) & 0x03);
    EPD_3in97_SendData(Xend & 0xFF);
    EPD_3in97_SendData((Xend>>8) & 0x03);

    EPD_3in97_SendCommand(0x45); // SET_RAM_Y_ADDRESS_START_END_POSITION
    EPD_3in97_SendData(Ystart & 0xFF);
    EPD_3in97_SendData((Ystart>>8) & 0x03);
    EPD_3in97_SendData(Yend & 0xFF);
    EPD_3in97_SendData((Yend>>8) & 0x03);
}

/******************************************************************************
function :	Set Cursor
parameter:
******************************************************************************/
static void EPD_3in97_SetCursor(UWORD Xstart, UWORD Ystart)
{
    EPD_3in97_SendCommand(0x4E); // SET_RAM_X_ADDRESS_COUNTER
    EPD_3in97_SendData(Xstart & 0xFF);
    EPD_3in97_SendData((Xstart>>8) & 0x03);

    EPD_3in97_SendCommand(0x4F); // SET_RAM_Y_ADDRESS_COUNTER
    EPD_3in97_SendData(Ystart & 0xFF);
    EPD_3in97_SendData((Ystart>>8) & 0x03);
}

static const DEV_SequenceOps EPD_3in97_Ops = { EPD_3in97_SendCommand, EPD_3in97_SendData, NULL };

/* FrameOS divergence: Fastwave, the experimental black and white waveform
 * (docs/epaper-waveforms.md; EPD_Waveform.c builds the table, after the
 * Fastwave e-ink driver by Bootdsc, https://github.com/bootdsc/Fastwave-Eink-Driver,
 * Apache-2.0, ports/ssd1677-seeed-426), as EPD_4in26 has it: the same
 * controller. Only the pixels that change are driven, so the old-picture
 * plane (0x26) holds what the glass shows: the ESP32's partial path is handed
 * it, and a Pi's full path keeps it here while the frame runs Fastwave (any
 * init forgets it, so the first refresh after one is stock). */
static UBYTE *s_glass = NULL;
static int s_glass_known = 0;

static void EPD_3in97_Remember(const UBYTE *Image)
{
    UDOUBLE bytes = (UDOUBLE)(EPD_3in97_WIDTH / 8) * EPD_3in97_HEIGHT;
    s_glass_known = 0;
    if (EPD_Waveform() != EPD_WAVEFORM_FASTWAVE) return;
    if (s_glass == NULL) s_glass = (UBYTE *)malloc(bytes);
    if (s_glass == NULL) return;
    memcpy(s_glass, Image, bytes);
    s_glass_known = 1;
}

/* The table and the rails it runs at, once until the next init or OTP load.
 * Rails a stock update left up come down first: they rise again at these. */
static void EPD_3in97_FastwaveLoad(void)
{
    if (EPD_3in97_FastLoaded) return;
    EPD_3in97_RailsDown();
    UBYTE lut[EPD_FASTWAVE_SSD1677_BYTES];
    EPD_Fastwave_SSD1677(lut);
    EPD_3in97_SendCommand(0x32);
    EPD_3in97_SendData2(lut, EPD_FASTWAVE_SSD1677_BYTES);
    EPD_3in97_SendCommand(0x03);
    EPD_3in97_SendData(EPD_FASTWAVE_VGH_SSD1677);
    EPD_3in97_SendCommand(0x04);
    EPD_3in97_SendData(EPD_FASTWAVE_VSH1);
    EPD_3in97_SendData(EPD_FASTWAVE_VSH2);
    EPD_3in97_SendData(EPD_FASTWAVE_VSL);
    EPD_3in97_SendCommand(0x2C);
    EPD_3in97_SendData(EPD_FASTWAVE_VCOM_SSD1677);
    EPD_3in97_FastLoaded = 1;
}

/* One update on the resident table (0x0C: no OTP load, which would put the
 * stock one back), not waited for. The rails come up with the first and stay
 * up (0xCC) until EPD_3in97_Rest: dmellok measured them as about 230 ms of a
 * short update on this glass (sticky-grey-partial-demo), and Fastwave's
 * table ends on an undriven frame, so nothing is driven while they wait. */
static void EPD_3in97_Fastwave(void)
{
    EPD_3in97_FastwaveLoad();
    EPD_3in97_SendCommand(0x22);
    EPD_3in97_SendData(EPD_3in97_AnalogOn ? 0x0C : 0xCC);
    EPD_3in97_SendCommand(0x20);
    EPD_3in97_UpdatePending = 1;
    EPD_3in97_AnalogOn = 1;
}

/******************************************************************************
function :	What a full and a partial init share. They differ in the border
            waveform and in the RED plane: bypassed as 0 for a full refresh,
            compared for a partial update
parameter:
******************************************************************************/
static void EPD_3in97_Setup(UBYTE border, UBYTE ramControl)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x18, 0x80), // use the internal temperature sensor

        SEQ_COMMAND(0x0C, 0xAE, 0xC7, 0xC3, 0xC0, 0x80), //set soft start

        SEQ_COMMAND(0x01),       // drive output control
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_3in97_Ops);
    EPD_3in97_SendData((EPD_3in97_HEIGHT-1)%256);
    EPD_3in97_SendData((EPD_3in97_HEIGHT-1)/256);
    EPD_3in97_SendData(0x02);

    EPD_3in97_SendCommand(0x3C);   // border setting
    EPD_3in97_SendData(border);

    EPD_3in97_SendCommand(0x11);   // data entry mode: X-mode x+ y-
    EPD_3in97_SendData(0x01);

    EPD_3in97_SetWindows(0, EPD_3in97_HEIGHT-1, EPD_3in97_WIDTH-1, 0);

    EPD_3in97_SetCursor(0, 0);

    EPD_3in97_SendCommand(0x21);   // display update control
    EPD_3in97_SendData(ramControl);
    EPD_3in97_SendData(0x00);

    EPD_3in97_ReadBusy();
}

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
void EPD_3in97_Init(void)
{
    EPD_3in97_WaitPending();
    EPD_3in97_AnalogOn = 0;
    EPD_3in97_FastLoaded = 0;
    s_glass_known = 0; /* FrameOS divergence: Fastwave's next refresh is stock */
    EPD_3in97_Reset();

    EPD_3in97_ReadBusy();
    EPD_3in97_SendCommand(0x12);  //SWRESET
    EPD_3in97_ReadBusy();

    EPD_3in97_Setup(0x01, 0x40);
}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_3in97_Clear(void)
{
    EPD_3in97_WaitPending();
    s_glass_known = 0; /* FrameOS divergence: Fastwave's next refresh is stock */
    UWORD i;
    UWORD height = EPD_3in97_HEIGHT;
    UWORD width = EPD_3in97_WIDTH/8;
    UBYTE image[EPD_3in97_WIDTH / 8];
    for(i=0; i<width; i++) {
        image[i] = 0xff;
    }

    EPD_3in97_SendCommand(0x24);   //write RAM for black(0)/white (1)
    for(i=0; i<height; i++)
    {
        EPD_3in97_SendData2(image, width);
    }

    EPD_3in97_SendCommand(0x26);   //write RAM for black(0)/white (1)
    for(i=0; i<height; i++)
    {
        EPD_3in97_SendData2(image, width);
    }
    EPD_3in97_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_3in97_Display(UBYTE *Image)
{
    EPD_3in97_WaitPending();
    // The rows lie one after another: one write of the plane, not a chip
    // select and a transaction per row (960 of them a partial update, ~30 ms
    // of the reTerminal Sticky's 70, 2026-11-21).
    UDOUBLE plane = (UDOUBLE)EPD_3in97_HEIGHT * (EPD_3in97_WIDTH / 8);
    /* FrameOS divergence: Fastwave when the frame picked it (see above). */
    int fast = s_glass_known && EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE);
    if (fast) {
        EPD_3in97_SetCursor(0, 0);
        EPD_3in97_SendCommand(0x26);
        EPD_3in97_SendData2(s_glass, plane);
        EPD_3in97_SetCursor(0, 0);
    }
    EPD_3in97_SendCommand(0x24);   //write RAM for black(0)/white (1)
    EPD_3in97_SendData2(Image, plane);
    if (fast) {
        EPD_3in97_Fastwave();
        EPD_3in97_WaitPending();
        EPD_3in97_Rest();
    } else {
        if (EPD_3in97_FastLoaded) EPD_3in97_RailsDown();
        EPD_3in97_TurnOnDisplay();
        EPD_3in97_FastLoaded = 0;
    }
    EPD_Waveform_Note(fast);
    EPD_3in97_Remember(Image);
}

/******************************************************************************
function :	Initialize the panel for a partial update: no software reset
parameter:
******************************************************************************/
void EPD_3in97_Init_Partial(void)
{
    EPD_3in97_WaitPending();
    EPD_3in97_AnalogOn = 0;
    EPD_3in97_FastLoaded = 0;
    s_glass_known = 0; /* FrameOS divergence: Fastwave's next refresh is stock */
    EPD_3in97_Reset();
    EPD_3in97_ReadBusy();

    EPD_3in97_Setup(0x80, 0x00);
}

/******************************************************************************
function :	Show a picture, moving only the pixels that differ from what the
            glass shows. The whole of both planes goes over: the update drives
            the whole panel whatever the RAM window says
parameter:
    Image    : the new picture
    Previous : the picture on the glass
******************************************************************************/
void EPD_3in97_Display_Partial(UBYTE *Image, UBYTE *Previous)
{
    UDOUBLE plane = (UDOUBLE)EPD_3in97_HEIGHT * (EPD_3in97_WIDTH / 8);

    EPD_3in97_WaitPending();
    EPD_3in97_SetCursor(0, 0);
    EPD_3in97_SendCommand(0x26);   //write RAM for the previous picture
    EPD_3in97_SendData2(Previous, plane);

    EPD_3in97_SetCursor(0, 0);
    EPD_3in97_SendCommand(0x24);   //write RAM for black(0)/white (1)
    EPD_3in97_SendData2(Image, plane);
    /* FrameOS divergence: Fastwave when the frame picked it (see above), the
     * panel's own partial waveform when a stock refresh is due and otherwise. */
    int fast = Previous != NULL && EPD_Waveform_Take(EPD_WAVEFORM_FASTWAVE);
    if (fast) EPD_3in97_Fastwave();
    else EPD_3in97_TurnOnDisplay_Partial();
    EPD_Waveform_Note(fast);
}

/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_3in97_Rest(void)
{
    EPD_3in97_WaitPending();
    if (EPD_3in97_AnalogOn) {
        EPD_3in97_SendCommand(0x22); // Display Update Control
        EPD_3in97_SendData(0x03);    // analog and clock off
        EPD_3in97_SendCommand(0x20);
        EPD_3in97_ReadBusy();
        EPD_3in97_AnalogOn = 0;
    }
}

void EPD_3in97_Sleep(void)
{
    EPD_3in97_Rest();
    EPD_3in97_SendCommand(0x10); //enter deep sleep
    EPD_3in97_SendData(0x03);
    DEV_Delay_ms(100);
}
