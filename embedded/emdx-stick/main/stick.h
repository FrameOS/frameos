#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* ------------------------------------------------------------ main.c */

void lg(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
int64_t now_us(void);
bool clock_valid(void);
void local_hms(char *out, size_t n);

/* What the SAMSUNG_E-Paper folder holds. */
enum { FILES_DRAWN = 0, FILES_UPLOADS = 1, FILES_BOTH = 2 };

typedef struct {
    uint32_t w, h, bpp;    /* the generated picture, from the next plug-in */
    uint32_t writable;     /* 0: the stick is write-protected */
    uint32_t cdc;          /* 1: a console beside the disk (from the next boot) */
    uint32_t ready_ms;     /* after a plug-in, "no disk" for this long */
    uint32_t gap_ms;       /* how long a software replug stays unplugged */
    uint32_t auto_min;     /* replug every so many minutes, 0 never */
    uint32_t files;        /* FILES_*, from the next plug-in */
    char loghost[40];      /* where the log lines go over UDP */
} stick_cfg_t;

extern stick_cfg_t C;
extern uint32_t g_boot;
extern uint32_t g_plugs;
void cfg_save(void);
void plugs_save(void);

/* ------------------------------------------------------------ disk.c */

void disk_init(void);
/* A new stick: only while the USB is unplugged. */
void disk_new_volume(void);
/* Called from the USB task's loop: closes quiet read runs, the ready delay. */
void disk_idle(void);
/* Logs what is pending before another event's line. */
void disk_flush(void);
void disk_eject(void);
void disk_insert(void);
void disk_status(char *out, size_t n);
/* A sector as the host would read it (the raw dump route). */
void disk_read(uint32_t lba, uint8_t *out);

/* ------------------------------------------------------------ pics.c */

#define PICS_MAX 8
typedef struct {
    char name[56];
    const uint8_t *data; /* mapped flash */
    uint32_t len;
} pic_t;
void pics_init(void);
uint32_t pics_room(void);
int pics_list(pic_t *out, int max);
/* An upload: begin (NULL or why not), write its bytes in order, end. */
const char *pics_begin(const char *name, uint32_t len);
bool pics_write(const uint8_t *data, uint32_t n);
bool pics_end(void);
bool pics_remove(const char *name);
bool pics_clear(void);

/* ------------------------------------------------------------ draw.c */

#define PALETTE_N 6
extern const uint8_t PALETTE[PALETTE_N][3];
void draw_picture(uint8_t *idx, int w, int h, const char *lines[], int n);
