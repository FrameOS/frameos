/* docs/audio.md "One read": see fos_relay.h. */
#define _GNU_SOURCE
#include "fos_relay.h"

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define RELAY_CHUNK 65536
#define RELAY_START (1024 * 1024)

struct fos_relay {
    pthread_t thread;
    pthread_mutex_t lock;
    int in_fd, out_fd;
    uint8_t *buf;
    size_t size;           /* the buffer now: it grows, doubled, to `cap` */
    size_t cap, rd, count;
    bool stop, done;
};

/* A full buffer under its cap: twice the size, what is held in order from
 * its start. Only the relay's thread moves the bytes; the lock guards the
 * numbers. */
static void grow(fos_relay_t *r)
{
    size_t size = r->size * 2 > r->cap ? r->cap : r->size * 2;
    if (size <= r->size) return;
    uint8_t *buf = malloc(size);
    if (buf == NULL) return;
    pthread_mutex_lock(&r->lock);
    size_t first = r->count < r->size - r->rd ? r->count : r->size - r->rd;
    memcpy(buf, r->buf + r->rd, first);
    memcpy(buf + first, r->buf, r->count - first);
    free(r->buf);
    r->buf = buf;
    r->size = size;
    r->rd = 0;
    pthread_mutex_unlock(&r->lock);
}

static void *relay_main(void *arg)
{
    fos_relay_t *r = arg;
    bool in_open = true;
    for (;;) {
        pthread_mutex_lock(&r->lock);
        bool stop = r->stop;
        size_t count = r->count;
        pthread_mutex_unlock(&r->lock);
        if (stop) break;
        if (!in_open && count == 0) break;
        if (count == r->size && r->size < r->cap) grow(r);
        struct pollfd fds[2];
        int n = 0, in_at = -1, out_at = -1;
        if (in_open && count < r->size) {
            in_at = n;
            fds[n++] = (struct pollfd){.fd = r->in_fd, .events = POLLIN};
        }
        if (count > 0) {
            out_at = n;
            fds[n++] = (struct pollfd){.fd = r->out_fd, .events = POLLOUT};
        }
        int ready = poll(fds, (nfds_t)n, 100);
        if (ready < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (in_at >= 0 && (fds[in_at].revents & (POLLIN | POLLHUP | POLLERR))) {
            /* Into the free run after what is held. */
            size_t wr = (r->rd + count) % r->size;
            size_t run = r->size - count;
            if (run > r->size - wr) run = r->size - wr;
            if (run > RELAY_CHUNK) run = RELAY_CHUNK;
            ssize_t got = read(r->in_fd, r->buf + wr, run);
            if (got > 0) {
                pthread_mutex_lock(&r->lock);
                r->count += (size_t)got;
                count = r->count;
                pthread_mutex_unlock(&r->lock);
            } else if (got == 0 || (errno != EAGAIN && errno != EINTR)) {
                in_open = false;
            }
        }
        if (out_at >= 0 && (fds[out_at].revents & (POLLOUT | POLLERR | POLLHUP))) {
            if (fds[out_at].revents & (POLLERR | POLLHUP)) break; /* the decoder is gone */
            size_t run = count;
            if (run > r->size - r->rd) run = r->size - r->rd;
            if (run > RELAY_CHUNK) run = RELAY_CHUNK;
            ssize_t put = write(r->out_fd, r->buf + r->rd, run);
            if (put > 0) {
                pthread_mutex_lock(&r->lock);
                r->rd = (r->rd + (size_t)put) % r->size;
                r->count -= (size_t)put;
                pthread_mutex_unlock(&r->lock);
            } else if (put < 0 && errno != EAGAIN && errno != EINTR) {
                break;
            }
        }
    }
    /* The decoder's input ends here: its EOF, once all of it was written. */
    pthread_mutex_lock(&r->lock);
    if (r->out_fd >= 0) {
        close(r->out_fd);
        r->out_fd = -1;
    }
    r->done = true;
    pthread_mutex_unlock(&r->lock);
    return NULL;
}

fos_relay_t *fos_relay_start(int in_fd, int out_fd, size_t cap)
{
    if (cap < RELAY_CHUNK) cap = RELAY_CHUNK;
    size_t size = cap < RELAY_START ? cap : RELAY_START;
    fos_relay_t *r = calloc(1, sizeof(*r));
    if (r != NULL) r->buf = malloc(size);
    if (r == NULL || r->buf == NULL) {
        if (r != NULL) free(r);
        close(in_fd);
        close(out_fd);
        return NULL;
    }
    r->cap = cap;
    r->size = size;
    r->in_fd = in_fd;
    r->out_fd = out_fd;
    fcntl(in_fd, F_SETFL, fcntl(in_fd, F_GETFL) | O_NONBLOCK);
    fcntl(out_fd, F_SETFL, fcntl(out_fd, F_GETFL) | O_NONBLOCK);
    pthread_mutex_init(&r->lock, NULL);
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 64 * 1024);
    int made = pthread_create(&r->thread, &attr, relay_main, r);
    pthread_attr_destroy(&attr);
    if (made != 0) {
        pthread_mutex_destroy(&r->lock);
        close(in_fd);
        close(out_fd);
        free(r->buf);
        free(r);
        return NULL;
    }
    return r;
}

size_t fos_relay_held(fos_relay_t *r)
{
    if (r == NULL) return 0;
    pthread_mutex_lock(&r->lock);
    size_t held = r->count;
    pthread_mutex_unlock(&r->lock);
    return held;
}

int fos_relay_done(fos_relay_t *r)
{
    if (r == NULL) return 1;
    pthread_mutex_lock(&r->lock);
    int done = r->done;
    pthread_mutex_unlock(&r->lock);
    return done;
}

void fos_relay_stop(fos_relay_t *r)
{
    if (r == NULL) return;
    pthread_mutex_lock(&r->lock);
    r->stop = true;
    pthread_mutex_unlock(&r->lock);
    pthread_join(r->thread, NULL);
    close(r->in_fd);
    if (r->out_fd >= 0) close(r->out_fd);
    pthread_mutex_destroy(&r->lock);
    free(r->buf);
    free(r);
}
