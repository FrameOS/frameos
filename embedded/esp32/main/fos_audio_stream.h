/*
 * What a sound's bytes are and where they come from (docs/audio.md "ESP32"):
 * a URL taken apart, the HTTP request a radio is asked with, the answer's
 * head read as it comes (an Icecast's "HTTP/1.0 200 OK" and a SHOUTcast's
 * "ICY 200 OK" alike), the ICY metadata a station puts between its audio
 * bytes (the title playing now), the first stream a playlist names (.pls,
 * .m3u), and which decoder a sound needs, from its type, its name or its
 * first bytes.
 *
 * Pure C, no allocation, nothing of ESP-IDF: tests/test_fos_audio_stream.c
 * feeds every reader a byte at a time and whole.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* ------------------------------------------------------------ the codecs */

typedef enum {
    FOS_AUDIO_CODEC_UNKNOWN = 0,
    FOS_AUDIO_CODEC_MP3,      /* MPEG audio (minimp3: Layer III alone, MP1 and MP2 refused at their first frame) */
    FOS_AUDIO_CODEC_AAC,      /* AAC in ADTS frames (a radio's audio/aacp) */
    FOS_AUDIO_CODEC_WAV,      /* RIFF WAVE: PCM, or IMA ADPCM (fos_wav.h) */
    FOS_AUDIO_CODEC_PLAYLIST, /* a .pls or .m3u that names the stream */
    FOS_AUDIO_CODEC_HLS,      /* an HLS playlist of segments: not played */
    FOS_AUDIO_CODEC_OTHER,    /* Ogg, FLAC, MP4 / M4A, ...: not played */
} fos_audio_codec_t;

const char *fos_audio_codec_name(fos_audio_codec_t codec);
/* A Content-Type (parameters and case ignored); UNKNOWN when it says nothing
 * (application/octet-stream, none). */
fos_audio_codec_t fos_audio_codec_of_type(const char *content_type);
/* A path's or a URL's extension (its query and fragment ignored). */
fos_audio_codec_t fos_audio_codec_of_path(const char *path);
/* The first bytes: an ID3 tag or an MPEG frame header is MP3, an ADTS
 * header AAC, "RIFF....WAVE" a WAV, a playlist's first word a playlist.
 * UNKNOWN when `len` is too short to say. */
fos_audio_codec_t fos_audio_codec_sniff(const uint8_t *data, size_t len);

/* ----------------------------------------------------------------- URLs */

#define FOS_AUDIO_HOST_MAX 128
#define FOS_AUDIO_PATH_MAX 768
#define FOS_AUDIO_URL_MAX (FOS_AUDIO_PATH_MAX + FOS_AUDIO_HOST_MAX + 16)

typedef struct {
    bool tls;                       /* https */
    char host[FOS_AUDIO_HOST_MAX];  /* as written, brackets of an IPv6 literal kept */
    int port;                       /* 80 / 443 when not written */
    char path[FOS_AUDIO_PATH_MAX];  /* from the first '/', query included, no fragment; "/" when none */
} fos_audio_url_t;

/* http:// or https:// only; false for anything else or a part too long. */
bool fos_audio_url_parse(const char *url, fos_audio_url_t *out);

/* A Location or a playlist's entry (`ref`) against the URL it came from:
 * absolute, scheme-relative ("//host/x"), absolute path or relative. False
 * when the result is too long or not http(s). */
bool fos_audio_url_join(const char *base, const char *ref, char *out, size_t cap);

/* The request: HTTP/1.0 (no chunked answer), the ICY metadata asked for,
 * `range_from` > 0 a Range from that byte. The length written, or -1 when
 * `cap` is too small. */
int fos_audio_http_request(const fos_audio_url_t *url, long long range_from, char *out, size_t cap);

/* ------------------------------------------------- the answer's head */

#define FOS_AUDIO_HEAD_LINE_MAX 800
#define FOS_AUDIO_HEAD_LINES_MAX 64

typedef struct {
    int status;                    /* 0 until the status line is read */
    bool icy;                      /* the status line was SHOUTcast's "ICY 200 OK" */
    long long content_length;      /* -1 when not said */
    uint32_t metaint;              /* icy-metaint: audio bytes between metadata blocks, 0 none */
    int bitrate_kbps;              /* icy-br, 0 when not said */
    bool chunked;                  /* Transfer-Encoding: chunked (a server that ignores HTTP/1.0) */
    char content_type[64];
    char location[FOS_AUDIO_URL_MAX];
    char name[96];                 /* icy-name: the station's own name */
    bool done;                     /* the empty line came: what follows is the body */
    bool bad;                      /* not an HTTP or ICY answer, or a head of too many lines */
    char line[FOS_AUDIO_HEAD_LINE_MAX];
    size_t line_len;
    int lines;
} fos_audio_http_head_t;

void fos_audio_http_head_init(fos_audio_http_head_t *head);
/* Bytes of the answer, from its first: how many were the head's. Once
 * `done` (or `bad`) it takes no more, and the rest of `data` is the body. */
size_t fos_audio_http_head_feed(fos_audio_http_head_t *head, const uint8_t *data, size_t len);

/* ------------------------------------------------------- ICY metadata */

/* A metadata block is at most 255 x 16 bytes. */
#define FOS_AUDIO_ICY_BLOCK_MAX 4080
#define FOS_AUDIO_TITLE_MAX 256

typedef struct {
    uint32_t metaint;   /* 0: no metadata, every byte is audio */
    uint32_t until;     /* audio bytes before the next length byte */
    uint32_t meta_left; /* bytes of the block still to come */
    uint32_t meta_len;
    bool in_meta;
    char block[FOS_AUDIO_ICY_BLOCK_MAX + 1];
    char title[FOS_AUDIO_TITLE_MAX]; /* StreamTitle, as UTF-8 */
    uint32_t titles;                 /* moves with each new title */
} fos_audio_icy_t;

void fos_audio_icy_init(fos_audio_icy_t *icy, uint32_t metaint);
/* The body's bytes in, in place: the metadata taken out (the audio moved to
 * the front of `data`) and read. Returns the audio bytes left in `data`. */
size_t fos_audio_icy_feed(fos_audio_icy_t *icy, uint8_t *data, size_t len);

/* The StreamTitle of one metadata block ("StreamTitle='A - B';StreamUrl='';"),
 * as UTF-8, into `out`. False when the block has none. */
bool fos_audio_icy_title(const char *block, size_t len, char *out, size_t cap);

/* Text a station or a tag wrote, as UTF-8: what is UTF-8 already stays, any
 * other byte is read as Latin-1; control characters are dropped and white
 * space at the ends trimmed. The length written. */
size_t fos_audio_text_utf8(const uint8_t *in, size_t len, char *out, size_t cap);

/* ------------------------------------------------------------ playlists */

typedef enum {
    FOS_PLAYLIST_NONE = 0, /* no stream in it */
    FOS_PLAYLIST_URL,      /* `out` is the first stream it names */
    FOS_PLAYLIST_HLS,      /* HLS: segments, which this frame does not play */
} fos_playlist_t;

/* A .pls (File1=...) or .m3u / .m3u8 (the first line that is no comment),
 * its entry joined to `base` (the playlist's own URL). */
fos_playlist_t fos_audio_playlist_first(const char *text, size_t len, const char *base, char *out, size_t cap);
