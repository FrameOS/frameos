/*****************************************************************************
* | File      	:	EPD_7in5.c
* | Author      :   Waveshare team
* | Function    :   Electronic paper driver
* | Info        :
*----------------
* |	This version:   V3.0
* | Date        :   2023-12-18
* | Info        :
*****************************************************************************
#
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
#include "EPD_7in5_V2_gray.h"
#include "Debug.h"

/******************************************************************************
function :	Software reset
parameter:
******************************************************************************/
static void EPD_Reset(void)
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
static void EPD_SendCommand(UBYTE Reg)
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
static void EPD_SendData(UBYTE Data)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Data);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

static void EPD_SendData2(UBYTE *pData, UDOUBLE len)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_Write_nByte(pData, len);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function :	Wait until the busy_pin goes LOW
parameter:
******************************************************************************/
static void EPD_WaitUntilIdle(void)
{
    Debug("e-Paper busy\r\n");
	UDOUBLE busy_wait_ms = 0;
	do{
		if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
			Debug("e-Paper busy timeout\r\n");
			break;
		}
		DEV_Delay_ms(5);  
		busy_wait_ms += 5;
	}while(!(DEV_Digital_Read(EPD_BUSY_PIN)));   
	DEV_Delay_ms(5);      
    Debug("e-Paper busy release\r\n");
}
/******************************************************************************
function :	Turn On Display
parameter:
******************************************************************************/
static void EPD_7IN5_V2_GRAY_TurnOnDisplay(void)
{	
    EPD_SendCommand(0x12);			//DISPLAY REFRESH
    DEV_Delay_ms(100);	        //!!!The delay here is necessary, 200uS at least!!!
    EPD_WaitUntilIdle();
}

static const DEV_SequenceOps EPD_Ops = { EPD_SendCommand, EPD_SendData, EPD_WaitUntilIdle };

/******************************************************************************
function :	Initialize the e-Paper register
parameter:
******************************************************************************/
UBYTE EPD_7IN5_V2_GRAY_Init(void)
{
    EPD_Reset();
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x01,        //POWER SETTING
            0x07,
            0x07,                //VGH=20V,VGL=-20V
            0x3f,                //VDH=15V
            0x3f),               //VDL=-15V

        //Enhanced display drive(Add 0x06 command)
        SEQ_COMMAND(0x06, 0x17, 0x17, 0x28, 0x17), //Booster Soft Start

        SEQ_COMMAND(0x04),       //POWER ON
        SEQ_DELAY(100),
        SEQ_BUSY,                //waiting for the electronic paper IC to release the idle signal

        SEQ_COMMAND(0X00,        //PANNEL SETTING
            0x1F),               //KW-3f   KWR-2F	BWROTP 0f	BWOTP 1f

        SEQ_COMMAND(0x61,        //tres
            0x03,                //source 800
            0x20,
            0x01,                //gate 480
            0xE0),

        SEQ_COMMAND(0X15, 0x00),

        /*
        If the screen appears gray, use the annotated initialization command
    */
        SEQ_COMMAND(0X50, 0x10, 0x07),
        // EPD_SendCommand(0X50);
        // EPD_SendData(0x10);
        // EPD_SendData(0x17);
        // EPD_SendCommand(0X52);
        // EPD_SendData(0x03);

        SEQ_COMMAND(0X60, 0x22), //TCON SETTING
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_Ops);
	
    return 0;
}

UBYTE EPD_7IN5_V2_GRAY_Init_Fast(void)
{
    EPD_Reset();
    static const UBYTE seq[] = {
        SEQ_COMMAND(0X00,  //PANNEL SETTING
            0x1F),         //KW-3f   KWR-2F	BWROTP 0f	BWOTP 1f

        /*
        If the screen appears gray, use the annotated initialization command
    */
        SEQ_COMMAND(0X50, 0x10, 0x07),
        // EPD_SendCommand(0X50);
        // EPD_SendData(0x10);
        // EPD_SendData(0x17);
        // EPD_SendCommand(0X52);
        // EPD_SendData(0x03);

        SEQ_COMMAND(0x04), //POWER ON
        SEQ_DELAY(100),
        SEQ_BUSY,          //waiting for the electronic paper IC to release the idle signal

        //Enhanced display drive(Add 0x06 command)
        SEQ_COMMAND(0x06, 0x27, 0x27, 0x18, 0x17), //Booster Soft Start

        SEQ_COMMAND(0xE0, 0x02),
        SEQ_COMMAND(0xE5, 0x5A),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_Ops);
	
    return 0;
}

UBYTE EPD_7IN5_V2_GRAY_Init_Part(void)
{
    EPD_Reset();

	static const UBYTE seq[] = {
	    SEQ_COMMAND(0X00,  //PANNEL SETTING
	        0x1F),         //KW-3f   KWR-2F	BWROTP 0f	BWOTP 1f

	    SEQ_COMMAND(0x04), //POWER ON
	    SEQ_DELAY(100),
	    SEQ_BUSY,          //waiting for the electronic paper IC to release the idle signal

	    SEQ_COMMAND(0xE0, 0x02),
	    SEQ_COMMAND(0xE5, 0x6E),
	    SEQ_END
	};
	DEV_Sequence(seq, &EPD_Ops);
	
    return 0;
}

/*
    The feature will only be available on screens sold after 24/10/23
*/
UBYTE EPD_7IN5_V2_GRAY_Init_4Gray(void)
{
    EPD_Reset();

	static const UBYTE seq[] = {
	    SEQ_COMMAND(0X00,  //PANNEL SETTING
	        0x1F),         //KW-3f   KWR-2F	BWROTP 0f	BWOTP 1f

	    SEQ_COMMAND(0X50, 0x10, 0x07),

	    SEQ_COMMAND(0x04), //POWER ON
	    SEQ_DELAY(100),
	    SEQ_BUSY,          //waiting for the electronic paper IC to release the idle signal

	    SEQ_COMMAND(0x06, 0x27, 0x27, 0x18, 0x17), //Booster Soft Start

	    SEQ_COMMAND(0xE0, 0x02),
	    SEQ_COMMAND(0xE5, 0x5F),
	    SEQ_END
	};
	DEV_Sequence(seq, &EPD_Ops);
	
    return 0;
}

/******************************************************************************
function :	Clear screen
parameter:
******************************************************************************/
void EPD_7IN5_V2_GRAY_Clear(void)
{
    UWORD Width, Height;
    Width =(EPD_7IN5_V2_GRAY_WIDTH % 8 == 0)?(EPD_7IN5_V2_GRAY_WIDTH / 8 ):(EPD_7IN5_V2_GRAY_WIDTH / 8 + 1);
    Height = EPD_7IN5_V2_GRAY_HEIGHT;
    UBYTE image[EPD_7IN5_V2_GRAY_WIDTH / 8] = {0x00};

    UWORD i;
    EPD_SendCommand(0x10);
    for(i=0; i<Width; i++) {
        image[i] = 0xFF;
    }
    for(i=0; i<Height; i++)
    {
        EPD_SendData2(image, Width);
    }

    EPD_SendCommand(0x13);
    for(i=0; i<Width; i++) {
        image[i] = 0x00;
    }
    for(i=0; i<Height; i++)
    {
        EPD_SendData2(image, Width);
    }
    
    EPD_7IN5_V2_GRAY_TurnOnDisplay();
}

void EPD_7IN5_V2_GRAY_ClearBlack(void)
{
    UWORD Width, Height;
    Width =(EPD_7IN5_V2_GRAY_WIDTH % 8 == 0)?(EPD_7IN5_V2_GRAY_WIDTH / 8 ):(EPD_7IN5_V2_GRAY_WIDTH / 8 + 1);
    Height = EPD_7IN5_V2_GRAY_HEIGHT;
    UBYTE image[EPD_7IN5_V2_GRAY_WIDTH / 8] = {0x00};

    UWORD i;
    EPD_SendCommand(0x10);
    for(i=0; i<Width; i++) {
        image[i] = 0x00;
    }
    for(i=0; i<Height; i++)
    {
        EPD_SendData2(image, Width);
    }

    EPD_SendCommand(0x13);
    for(i=0; i<Width; i++) {
        image[i] = 0xFF;
    }
    for(i=0; i<Height; i++)
    {
        EPD_SendData2(image, Width);
    }
    
    EPD_7IN5_V2_GRAY_TurnOnDisplay();
}

/******************************************************************************
function :	Sends the image buffer in RAM to e-Paper and displays
parameter:
******************************************************************************/
void EPD_7IN5_V2_GRAY_Display(UBYTE *blackimage)
{
    UDOUBLE Width, Height;
    Width =(EPD_7IN5_V2_GRAY_WIDTH % 8 == 0)?(EPD_7IN5_V2_GRAY_WIDTH / 8 ):(EPD_7IN5_V2_GRAY_WIDTH / 8 + 1);
    Height = EPD_7IN5_V2_GRAY_HEIGHT;
	
    EPD_SendCommand(0x10);
    for (UDOUBLE j = 0; j < Height; j++) {
        EPD_SendData2((UBYTE *)(blackimage+j*Width), Width);
    }

    EPD_SendCommand(0x13);
    for (UDOUBLE j = 0; j < Height; j++) {
        for (UDOUBLE i = 0; i < Width; i++) {
            blackimage[i + j * Width] = ~blackimage[i + j * Width];
        }
    }
    for (UDOUBLE j = 0; j < Height; j++) {
        EPD_SendData2((UBYTE *)(blackimage+j*Width), Width);
    }
    EPD_7IN5_V2_GRAY_TurnOnDisplay();
}

void EPD_7IN5_V2_GRAY_Display_Part(UBYTE *blackimage,UDOUBLE x_start, UDOUBLE y_start, UDOUBLE x_end, UDOUBLE y_end)
{
    UDOUBLE Width, Height;
    Width =((x_end - x_start) % 8 == 0)?((x_end - x_start) / 8 ):((x_end - x_start) / 8 + 1);
    Height = y_end - y_start;

    static const UBYTE seq[] = {
        SEQ_COMMAND(0x50, 0xA9, 0x07),

        SEQ_COMMAND(0x91), //This command makes the display enter partial mode
        SEQ_COMMAND(0x90), //resolution setting
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_Ops);
	EPD_SendData (x_start/256);
	EPD_SendData (x_start%256);   //x-start    

	EPD_SendData (x_end/256);		
	EPD_SendData (x_end%256-1);  //x-end	

	EPD_SendData (y_start/256);  //
	EPD_SendData (y_start%256);   //y-start    

	EPD_SendData (y_end/256);		
	EPD_SendData (y_end%256-1);  //y-end
	EPD_SendData (0x01);
    
    EPD_SendCommand(0x13);
    for (UDOUBLE j = 0; j < Height; j++) {
        EPD_SendData2((UBYTE *)(blackimage+j*Width), Width);
    }
    EPD_7IN5_V2_GRAY_TurnOnDisplay();
}

/* FrameOS: a gray's two bits go one to each plane, inverted: its low bit to
 * 0x10, its high bit to 0x13 (white 3 is 0 and 0, black 0 is 1 and 1). The
 * vendor's bytes, sent a row at a time instead of a byte at a time. A NULL
 * picture is white. */
static void EPD_SendPlane_4Gray(UBYTE Reg, const UBYTE *Image, UBYTE Shift)
{
    UBYTE row[EPD_7IN5_V2_GRAY_WIDTH / 8] = {0x00};
    UDOUBLE i, j, k;

    EPD_SendCommand(Reg);
    for(j=0; j<EPD_7IN5_V2_GRAY_HEIGHT; j++) {
        if(Image != NULL) {
            for(i=0; i<sizeof(row); i++) {
                UWORD pixels = (UWORD)~((Image[0] << 8) | Image[1]) >> Shift;
                UBYTE plane = 0;
                for(k=0; k<8; k++)
                    plane |= ((pixels >> (2 * k)) & 1) << k;
                row[i] = plane;
                Image += 2;
            }
        }
        EPD_SendData2(row, sizeof(row));
    }
}

void EPD_7IN5_V2_GRAY_Display_4Gray(const UBYTE *Image)
{
    EPD_SendPlane_4Gray(0x10, Image, 0);
    EPD_SendPlane_4Gray(0x13, Image, 1);
    EPD_7IN5_V2_GRAY_TurnOnDisplay();
}

/* FrameOS: white after Init_4Gray. The black and white Clear's planes are a
 * light gray on the gray waveform. */
void EPD_7IN5_V2_GRAY_4Gray_Clear(void)
{
    EPD_7IN5_V2_GRAY_Display_4Gray(NULL);
}


/******************************************************************************
function :	Enter sleep mode
parameter:
******************************************************************************/
void EPD_7IN5_V2_GRAY_Sleep(void)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x50, 0XF7),
        SEQ_COMMAND(0X02),       //power off
        SEQ_BUSY,
        SEQ_COMMAND(0X07, 0xA5), //deep sleep
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_Ops);
}
