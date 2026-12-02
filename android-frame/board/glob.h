/* glob(3) for Android frames. bionic only has it from API 28, and the DPF103
 * is API 25; this header is on the include path before the NDK's, and
 * glob.c defines what it declares. The struct is Nim's glob_t mapping
 * (lib/posix/posix_linux_amd64.nim): gl_pathc, gl_pathv, gl_offs, gl_flags
 * and the GLOB_ALTDIRFUNC hooks. */
#ifndef FRAMEOS_ANDROID_GLOB_H
#define FRAMEOS_ANDROID_GLOB_H

#include <stddef.h>
#include <sys/cdefs.h>
#include <sys/types.h>

#ifdef __cplusplus
extern "C" {
#endif

struct dirent;
struct stat;

typedef struct {
  size_t gl_pathc;
  char **gl_pathv;
  size_t gl_offs;
  int gl_flags;
  void (*gl_closedir)(void *);
  struct dirent *(*gl_readdir)(void *);
  void *(*gl_opendir)(const char *);
  int (*gl_lstat)(const char *, struct stat *);
  int (*gl_stat)(const char *, struct stat *);
} glob_t;

#define GLOB_APPEND 0x0001
#define GLOB_DOOFFS 0x0002
#define GLOB_ERR 0x0004
#define GLOB_MARK 0x0008
#define GLOB_NOCHECK 0x0010
#define GLOB_NOSORT 0x0020
#define GLOB_NOESCAPE 0x2000

#define GLOB_NOSPACE (-1)
#define GLOB_ABORTED (-2)
#define GLOB_NOMATCH (-3)

int glob(const char *pattern, int flags,
         int (*errfunc)(const char *failure_path, int failure_errno),
         glob_t *result);
void globfree(glob_t *result);

#ifdef __cplusplus
}
#endif

#endif
