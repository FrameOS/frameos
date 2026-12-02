/* bionic ships <glob.h> but no glob(3): Nim's walkFiles/walkPattern call it
 * (SSL certificate dirs, uploaded scene files). This is the shape a frame
 * uses: an optional directory prefix plus a basename pattern. Wildcards in
 * the directory part return no match, and the result is not sorted.
 * shortcut: dir-prefix wildcards and GLOB_* flags are not implemented; add
 * them only when something on the frame asks for them.
 */
#include <dirent.h>
#include <fnmatch.h>
#include "glob.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

static int push(glob_t *g, char *path) {
  char **v = realloc(g->gl_pathv, (g->gl_pathc + 2) * sizeof(char *));
  if (!v) {
    free(path);
    return GLOB_NOSPACE;
  }
  v[g->gl_pathc] = path;
  v[g->gl_pathc + 1] = NULL;
  g->gl_pathv = v;
  g->gl_pathc++;
  return 0;
}

int glob(const char *pattern, int flags, int (*errfunc)(const char *, int),
         glob_t *g) {
  (void)flags;
  (void)errfunc;
  g->gl_pathc = 0;
  g->gl_pathv = NULL;
  g->gl_offs = 0;
  g->gl_flags = 0;

  const char *slash = strrchr(pattern, '/');
  const char *base = slash ? slash + 1 : pattern;
  char *dir;
  if (!slash) {
    dir = strdup(".");
  } else if (slash == pattern) {
    dir = strdup("/");
  } else {
    dir = strndup(pattern, (size_t)(slash - pattern));
  }
  if (!dir) return GLOB_NOSPACE;

  if (!strpbrk(base, "*?[\\")) {
    struct stat st;
    int rc = GLOB_NOMATCH;
    if (lstat(pattern, &st) == 0) {
      char *copy = strdup(pattern);
      rc = copy ? push(g, copy) : GLOB_NOSPACE;
      if (rc) return rc;
      rc = 0;
    }
    free(dir);
    return rc;
  }
  if (strpbrk(dir, "*?[")) {
    free(dir);
    return GLOB_NOMATCH;
  }

  DIR *d = opendir(dir);
  if (!d) {
    free(dir);
    return GLOB_NOMATCH;
  }
  struct dirent *entry;
  int rc = 0;
  while ((entry = readdir(d)) != NULL) {
    if (entry->d_name[0] == '.' && base[0] != '.') continue;
    if (fnmatch(base, entry->d_name, 0) != 0) continue;
    size_t len = strlen(dir) + strlen(entry->d_name) + 2;
    char *path = malloc(len);
    if (!path) {
      rc = GLOB_NOSPACE;
      break;
    }
    snprintf(path, len, "%s/%s", dir, entry->d_name);
    rc = push(g, path);
    if (rc) break;
  }
  closedir(d);
  free(dir);
  if (rc) return rc;
  return g->gl_pathc ? 0 : GLOB_NOMATCH;
}

void globfree(glob_t *g) {
  if (g == NULL || g->gl_pathv == NULL) return;
  for (size_t i = 0; i < g->gl_pathc; i++) free(g->gl_pathv[i]);
  free(g->gl_pathv);
  g->gl_pathv = NULL;
  g->gl_pathc = 0;
}
