#include "ipc.h"
#include "common.h"
#include "json.h"

#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

static volatile sig_atomic_t g_interrupted = 0;

static void on_sig(int sig) {
    (void)sig;
    g_interrupted = 1;
}

int parse_ipc_flags(int argc, char **argv, IpcOpts *opts, char **pos_out, int max_pos) {
    int npos = 0;
    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "--json") == 0) {
            opts->force_json = true;
        } else if (strcmp(argv[i], "--raw") == 0) {
            opts->raw_envelope = true;
        } else if (strcmp(argv[i], "--timeout") == 0 && i + 1 < argc) {
            opts->timeout_ms = atoi(argv[++i]);
        } else if (strncmp(argv[i], "--timeout=", 10) == 0) {
            opts->timeout_ms = atoi(argv[i] + 10);
        } else if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc) {
            opts->socket_override = argv[++i];
        } else if (strncmp(argv[i], "--socket=", 9) == 0) {
            opts->socket_override = argv[i] + 9;
        } else if (npos < max_pos) {
            pos_out[npos++] = argv[i];
        }
    }
    return npos;
}

static bool write_all_fd(int fd, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t w = write(fd, buf + off, len - off);
        if (w < 0) {
            if (errno == EINTR) {
                if (g_interrupted) return false;
                continue;
            }
            return false;
        }
        off += (size_t)w;
    }
    return true;
}

static bool resolve_socket_addr(const char *override_path, struct sockaddr_un *addr) {
    memset(addr, 0, sizeof(*addr));
    addr->sun_family = AF_UNIX;

    const char *sock_path = override_path ? override_path : getenv("SHELL_IPC_SOCK");
    if (sock_path && *sock_path) {
        if (strlen(sock_path) >= sizeof(addr->sun_path)) {
            fprintf(stderr, "[shell] IPC socket path exceeds sun_path limit (%zu bytes): %s\n",
                    sizeof(addr->sun_path) - 1, sock_path);
            return false;
        }
        snprintf(addr->sun_path, sizeof(addr->sun_path), "%s", sock_path);
        return true;
    }

    /* XDG_RUNTIME_DIR only — never fall back to shared /tmp */
    const char *rt = getenv("XDG_RUNTIME_DIR");
    if (!rt || !*rt) {
        fprintf(stderr,
                "[shell] Cannot resolve IPC socket: neither --socket, SHELL_IPC_SOCK, nor XDG_RUNTIME_DIR is set.\n");
        return false;
    }
    char path_buf[PATH_MAX];
    int n = snprintf(path_buf, sizeof(path_buf), "%s/shell.sock", rt);
    if (n < 0 || (size_t)n >= sizeof(addr->sun_path)) {
        fprintf(stderr, "[shell] IPC socket path exceeds sun_path limit\n");
        return false;
    }
    memcpy(addr->sun_path, path_buf, (size_t)n + 1);
    return true;
}

/* ---------- TTY Pretty Printers ---------- */

static void print_pretty_list(const char *res_s, const char *res_e) {
    const char *p = skip_ws(res_s);
    if (*p != '{') {
        fwrite(res_s, 1, (size_t)(res_e - res_s), stdout);
        fputc('\n', stdout);
        return;
    }
    p = skip_ws(p + 1);
    while (p < res_e && *p != '}') {
        const char *ks = p;
        const char *ke = skip_json_string(ks);
        if (!ke) break;
        p = skip_ws(ke);
        if (*p != ':') break;
        const char *vs = skip_ws(p + 1);
        const char *ve = skip_json_value(vs, 0);
        if (!ve) break;

        char *target = json_dup_string(ks, ke);
        printf("  %-18s", target ? target : "");
        free(target);

        if (*vs == '[') {
            const char *ap = skip_ws(vs + 1);
            bool first = true;
            while (ap < ve && *ap != ']') {
                const char *ms = ap;
                const char *me = skip_json_value(ms, 0);
                if (!me) break;
                if (!first) printf(", ");
                first = false;
                if (*ms == '"') {
                    char *m = json_dup_string(ms, me);
                    if (m) {
                        fputs(m, stdout);
                        free(m);
                    }
                } else {
                    fwrite(ms, 1, (size_t)(me - ms), stdout);
                }
                ap = skip_ws(me);
                if (*ap == ',') ap = skip_ws(ap + 1);
            }
        }
        fputc('\n', stdout);

        p = skip_ws(ve);
        if (*p == ',') p = skip_ws(p + 1);
    }
}

static void print_pretty_check_report(const char *res_s, const char *res_e) {
    (void)res_e;
    if (!res_s || *res_s != '{') return;
    bool ok = json_object_get_bool(res_s, "ok", false);
    const char *no_color = getenv("NO_COLOR");
    bool use_color = isatty(STDOUT_FILENO) && (!no_color || !*no_color);
    const char *c_reset = use_color ? "\x1b[0m" : "";
    const char *c_bold  = use_color ? "\x1b[1m" : "";
    const char *c_dim   = use_color ? "\x1b[2m" : "";
    const char *c_head  = use_color ? (ok ? "\x1b[1;32m" : "\x1b[1;31m") : "";

    int c_ok = 0, c_warn = 0, c_fail = 0, c_info = 0;
    const char *sum_s = NULL, *sum_e = NULL;
    if (json_object_get(res_s, "summary", &sum_s, &sum_e) && *sum_s == '{') {
        c_ok = json_object_get_int(sum_s, "ok", 0);
        c_warn = json_object_get_int(sum_s, "warn", 0);
        c_fail = json_object_get_int(sum_s, "fail", 0);
        c_info = json_object_get_int(sum_s, "info", 0);
    }

    printf("%sShell Checker (%s)%s — %d ok, %d warn, %d fail, %d info\n",
           c_head,
           ok ? "PASS" : "FAIL",
           c_reset,
           c_ok, c_warn, c_fail, c_info);

    const char *arr_s = NULL, *arr_e = NULL;
    if (!json_object_get(res_s, "checks", &arr_s, &arr_e) || *arr_s != '[') return;

    char last_cat[64] = "";
    const char *p = skip_ws(arr_s + 1);
    while (p < arr_e && *p != ']') {
        const char *obj_s = p;
        const char *obj_e = skip_json_value(obj_s, 0);
        if (!obj_e) break;

        char *cat = NULL, *status = NULL, *name = NULL, *msg = NULL, *detail = NULL, *hint = NULL;
        json_object_get_str(obj_s, "category", &cat);
        json_object_get_str(obj_s, "status", &status);
        json_object_get_str(obj_s, "name", &name);
        json_object_get_str(obj_s, "message", &msg);
        json_object_get_str(obj_s, "detail", &detail);
        json_object_get_str(obj_s, "hint", &hint);

        if (cat && strcmp(cat, last_cat) != 0) {
            snprintf(last_cat, sizeof(last_cat), "%s", cat);
            printf("\n%s== ", c_bold);
            for (const char *q = cat; *q; q++) putchar(toupper((unsigned char)*q));
            printf(" ==%s\n", c_reset);
        }

        const char *badge = use_color ? "\x1b[36m[INFO]\x1b[0m" : "[INFO]";
        if (status) {
            if (strcmp(status, "ok") == 0) badge = use_color ? "\x1b[32m[OK]  \x1b[0m" : "[OK]  ";
            else if (strcmp(status, "warn") == 0) badge = use_color ? "\x1b[33m[WARN]\x1b[0m" : "[WARN]";
            else if (strcmp(status, "fail") == 0) badge = use_color ? "\x1b[31m[FAIL]\x1b[0m" : "[FAIL]";
        }

        printf("  %s %s: %s\n", badge, name ? name : "?", msg ? msg : "");
        if (detail && *detail) printf("           %s%s%s\n", c_dim, detail, c_reset);
        if (hint && *hint) printf("           hint: %s\n", hint);

        free(cat);
        free(status);
        free(name);
        free(msg);
        free(detail);
        free(hint);

        p = skip_ws(obj_e);
        if (*p == ',') p = skip_ws(p + 1);
    }
}

/* ---------- Socket Transport ---------- */

static int run_subscribe_stream(int fd) {
    StrBuf line;
    if (!sb_init(&line, 1024)) return 1;
    char chunk[4096];
    for (;;) {
        ssize_t r = read(fd, chunk, sizeof(chunk));
        if (r < 0) {
            if (errno == EINTR) {
                if (g_interrupted) {
                    sb_free(&line);
                    return 130;
                }
                continue;
            }
            fprintf(stderr, "[shell] IPC subscribe read error: %s\n", strerror(errno));
            sb_free(&line);
            return 1;
        }
        if (r == 0) break;

        size_t start = 0;
        for (size_t i = 0; i < (size_t)r; i++) {
            if (chunk[i] == '\n') {
                size_t seg = i - start;
                if (!sb_append_bytes(&line, chunk + start, seg, MAX_IPC_BUFFER_BYTES)) {
                    fprintf(stderr, "[shell] IPC subscribe event exceeded 16 MiB limit\n");
                    sb_free(&line);
                    return 1;
                }
                if (line.len > 0) {
                    fwrite(line.data, 1, line.len, stdout);
                    fputc('\n', stdout);
                    fflush(stdout);
                }
                line.len = 0;
                line.data[0] = '\0';
                start = i + 1;
            }
        }
        if (start < (size_t)r) {
            if (!sb_append_bytes(&line, chunk + start, (size_t)r - start, MAX_IPC_BUFFER_BYTES)) {
                fprintf(stderr, "[shell] IPC subscribe event exceeded 16 MiB limit\n");
                sb_free(&line);
                return 1;
            }
        }
    }
    sb_free(&line);
    return g_interrupted ? 130 : 0;
}

static void print_pretty_lines(const char *res_s, const char *res_e) {
    const char *p = skip_ws(res_s);
    if (*p != '[') return;
    p = skip_ws(p + 1);
    while (p < res_e && *p != ']') {
        const char *vs = p;
        const char *ve = skip_json_value(vs, 0);
        if (!ve) break;
        if (*vs == '"') {
            print_json_string_unescaped(vs, ve, stdout);
        } else {
            fwrite(vs, 1, (size_t)(ve - vs), stdout);
            fputc('\n', stdout);
        }
        p = skip_ws(ve);
        if (*p == ',') p = skip_ws(p + 1);
    }
}

static int format_ipc_response(const IpcOpts *opts, PrettyMode pretty_mode, const StrBuf *resp) {
    if (opts->raw_envelope) {
        fwrite(resp->data, 1, resp->len, stdout);
        fputc('\n', stdout);
        return 0;
    }

    const char *ok_s = NULL, *ok_e = NULL;
    bool ok_true = json_object_get(resp->data, "ok", &ok_s, &ok_e) &&
                   (ok_e - ok_s == 4) && memcmp(ok_s, "true", 4) == 0;

    if (!ok_true) {
        if (opts->force_json && resp->len > 0) {
            fwrite(resp->data, 1, resp->len, stderr);
            fputc('\n', stderr);
            return 1;
        }
        const char *err_s = NULL, *err_e = NULL;
        if (json_object_get(resp->data, "error", &err_s, &err_e)) {
            if (*err_s == '"') {
                print_json_string_unescaped(err_s, err_e, stderr);
            } else {
                fwrite(err_s, 1, (size_t)(err_e - err_s), stderr);
                fputc('\n', stderr);
            }
        } else {
            fprintf(stderr, "%s\n", resp->len ? resp->data : "[shell] IPC call failed");
        }
        return 1;
    }

    const char *res_s = NULL, *res_e = NULL;
    if (!json_object_get(resp->data, "result", &res_s, &res_e)) {
        printf("%s\n", resp->data);
        return 0;
    }
    if (pretty_mode == PRETTY_LIST && !opts->force_json) {
        print_pretty_list(res_s, res_e);
        return 0;
    }
    if (pretty_mode == PRETTY_LINES && !opts->force_json) {
        print_pretty_lines(res_s, res_e);
        return 0;
    }
    if (pretty_mode == PRETTY_CHECK) {
        bool report_ok = json_object_get_bool(res_s, "ok", true);
        if (!opts->force_json) {
            print_pretty_check_report(res_s, res_e);
        } else {
            fwrite(res_s, 1, (size_t)(res_e - res_s), stdout);
            fputc('\n', stdout);
        }
        return report_ok ? 0 : 1;
    }
    if (*res_s == '"' && !opts->force_json) {
        print_json_string_unescaped(res_s, res_e, stdout);
    } else {
        fwrite(res_s, 1, (size_t)(res_e - res_s), stdout);
        fputc('\n', stdout);
    }
    return 0;
}

static int send_ipc_request(const IpcOpts *opts,
                            bool is_subscribe,
                            PrettyMode pretty_mode,
                            const char *req_json,
                            size_t req_len,
                            bool *out_connect_failed) {
    if (out_connect_failed) *out_connect_failed = false;

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_sig;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    struct sockaddr_un addr;
    if (!resolve_socket_addr(opts->socket_override, &addr)) return 1;

    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        fprintf(stderr, "[shell] Cannot create Unix socket: %s\n", strerror(errno));
        return 1;
    }

    int tms = opts->timeout_ms > 0 ? opts->timeout_ms : 4000;
    struct timeval tv;
    tv.tv_sec = tms / 1000;
    tv.tv_usec = (tms % 1000) * 1000;
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (!is_subscribe) {
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    }

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        int saved_err = errno;
        if (out_connect_failed) {
            *out_connect_failed = true;
        } else if (opts->force_json) {
            char msg[PATH_MAX + 128];
            snprintf(msg, sizeof(msg), "Cannot connect to shell IPC (%s): %s",
                     addr.sun_path, strerror(saved_err));
            StrBuf eb;
            if (sb_init(&eb, 256) &&
                sb_append(&eb, "{\"ok\":false,\"code\":\"DAEMON_UNREACHABLE\",\"error\":") &&
                sb_append_json_str(&eb, msg) &&
                sb_append(&eb, ",\"hint\":\"Start the daemon with 'sauce' or 'sauce service start'.\"}\n")) {
                fwrite(eb.data, 1, eb.len, stderr);
                sb_free(&eb);
            } else {
                if (eb.data) sb_free(&eb);
                fprintf(stderr, "{\"ok\":false,\"code\":\"DAEMON_UNREACHABLE\",\"error\":\"Cannot connect to shell IPC\"}\n");
            }
        } else {
            fprintf(stderr, "[shell] Cannot connect to shell IPC (%s): %s\n"
                    "Hint: start the daemon with 'sauce' or 'sauce service start'.\n",
                    addr.sun_path, strerror(saved_err));
        }
        close(fd);
        return 1;
    }

    if (!write_all_fd(fd, req_json, req_len)) {
        close(fd);
        return g_interrupted ? 130 : 1;
    }

    if (is_subscribe) {
        int rc = run_subscribe_stream(fd);
        close(fd);
        return rc;
    }

    StrBuf resp;
    if (!sb_init(&resp, 1024)) {
        close(fd);
        return 1;
    }

    char chunk[4096];
    for (;;) {
        ssize_t r = read(fd, chunk, sizeof(chunk));
        if (r < 0) {
            if (errno == EINTR) {
                if (g_interrupted) {
                    close(fd);
                    sb_free(&resp);
                    return 130;
                }
                continue;
            }
            if (!out_connect_failed) {
                fprintf(stderr, "[shell] IPC read failed: %s\n", strerror(errno));
            }
            close(fd);
            sb_free(&resp);
            return 1;
        }
        if (r == 0) break;
        if (!sb_append_bytes(&resp, chunk, (size_t)r, MAX_IPC_BUFFER_BYTES)) {
            fprintf(stderr, "[shell] IPC response exceeded 16 MiB limit\n");
            close(fd);
            sb_free(&resp);
            return 1;
        }
        char *nl = (char *)memchr(resp.data, '\n', resp.len);
        if (nl) {
            *nl = '\0';
            resp.len = (size_t)(nl - resp.data);
            break;
        }
    }
    close(fd);

    int exit_rc = format_ipc_response(opts, pretty_mode, &resp);
    sb_free(&resp);
    return exit_rc;
}

int ipc_call_target(const IpcOpts *opts,
                    const char *target,
                    const char *fn,
                    int arg_count,
                    char **arg_vals,
                    PrettyMode pretty_mode,
                    bool *out_connect_failed) {
    StrBuf req;
    if (!sb_init(&req, 256)) return 1;
    if (!sb_append(&req, "{\"target\":") ||
        !sb_append_json_str(&req, target) ||
        !sb_append(&req, ",\"fn\":") ||
        !sb_append_json_str(&req, fn)) {
        sb_free(&req);
        return 1;
    }
    if (strcmp(target, "__list__") != 0) {
        if (!sb_append(&req, ",\"args\":[")) {
            sb_free(&req);
            return 1;
        }
        for (int i = 0; i < arg_count; i++) {
            if (i > 0 && !sb_push(&req, ',')) {
                sb_free(&req);
                return 1;
            }
            if (!sb_append_json_str(&req, arg_vals[i])) {
                sb_free(&req);
                return 1;
            }
        }
        if (!sb_push(&req, ']')) {
            sb_free(&req);
            return 1;
        }
    }
    if (!sb_append(&req, "}\n")) {
        sb_free(&req);
        return 1;
    }
    int rc = send_ipc_request(opts, false, pretty_mode, req.data, req.len, out_connect_failed);
    sb_free(&req);
    return rc;
}

int ipc_subscribe_topics(const IpcOpts *opts, int topic_argc, char **topic_argv) {
    StrBuf req;
    if (!sb_init(&req, 256)) return 1;
    if (!sb_append(&req, "{\"op\":\"subscribe\",\"topics\":[")) {
        sb_free(&req);
        return 1;
    }
    if (topic_argc == 0) {
        if (!sb_append(&req, "\"*\"")) {
            sb_free(&req);
            return 1;
        }
    } else {
        for (int i = 0; i < topic_argc; i++) {
            if (i > 0 && !sb_push(&req, ',')) {
                sb_free(&req);
                return 1;
            }
            if (!sb_append_json_str(&req, topic_argv[i])) {
                sb_free(&req);
                return 1;
            }
        }
    }
    if (!sb_append(&req, "]}\n")) {
        sb_free(&req);
        return 1;
    }
    int rc = send_ipc_request(opts, true, PRETTY_NONE, req.data, req.len, NULL);
    sb_free(&req);
    return rc;
}
