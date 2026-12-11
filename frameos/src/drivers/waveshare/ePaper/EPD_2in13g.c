/*****************************************************************************
* | File      	:   EPD_2in13g.c
* | Author      :   Waveshare team
* | Function    :   2inch13 e-paper (G)
* | Info        :
*----------------
* |	This version:   V1.0
* | Date        :   2023-05-29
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
#include "EPD_2in13g.h"
#include "Debug.h" 

UWORD Source_BITS = EPD_2IN13G_WIDTH;
UWORD Gate_BITS = EPD_2IN13G_HEIGHT;

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_2IN13G_Reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(200);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(2);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(200);
}

/******************************************************************************
function :	send command
parameter:
     Reg : Command register
******************************************************************************/
static void EPD_2IN13G_SendCommand(UBYTE Reg)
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
static void EPD_2IN13G_SendData(UBYTE Data)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Data);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function :	Wait until the busy_pin goes HIGH
parameter:
******************************************************************************/
void EPD_2IN13G_ReadBusy(void)
{
    Debug("e-Paper busy\r\n");
    DEV_Delay_ms(100);
    UDOUBLE busy_wait_ms = 0;
    while(DEV_Digital_Read(EPD_BUSY_PIN) != 1) {      //HIGH: idle, LOW: busy
        if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
            Debug("e-Paper busy timeout\r\n");
            break;
        }
        DEV_Delay_ms(100);
        busy_wait_ms += 100;
    }
    Debug("e-Paper busy release\r\n");
}

/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_2IN13G_TurnOnDisplay(void)
{

    EPD_2IN13G_SendCommand(0x12); // DISPLAY_REFRESH
    EPD_2IN13G_SendData(0x00);
    EPD_2IN13G_ReadBusy();

}

/******************************************************************************
function :	Setting the display window
parameter:
******************************************************************************/
static void EPD_2IN9_V2_SetWindows(void)
{
    if(EPD_2IN13G_WIDTH < 128)
        Source_BITS = 128;

    EPD_2IN13G_SendCommand(0x61); //TRES
    EPD_2IN13G_SendData(Source_BITS/256);		// EPD_2IN13G_WIDTH_H
    EPD_2IN13G_SendData(Source_BITS%256);		// EPD_2IN13G_WIDTH_L
    EPD_2IN13G_SendData(Gate_BITS/256);			// EPD_2IN13G_HEIGHT_H
    EPD_2IN13G_SendData(Gate_BITS%256); 		// EPD_2IN13G_HEIGHT_L	
}

static const DEV_SequenceOps EPD_2IN13G_Ops = { EPD_2IN13G_SendCommand, EPD_2IN13G_SendData, EPD_2IN13G_ReadBusy };

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
void EPD_2IN13G_Init(void)
{
    EPD_2IN13G_Reset();

    static const UBYTE seq[] = {
        SEQ_BUSY,
        SEQ_COMMAND(0x4D, 0x78),

        SEQ_COMMAND(0x00, 0x0F, 0x29),       //PSR

        SEQ_COMMAND(0x01, 0x07, 0x00),       //PWRR

        SEQ_COMMAND(0x03, 0x10, 0x54, 0x44), //POFS

        SEQ_COMMAND(0x06, 0x05, 0x00, 0x3F, 0x0A, 0x25, 0x12, 0x1A), //BTST_P

        SEQ_COMMAND(0x50, 0x37),             //CDI

        SEQ_COMMAND(0x60, 0x02, 0x02),       //TCON
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_2IN13G_Ops);

    EPD_2IN9_V2_SetWindows();  // Setting the display window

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
    DEV_Sequence(seq2, &EPD_2IN13G_Ops);
}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_2IN13G_Clear(UBYTE color)
{
    UWORD Width, Height;
    Width = Source_BITS / 4 ;
    Height = EPD_2IN13G_HEIGHT;

    EPD_2IN13G_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_2IN13G_SendData((color << 6) | (color << 4) | (color << 2) | color);
        }
    }

    EPD_2IN13G_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_2IN13G_Display(UBYTE *Image)
{
    UWORD Width, Height;
    Width = (EPD_2IN13G_WIDTH % 4 == 0)? (EPD_2IN13G_WIDTH / 4 ): (EPD_2IN13G_WIDTH / 4 + 1);
    Height = EPD_2IN13G_HEIGHT;

    EPD_2IN13G_SendCommand(0x10);
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < (Source_BITS / 4); i++) {
            if(i < 31 ) EPD_2IN13G_SendData(Image[i + j * Width]);
            else EPD_2IN13G_SendData(0x00);
        }
    }

    EPD_2IN13G_TurnOnDisplay();
}

/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_2IN13G_Sleep(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x02),       //power off
        SEQ_BUSY,                //waiting for the electronic paper IC to release the idle signal
        SEQ_DELAY(100),          //!!!The delay here is necessary,100mS at least!!!

        SEQ_COMMAND(0x07, 0XA5), //deep sleep
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_2IN13G_Ops);
}
