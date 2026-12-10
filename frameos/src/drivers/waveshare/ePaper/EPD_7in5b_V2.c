/*****************************************************************************
* | File      	:	EPD_7IN5B_V2.c
* | Author      :   Waveshare team
* | Function    :   Electronic paper driver
* | Info        :
*----------------
* |	This version:   V1.0
* | Date        :   2024-08-07
* | Info        :
******************************************************************************
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documnetation files(the "Software"), to deal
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
#include "EPD_7in5b_V2.h"
#include "Debug.h"
#include <time.h>

/* Upstream 06e8344 (2026-07-28): the partial path writes the blank black
 * plane once per Init_Part instead of before every partial update. */
static char partFlag = 0;

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_7IN5B_V2_Reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(200);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(5);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(200);
}

/******************************************************************************
function :	send command
parameter:
     Reg : Command register
******************************************************************************/
static void EPD_7IN5B_V2_SendCommand(UBYTE Reg)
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
static void EPD_7IN5B_V2_SendData(UBYTE Data)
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
void EPD_7IN5B_V2_WaitUntilIdle(void)
{
    Debug("e-Paper busy\r\n");
	UDOUBLE busy_wait_ms = 0;
	while(!(DEV_Digital_Read(EPD_BUSY_PIN))) {
		if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
			Debug("e-Paper busy timeout\r\n");
			break;
		}
		DEV_Delay_ms(1);
		busy_wait_ms += 1;
	}
	DEV_Delay_ms(20);      
	Debug("e-Paper busy release\r\n");
}


/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_7IN5B_V2_TurnOnDisplay(void)
{
    EPD_7IN5B_V2_SendCommand(0x12);			//DISPLAY REFRESH
    DEV_Delay_ms(10);	        //!!!The delay here is necessary, 200uS at least!!!
    EPD_7IN5B_V2_WaitUntilIdle();
}

static const DEV_SequenceOps EPD_7IN5B_V2_Ops = { EPD_7IN5B_V2_SendCommand, EPD_7IN5B_V2_SendData, EPD_7IN5B_V2_WaitUntilIdle };

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
UBYTE EPD_7IN5B_V2_Init(void)
{
    EPD_7IN5B_V2_Reset();

    static const UBYTE seq[] = {
        SEQ_COMMAND(0x01,              //POWER SETTING
            0x07,
            0x07,                      //VGH=20V,VGL=-20V
            0x3f,                      //VDH=15V
            0x3f),                     //VDL=-15V

        //Enhanced display drive(Add 0x06 command)
        SEQ_COMMAND(0x06, 0x17, 0x17, 0x28, 0x17), //Booster Soft Start

        SEQ_COMMAND(0x04),             //POWER ON
        SEQ_DELAY(100),
        SEQ_BUSY,

        SEQ_COMMAND(0X00,              //PANNEL SETTING
            0x0F),                     //KW-3f   KWR-2F	BWROTP 0f	BWOTP 1f

        SEQ_COMMAND(0x61,              //tres
            0x03,                      //source 800
            0x20,
            0x01,                      //gate 480
            0xE0),

        SEQ_COMMAND(0X15, 0x00),

        SEQ_COMMAND(0X50, 0x11, 0x07), //VCOM AND DATA INTERVAL SETTING

        SEQ_COMMAND(0X60, 0x22),       //TCON SETTING
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_7IN5B_V2_Ops);
    return 0;
}

UBYTE EPD_7IN5B_V2_Init_Fast(void)
{
    EPD_7IN5B_V2_Reset();

    static const UBYTE seq[] = {
        SEQ_COMMAND(0X00,              //PANNEL SETTING
            0x0F),                     //KW-3f   KWR-2F	BWROTP 0f	BWOTP 1f

        SEQ_COMMAND(0x04),             //POWER ON
        SEQ_DELAY(100),
        SEQ_BUSY,

        //Enhanced display drive(Add 0x06 command)
        SEQ_COMMAND(0x06, 0x27, 0x27, 0x18, 0x17), //Booster Soft Start

        SEQ_COMMAND(0xE0, 0x02),
        SEQ_COMMAND(0xE5, 0x5A),

        SEQ_COMMAND(0X50, 0x11, 0x07), //VCOM AND DATA INTERVAL SETTING
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_7IN5B_V2_Ops);
    return 0;
}

UBYTE EPD_7IN5B_V2_Init_Part(void)
{
    EPD_7IN5B_V2_Reset();

    static const UBYTE seq[] = {
        SEQ_COMMAND(0X00,              //PANNEL SETTING
            0x1F),                     //KW-3f   KWR-2F	BWROTP 0f	BWOTP 1f

        SEQ_COMMAND(0x04),             //POWER ON
        SEQ_DELAY(100),
        SEQ_BUSY,

        SEQ_COMMAND(0xE0, 0x02),
        SEQ_COMMAND(0xE5, 0x6E),

        SEQ_COMMAND(0X50, 0xA9, 0x07), //VCOM AND DATA INTERVAL SETTING
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_7IN5B_V2_Ops);

    partFlag = 0;

    return 0;
}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_7IN5B_V2_Clear(void)
{
    UWORD Width, Height;
    Width =(EPD_7IN5B_V2_WIDTH % 8 == 0)?(EPD_7IN5B_V2_WIDTH / 8 ):(EPD_7IN5B_V2_WIDTH / 8 + 1);
    Height = EPD_7IN5B_V2_HEIGHT;

    UWORD i;
    EPD_7IN5B_V2_SendCommand(0x10);
    for(i=0; i<Width*Height; i++) {
        EPD_7IN5B_V2_SendData(0xff);

    }
    EPD_7IN5B_V2_SendCommand(0x13);
    for(i=0; i<Width*Height; i++)	{
        EPD_7IN5B_V2_SendData(0x00);

    }
    EPD_7IN5B_V2_TurnOnDisplay();
}

void EPD_7IN5B_V2_ClearRed(void)
{
    UWORD Width, Height;
    Width =(EPD_7IN5B_V2_WIDTH % 8 == 0)?(EPD_7IN5B_V2_WIDTH / 8 ):(EPD_7IN5B_V2_WIDTH / 8 + 1);
    Height = EPD_7IN5B_V2_HEIGHT;

    UWORD i;
    EPD_7IN5B_V2_SendCommand(0x10);
    for(i=0; i<Width*Height; i++) {
        EPD_7IN5B_V2_SendData(0xff);

    }
    EPD_7IN5B_V2_SendCommand(0x13);
    for(i=0; i<Width*Height; i++)	{
        EPD_7IN5B_V2_SendData(0xff);

    }
    EPD_7IN5B_V2_TurnOnDisplay();
}

void EPD_7IN5B_V2_ClearBlack(void)
{
    UWORD Width, Height;
    Width =(EPD_7IN5B_V2_WIDTH % 8 == 0)?(EPD_7IN5B_V2_WIDTH / 8 ):(EPD_7IN5B_V2_WIDTH / 8 + 1);
    Height = EPD_7IN5B_V2_HEIGHT;

    UWORD i;
    EPD_7IN5B_V2_SendCommand(0x10);
    for(i=0; i<Width*Height; i++) {
        EPD_7IN5B_V2_SendData(0x00);

    }
    EPD_7IN5B_V2_SendCommand(0x13);
    for(i=0; i<Width*Height; i++)	{
        EPD_7IN5B_V2_SendData(0x00);

    }
    EPD_7IN5B_V2_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_7IN5B_V2_Display(const UBYTE *blackimage, const UBYTE *ryimage)
{
    UDOUBLE Width, Height;
    Width =(EPD_7IN5B_V2_WIDTH % 8 == 0)?(EPD_7IN5B_V2_WIDTH / 8 ):(EPD_7IN5B_V2_WIDTH / 8 + 1);
    Height = EPD_7IN5B_V2_HEIGHT;

 //send black data
    EPD_7IN5B_V2_SendCommand(0x10);
    for (UDOUBLE j = 0; j < Height; j++) {
        for (UDOUBLE i = 0; i < Width; i++) {
            EPD_7IN5B_V2_SendData(blackimage[i + j * Width]);
        }
    }

    //send red data
    EPD_7IN5B_V2_SendCommand(0x13);
    for (UDOUBLE j = 0; j < Height; j++) {
        for (UDOUBLE i = 0; i < Width; i++) {
            EPD_7IN5B_V2_SendData(~ryimage[i + j * Width]);
        }
    }
    EPD_7IN5B_V2_TurnOnDisplay();
}

void EPD_7IN5B_V2_Display_Base_color(UBYTE color)
{
    UWORD Width, Height;
    Width =(EPD_7IN5B_V2_WIDTH % 8 == 0)?(EPD_7IN5B_V2_WIDTH / 8 ):(EPD_7IN5B_V2_WIDTH / 8 + 1);
    Height = EPD_7IN5B_V2_HEIGHT;

	EPD_7IN5B_V2_SendCommand(0x10);   //Write Black and White image to RAM
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_7IN5B_V2_SendData(~color);
        }
    }
	EPD_7IN5B_V2_SendCommand(0x13);   //Write Black and White image to RAM
    for (UWORD j = 0; j < Height; j++) {
        for (UWORD i = 0; i < Width; i++) {
            EPD_7IN5B_V2_SendData(color);
        }
    }
	// EPD_7IN5B_V2_TurnOnDisplay();	
}

void EPD_7IN5B_V2_Display_Partial(const UBYTE *Image, UWORD Xstart, UWORD Ystart, UWORD Xend, UWORD Yend)
{
    UDOUBLE Width, Height;
    Width =((Xend - Xstart) % 8 == 0)?((Xend - Xstart) / 8 ):((Xend - Xstart) / 8 + 1);
    Height = Yend - Ystart;
    //Reset
    // EPD_7IN5B_V2_Reset();

    // EPD_7IN5B_V2_SendCommand(0X50);			//VCOM AND DATA INTERVAL SETTING
	// EPD_7IN5B_V2_SendData(0xA9);
	// EPD_7IN5B_V2_SendData(0x07);

    EPD_7IN5B_V2_SendCommand(0x91); //BorderWavefrom
    EPD_7IN5B_V2_SendCommand(0x90);
    EPD_7IN5B_V2_SendData(Xstart/256);
	EPD_7IN5B_V2_SendData(Xstart%256);   //x-start    

	EPD_7IN5B_V2_SendData(Xend/256);		
	EPD_7IN5B_V2_SendData(Xend%256-1);  //x-end	

	EPD_7IN5B_V2_SendData(Ystart/256);  //
	EPD_7IN5B_V2_SendData(Ystart%256);   //y-start    

	EPD_7IN5B_V2_SendData(Yend/256);		
	EPD_7IN5B_V2_SendData(Yend%256-1);  //y-end
	EPD_7IN5B_V2_SendData(0x01);		

    if(partFlag == 0)
    {
        partFlag = 1;
        EPD_7IN5B_V2_SendCommand(0x10);   //Write Black and White image to RAM
        for (UDOUBLE j = 0; j < Height; j++) {
            for (UDOUBLE i = 0; i < Width; i++) {
                EPD_7IN5B_V2_SendData(0xff);
            }
        }
    }
    EPD_7IN5B_V2_SendCommand(0x13);   //Write Black and White image to RAM
    for (UDOUBLE j = 0; j < Height; j++) {
        for (UDOUBLE i = 0; i < Width; i++) {
            EPD_7IN5B_V2_SendData(Image[i + j * Width]);
        }
    }
	EPD_7IN5B_V2_TurnOnDisplay();
    EPD_7IN5B_V2_SendCommand(0x92);
}

/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_7IN5B_V2_Sleep(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0X50,        //VCOM AND DATA INTERVAL SETTING
            0xF7),               //WBmode:VBDF 17|D7 VBDW 97 VBDB 57		WBRmode:VBDF F7 VBDW 77 VBDB 37  VBDR B7

        SEQ_COMMAND(0X02),       //power off
        SEQ_BUSY,
        SEQ_COMMAND(0X07, 0xA5), //deep sleep
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_7IN5B_V2_Ops);
}
