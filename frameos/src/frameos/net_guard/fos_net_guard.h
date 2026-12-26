/*
 * A child process held to the frame's Local network access, at its connects.
 *
 * A program the runtime starts with a scene's URL (ffmpeg, ffprobe) opens
 * connections the runtime never sees: an HTTP or RTSP redirect, an address
 * resolved a second time. No option of ffmpeg's holds those, in any version,
 * so the hold is the kernel's: a seccomp filter hands every connect and every
 * datagram with an address to a supervisor, which asks the runtime's own
 * rule about the address and lets the call go on or fails it with EACCES.
 *
 * See frameos/net_guard.nim for who calls this and docs/lan-access.md
 * "A child process" for the contract. Linux only; anywhere else the two
 * calls answer -ENOSYS.
 */
#pragma once

#ifdef __cplusplus
extern "C" {
#endif

/* May this process reach `address` (a bare IPv4 or IPv6 literal, as
 * inet_ntop writes it) on `port`? Nonzero for yes. Called in the supervisor,
 * a process of its own: it must not open a connection or send a datagram
 * itself, since it is under the filter it serves. A `port` of -1 asks
 * nothing: the held program's memory could not be read, so the address is
 * not known and the call is refused whatever the answer. */
typedef int (*fos_net_guard_ask_t)(const char *address, int port);

/* Holds the calling process, and every program it becomes or starts, to
 * `ask`. Call it in a process of one thread just before exec: it sets
 * no_new_privs, installs the filter, and forks the supervisor, which lives
 * as long as the caller does and no longer.
 *
 * 0 when the hold is in place. A negative errno when it is not; the filter
 * may be installed by then with nobody to answer it, so the caller exits
 * without running anything. */
int fos_net_guard_hold(fos_net_guard_ask_t ask);

/* Whether this build has the guard at all (Linux on a machine the filter
 * knows the system calls of). */
int fos_net_guard_built(void);

#ifdef __cplusplus
}
#endif
