/*
 * ESP-IDF implementation of the Waveshare DEV_Config hardware interface.
 *
 * Same API surface as frameos/src/drivers/waveshare/ePaper/DEV_Config.h (the
 * Raspberry Pi / lgpio version), so the vendor EPD_*.c panel drivers compile
 * unmodified. Pins are runtime-configurable via DEV_SetPinConfig — the GPIO
 * remap layer for embedded boards.
 */
#ifndef _DEV_CONFIG_H_
#define _DEV_CONFIG_H_

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "Debug.h"

#define UBYTE   uint8_t
#define UWORD   uint16_t
#define UDOUBLE uint32_t

extern int EPD_RST_PIN;
extern int EPD_DC_PIN;
extern int EPD_CS_PIN;
extern int EPD_CS_M_PIN;
extern int EPD_CS_S_PIN;
extern int EPD_BUSY_PIN;
extern int EPD_PWR_PIN;
extern int EPD_MOSI_PIN;
extern int EPD_SCLK_PIN;
extern int EPD_MISO_PIN;

/* Upper bounds for busy-pin waits (see vendor EPD_WaitUntilIdle loops and
 * the Linux copy of this header, frameos/src/drivers/waveshare/ePaper/
 * DEV_Config.h, which documents them). DEV_Debug.c is shared: the firmware
 * never arms the per-render budget, so EPD_BUSY_TIMEOUT_MS stays the 120 s
 * per-wait cap here. */
#define EPD_BUSY_WAIT_CAP_MS 120000UL
#define EPD_BUSY_RENDER_BUDGET_MS 300000UL
UDOUBLE DEV_Busy_Timeout_Ms(void);
void DEV_Busy_Budget_Begin(void);
void DEV_Busy_Budget_End(void);
int DEV_Busy_Budget_Exhausted(void);
#define EPD_BUSY_TIMEOUT_MS (DEV_Busy_Timeout_Ms())

/* GPIO remap: call before DEV_Module_Init. -1 leaves a pin unchanged
 * (pwr may be -1 permanently = not wired). */
void DEV_SetPinConfig(int rst, int dc, int cs, int cs2, int busy, int sclk, int mosi, int pwr);
/* A controller that answers on MISO (the IT8951, which has no D/C line):
 * the bus comes up with `miso` and the dc pin is left alone. Call after
 * DEV_SetPinConfig, before DEV_Module_Init. */
void DEV_SetReadPin(int miso);
/* The panel's SPI clock in Hz, when its controller takes more than the
 * shared 8 MHz (the IT8951: 20 MHz). Before DEV_Module_Init; 0 = default. */
void DEV_SetSpiClock(int hz);

void DEV_Digital_Write(UWORD Pin, UBYTE Value);
UBYTE DEV_Digital_Read(UWORD Pin);

void DEV_SPI_WriteByte(UBYTE Value);
void DEV_SPI_Write_nByte(uint8_t *pData, uint32_t Len);
/* One 16-bit word out, most significant byte first, and the word clocked in
 * on MISO meanwhile (the IT8951's bus protocol). */
UWORD DEV_SPI_Transfer16(UWORD Value);
/* One word clocked in at `hz`: reads through the GPIO matrix do not survive
 * the clock writes run at (the IT8951's answers came back scrambled at 20 MHz
 * on the reTerminal E1003). */
UWORD DEV_SPI_Read16(int hz);
void DEV_Delay_ms(UDOUBLE xms);
UDOUBLE DEV_Millis(void);

void DEV_SPI_SendData(UBYTE Reg);
void DEV_SPI_SendnData(UBYTE *Reg);
UBYTE DEV_SPI_ReadData();
/* Reads `Len` bytes of register `Reg` off the panel's data line (3-wire),
 * the command sent with D/C low and the answer clocked in with it high, all
 * under one chip select. The bytes read, or -1 when this board cannot read
 * its panel (docs/epaper-waveforms.md). */
int DEV_SPI_ReadRegister(UBYTE Reg, UBYTE *pData, UDOUBLE Len);

UBYTE DEV_Module_Init(void);
void DEV_Module_Exit(void);

/* The panel's SPI bus, shared with an SD card on the same SCK/MOSI (the
 * Seeed reTerminal E-series). DEV_SPI_Bus_Init brings the bus up once, with
 * the card's MISO when it asks first (only the IT8951 reads, and on the
 * E1003 it shares the card's line); 0 on success.
 * DEV_SPI_Bus_Share does that and returns the spi_host_device_t the card's
 * sdspi device joins (-1 when the bus cannot be shared), after which the
 * panel holds the bus for the whole of each refresh (DEV_SPI_Acquire /
 * DEV_SPI_Release around its init-display-sleep sequence), because the
 * vendor drivers drive CS by hand and an SD transaction in between would
 * clock the panel with its CS low. The sdspi driver acquires the bus per
 * transaction of its own, so the two take turns; and the panel lets the bus
 * go for each wait it sleeps through with every chip select high (a busy
 * wait, a waveform: DEV_Delay_ms, fos_bus_share.h), so a card read during a
 * refresh waits a tick, not the refresh. DEV_SPI_Bus_Yields counts those. */
int DEV_SPI_Bus_Init(int miso_pin);
int DEV_SPI_Bus_Share(int miso_pin);
void DEV_SPI_Acquire(void);
void DEV_SPI_Release(void);
uint32_t DEV_SPI_Bus_Yields(void);

/*
 * Structured debug logging for the panel drivers; same contract as the
 * Raspberry Pi DEV_Config.h (frameos/src/drivers/waveshare/ePaper). On
 * ESP-IDF the events go to the console at debug level.
 */
typedef void (*DEV_DebugLogFn)(const char *action, const char *extraJson);
void DEV_SetDebugLog(DEV_DebugLogFn fn);
int DEV_Debug_Enabled(void);
void DEV_Debug_Log(const char *action, const char *extraJson);

/*
 * Errors a driver cannot recover from (busy timeouts). Always printed; on
 * FrameOS/Linux the message is also kept so the Nim side can turn the render
 * into a failed one (DEV_TakeError), on ESP32 it goes to the error log.
 */
void DEV_Error(const char *fmt, ...);
int DEV_TakeError(char *buf, size_t len);

/* Shared diagnostics implemented in DEV_Debug.c (built on the target's
 * DEV_Config). Drivers call these from SendCommand/SendData and around
 * framebuffer transfers so every panel narrates the same way. */
void DEV_Debug_PinStates(char *buf, size_t len);
void DEV_Debug_LogBytes(const char *action, unsigned long totalBytes);
void DEV_Debug_Command(UBYTE reg);
void DEV_Debug_Data(UBYTE data);
void DEV_Debug_DataBulk(const UBYTE *data, uint32_t len);
void DEV_Debug_Preview(const UBYTE *image, unsigned long totalBytes);
/* Poll BUSY until it leaves `busy_level`. Returns 1 if the panel was seen
 * busy and released, 0 if it was never busy, -1 on EPD_BUSY_TIMEOUT_MS
 * (already reported through DEV_Error). Logs start/progress/end events. */
int DEV_Busy_Wait(const char *stage, int busy_level, UDOUBLE poll_ms);

/* A driver's run of constant sends, waits and busy waits, written as a table
 * and read by DEV_Sequence (DEV_Sequence.c, built on the target's DEV_Config):
 * the same calls in the same order, through the driver's own functions.
 * frameos/tools/epd_sequences.py writes them into a driver's source.
 *
 *     static const UBYTE seq[] = {
 *         SEQ_BUSY,
 *         SEQ_COMMAND(0x01, 0xf9, 0x00, 0x00),   // a command and its data
 *         SEQ_DATA(0x05, 0x06),                  // data alone (64 at most)
 *         SEQ_DELAY(100),                        // DEV_Delay_ms(100)
 *         SEQ_END
 *     };
 *     DEV_Sequence(seq, &EPD_xxx_Ops);
 *
 * In the bytes: h below 0x80 is a command (the byte after it) and h data
 * bytes; 0x80 + n is n + 1 data bytes; 0xC0 a wait of the next two bytes in
 * ms, low first; 0xC1 the busy wait; 0xFF the end. */
typedef struct {
    void (*command)(UBYTE value);
    void (*data)(UBYTE value);
    void (*busy)(void);
} DEV_SequenceOps;
void DEV_Sequence(const UBYTE *sequence, const DEV_SequenceOps *ops);
#define SEQ_COMMAND(command, ...) (UBYTE)(sizeof((UBYTE[]){0, ##__VA_ARGS__}) - 1), (command), ##__VA_ARGS__
#define SEQ_DATA(...) (UBYTE)(0x80 + sizeof((UBYTE[]){__VA_ARGS__}) - 1), __VA_ARGS__
#define SEQ_DELAY(ms) 0xC0, (UBYTE)((ms) & 0xFF), (UBYTE)((ms) >> 8)
#define SEQ_BUSY 0xC1
#define SEQ_END 0xFF

#endif
