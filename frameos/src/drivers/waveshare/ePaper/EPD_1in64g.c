/*****************************************************************************
* | File      	:   EPD_1in64_g.c
* | Author      :   Waveshare team
* | Function    :   1.64inch e-paper (G)
* | Info        :
*----------------
* |	This version:   V1.0
* | Date        :   2022-07-22
* | Info        :
* -----------------------------------------------------------------------------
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
#include "EPD_1in64g.h"
#include "Debug.h"

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_1IN64G_Reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(1);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(20);
}

/******************************************************************************
function :	send command
parameter:
     Reg : Command register
******************************************************************************/
static void EPD_1IN64G_SendCommand(UBYTE Reg)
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
static void EPD_1IN64G_SendData(UBYTE Data)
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
static void EPD_1IN64G_ReadBusyH(void)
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

static const DEV_SequenceOps EPD_1IN64G_Ops = { EPD_1IN64G_SendCommand, EPD_1IN64G_SendData, EPD_1IN64G_ReadBusyH };

/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_1IN64G_TurnOnDisplay(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x12, 0x01), // DISPLAY_REFRESH
        SEQ_BUSY,

        SEQ_COMMAND(0x02, 0X00), // POWER_OFF
        SEQ_BUSY,
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_1IN64G_Ops);
}

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
void EPD_1IN64G_Init(void)
{
    EPD_1IN64G_Reset();

    static const UBYTE seq[] = {
        SEQ_COMMAND(0x66, 0x49, 0x55, 0x13, 0x5D),

        SEQ_COMMAND(0x66, 0x49, 0x55),

        SEQ_COMMAND(0xB0, 0x03), //1 boost 20211113

        SEQ_COMMAND(0x00, 0x4F, 0x6B),

        SEQ_COMMAND(0x03, 0x00),

        SEQ_COMMAND(0xF0, 0xF6, 0x0D, 0x00, 0x00, 0x00),

        //20220303
        SEQ_COMMAND(0x06, 0xCF, 0xDF, 0x0F),

        SEQ_COMMAND(0x41, 0x00),

        SEQ_COMMAND(0x50, 0x30),

        SEQ_COMMAND(0x60, 0x0C, 0x05),

        SEQ_COMMAND(0x61, 0xA8, 0x00, 0xA8),

        SEQ_COMMAND(0x84, 0x01),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_1IN64G_Ops);

}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_1IN64G_Clear(UBYTE color)
{
    UWORD Width, Height;
    Width = (EPD_1IN64G_WIDTH % 4 == 0)? (EPD_1IN64G_WIDTH / 4 ): (EPD_1IN64G_WIDTH / 4 + 1);
    Height = EPD_1IN64G_HEIGHT;

    static const UBYTE seq[] = {
        SEQ_COMMAND(0x68, 0x01),

        SEQ_COMMAND(0x04),
        SEQ_BUSY,

        SEQ_COMMAND(0x10),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_1IN64G_Ops);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
                EPD_1IN64G_SendData((color << 6) | (color << 4) | (color << 2) | color);
        }
    }

    EPD_1IN64G_SendCommand(0x68);
    EPD_1IN64G_SendData(0x00);

    EPD_1IN64G_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_1IN64G_Display(UBYTE *Image)
{
    UWORD Width, Height;
    Width = (EPD_1IN64G_WIDTH % 4 == 0)? (EPD_1IN64G_WIDTH / 4 ): (EPD_1IN64G_WIDTH / 4 + 1);
    Height = EPD_1IN64G_HEIGHT;

    static const UBYTE seq[] = {
        SEQ_COMMAND(0x68, 0x01),

        SEQ_COMMAND(0x04),
        SEQ_BUSY,

        SEQ_COMMAND(0x10),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_1IN64G_Ops);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_1IN64G_SendData(Image[i + j * Width]);
        }
    }
    
    EPD_1IN64G_SendCommand(0x68);
    EPD_1IN64G_SendData(0x00);

    EPD_1IN64G_TurnOnDisplay();
}

/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_1IN64G_Sleep(void)
{
    EPD_1IN64G_SendCommand(0x02); // POWER_OFF
    EPD_1IN64G_SendData(0X00);
    EPD_1IN64G_SendCommand(0x07); // DEEP_SLEEP
    EPD_1IN64G_SendData(0XA5);
}

