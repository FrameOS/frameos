/*****************************************************************************
* | File      	:   EPD_2in66g.c
* | Author      :   Waveshare team
* | Function    :   2.66inch e-Paper (G)
* | Info        :
*----------------
* |	This version:   V1.0
* | Date        :   2023-12-20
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
#include "EPD_2in66g.h"
#include "Debug.h"

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_2IN66g_Reset(void)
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
static void EPD_2IN66g_SendCommand(UBYTE Reg)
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
static void EPD_2IN66g_SendData(UBYTE Data)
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
static void EPD_2IN66g_ReadBusyH(void)
{
    Debug("e-Paper busy H\r\n");
    UDOUBLE busy_wait_ms = 0;
    while(!DEV_Digital_Read(EPD_BUSY_PIN)) {      //LOW: idle, HIGH: busy
        if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
            Debug("e-Paper busy timeout\r\n");
            break;
        }
        DEV_Delay_ms(5);
        busy_wait_ms += 5;
    }
    Debug("e-Paper busy H release\r\n");
}

/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_2IN66g_TurnOnDisplay(void)
{
    EPD_2IN66g_SendCommand(0x12); // DISPLAY_REFRESH
    EPD_2IN66g_SendData(0x01);
    EPD_2IN66g_ReadBusyH();
}

static const DEV_SequenceOps EPD_2IN66g_Ops = { EPD_2IN66g_SendCommand, EPD_2IN66g_SendData, EPD_2IN66g_ReadBusyH };

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
void EPD_2IN66g_Init(void)
{
    EPD_2IN66g_Reset();
    static const UBYTE seq[] = {
        SEQ_BUSY,

        SEQ_COMMAND(0x4D, 0x78),

        SEQ_COMMAND(0x00, 0x0F, 0x29),       //PSR

        SEQ_COMMAND(0x01, 0x07, 0x00),       //PWRR

        SEQ_COMMAND(0x03, 0x10, 0x54, 0x44), //POFS

        SEQ_COMMAND(0x06, 0x05, 0x00, 0x3F, 0x0A, 0x25, 0x12, 0x1A), //BTST_P

        SEQ_COMMAND(0x50, 0x37),             //CDI

        SEQ_COMMAND(0x60, 0x02, 0x02),       //TCON

        SEQ_COMMAND(0x61),                   //TRES
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_2IN66g_Ops);
    EPD_2IN66g_SendData(EPD_2IN66g_WIDTH/256);		// Source_BITS_H
    EPD_2IN66g_SendData(EPD_2IN66g_WIDTH%256);		// Source_BITS_L
    EPD_2IN66g_SendData(EPD_2IN66g_HEIGHT/256);			// Gate_BITS_H
    EPD_2IN66g_SendData(EPD_2IN66g_HEIGHT%256); 		// Gate_BITS_L	

    static const UBYTE seq2[] = {
        SEQ_COMMAND(0xE7, 0x1C),

        SEQ_COMMAND(0xE3, 0x22),

        SEQ_COMMAND(0xB4, 0xD0),
        SEQ_COMMAND(0xB5, 0x03),

        SEQ_COMMAND(0xE9, 0x01),

        SEQ_COMMAND(0x30, 0x08),

        SEQ_COMMAND(0x04),
        SEQ_BUSY,
        SEQ_END
    };
    DEV_Sequence(seq2, &EPD_2IN66g_Ops);
}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_2IN66g_Clear(UBYTE color)
{
    UWORD Width, Height;
    Width = (EPD_2IN66g_WIDTH % 4 == 0)? (EPD_2IN66g_WIDTH / 4 ): (EPD_2IN66g_WIDTH / 4 + 1);
    Height = EPD_2IN66g_HEIGHT;

    EPD_2IN66g_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
                EPD_2IN66g_SendData((color << 6) | (color << 4) | (color << 2) | color);
        }
    }

    EPD_2IN66g_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_2IN66g_Display(UBYTE *Image)
{
    UWORD Width, Height;
    Width = (EPD_2IN66g_WIDTH % 4 == 0)? (EPD_2IN66g_WIDTH / 4 ): (EPD_2IN66g_WIDTH / 4 + 1);
    Height = EPD_2IN66g_HEIGHT;

    EPD_2IN66g_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_2IN66g_SendData(Image[i + j * Width]);
        }
    }
	
    EPD_2IN66g_TurnOnDisplay();
}

/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_2IN66g_Sleep(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x02, 0X00), // POWER_OFF
        SEQ_BUSY,

        SEQ_COMMAND(0x07, 0XA5), // DEEP_SLEEP
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_2IN66g_Ops);
}

