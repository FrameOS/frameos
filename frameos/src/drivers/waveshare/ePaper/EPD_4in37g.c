/*****************************************************************************
* | File      	:   EPD_4in37g.c
* | Author      :   Waveshare team
* | Function    :   4.37inch e-Paper (G)
* | Info        :
*----------------
* |	This version:   V1.0
* | Date        :   2022-08-15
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
#include "EPD_4in37g.h"
#include "Debug.h"

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_4IN37G_Reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(2);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
}

/******************************************************************************
function :	send command
parameter:
     Reg : Command register
******************************************************************************/
static void EPD_4IN37G_SendCommand(UBYTE Reg)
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
static void EPD_4IN37G_SendData(UBYTE Data)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Data);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function :	Wait until the busy_pin goes LOW
parameter:
******************************************************************************/
static void EPD_4IN37G_ReadBusyH(void)
{
    Debug("e-Paper busy H\r\n");
    UDOUBLE busy_wait_ms = 0;
    while(!DEV_Digital_Read(EPD_BUSY_PIN)) {      //LOW: busy, HIGH: idle
        if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
            Debug("e-Paper busy timeout\r\n");
            break;
        }
        DEV_Delay_ms(5);
        busy_wait_ms += 5;
    }
    Debug("e-Paper busy H release\r\n");
}

static const DEV_SequenceOps EPD_4IN37G_Ops = { EPD_4IN37G_SendCommand, EPD_4IN37G_SendData, EPD_4IN37G_ReadBusyH };

/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_4IN37G_TurnOnDisplay(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x12, 0x00), // DISPLAY_REFRESH
        SEQ_BUSY,

        SEQ_COMMAND(0x02, 0X00), // POWER_OFF
        SEQ_BUSY,
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_4IN37G_Ops);
}

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
void EPD_4IN37G_Init(void)
{
    EPD_4IN37G_Reset();

    static const UBYTE seq[] = {
        SEQ_COMMAND(0xAA, 0x49, 0x55, 0x20, 0x08, 0x09, 0x18),

        SEQ_COMMAND(0x01, 0x3F),

        SEQ_COMMAND(0x00, 0x4F, 0x69),

        SEQ_COMMAND(0x05, 0x40, 0x1F, 0x1F, 0x2C),

        SEQ_COMMAND(0x08, 0x6F, 0x1F, 0x1F, 0x22),

        //===================
        //20211212
        //First setting
        SEQ_COMMAND(0x06, 0x6F, 0x1F, 0x17, 0x17),
        //===================

        SEQ_COMMAND(0x03, 0x00, 0x54, 0x00, 0x44),

        SEQ_COMMAND(0x50, 0x3F),

        SEQ_COMMAND(0x60, 0x02, 0x00),

        //Please notice that PLL must be set for version 2 IC
        SEQ_COMMAND(0x30, 0x08),

        SEQ_COMMAND(0x61, 0x02, 0x00, 0x01, 0x70),

        SEQ_COMMAND(0xE3, 0x2F),

        SEQ_COMMAND(0x84, 0x01),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_4IN37G_Ops);
}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_4IN37G_Clear(UBYTE color)
{
    UWORD Width, Height;
    Width = (EPD_4IN37G_WIDTH % 4 == 0)? (EPD_4IN37G_WIDTH / 4 ): (EPD_4IN37G_WIDTH / 4 + 1);
    Height = EPD_4IN37G_HEIGHT;
    
    EPD_4IN37G_SendCommand(0x04);
    EPD_4IN37G_ReadBusyH();

    EPD_4IN37G_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_4IN37G_SendData((color << 6) | (color << 4) | (color << 2) | color);
        }
    }
    EPD_4IN37G_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_4IN37G_Display(UBYTE *Image)
{
    UWORD Width, Height;
    Width = (EPD_4IN37G_WIDTH % 4 == 0)? (EPD_4IN37G_WIDTH / 4 ): (EPD_4IN37G_WIDTH / 4 + 1);
    Height = EPD_4IN37G_HEIGHT;
    
    EPD_4IN37G_SendCommand(0x04);
    EPD_4IN37G_ReadBusyH();

    EPD_4IN37G_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_4IN37G_SendData(Image[i + j * Width]);
        }
    }
    EPD_4IN37G_TurnOnDisplay();
}

/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_4IN37G_Sleep(void)
{
    EPD_4IN37G_SendCommand(0x02); // POWER_OFF
    EPD_4IN37G_SendData(0X00);
    EPD_4IN37G_SendCommand(0x07); // DEEP_SLEEP
    EPD_4IN37G_SendData(0XA5);
}

