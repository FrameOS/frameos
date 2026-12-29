/*
 * A child process held to the frame's Local network access: see
 * fos_net_guard.h for what this is for.
 *
 * How it holds. The caller (a short-lived process that is about to exec
 * ffmpeg) installs a seccomp filter that returns SECCOMP_RET_USER_NOTIF for
 * the calls that name a peer: connect, sendto with an address, sendmsg and
 * sendmmsg. The filter's listener goes to a supervisor forked here; the
 * caller then execs, so the program it becomes keeps its pid, its pipes and
 * its signals, and nothing in the runtime that starts or stops it changes.
 * For each such call the supervisor reads the address out of the caller's
 * memory, asks, and answers "go on" (the kernel then runs the call as it
 * was) or EACCES.
 *
 * What it does not claim. "Go on" re-reads the address in the kernel, so a
 * program that rewrites it from a second thread in between gets past: this
 * holds a trusted program (ffmpeg) that untrusted data (a URL, a redirect, a
 * DNS answer) steers, not hostile code. Hostile code in the child has the
 * frame's user already.
 *
 * Everything the supervisor reads is a fixed-size struct of plain values.
 * The kernel's names and structs are written out below because a cross
 * toolchain's kernel headers can be older (4.x) than the kernel a frame
 * runs: the numbers are the kernel's ABI and do not change.
 */
#define _GNU_SOURCE

#include "fos_net_guard.h"

#include <errno.h>

#if defined(__linux__) && !defined(__ANDROID__)

#include <arpa/inet.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <netinet/in.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/uio.h>
#include <unistd.h>

#if defined(__x86_64__) && !defined(__ILP32__)
#define GUARD_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#ifndef AUDIT_ARCH_AARCH64
#define AUDIT_ARCH_AARCH64 (183 | 0x80000000U | 0x40000000U)
#endif
#define GUARD_ARCH AUDIT_ARCH_AARCH64
#elif defined(__arm__) && defined(__ARM_EABI__) && defined(__ARMEL__)
#define GUARD_ARCH AUDIT_ARCH_ARM
#elif defined(__riscv) && __riscv_xlen == 64
#ifndef AUDIT_ARCH_RISCV64
#define AUDIT_ARCH_RISCV64 (243 | 0x80000000U | 0x40000000U)
#endif
#define GUARD_ARCH AUDIT_ARCH_RISCV64
#endif

#endif /* linux */

#ifdef GUARD_ARCH

/* ---- the kernel's ABI (include/uapi/linux/seccomp.h, Linux 5.0 and 5.5) -- */

#define GUARD_SET_MODE_FILTER 1
#define GUARD_FILTER_FLAG_NEW_LISTENER (1UL << 3)
#define GUARD_RET_USER_NOTIF 0x7fc00000U
#define GUARD_NOTIF_FLAG_CONTINUE (1UL << 0)

struct guard_notif {
    uint64_t id;
    uint32_t pid;
    uint32_t flags;
    struct seccomp_data data;
};

struct guard_notif_resp {
    uint64_t id;
    int64_t val;
    int32_t error;
    uint32_t flags;
};

#define GUARD_IOCTL_RECV _IOWR('!', 0, struct guard_notif)
#define GUARD_IOCTL_SEND _IOWR('!', 1, struct guard_notif_resp)
/* Written as a read until Linux 5.17, which takes both. */
#define GUARD_IOCTL_ID_VALID _IOW('!', 2, uint64_t)
#define GUARD_IOCTL_ID_VALID_OLD _IOR('!', 2, uint64_t)

/* System calls a toolchain's headers may not name yet. Both have one number
 * on every machine. */
#define GUARD_SYS_IO_URING_SETUP 425
#define GUARD_SYS_CLOSE_RANGE 436
/* connect's other door, where there is one: 32-bit ARM. */
#if defined(SYS_socketcall)
#define GUARD_SYS_SOCKETCALL SYS_socketcall
#elif defined(__arm__)
#define GUARD_SYS_SOCKETCALL 102
#endif

#ifndef PR_SET_NO_NEW_PRIVS
#define PR_SET_NO_NEW_PRIVS 38
#endif
#ifndef PR_SET_PTRACER
#define PR_SET_PTRACER 0x59616d61
#endif

/* The two halves of a 64-bit argument, as the filter (32 bits at a load)
 * reads them. */
#if __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
#define ARG_LOW(n) (offsetof(struct seccomp_data, args[n]))
#define ARG_HIGH(n) (offsetof(struct seccomp_data, args[n]) + 4)
#else
#define ARG_LOW(n) (offsetof(struct seccomp_data, args[n]) + 4)
#define ARG_HIGH(n) (offsetof(struct seccomp_data, args[n]))
#endif

#define REFUSE(code) BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ((code) & SECCOMP_RET_DATA))
#define NOTIFY BPF_STMT(BPF_RET | BPF_K, GUARD_RET_USER_NOTIF)
#define ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
/* The next statement only for this system call. */
#define FOR_CALL(nr) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (nr), 0, 1)

static int install_filter(void)
{
    struct sock_filter filter[] = {
        /* Another machine's system calls (a 32-bit program on a 64-bit
         * kernel) have other numbers: none of them runs. */
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, GUARD_ARCH, 1, 0),
        REFUSE(EPERM),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
        /* x32: the same calls under numbers from 0x40000000 up. */
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000U, 0, 1),
        REFUSE(EPERM),
#endif
        FOR_CALL(SYS_connect),
        NOTIFY,
        FOR_CALL(SYS_sendmsg),
        NOTIFY,
        FOR_CALL(SYS_sendmmsg),
        NOTIFY,
#ifdef GUARD_SYS_SOCKETCALL
        /* No libc uses it while the direct calls answer, and one that falls
         * back to it when they say ENOSYS (the supervisor gone) must not get
         * through. */
        FOR_CALL(GUARD_SYS_SOCKETCALL),
        REFUSE(EPERM),
#endif
        /* A ring connects without a system call the filter sees. */
        FOR_CALL(GUARD_SYS_IO_URING_SETUP),
        REFUSE(ENOSYS),
        /* sendto: only with an address (a connected socket's send, and
         * every recv-side call, is not asked about). */
#if __SIZEOF_POINTER__ == 4
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_sendto, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, ARG_LOW(4)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0),
        NOTIFY,
        ALLOW,
#else
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_sendto, 0, 5),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, ARG_LOW(4)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, 2),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, ARG_HIGH(4)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0),
        NOTIFY,
        ALLOW,
#endif
    };
    struct sock_fprog program = {
        .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
        .filter = filter,
    };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -errno;
    long listener = syscall(SYS_seccomp, GUARD_SET_MODE_FILTER, GUARD_FILTER_FLAG_NEW_LISTENER, &program);
    if (listener < 0) return -errno;
    return (int)listener;
}

/* `size` bytes of `pid`'s memory at `at`. */
static int peek(pid_t pid, uint64_t at, void *into, size_t size)
{
    struct iovec local = {.iov_base = into, .iov_len = size};
    struct iovec remote = {.iov_base = (void *)(uintptr_t)at, .iov_len = size};
    ssize_t got = process_vm_readv(pid, &local, 1, &remote, 1, 0);
    if (got == (ssize_t)size) return 1;
    if (got >= 0) return 0;
    /* A kernel built without CONFIG_CROSS_MEMORY_ATTACH, or a container
     * whose own filter has no process_vm_readv: the same read by file. */
    char path[40];
    snprintf(path, sizeof(path), "/proc/%ld/mem", (long)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    got = pread(fd, into, size, (off_t)at);
    close(fd);
    return got == (ssize_t)size;
}

/* Is the call the notification was for still waiting? (Its process may be
 * gone and its pid another's, whose memory was then what peek read.) */
static int still_waiting(int listener, uint64_t id)
{
    if (ioctl(listener, GUARD_IOCTL_ID_VALID, &id) == 0) return 1;
    if (errno != EINVAL && errno != ENOTTY) return 0;
    return ioctl(listener, GUARD_IOCTL_ID_VALID_OLD, &id) == 0;
}

/* A pointer or a length as the held program passed it: on a 32-bit machine
 * the low word (what is above it in a 64-bit kernel's copy is not the
 * program's). */
static uint64_t word(uint64_t value)
{
#if __SIZEOF_POINTER__ == 4
    return value & 0xffffffffU;
#else
    return value;
#endif
}

/* The held program's memory could not be read (a system that lets nobody
 * read another process): said through `ask`, which answers no. */
static int unreadable(fos_net_guard_ask_t ask)
{
    (void)ask("", -1);
    return 0;
}

/* The address at `at` in `pid`: 1 to go on, 0 to refuse. */
static int address_allowed(int listener, const struct guard_notif *req, uint64_t at, uint64_t length,
                           fos_net_guard_ask_t ask)
{
    union {
        struct sockaddr any;
        struct sockaddr_in v4;
        struct sockaddr_in6 v6;
    } addr;
    at = word(at);
    length = word(length);
    /* No address: a connected socket's send. One too short to say its
     * family the kernel refuses by itself. */
    if (at == 0 || length < sizeof(addr.any.sa_family)) return 1;
    size_t size = length < sizeof(addr) ? (size_t)length : sizeof(addr);
    memset(&addr, 0, sizeof(addr));
    if (!peek((pid_t)req->pid, at, &addr, size)) return unreadable(ask);
    if (!still_waiting(listener, req->id)) return 0;
    char text[INET6_ADDRSTRLEN] = "";
    int port = 0;
    if (addr.any.sa_family == AF_INET) {
        if (size < sizeof(addr.v4)) return 0;
        if (inet_ntop(AF_INET, &addr.v4.sin_addr, text, sizeof(text)) == NULL) return 0;
        port = ntohs(addr.v4.sin_port);
    } else if (addr.any.sa_family == AF_INET6) {
        if (size < sizeof(addr.v6)) return 0;
        if (inet_ntop(AF_INET6, &addr.v6.sin6_addr, text, sizeof(text)) == NULL) return 0;
        port = ntohs(addr.v6.sin6_port);
    } else if (addr.any.sa_family == AF_UNSPEC && req->data.nr != SYS_connect) {
        return 0; /* a send to family 0: Linux takes the rest for IPv4 */
    } else {
        /* Not the network: a local socket (the resolver's daemon), netlink
         * (the libc asking which addresses this machine has), a connect
         * to AF_UNSPEC (a socket let go of its peer). */
        return 1;
    }
    return ask(text, port) != 0;
}

/* How many headers of one sendmmsg are looked at; a call with more is
 * refused (the libc's resolver sends two, ffmpeg none). */
#define GUARD_MMSG_MAX 16

static int call_allowed(int listener, const struct guard_notif *req, fos_net_guard_ask_t ask)
{
    uint64_t args[6];
    for (int i = 0; i < 6; i++) args[i] = (uint64_t)req->data.args[i];
    int nr = req->data.nr;
    if (nr == SYS_connect) return address_allowed(listener, req, args[1], args[2], ask);
    if (nr == SYS_sendto) return address_allowed(listener, req, args[4], args[5], ask);
    if (nr == SYS_sendmsg) {
        struct msghdr header;
        if (!peek((pid_t)req->pid, word(args[1]), &header, sizeof(header))) return unreadable(ask);
        return address_allowed(listener, req, (uint64_t)(uintptr_t)header.msg_name, header.msg_namelen, ask);
    }
    if (nr == SYS_sendmmsg) {
        uint64_t count = args[2] & 0xffffffffU;
        if (count > GUARD_MMSG_MAX) return 0;
        for (uint64_t i = 0; i < count; i++) {
            struct mmsghdr header;
            if (!peek((pid_t)req->pid, word(args[1]) + i * sizeof(header), &header, sizeof(header)))
                return unreadable(ask);
            if (!address_allowed(listener, req, (uint64_t)(uintptr_t)header.msg_hdr.msg_name,
                                 header.msg_hdr.msg_namelen, ask))
                return 0;
        }
        return 1;
    }
    return 0; /* nothing else is handed over */
}

/* Every descriptor from 3 up but `keep`. */
static void close_others(int keep)
{
    int done = 1;
    if (keep > 3 && syscall(GUARD_SYS_CLOSE_RANGE, 3U, (unsigned)(keep - 1), 0U) != 0) done = 0;
    if (syscall(GUARD_SYS_CLOSE_RANGE, (unsigned)(keep < 3 ? 3 : keep + 1), ~0U, 0U) != 0) done = 0;
    if (done) return;
    /* A kernel before 5.9. */
    long limit = sysconf(_SC_OPEN_MAX);
    if (limit < 0 || limit > 65536) limit = 65536;
    for (int fd = 3; fd < (int)limit; fd++)
        if (fd != keep) close(fd);
}

static void supervise(int listener, pid_t held, fos_net_guard_ask_t ask)
{
    /* Gone with the process it answers for, and only then: a signal meant
     * for that process's group must not leave it with nobody to ask. */
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    if (getppid() != held) _exit(0);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGINT, SIG_IGN);
    signal(SIGTERM, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    /* None of the held program's pipes but its stderr, where a refusal is
     * said: a reader of the others must see them end when that program
     * does. */
    int null = open("/dev/null", O_RDWR);
    for (int fd = 0; fd < 2; fd++)
        if (fd != listener && null >= 0) dup2(null, fd);
    close_others(listener);

    for (;;) {
        struct guard_notif req;
        struct guard_notif_resp resp;
        memset(&req, 0, sizeof(req));
        memset(&resp, 0, sizeof(resp));
        if (ioctl(listener, GUARD_IOCTL_RECV, &req) != 0) {
            if (errno == EINTR || errno == ENOENT) continue; /* ENOENT: the caller was killed while waiting */
            _exit(0);
        }
        resp.id = req.id;
        if (call_allowed(listener, &req, ask)) {
            resp.flags = GUARD_NOTIF_FLAG_CONTINUE;
        } else {
            resp.error = -EACCES;
        }
        if (ioctl(listener, GUARD_IOCTL_SEND, &resp) != 0 && errno == EINVAL && resp.flags != 0) {
            /* A kernel before 5.5 has no "go on": nothing goes. */
            resp.flags = 0;
            resp.error = -EACCES;
            ioctl(listener, GUARD_IOCTL_SEND, &resp);
        }
    }
}

int fos_net_guard_hold(fos_net_guard_ask_t ask)
{
    if (ask == NULL) return -EINVAL;
    pid_t held = getpid();
    int listener = install_filter();
    if (listener < 0) return listener;
    pid_t supervisor = fork();
    if (supervisor < 0) {
        int failed = -errno;
        close(listener);
        return failed;
    }
    if (supervisor == 0) {
        supervise(listener, held, ask);
        _exit(0);
    }
    /* Where only a process's ancestors may read its memory (Yama's
     * ptrace_scope 1), the supervisor is named as one that may. It stays
     * named over the exec. */
    prctl(PR_SET_PTRACER, (unsigned long)supervisor, 0, 0, 0);
    close(listener);
    return 0;
}

int fos_net_guard_built(void)
{
    return 1;
}

#else /* no filter for this system */

int fos_net_guard_hold(fos_net_guard_ask_t ask)
{
    (void)ask;
    return -ENOSYS;
}

int fos_net_guard_built(void)
{
    return 0;
}

#endif
