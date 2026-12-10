/*****************************************************************************
* | File      	:   EPD_5in65f.c
* | Author      :   Waveshare team
* | Function    :   5.65inch e-paper
* | Info        :
*----------------
* |	This version:   V1.0
* | Date        :   2020-07-07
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
#include "EPD_5in65f.h"
#include "stdlib.h"

/******************************************************************************
function:
		hardware reset
******************************************************************************/
static void EPD_5IN65F_Reset(void)
{
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(200);
    DEV_Digital_Write(EPD_RST_PIN, 0);
    DEV_Delay_ms(2);
    DEV_Digital_Write(EPD_RST_PIN, 1);
    DEV_Delay_ms(200);
}

/******************************************************************************
function:
		send Command
******************************************************************************/
static void EPD_5IN65F_SendCommand(UBYTE Reg)
{
    DEV_Digital_Write(EPD_DC_PIN, 0);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Reg);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function:
		send data
******************************************************************************/
static void EPD_5IN65F_SendData(UBYTE Data)
{
    DEV_Digital_Write(EPD_DC_PIN, 1);
    DEV_Digital_Write(EPD_CS_PIN, 0);
    DEV_SPI_WriteByte(Data);
    DEV_Digital_Write(EPD_CS_PIN, 1);
}

/******************************************************************************
function:
		io busy
******************************************************************************/
static void EPD_5IN65F_BusyHigh(void)// If BUSYN=0 then waiting
{
	Debug("BusyHigh \r\n");
    UDOUBLE busy_wait_ms = 0;
    while(!(DEV_Digital_Read(EPD_BUSY_PIN))) {
        if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
            Debug("e-Paper busy timeout\r\n");
            break;
        }
        DEV_Delay_ms(1);
        busy_wait_ms += 1;
    }
	Debug("BusyHigh Release \r\n");
}

static void EPD_5IN65F_BusyLow(void)// If BUSYN=1 then waiting
{
	Debug("BusyLow \r\n");
    UDOUBLE busy_wait_ms = 0;
    while(DEV_Digital_Read(EPD_BUSY_PIN)) {
        if (busy_wait_ms >= EPD_BUSY_TIMEOUT_MS) {
            Debug("e-Paper busy timeout\r\n");
            break;
        }
        DEV_Delay_ms(1);
        busy_wait_ms += 1;
    }
	Debug("BusyLow Release \r\n");
}

static const DEV_SequenceOps EPD_5IN65F_Ops = { EPD_5IN65F_SendCommand, EPD_5IN65F_SendData, EPD_5IN65F_BusyHigh };

/******************************************************************************
function:
		module init
******************************************************************************/
void EPD_5IN65F_Init(void)
{
	EPD_5IN65F_Reset();
    static const UBYTE seq[] = {
        SEQ_BUSY,
        SEQ_COMMAND(0x00, 0xEF, 0x08),
        SEQ_COMMAND(0x01, 0x37, 0x00, 0x23, 0x23),
        SEQ_COMMAND(0x03, 0x00),
        SEQ_COMMAND(0x06, 0xC7, 0xC7, 0x1D),
        SEQ_COMMAND(0x30, 0x39),
        SEQ_COMMAND(0x41, 0x00),
        SEQ_COMMAND(0x50, 0x37),
        SEQ_COMMAND(0x60, 0x22),
        SEQ_COMMAND(0x61, 0x02, 0x58, 0x01, 0xC0),
        SEQ_COMMAND(0xE3, 0xAA),
        SEQ_DELAY(100),
        SEQ_COMMAND(0x50, 0x37),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_5IN65F_Ops);
}

/******************************************************************************
function:
		clear display
******************************************************************************/
void EPD_5IN65F_Clear(UBYTE color)
{
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x61, 0x02, 0x58, 0x01, 0xC0), //Set Resolution setting
        SEQ_COMMAND(0x10),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_5IN65F_Ops);
    for(int i=0; i<EPD_5IN65F_HEIGHT; i++) {
        for(int j=0; j<EPD_5IN65F_WIDTH/2; j++)
            EPD_5IN65F_SendData((color<<4)|color);
    }
    static const UBYTE seq2[] = {
        SEQ_COMMAND(0x04), //0x04
        SEQ_BUSY,
        SEQ_COMMAND(0x12), //0x12
        SEQ_BUSY,
        SEQ_COMMAND(0x02), //0x02
        SEQ_END
    };
    DEV_Sequence(seq2, &EPD_5IN65F_Ops);
    EPD_5IN65F_BusyLow();
    DEV_Delay_ms(500);
}

/******************************************************************************
function:
		refresh display
******************************************************************************/
void EPD_5IN65F_Display(const UBYTE *image)
{
    unsigned long i, j;
	// UBYTE k = 0;
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x61, 0x02, 0x58, 0x01, 0xC0), //Set Resolution setting
        SEQ_COMMAND(0x10),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_5IN65F_Ops);
    for(i=0; i<EPD_5IN65F_HEIGHT; i++) {
        for(j=0; j<EPD_5IN65F_WIDTH/2; j++) {
            EPD_5IN65F_SendData(image[j+((EPD_5IN65F_WIDTH/2)*i)]);
			/* print image to array
			printf("0x%x, ", image[j+((EPD_5IN65F_WIDTH/2)*i)]);
			k++;
			if(k == 16) {
				printf("\n");
				k = 0;
			}
			*/
		}
	}
    static const UBYTE seq2[] = {
        SEQ_COMMAND(0x04), //0x04
        SEQ_BUSY,
        SEQ_COMMAND(0x12), //0x12
        SEQ_BUSY,
        SEQ_COMMAND(0x02), //0x02
        SEQ_END
    };
    DEV_Sequence(seq2, &EPD_5IN65F_Ops);
    EPD_5IN65F_BusyLow();
	DEV_Delay_ms(200);
}

void EPD_5IN65F_Display_part(const UBYTE *image, UWORD xstart, UWORD ystart, 
								UWORD image_width, UWORD image_heigh)
{
    unsigned long i, j;
	// UBYTE k = 0;
    static const UBYTE seq[] = {
        SEQ_COMMAND(0x61, 0x02, 0x58, 0x01, 0xC0), //Set Resolution setting
        SEQ_COMMAND(0x10),
        SEQ_END
    };
    DEV_Sequence(seq, &EPD_5IN65F_Ops);
    for(i=0; i<EPD_5IN65F_HEIGHT; i++) {
        for(j=0; j< EPD_5IN65F_WIDTH/2; j++) {
			if(i<image_heigh+ystart && i>=ystart && j<(image_width+xstart)/2 && j>=xstart/2) {
				EPD_5IN65F_SendData(image[(j-xstart/2) + (image_width/2*(i-ystart))]);
				// printf("0x%x, ", image[j+((EPD_5IN65F_WIDTH/2)*i)]);
				// k++;
				// if(k == 16) {
					// printf("\r\n");
					// k = 0;
				// }
			}
			else {
				EPD_5IN65F_SendData(0x11);
			}
		}
    }
    static const UBYTE seq2[] = {
        SEQ_COMMAND(0x04), //0x04
        SEQ_BUSY,
        SEQ_COMMAND(0x12), //0x12
        SEQ_BUSY,
        SEQ_COMMAND(0x02), //0x02
        SEQ_END
    };
    DEV_Sequence(seq2, &EPD_5IN65F_Ops);
    EPD_5IN65F_BusyLow();
	DEV_Delay_ms(200);
	
}

/******************************************************************************
function:
		Sleep
******************************************************************************/
void EPD_5IN65F_Sleep(void)
{
    DEV_Delay_ms(100);
    EPD_5IN65F_SendCommand(0x07);
    EPD_5IN65F_SendData(0xA5);
    DEV_Delay_ms(100);
	DEV_Digital_Write(EPD_RST_PIN, 0); // Reset
}

