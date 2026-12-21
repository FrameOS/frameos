/*****************************************************************************
* | File      	:   EPD_4in2yr.c
* | Function    :   4.2inch e-paper black/white/yellow/red, 400x300: the
* |                 Good Display GDEY042F51-class glass of the PicPak.
* | Info        :   UC81xx-class controller, 2 bits per pixel (00 black,
* |                 01 white, 10 yellow, 11 red), one data plane written
* |                 with command 0x10, refreshed with 0x12. A refresh is
* |                 always whole and takes about 19 s: four-color glass
* |                 has no partial waveform.
* |
* | Written for FrameOS (Claude, Anthropic). The register values are the
* | PicPak's own (its panel ID 0x060401), as documented by the open-picpak
* | project, https://github.com/gottz/open-picpak (documentation/device.md
* | and firmware/main/epd.c at commit 7b76daa, MPL-2.0), which drives the
* | glass with them on the device. The driver structure follows EPD_7in5yr.c
* | in this directory.
* |
* | The PicPak's panel setting (PSR 0x07, 0x29) scans the gates bottom to
* | top, so its picture goes out last row first: the stock firmware and
* | open-picpak flip it before sending, and Display does the same here. The
* | panel setting is left as the panel's maker tuned it.
*----------------
* |	This version:   V1.0
* | Date        :   2026-12-21
******************************************************************************/
#include "EPD_4in2yr.h"
#include "Debug.h"

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_4IN2YR_Reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(5);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(10);
}

/******************************************************************************
function :	send command
parameter:
     Reg : Command register
******************************************************************************/
static void EPD_4IN2YR_SendCommand(UBYTE Reg)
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
static void EPD_4IN2YR_SendData(UBYTE Data)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Data);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void EPD_4IN2YR_SendData2(UBYTE *pData, UDOUBLE len)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_Write_nByte(pData, len);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function :	Wait until the busy_pin goes HIGH (LOW: busy, HIGH: idle)
parameter:
******************************************************************************/
static void EPD_4IN2YR_ReadBusyH(void)
{
    Debug("e-Paper busy H\r\n");
    UDOUBLE busy_wait_ms = 0;
    while(!DEV_Digital_Read(EPD_BUSY_PIN)) {
        if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
            Debug("e-Paper busy timeout\r\n");
            break;
        }
        DEV_Delay_ms(5);
        busy_wait_ms += 5;
    }
    Debug("e-Paper busy H release\r\n");
}

static const DEV_SequenceOps EPD_4IN2YR_Ops = { EPD_4IN2YR_SendCommand, EPD_4IN2YR_SendData, EPD_4IN2YR_ReadBusyH };

/******************************************************************************
function :	The whole RAM as the window the picture is written into
parameter:
******************************************************************************/
static void EPD_4IN2YR_FullWindow(void)
{
    static const UBYTE seq[] = {
        // Partial window over the whole glass: x 0..399, y 0..299, full mode
        SEQ_COMMAND(0x83, 0x00, 0x00, 0x01, 0x8F, 0x00, 0x00, 0x01, 0x2B, 0x00),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_4IN2YR_Ops);
}

/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_4IN2YR_TurnOnDisplay(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x50, 0x37),       // CDI
        SEQ_COMMAND(0x12, 0x00),       // DISPLAY_REFRESH
        SEQ_DELAY(1),
        SEQ_BUSY,
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_4IN2YR_Ops);
}

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
void EPD_4IN2YR_Init(void)
{
    EPD_4IN2YR_Reset();
    static const UBYTE seq[] = {
        SEQ_BUSY,

        SEQ_COMMAND(0x00, 0x07, 0x29), // PSR: the gates scan bottom to top

        SEQ_COMMAND(0x01, 0x07, 0x00), // PWRR

        SEQ_COMMAND(0x06, 0x0F, 0x8B, 0x9C, 0x96), // BTST

        SEQ_COMMAND(0x30, 0x08),       // PLL

        SEQ_COMMAND(0x50, 0x37),       // CDI

        SEQ_COMMAND(0x61, 0x01, 0x90, 0x01, 0x2C), // TRES: 400x300

        SEQ_COMMAND(0x65, 0x00, 0x00, 0x00, 0x00), // GSST

        SEQ_COMMAND(0xE7, 0x96),

        SEQ_COMMAND(0xE9, 0x01),

        SEQ_COMMAND(0xFF, 0xA5),

        SEQ_COMMAND(0x04),             // POWER_ON
        SEQ_BUSY,
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_4IN2YR_Ops);
}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_4IN2YR_Clear(UBYTE color)
{
    UWORD Width, Height;
    Width = (EPD_4IN2YR_WIDTH % 4 == 0)? (EPD_4IN2YR_WIDTH / 4 ): (EPD_4IN2YR_WIDTH / 4 + 1);
    Height = EPD_4IN2YR_HEIGHT;

    EPD_4IN2YR_FullWindow();
    EPD_4IN2YR_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_4IN2YR_SendData((color << 6) | (color << 4) | (color << 2) | color);
        }
    }
    EPD_4IN2YR_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays: the last
            row first (the header's note on the panel setting)
parameter:
******************************************************************************/
void EPD_4IN2YR_Display(UBYTE *Image)
{
    UWORD Width, Height;
    Width = (EPD_4IN2YR_WIDTH % 4 == 0)? (EPD_4IN2YR_WIDTH / 4 ): (EPD_4IN2YR_WIDTH / 4 + 1);
    Height = EPD_4IN2YR_HEIGHT;

    EPD_4IN2YR_FullWindow();
    EPD_4IN2YR_SendCommand(0x10);
    for (UWORD j = Height; j > 0; j--) {
        EPD_4IN2YR_SendData2((UBYTE *)(Image + (UDOUBLE)(j - 1) * Width), Width);
    }
    EPD_4IN2YR_TurnOnDisplay();
}

/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_4IN2YR_Sleep(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x02, 0x00),       // POWER_OFF
        SEQ_BUSY,
        SEQ_COMMAND(0x07, 0xA5),       // DEEP_SLEEP
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_4IN2YR_Ops);
}
