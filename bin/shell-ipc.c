/*
 * Native C Unix Domain Socket IPC CLI client for `shell`.
 * Starts in ~1.5ms (vs ~140ms for Node.js) so desktop hotkeys feel instantaneous.
 *
 * Usage:
 *   shell-ipc list
 *   shell-ipc ping
 *   shell-ipc status
 *   shell-ipc call <target> <function> [args...]
 *   shell-ipc <target> <function> [args...]
 */

#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

static void print_usage(void) {
    printf("Usage:\n"
           "  shell-ipc list\n"
           "  shell-ipc ping\n"
           "  shell-ipc status\n"
           "  shell-ipc call <target> <function> [args...]\n");
}

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} StrBuf;

static void sb_init(StrBuf *sb) {
    sb->cap = 512;
    sb->len = 0;
    sb->data = malloc(sb->cap);
    if (!sb->data) exit(1);
    sb->data[0] = '\0';
}

static void sb_reserve(StrBuf *sb, size_t extra) {
    if (sb->len + extra + 1 <= sb->cap) return;
    while (sb->len + extra + 1 > sb->cap) sb->cap *= 2;
    sb->data = realloc(sb->data, sb->cap);
    if (!sb->data) exit(1);
}

static void sb_append(StrBuf *sb, const char *s) {
    size_t n = strlen(s);
    sb_reserve(sb, n);
    memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

static void sb_push(StrBuf *sb, char c) {
    sb_reserve(sb, 1);
    sb->data[sb->len++] = c;
    sb->data[sb->len] = '\0';
}

static void sb_append_json_str(StrBuf *sb, const char *s) {
    sb_push(sb, '"');
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        switch (*p) {
            case '"':  sb_append(sb, "\\\""); break;
            case '\\': sb_append(sb, "\\\\"); break;
            case '\b': sb_append(sb, "\\b"); break;
            case '\f': sb_append(sb, "\\f"); break;
            case '\n': sb_append(sb, "\\n"); break;
            case '\r': sb_append(sb, "\\r"); break;
            case '\t': sb_append(sb, "\\t"); break;
            default:
                if (*p < 0x20) {
                    char esc[8];
                    snprintf(esc, sizeof(esc), "\\u%04x", *p);
                    sb_append(sb, esc);
                } else {
                    sb_push(sb, (char)*p);
                }
        }
    }
    sb_push(sb, '"');
}

/* Minimal helper to extract a JSON string value by key from flat top-level response */
static const char *find_json_key(const char *json, const char *key) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\":", key);
    const char *p = strstr(json, pat);
    if (!p) return NULL;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    return p;
}

static void print_json_string_unescaped(const char *p, FILE *out) {
    if (*p != '"') return;
    p++;
    while (*p && *p != '"') {
        if (*p == '\\' && p[1]) {
            p++;
            switch (*p) {
                case 'n': fputc('\n', out); break;
                case 'r': fputc('\r', out); break;
                case 't': fputc('\t', out); break;
                case '"': fputc('"', out); break;
                case '\\': fputc('\\', out); break;
                case '/': fputc('/', out); break;
                default: fputc(*p, out); break;
            }
        } else {
            fputc(*p, out);
        }
        p++;
    }
    fputc('\n', out);
}

int main(int argc, char **argv) {
    if (argc < 2 || strcmp(argv[1], "-h") == 0 || strcmp(argv[1], "--help") == 0 || strcmp(argv[1], "help") == 0) {
        print_usage();
        return 0;
    }

    const char *cmd = argv[1];
    const char *target = NULL;
    const char *fn = NULL;
    int arg_start = argc;

    if (strcmp(cmd, "list") == 0) {
        target = "__list__";
        fn = "";
    } else if (strcmp(cmd, "ping") == 0) {
        target = "shell";
        fn = "ping";
    } else if (strcmp(cmd, "status") == 0) {
        target = "shell";
        fn = "status";
    } else if (strcmp(cmd, "call") == 0) {
        if (argc < 4) {
            print_usage();
            return 2;
        }
        target = argv[2];
        fn = argv[3];
        arg_start = 4;
    } else {
        if (argc < 3) {
            print_usage();
            return 2;
        }
        target = argv[1];
        fn = argv[2];
        arg_start = 3;
    }

    StrBuf req;
    sb_init(&req);
    sb_append(&req, "{\"target\":");
    sb_append_json_str(&req, target);
    sb_append(&req, ",\"fn\":");
    sb_append_json_str(&req, fn);
    if (strcmp(target, "__list__") != 0) {
        sb_append(&req, ",\"args\":[");
        for (int i = arg_start; i < argc; i++) {
            if (i > arg_start) sb_push(&req, ',');
            sb_append_json_str(&req, argv[i]);
        }
        sb_push(&req, ']');
    }
    sb_append(&req, "}\n");

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    const char *env_sock = getenv("SHELL_IPC_SOCK");
    if (env_sock && env_sock[0]) {
        snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", env_sock);
    } else {
        const char *xdg = getenv("XDG_RUNTIME_DIR");
        snprintf(addr.sun_path, sizeof(addr.sun_path), "%s/shell.sock", (xdg && xdg[0]) ? xdg : "/tmp");
    }

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        fprintf(stderr, "Cannot create socket: %s\n", strerror(errno));
        free(req.data);
        return 1;
    }

    struct timeval tv;
    tv.tv_sec = 4;
    tv.tv_usec = 0;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        fprintf(stderr, "Cannot connect to shell IPC (%s): %s\n", addr.sun_path, strerror(errno));
        close(fd);
        free(req.data);
        return 1;
    }

    size_t sent = 0;
    while (sent < req.len) {
        ssize_t w = write(fd, req.data + sent, req.len - sent);
        if (w < 0) {
            if (errno == EINTR) continue;
            fprintf(stderr, "IPC write failed: %s\n", strerror(errno));
            close(fd);
            free(req.data);
            return 1;
        }
        sent += (size_t)w;
    }
    free(req.data);

    StrBuf resp;
    sb_init(&resp);
    char chunk[4096];
    for (;;) {
        ssize_t r = read(fd, chunk, sizeof(chunk));
        if (r < 0) {
            if (errno == EINTR) continue;
            fprintf(stderr, "IPC read failed: %s\n", strerror(errno));
            close(fd);
            free(resp.data);
            return 1;
        }
        if (r == 0) break;
        sb_reserve(&resp, (size_t)r);
        memcpy(resp.data + resp.len, chunk, (size_t)r);
        resp.len += (size_t)r;
        resp.data[resp.len] = '\0';
        char *nl = memchr(resp.data, '\n', resp.len);
        if (nl) {
            *nl = '\0';
            break;
        }
    }
    close(fd);

    const char *ok_val = find_json_key(resp.data, "ok");
    if (!ok_val || strncmp(ok_val, "true", 4) != 0) {
        const char *err_val = find_json_key(resp.data, "error");
        if (err_val && *err_val == '"') {
            print_json_string_unescaped(err_val, stderr);
        } else {
            fprintf(stderr, "%s\n", resp.len ? resp.data : "IPC call failed");
        }
        free(resp.data);
        return 1;
    }

    const char *res_val = find_json_key(resp.data, "result");
    if (!res_val) {
        printf("%s\n", resp.data);
    } else if (*res_val == '"') {
        print_json_string_unescaped(res_val, stdout);
    } else {
        /* Trim trailing '}' of outer wrapper object */
        size_t len = strlen(res_val);
        while (len > 0 && (res_val[len - 1] == '}' || res_val[len - 1] == ' ' || res_val[len - 1] == '\r')) {
            if (res_val[len - 1] == '}') {
                len--;
                break;
            }
            len--;
        }
        fwrite(res_val, 1, len, stdout);
        fputc('\n', stdout);
    }

    free(resp.data);
    return 0;
}
