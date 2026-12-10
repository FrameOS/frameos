/*****************************************************************************
* | File      	:  	EPD_2in13_DES.c
* | Author      :   Waveshare team
* | Function    :   2.13inch DES e-paper
* | Info        :
*----------------
* |	This version:   V1.0
* | Date        :   2020-01-13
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
#include "EPD_2in13_DES.h"
#include "Debug.h"

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_2IN13_DES_Reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(100);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(2);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(100);
}

/******************************************************************************
function :	send command
parameter:
     Reg : Command register
******************************************************************************/
static void EPD_2IN13_DES_SendCommand(UBYTE Reg)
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
static void EPD_2IN13_DES_SendData(UBYTE Data)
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
void EPD_2IN13_DES_ReadBusy(void)
{
    Debug("e-Paper busy\r\n");
	UDOUBLE busy_wait_ms = 0;
	while(1)
	{	 //=1 BUSY
		EPD_2IN13_DES_SendCommand(0x71);
		if(DEV_Digital_Read(EPD_BUSY_PIN)==1) 
			break;
		if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
			Debug("e-Paper busy timeout\r\n");
			break;
		}
		DEV_Delay_ms(50);
		busy_wait_ms += 50;
	}
	DEV_Delay_ms(50);
    Debug("e-Paper busy release\r\n");
}

/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_2IN13_DES_TurnOnDisplay(void)
{
	EPD_2IN13_DES_SendCommand(0x12); //Display Update Control
	EPD_2IN13_DES_ReadBusy();
}

static const DEV_SequenceOps EPD_2IN13_DES_Ops = { EPD_2IN13_DES_SendCommand, EPD_2IN13_DES_SendData, EPD_2IN13_DES_ReadBusy };

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
void EPD_2IN13_DES_Init(void)
{
	EPD_2IN13_DES_Reset();
	static const UBYTE seq[] = {
	    SEQ_DELAY(100),

	    SEQ_COMMAND(0x04),       //SWRESET
	    SEQ_BUSY,

	    SEQ_COMMAND(0x00, 0x1f), //Driver output control

	    SEQ_COMMAND(0x50, 0x97),
	    SEQ_END
	};
	DEV_Sequence(seq, &EPD_2IN13_DES_Ops);
}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_2IN13_DES_Clear(void)
{
	UWORD i;
	// EPD_2IN13_DES_SendCommand(0x10);
	// for(i=0;i<2756;i++)
	// {
		// EPD_2IN13_DES_SendData(0xff);
	// }
	EPD_2IN13_DES_SendCommand(0x13);
	for(i=0;i<2756;i++)
	{
		EPD_2IN13_DES_SendData(0xff);
	}
	EPD_2IN13_DES_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_2IN13_DES_Display(UBYTE *Image)
{
	UWORD i;	
	// EPD_2IN13_DES_SendCommand(0x10);
	// for(i=0;i<2756;i++)
	// {
		// EPD_2IN13_DES_SendData(0xff);
	// }
	EPD_2IN13_DES_SendCommand(0x13);
	for(i=0;i<2756;i++)
	{
		EPD_2IN13_DES_SendData(Image[i]);
	}
	EPD_2IN13_DES_TurnOnDisplay();	
}

/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_2IN13_DES_Sleep(void)
{
	static const UBYTE seq[] = {
	    SEQ_COMMAND(0x50, 0xf7), //enter deep sleep
	    SEQ_COMMAND(0x02),
	    SEQ_BUSY,
	    SEQ_COMMAND(0x07, 0xa5),
	    SEQ_END
	};
	DEV_Sequence(seq, &EPD_2IN13_DES_Ops);
}
