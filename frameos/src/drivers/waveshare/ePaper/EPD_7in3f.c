/*****************************************************************************
* | File        :   EPD_7in3f.c
* | Author      :   Waveshare team
* | Function    :   7.3inch e-Paper (F) Driver
* | Info        :
*----------------
* | This version:   V1.0
* | Date        :   2022-10-20
* | Info        :
* -----------------------------------------------------------------------------
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documnetation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to  whom the Software is
# furished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in
# all copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS OR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
# THE SOFTWARE.
#
******************************************************************************/
#include "EPD_7in3f.h"
#include "Debug.h"

/******************************************************************************
function :  Software reset
parameter:
******************************************************************************/
static void EPD_7IN3F_Reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(2);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
}

/******************************************************************************
function :  send command
parameter:
     Reg : Command register
******************************************************************************/
static void EPD_7IN3F_SendCommand(UBYTE Reg)
{
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Reg);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function :  send data
parameter:
    Data : Write data
******************************************************************************/
static void EPD_7IN3F_SendData(UBYTE Data)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Data);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function :  Wait until the busy_pin goes LOW
parameter:
******************************************************************************/
static void EPD_7IN3F_ReadBusyH(void)
{
    Debug("e-Paper busy H\r\n");
    UDOUBLE busy_wait_ms = 0;
    while(!DEV_Digital_Read(EPD_BUSY_PIN)) {      //LOW: busy, HIGH: idle
        if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
            Debug("e-Paper busy timeout\r\n");
            break;
        }
        DEV_Delay_ms(1);
        busy_wait_ms += 1;
    }
    Debug("e-Paper busy H release\r\n");
}

static const DEV_SequenceOps EPD_7IN3F_Ops = { EPD_7IN3F_SendCommand, EPD_7IN3F_SendData, EPD_7IN3F_ReadBusyH };

/******************************************************************************
function :  Turn On Display
parameter:
******************************************************************************/
static void EPD_7IN3F_TurnOnDisplay(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x04),       // POWER_ON
        SEQ_BUSY,

        SEQ_COMMAND(0x12, 0x00), // DISPLAY_REFRESH
        SEQ_BUSY,

        SEQ_COMMAND(0x02, 0X00), // POWER_OFF
        SEQ_BUSY,
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_7IN3F_Ops);
}

/******************************************************************************
function :  Initialize the e-Paper register
parameter:
******************************************************************************/
void EPD_7IN3F_Init(void)
{
    EPD_7IN3F_Reset();
    static const UBYTE seq[] = {
        SEQ_BUSY,
        SEQ_DELAY(30),

        SEQ_COMMAND(0xAA, 0x49, 0x55, 0x20, 0x08, 0x09, 0x18), // CMDH

        SEQ_COMMAND(0x01, 0x3F, 0x00, 0x32, 0x2A, 0x0E, 0x2A),

        SEQ_COMMAND(0x00, 0x5F, 0x69),

        SEQ_COMMAND(0x03, 0x00, 0x54, 0x00, 0x44),

        SEQ_COMMAND(0x05, 0x40, 0x1F, 0x1F, 0x2C),

        SEQ_COMMAND(0x06, 0x6F, 0x1F, 0x1F, 0x22),

        SEQ_COMMAND(0x08, 0x6F, 0x1F, 0x1F, 0x22),

        SEQ_COMMAND(0x13, 0x00, 0x04), // IPC

        SEQ_COMMAND(0x30, 0x3C),

        SEQ_COMMAND(0x41, 0x00),       // TSE

        SEQ_COMMAND(0x50, 0x3F),

        SEQ_COMMAND(0x60, 0x02, 0x00),

        SEQ_COMMAND(0x61, 0x03, 0x20, 0x01, 0xE0),

        SEQ_COMMAND(0x82, 0x1E),

        SEQ_COMMAND(0x84, 0x00),

        SEQ_COMMAND(0x86, 0x00),       // AGID

        SEQ_COMMAND(0xE3, 0x2F),

        SEQ_COMMAND(0xE0, 0x00),       // CCSET

        SEQ_COMMAND(0xE6, 0x00),       // TSSET
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_7IN3F_Ops);
    
}

/******************************************************************************
function :  Clear screen
parameter:
******************************************************************************/
void EPD_7IN3F_Clear(UBYTE color)
{
    UWORD Width, Height;
    Width = (EPD_7IN3F_WIDTH % 2 == 0)? (EPD_7IN3F_WIDTH / 2 ): (EPD_7IN3F_WIDTH / 2 + 1);
    Height = EPD_7IN3F_HEIGHT;

    EPD_7IN3F_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_7IN3F_SendData((color<<4)|color);
        }
    }

    EPD_7IN3F_TurnOnDisplay();
}

/******************************************************************************
function :  show 7 kind of color block
parameter:
******************************************************************************/
void EPD_7IN3F_Show7Block(void)
{
    unsigned long i, j, k;
    unsigned char const Color_seven[8] = 
    {EPD_7IN3F_BLACK, EPD_7IN3F_BLUE, EPD_7IN3F_GREEN, EPD_7IN3F_ORANGE,
    EPD_7IN3F_RED, EPD_7IN3F_YELLOW, EPD_7IN3F_WHITE, EPD_7IN3F_WHITE};

    EPD_7IN3F_SendCommand(0x10);
    for(i=0; i<240; i++) {
        for(k = 0 ; k < 4; k ++) {
            for(j = 0 ; j < 100; j ++) {
                EPD_7IN3F_SendData((Color_seven[k]<<4) |Color_seven[k]);
            }
        }
    }
    
    for(i=0; i<240; i++) {
        for(k = 4 ; k < 8; k ++) {
            for(j = 0 ; j < 100; j ++) {
                EPD_7IN3F_SendData((Color_seven[k]<<4) |Color_seven[k]);
            }
        }
    }
    EPD_7IN3F_TurnOnDisplay();
}

/******************************************************************************
function :  Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_7IN3F_Display(UBYTE *Image)
{
    UWORD Width, Height;
    Width = (EPD_7IN3F_WIDTH % 2 == 0)? (EPD_7IN3F_WIDTH / 2 ): (EPD_7IN3F_WIDTH / 2 + 1);
    Height = EPD_7IN3F_HEIGHT;

    EPD_7IN3F_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_7IN3F_SendData(Image[i + j * Width]);
        }
    }
    EPD_7IN3F_TurnOnDisplay();
}

/******************************************************************************
function :  Enter sleep mode
parameter:
******************************************************************************/
void EPD_7IN3F_Sleep(void)
{
    EPD_7IN3F_SendCommand(0x07); // DEEP_SLEEP
    EPD_7IN3F_SendData(0XA5);
}

