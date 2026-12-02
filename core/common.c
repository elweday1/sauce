#ifndef _DEFAULT_SOURCE
#define _DEFAULT_SOURCE
#endif

#include "common.h"

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pwd.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* ---------- Overflow-Safe Dynamic String Buffer ---------- */

bool sb_init(StrBuf *sb, size_t initial_cap) {
    sb->cap = initial_cap > 0 ? initial_cap : 256;
    sb->len = 0;
    sb->data = (char *)malloc(sb->cap);
    if (!sb->data) {
        sb->cap = 0;
        return false;
    }
    sb->data[0] = '\0';
    return true;
}

void sb_free(StrBuf *sb) {
    free(sb->data);
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

bool sb_reserve(StrBuf *sb, size_t extra, size_t max_bytes) {
    if (extra > SIZE_MAX - sb->len - 1) return false;
    size_t needed = sb->len + extra;
    if (needed > max_bytes) return false;
    if (needed + 1 <= sb->cap) return true;

    size_t nc = sb->cap > 0 ? sb->cap : 256;
    while (nc < needed + 1) {
        if (nc > (max_bytes + 1) / 2) {
            nc = max_bytes + 1;
            break;
        }
        nc *= 2;
    }
    char *nd = (char *)realloc(sb->data, nc);
    if (!nd) return false;
    sb->data = nd;
    sb->cap = nc;
    return true;
}

bool sb_append_bytes(StrBuf *sb, const char *s, size_t n, size_t max_bytes) {
    if (!sb_reserve(sb, n, max_bytes)) return false;
    if (n > 0) memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
    return true;
}

bool sb_append(StrBuf *sb, const char *s) {
    return sb_append_bytes(sb, s, strlen(s), MAX_IPC_BUFFER_BYTES);
}

bool sb_push(StrBuf *sb, char c) {
    return sb_append_bytes(sb, &c, 1, MAX_IPC_BUFFER_BYTES);
}

/* ---------- Path, ID & File Helpers ---------- */

bool join_path(char *out, size_t cap, const char *a, const char *b) {
    if (!out || !a || !b) return false;
    size_t la = strlen(a);
    size_t lb = strlen(b);
    bool need_slash = (la > 0 && a[la - 1] != '/' && lb > 0 && b[0] != '/');
    size_t total = la + (need_slash ? 1 : 0) + lb;
    if (total + 1 > cap) return false;
    memcpy(out, a, la);
    size_t pos = la;
    if (need_slash) out[pos++] = '/';
    memcpy(out + pos, b, lb);
    out[total] = '\0';
    return true;
}

bool join_path3(char *out, size_t cap, const char *a, const char *b, const char *c) {
    char tmp[PATH_MAX];
    return join_path(tmp, sizeof(tmp), a, b) && join_path(out, cap, tmp, c);
}

bool is_safe_rel_path(const char *rel) {
    if (!rel || !*rel || rel[0] == '/') return false;
    if (strstr(rel, "..") != NULL) return false;
    return true;
}

bool is_valid_id(const char *s) {
    if (!s || !*s || strlen(s) > 64) return false;
    if (!isalnum((unsigned char)s[0])) return false;
    for (const char *p = s + 1; *p; p++) {
        if (!isalnum((unsigned char)*p) && *p != '-' && *p != '_') return false;
    }
    return true;
}

bool file_exists(const char *path) {
    struct stat st;
    return path && *path && stat(path, &st) == 0 && S_ISREG(st.st_mode);
}

bool dir_exists(const char *path) {
    struct stat st;
    return path && *path && stat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

char *read_file_capped(const char *path, size_t max_bytes) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) ||
        st.st_size < 0 || (uintmax_t)st.st_size > max_bytes) {
        close(fd);
        return NULL;
    }
    size_t sz = (size_t)st.st_size;
    char *buf = (char *)malloc(sz + 1);
    if (!buf) {
        close(fd);
        return NULL;
    }
    size_t off = 0;
    while (off < sz) {
        ssize_t r = read(fd, buf + off, sz - off);
        if (r < 0) {
            if (errno == EINTR) continue;
            free(buf);
            close(fd);
            return NULL;
        }
        if (r == 0) break;
        off += (size_t)r;
    }
    close(fd);
    buf[off] = '\0';
    return buf;
}

void get_user_config_dir(char *out, size_t cap) {
    const char *xdg = getenv("XDG_CONFIG_HOME");
    if (xdg && *xdg) {
        snprintf(out, cap, "%s/shell", xdg);
        return;
    }
    const char *home = getenv("HOME");
    if (!home || !*home) {
        struct passwd *pw = getpwuid(getuid());
        home = (pw && pw->pw_dir) ? pw->pw_dir : "";
    }
    snprintf(out, cap, "%s/.config/shell", home);
}

bool resolve_shell_root(char *root_out, size_t root_cap, char *exe_out, size_t exe_cap) {
    char resolved[PATH_MAX];
    if (!realpath("/proc/self/exe", resolved)) return false;
    if (exe_out && exe_cap > 0) {
        snprintf(exe_out, exe_cap, "%s", resolved);
    }

    char *slash = strrchr(resolved, '/');
    if (!slash) return false;
    *slash = '\0';

    /* If binary lives in <ROOT>/dist/shell or <ROOT>/bin/shell, parent is ROOT */
    char *parent_slash = strrchr(resolved, '/');
    if (parent_slash &&
        (strcmp(parent_slash + 1, "dist") == 0 || strcmp(parent_slash + 1, "bin") == 0)) {
        *parent_slash = '\0';
    }
    if (strlen(resolved) >= root_cap) return false;
    strcpy(root_out, resolved);
    return true;
}
