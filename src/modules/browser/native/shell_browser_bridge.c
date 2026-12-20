/*
 * shell_browser_bridge.c — Zero-dependency C11 Native Messaging <-> Unix NDJSON relay.
 *
 * 1. When invoked with `--reload`, pings `${XDG_RUNTIME_DIR:-/tmp}/sauce-browser.sock`
 *    (with legacy fallback `helium-bridge.sock`) with `{"cmd":"reload_extension"}` and exits 0.
 * 2. Otherwise runs as a Chromium Native Messaging stdio host:
 *    - Reads 4-byte little-endian UTF-8 JSON frames from stdin.
 *    - Exposes `$XDG_RUNTIME_DIR/sauce-browser.sock` (or `$SAUCE_BROWSER_SOCK` override)
 *      supporting both persistent `{"cmd":"subscribe"}` streams with snapshots +
 *      multiplexed RPCs and one-shot NDJSON RPC requests.
 *    - Deduplicates cached channel payloads (`tabs`, `media`, `downloads`, `privacy`,
 *      `sessions`, `config`, `manifests`) byte-for-byte before broadcasting updates.
 *    - Spawns detached `--app=<url>` windows for `open_app` events with validated http(s) URLs.
 */

#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define MAX_NATIVE_FRAME_BYTES (16u * 1024u * 1024u)
#define MAX_CLIENT_LINE_BYTES (16u * 1024u * 1024u)
#define MAX_CLIENT_OUTBUF_BYTES (4u * 1024u * 1024u)
#define MAX_CLIENTS 32
#define MAX_PENDING_RPCS 128
#define HANDSHAKE_TIMEOUT_MS 2000u
#define RPC_TIMEOUT_MS 5000u
#define POLL_PENDING_TICK_MS 500

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

static uint64_t now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000ull + (uint64_t)(ts.tv_nsec / 1000000ull);
}

static void resolve_sock_path(char *out, size_t cap, const char *filename) {
    const char *rt = getenv("XDG_RUNTIME_DIR");
    if (!rt || !*rt) rt = "/tmp";
    size_t rlen = strlen(rt);
    while (rlen > 1 && rt[rlen - 1] == '/') rlen--;
    snprintf(out, cap, "%.*s/%s", (int)rlen, rt, filename);
}

static void resolve_primary_sock_path(char *out, size_t cap) {
    const char *override = getenv("SAUCE_BROWSER_SOCK");
    if (override && *override) {
        snprintf(out, cap, "%s", override);
        return;
    }
    resolve_sock_path(out, cap, "sauce-browser.sock");
}

static bool write_all_fd(int fd, const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, p + off, len - off);
        if (n > 0) {
            off += (size_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd pfd = {.fd = fd, .events = POLLOUT, .revents = 0};
            int rc = poll(&pfd, 1, 2000);
            if (rc > 0) continue;
        }
        return false;
    }
    return true;
}

static bool try_send_cmd(const char *sock_path, const char *msg) {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return false;

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(sock_path) >= sizeof(addr.sun_path)) {
        close(fd);
        return false;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", sock_path);

    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        close(fd);
        return false;
    }

    bool ok = write_all_fd(fd, msg, strlen(msg));
    if (ok) {
        struct pollfd pfd = {.fd = fd, .events = POLLIN, .revents = 0};
        if (poll(&pfd, 1, 1500) > 0 && (pfd.revents & POLLIN)) {
            char drain[512];
            (void)read(fd, drain, sizeof(drain));
        }
    }
    close(fd);
    return ok;
}

static int run_cli_cmd(const char *msg) {
    char primary[PATH_MAX];
    resolve_primary_sock_path(primary, sizeof(primary));
    if (try_send_cmd(primary, msg)) return 0;

    if (!getenv("SAUCE_BROWSER_SOCK")) {
        char legacy[PATH_MAX];
        resolve_sock_path(legacy, sizeof(legacy), "helium-bridge.sock");
        if (try_send_cmd(legacy, msg)) return 0;
    }
    return 1;
}

/* ── Minimal Strict RFC-8259 JSON Scanner ───────────────────────────────── */

static const char *skip_ws(const char *p, const char *end) {
    while (p < end) {
        unsigned char c = (unsigned char)*p;
        if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
            p++;
        } else {
            break;
        }
    }
    return p;
}

static const char *skip_string(const char *p, const char *end) {
    if (p >= end || *p != '"') return NULL;
    p++;
    while (p < end) {
        unsigned char c = (unsigned char)*p++;
        if (c == '"') return p;
        if (c == '\\') {
            if (p >= end) return NULL;
            p++;
        } else if (c < 0x20) {
            return NULL;
        }
    }
    return NULL;
}

static const char *skip_value(const char *p, const char *end) {
    p = skip_ws(p, end);
    if (p >= end) return NULL;

    char c = *p;
    if (c == '"') return skip_string(p, end);

    if (c == '{' || c == '[') {
        int depth = 1;
        p++;
        while (p < end && depth > 0) {
            if (*p == '"') {
                p = skip_string(p, end);
                if (!p) return NULL;
                continue;
            }
            if (*p == '{' || *p == '[') depth++;
            else if (*p == '}' || *p == ']') depth--;
            p++;
        }
        return depth == 0 ? p : NULL;
    }

    if (c == 't' && (size_t)(end - p) >= 4 && memcmp(p, "true", 4) == 0) return p + 4;
    if (c == 'f' && (size_t)(end - p) >= 5 && memcmp(p, "false", 5) == 0) return p + 5;
    if (c == 'n' && (size_t)(end - p) >= 4 && memcmp(p, "null", 4) == 0) return p + 4;

    if (c == '-' || isdigit((unsigned char)c)) {
        const char *start = p;
        if (*p == '-') p++;
        if (p >= end || !isdigit((unsigned char)*p)) return NULL;
        while (p < end) {
            unsigned char nc = (unsigned char)*p;
            if (isdigit(nc) || nc == '.' || nc == 'e' || nc == 'E' || nc == '+' || nc == '-') {
                p++;
            } else {
                break;
            }
        }
        return p > start ? p : NULL;
    }
    return NULL;
}

static bool json_key_equals(const char *qstart, const char *qend, const char *key) {
    if (!qstart || !qend || qend - qstart < 2 || *qstart != '"' || *(qend - 1) != '"') {
        return false;
    }
    const char *p = qstart + 1;
    const char *end = qend - 1;
    size_t klen = strlen(key);
    if ((size_t)(end - p) == klen && memchr(p, '\\', klen) == NULL) {
        return memcmp(p, key, klen) == 0;
    }
    size_t ki = 0;
    while (p < end && ki < klen) {
        char ch = *p++;
        if (ch == '\\') {
            if (p >= end) return false;
            char esc = *p++;
            switch (esc) {
                case '"':
                case '\\':
                case '/':
                    ch = esc;
                    break;
                case 'b':
                    ch = '\b';
                    break;
                case 'f':
                    ch = '\f';
                    break;
                case 'n':
                    ch = '\n';
                    break;
                case 'r':
                    ch = '\r';
                    break;
                case 't':
                    ch = '\t';
                    break;
                default:
                    return false;
            }
        }
        if (ch != key[ki++]) return false;
    }
    return p == end && ki == klen;
}

static bool json_find_field(const char *obj,
                            size_t len,
                            const char *key,
                            const char **val_start,
                            size_t *val_len) {
    const char *end = obj + len;
    const char *p = skip_ws(obj, end);
    if (p >= end || *p != '{') return false;
    p = skip_ws(p + 1, end);
    if (p < end && *p == '}') return false;

    while (p < end) {
        p = skip_ws(p, end);
        if (p >= end || *p != '"') return false;
        const char *kstart = p;
        const char *kend = skip_string(p, end);
        if (!kend) return false;

        p = skip_ws(kend, end);
        if (p >= end || *p != ':') return false;
        p = skip_ws(p + 1, end);
        const char *vstart = p;
        const char *vend = skip_value(p, end);
        if (!vend) return false;

        if (json_key_equals(kstart, kend, key)) {
            *val_start = vstart;
            *val_len = (size_t)(vend - vstart);
            return true;
        }

        p = skip_ws(vend, end);
        if (p >= end) return false;
        if (*p == ',') {
            p++;
            continue;
        }
        if (*p == '}') break;
        return false;
    }
    return false;
}

static bool json_extract_string(const char *val, size_t len, char *out, size_t out_cap) {
    if (!val || len < 2 || val[0] != '"' || val[len - 1] != '"' || out_cap == 0) return false;
    const char *p = val + 1;
    const char *end = val + len - 1;
    size_t o = 0;

    while (p < end) {
        unsigned char c = (unsigned char)*p++;
        if (c == '\\') {
            if (p >= end) return false;
            unsigned char esc = (unsigned char)*p++;
            switch (esc) {
                case '"':
                case '\\':
                case '/':
                    c = esc;
                    break;
                case 'b':
                    c = '\b';
                    break;
                case 'f':
                    c = '\f';
                    break;
                case 'n':
                    c = '\n';
                    break;
                case 'r':
                    c = '\r';
                    break;
                case 't':
                    c = '\t';
                    break;
                case 'u': {
                    if (end - p < 4) return false;
                    uint32_t cp = 0;
                    for (int i = 0; i < 4; i++) {
                        char hc = p[i];
                        cp <<= 4;
                        if (hc >= '0' && hc <= '9') cp |= (uint32_t)(hc - '0');
                        else if (hc >= 'a' && hc <= 'f') cp |= (uint32_t)(hc - 'a' + 10);
                        else if (hc >= 'A' && hc <= 'F') cp |= (uint32_t)(hc - 'A' + 10);
                        else return false;
                    }
                    p += 4;
                    if (cp < 0x80u) {
                        if (o + 1 >= out_cap) return false;
                        out[o++] = (char)cp;
                    } else if (cp < 0x800u) {
                        if (o + 2 >= out_cap) return false;
                        out[o++] = (char)(0xC0u | (cp >> 6));
                        out[o++] = (char)(0x80u | (cp & 0x3Fu));
                    } else {
                        if (o + 3 >= out_cap) return false;
                        out[o++] = (char)(0xE0u | (cp >> 12));
                        out[o++] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
                        out[o++] = (char)(0x80u | (cp & 0x3Fu));
                    }
                    continue;
                }
                default:
                    return false;
            }
        }
        if (o + 1 >= out_cap) return false;
        out[o++] = (char)c;
    }
    out[o] = '\0';
    return true;
}

static bool json_extract_u64(const char *val, size_t len, uint64_t *out) {
    if (!val || len == 0) return false;
    uint64_t acc = 0;
    for (size_t i = 0; i < len; i++) {
        if (!isdigit((unsigned char)val[i])) return false;
        uint64_t digit = (uint64_t)(val[i] - '0');
        if (acc > (UINT64_MAX - digit) / 10ull) return false;
        acc = acc * 10ull + digit;
    }
    *out = acc;
    return true;
}

/* ── Bridge State & Buffers ─────────────────────────────────────────────── */

typedef struct {
    bool active;
    bool is_subscriber;
    bool received_first_line;
    bool close_after_write;
    int fd;
    uint64_t gen;
    uint64_t connect_ms;
    char *rbuf;
    size_t rlen;
    size_t rcap;
    char *wbuf;
    size_t wpos;
    size_t wlen;
    size_t wcap;
} BridgeClient;

typedef struct {
    bool used;
    uint64_t bridge_id;
    int client_slot;
    uint64_t client_gen;
    bool is_subscriber;
    uint64_t deadline_ms;
    char *orig_id_json;
} PendingRpc;

enum ChannelIndex {
    CH_TABS = 0,
    CH_MEDIA = 1,
    CH_DOWNLOADS = 2,
    CH_PRIVACY = 3,
    CH_SESSIONS = 4,
    CH_CONFIG = 5,
    CH_MANIFESTS = 6,
    CH_PIP = 7,
    CH_COUNT = 8
};

static const char *CHANNEL_NAMES[CH_COUNT] = {
    "tabs",
    "media",
    "downloads",
    "privacy",
    "sessions",
    "config",
    "manifests",
    "pip",
};

static const char *CHANNEL_EVENTS[CH_COUNT] = {
    "tabs_updated",
    "media_updated",
    "downloads_updated",
    "privacy_updated",
    "sessions_updated",
    "config_updated",
    "manifests_updated",
    "pip_updated",
};

typedef struct {
    char *channels[CH_COUNT];
    size_t channel_lens[CH_COUNT];

    BridgeClient clients[MAX_CLIENTS];
    uint64_t next_client_gen;

    PendingRpc pending[MAX_PENDING_RPCS];
    uint64_t next_rpc_id;

    uint8_t in_hdr[4];
    size_t in_hdr_pos;
    char *in_body;
    uint32_t in_body_len;
    uint32_t in_body_pos;

    char browser_exe[PATH_MAX];
    char sock_path[PATH_MAX];
    ino_t sock_inode;
    dev_t sock_dev;
    int listen_fd;
    bool running;
} BridgeState;

static void close_client(BridgeState *st, int slot) {
    BridgeClient *c = &st->clients[slot];
    if (!c->active) return;

    for (size_t i = 0; i < MAX_PENDING_RPCS; i++) {
        PendingRpc *pr = &st->pending[i];
        if (pr->used && pr->client_slot == slot && pr->client_gen == c->gen) {
            free(pr->orig_id_json);
            memset(pr, 0, sizeof(*pr));
        }
    }

    if (c->fd >= 0) close(c->fd);
    free(c->rbuf);
    free(c->wbuf);
    memset(c, 0, sizeof(*c));
    c->fd = -1;
}

#define CLIENT_BUF_BASE_CAP 4096
#define CLIENT_BUF_SHRINK_THRESHOLD (64 * 1024)

static void shrink_client_buf_if_idle(char **buf, size_t *cap) {
    if (*cap > CLIENT_BUF_SHRINK_THRESHOLD) {
        char *nb = realloc(*buf, CLIENT_BUF_BASE_CAP);
        if (nb) {
            *buf = nb;
            *cap = CLIENT_BUF_BASE_CAP;
        }
    }
}

static bool enqueue_client_bytes(BridgeState *st, int slot, const char *data, size_t len) {
    BridgeClient *c = &st->clients[slot];
    if (!c->active || len == 0) return true;

    if (c->wpos == c->wlen) {
        c->wpos = 0;
        c->wlen = 0;
    } else if (c->wpos > 4096) {
        size_t rem = c->wlen - c->wpos;
        memmove(c->wbuf, c->wbuf + c->wpos, rem);
        c->wpos = 0;
        c->wlen = rem;
    }

    size_t queued = c->wlen - c->wpos;
    if (queued + len > MAX_CLIENT_OUTBUF_BYTES) {
        close_client(st, slot);
        return false;
    }

    if (c->wlen + len > c->wcap) {
        size_t new_cap = c->wcap ? c->wcap : 4096;
        while (new_cap < c->wlen + len) new_cap *= 2;
        char *nb = realloc(c->wbuf, new_cap);
        if (!nb) {
            close_client(st, slot);
            return false;
        }
        c->wbuf = nb;
        c->wcap = new_cap;
    }
    memcpy(c->wbuf + c->wlen, data, len);
    c->wlen += len;
    return true;
}

static void broadcast_line(BridgeState *st, const char *line, size_t len) {
    for (int i = 0; i < MAX_CLIENTS; i++) {
        BridgeClient *c = &st->clients[i];
        if (!c->active || !c->is_subscriber) continue;
        (void)enqueue_client_bytes(st, i, line, len);
    }
}

static bool send_native_frame(const char *json, size_t len) {
    if (len == 0 || len > MAX_NATIVE_FRAME_BYTES) return false;
    uint32_t le_len = (uint32_t)len;
    uint8_t hdr[4] = {
        (uint8_t)(le_len & 0xFFu),
        (uint8_t)((le_len >> 8) & 0xFFu),
        (uint8_t)((le_len >> 16) & 0xFFu),
        (uint8_t)((le_len >> 24) & 0xFFu),
    };
    return write_all_fd(STDOUT_FILENO, hdr, 4) && write_all_fd(STDOUT_FILENO, json, len);
}

static bool set_channel(BridgeState *st, enum ChannelIndex ch, const char *val, size_t vlen) {
    if (st->channel_lens[ch] == vlen && memcmp(st->channels[ch], val, vlen) == 0) {
        return false;
    }
    char *copy = malloc(vlen + 1);
    if (!copy) return false;
    memcpy(copy, val, vlen);
    copy[vlen] = '\0';
    free(st->channels[ch]);
    st->channels[ch] = copy;
    st->channel_lens[ch] = vlen;
    return true;
}

static void enqueue_snapshot(BridgeState *st, int slot) {
    size_t total = 320;
    for (int i = 0; i < CH_COUNT; i++) total += st->channel_lens[i];
    char *msg = malloc(total);
    if (!msg) {
        close_client(st, slot);
        return;
    }
    int n = snprintf(msg,
                     total,
                     "{\"type\":\"snapshot\",\"tabs\":%s,\"media\":%s,\"downloads\":%s,"
                     "\"privacy\":%s,\"sessions\":%s,\"config\":%s,\"manifests\":%s}\n",
                     st->channels[CH_TABS],
                     st->channels[CH_MEDIA],
                     st->channels[CH_DOWNLOADS],
                     st->channels[CH_PRIVACY],
                     st->channels[CH_SESSIONS],
                     st->channels[CH_CONFIG],
                     st->channels[CH_MANIFESTS]);
    if (n > 0 && (size_t)n < total) {
        (void)enqueue_client_bytes(st, slot, msg, (size_t)n);
    }
    free(msg);
}

static void enqueue_rpc_reply(BridgeState *st,
                              int slot,
                              uint64_t gen,
                              bool is_subscriber,
                              const char *orig_id_json,
                              const char *ok_slice,
                              size_t ok_len,
                              const char *res_slice,
                              size_t res_len,
                              const char *err_slice,
                              size_t err_len) {
    if (slot < 0 || slot >= MAX_CLIENTS) return;
    BridgeClient *c = &st->clients[slot];
    if (!c->active || c->gen != gen) return;

    const char *id_json = (orig_id_json && *orig_id_json) ? orig_id_json : "null";
    size_t cap = strlen(id_json) + ok_len + res_len + err_len + 96;
    char *msg = malloc(cap);
    if (!msg) return;

    int n = 0;
    if (is_subscriber) {
        n = snprintf(msg,
                     cap,
                     "{\"type\":\"rpc_response\",\"id\":%s,\"ok\":%.*s,\"result\":%.*s,\"error\":%.*s}\n",
                     id_json,
                     (int)ok_len,
                     ok_slice,
                     (int)res_len,
                     res_slice,
                     (int)err_len,
                     err_slice);
    } else {
        n = snprintf(msg,
                     cap,
                     "{\"ok\":%.*s,\"result\":%.*s,\"error\":%.*s}\n",
                     (int)ok_len,
                     ok_slice,
                     (int)res_len,
                     res_slice,
                     (int)err_len,
                     err_slice);
        c->close_after_write = true;
    }

    if (n > 0 && (size_t)n < cap) {
        (void)enqueue_client_bytes(st, slot, msg, (size_t)n);
    }
    free(msg);
}

static void enqueue_client_error(BridgeState *st,
                                 int slot,
                                 bool is_subscriber,
                                 const char *orig_id_json,
                                 const char *message) {
    /* Escape message safely without allocating unnecessary buffers. */
    char err_json[512];
    size_t o = 0;
    err_json[o++] = '"';
    for (const char *p = message ? message : "Bridge error"; *p && o + 4 < sizeof(err_json); p++) {
        unsigned char c = (unsigned char)*p;
        if (c == '"' || c == '\\') {
            err_json[o++] = '\\';
            err_json[o++] = (char)c;
        } else if (c >= 0x20 && c != 0x7f) {
            err_json[o++] = (char)c;
        } else {
            err_json[o++] = ' ';
        }
    }
    err_json[o++] = '"';
    err_json[o] = '\0';

    enqueue_rpc_reply(st,
                      slot,
                      st->clients[slot].gen,
                      is_subscriber,
                      orig_id_json,
                      "false",
                      5,
                      "null",
                      4,
                      err_json,
                      o);
}

static bool is_known_browser_exe(const char *path) {
    const char *slash = strrchr(path, '/');
    const char *base = slash ? slash + 1 : path;
    return strstr(base, "helium") != NULL ||
           strstr(base, "chrom") != NULL ||
           strstr(base, "brave") != NULL ||
           strstr(base, "vivaldi") != NULL ||
           strstr(base, "opera") != NULL ||
           strstr(base, "edge") != NULL;
}

static void detect_browser_exe(BridgeState *st) {
    const char *env_bin = getenv("SAUCE_BROWSER_BIN");
    if (env_bin && *env_bin) {
        snprintf(st->browser_exe, sizeof(st->browser_exe), "%s", env_bin);
        return;
    }
    char proc_link[64];
    snprintf(proc_link, sizeof(proc_link), "/proc/%ld/exe", (long)getppid());
    ssize_t n = readlink(proc_link, st->browser_exe, sizeof(st->browser_exe) - 1);
    if (n > 0) {
        st->browser_exe[n] = '\0';
        const char *del = " (deleted)";
        size_t dlen = strlen(del);
        if ((size_t)n > dlen && strcmp(st->browser_exe + n - dlen, del) == 0) {
            st->browser_exe[n - dlen] = '\0';
        }
        if (access(st->browser_exe, X_OK) == 0 && is_known_browser_exe(st->browser_exe)) return;
    }
    const char *home = getenv("HOME");
    if (home && *home) {
        char candidate[PATH_MAX];
        int written = snprintf(candidate, sizeof(candidate), "%s/.local/bin/helium", home);
        if (written > 0 && (size_t)written < sizeof(candidate) && access(candidate, X_OK) == 0) {
            snprintf(st->browser_exe, sizeof(st->browser_exe), "%s", candidate);
            return;
        }
    }
    const char *fallbacks[] = {
        "/opt/helium/helium",
        "/usr/bin/helium",
        "/usr/bin/chromium",
        NULL
    };
    for (int i = 0; fallbacks[i] != NULL; i++) {
        if (access(fallbacks[i], X_OK) == 0) {
            snprintf(st->browser_exe, sizeof(st->browser_exe), "%s", fallbacks[i]);
            return;
        }
    }
    snprintf(st->browser_exe, sizeof(st->browser_exe), "helium");
}

static bool launch_app_window(const BridgeState *st, const char *url) {
    if (!url) return false;
    if (strncmp(url, "http://", 7) != 0 && strncmp(url, "https://", 8) != 0) return false;
    size_t ulen = strlen(url);
    if (ulen == 0 || ulen > 4096) return false;
    for (size_t i = 0; i < ulen; i++) {
        unsigned char c = (unsigned char)url[i];
        if (c < 0x20 || c == 0x7f) return false;
    }

    size_t arg_cap = ulen + 16;
    char *app_arg = malloc(arg_cap);
    if (!app_arg) return false;
    snprintf(app_arg, arg_cap, "--app=%s", url);

    pid_t pid = fork();
    if (pid == 0) {
        setsid();
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            dup2(devnull, STDIN_FILENO);
            dup2(devnull, STDOUT_FILENO);
            dup2(devnull, STDERR_FILENO);
            if (devnull > STDERR_FILENO) close(devnull);
        }
        char *argv[] = {(char *)st->browser_exe, app_arg, NULL};
        execvp(st->browser_exe, argv);
        _exit(127);
    }
    free(app_arg);
    return pid >= 0;
}

static void handle_native_message(BridgeState *st, const char *msg, size_t len) {
    const char *tval = NULL;
    size_t tlen = 0;
    if (!json_find_field(msg, len, "type", &tval, &tlen)) return;

    char mtype[64];
    if (!json_extract_string(tval, tlen, mtype, sizeof(mtype))) return;

    if (strcmp(mtype, "favicon_sync") == 0) return;

    if (strcmp(mtype, "open_app") == 0) {
        const char *uval = NULL;
        size_t ulen = 0;
        char url[4096];
        if (json_find_field(msg, len, "url", &uval, &ulen) &&
            json_extract_string(uval, ulen, url, sizeof(url))) {
            launch_app_window(st, url);
        }
        return;
    }

    if (strcmp(mtype, "web_notification") == 0) {
        char *line = malloc(len + 2);
        if (line) {
            memcpy(line, msg, len);
            line[len] = '\n';
            line[len + 1] = '\0';
            broadcast_line(st, line, len + 1);
            free(line);
        }
        return;
    }

    if (strcmp(mtype, "rpc_response") == 0) {
        const char *id_val = NULL;
        size_t id_len = 0;
        uint64_t bridge_id = 0;
        if (!json_find_field(msg, len, "id", &id_val, &id_len) ||
            !json_extract_u64(id_val, id_len, &bridge_id)) {
            return;
        }
        for (size_t i = 0; i < MAX_PENDING_RPCS; i++) {
            PendingRpc *pr = &st->pending[i];
            if (!pr->used || pr->bridge_id != bridge_id) continue;

            const char *ok_v = "false";
            size_t ok_l = 5;
            if (json_find_field(msg, len, "ok", &ok_v, &ok_l)) {
                if (!((ok_l == 4 && memcmp(ok_v, "true", 4) == 0) ||
                      (ok_l == 5 && memcmp(ok_v, "false", 5) == 0))) {
                    ok_v = "false";
                    ok_l = 5;
                }
            }
            const char *res_v = "null";
            size_t res_l = 4;
            (void)json_find_field(msg, len, "result", &res_v, &res_l);

            const char *err_v = "null";
            size_t err_l = 4;
            (void)json_find_field(msg, len, "error", &err_v, &err_l);

            enqueue_rpc_reply(st,
                              pr->client_slot,
                              pr->client_gen,
                              pr->is_subscriber,
                              pr->orig_id_json,
                              ok_v,
                              ok_l,
                              res_v,
                              res_l,
                              err_v,
                              err_l);
            free(pr->orig_id_json);
            memset(pr, 0, sizeof(*pr));
            return;
        }
        return;
    }

    for (int ch = 0; ch < CH_COUNT; ch++) {
        if (strcmp(mtype, CHANNEL_EVENTS[ch]) != 0) continue;

        const char *val = NULL;
        size_t vlen = 0;
        if (!json_find_field(msg, len, CHANNEL_NAMES[ch], &val, &vlen)) return;
        if (ch == CH_CONFIG && (vlen == 0 || val[0] != '{')) return;
        if (!set_channel(st, (enum ChannelIndex)ch, val, vlen)) return;

        size_t bcap = vlen + 64;
        char *bline = malloc(bcap);
        if (!bline) return;
        int n = snprintf(bline,
                         bcap,
                         "{\"type\":\"%s\",\"%s\":%.*s}\n",
                         CHANNEL_EVENTS[ch],
                         CHANNEL_NAMES[ch],
                         (int)vlen,
                         val);
        if (n > 0 && (size_t)n < bcap) {
            broadcast_line(st, bline, (size_t)n);
        }
        free(bline);
        return;
    }
}

static void handle_client_line(BridgeState *st, int slot, const char *line, size_t len) {
    BridgeClient *c = &st->clients[slot];
    if (!c->active) return;

    while (len > 0 && (line[len - 1] == '\r' || line[len - 1] == ' ' || line[len - 1] == '\t')) {
        len--;
    }
    while (len > 0 && (*line == ' ' || *line == '\t')) {
        line++;
        len--;
    }
    if (len == 0) return;

    bool is_first = !c->received_first_line;
    c->received_first_line = true;

    const char *end = line + len;
    if (*line != '{' || skip_value(line, end) != end) {
        enqueue_client_error(st, slot, c->is_subscriber, "null", "Invalid JSON");
        if (!c->is_subscriber) c->close_after_write = true;
        return;
    }

    const char *cmd_v = NULL;
    size_t cmd_l = 0;
    char cmd_str[128] = {0};
    bool has_cmd = json_find_field(line, len, "cmd", &cmd_v, &cmd_l) &&
                   json_extract_string(cmd_v, cmd_l, cmd_str, sizeof(cmd_str));

    if (is_first) {
        const char *type_v = NULL;
        size_t type_l = 0;
        char type_str[64] = {0};
        bool has_type = json_find_field(line, len, "type", &type_v, &type_l) &&
                        json_extract_string(type_v, type_l, type_str, sizeof(type_str));
        if ((has_cmd && strcmp(cmd_str, "subscribe") == 0) ||
            (has_type && strcmp(type_str, "subscribe") == 0)) {
            c->is_subscriber = true;
            enqueue_snapshot(st, slot);
            return;
        }
    }

    const char *id_v = "null";
    size_t id_l = 4;
    (void)json_find_field(line, len, "id", &id_v, &id_l);
    char *orig_id = malloc(id_l + 1);
    if (!orig_id) {
        close_client(st, slot);
        return;
    }
    memcpy(orig_id, id_v, id_l);
    orig_id[id_l] = '\0';

    if (!has_cmd || !*cmd_str) {
        enqueue_client_error(st, slot, c->is_subscriber, orig_id, "Missing cmd");
        if (!c->is_subscriber) c->close_after_write = true;
        free(orig_id);
        return;
    }

    const char *params_v = "{}";
    size_t params_l = 2;
    if (json_find_field(line, len, "params", &params_v, &params_l)) {
        if (params_l == 4 && memcmp(params_v, "null", 4) == 0) {
            params_v = "{}";
            params_l = 2;
        }
    }

    int pslot = -1;
    for (int i = 0; i < MAX_PENDING_RPCS; i++) {
        if (!st->pending[i].used) {
            pslot = i;
            break;
        }
    }
    if (pslot < 0) {
        enqueue_client_error(st, slot, c->is_subscriber, orig_id, "Too many concurrent RPCs");
        if (!c->is_subscriber) c->close_after_write = true;
        free(orig_id);
        return;
    }

    uint64_t bridge_id = st->next_rpc_id++;
    size_t fcap = cmd_l + params_l + 64;
    char *frame = malloc(fcap);
    if (!frame) {
        free(orig_id);
        close_client(st, slot);
        return;
    }
    int fn = snprintf(frame,
                      fcap,
                      "{\"id\":%llu,\"cmd\":%.*s,\"params\":%.*s}",
                      (unsigned long long)bridge_id,
                      (int)cmd_l,
                      cmd_v,
                      (int)params_l,
                      params_v);
    if (fn <= 0 || (size_t)fn >= fcap || !send_native_frame(frame, (size_t)fn)) {
        free(frame);
        enqueue_client_error(st, slot, c->is_subscriber, orig_id, "Failed writing to browser");
        if (!c->is_subscriber) c->close_after_write = true;
        free(orig_id);
        st->running = false;
        return;
    }
    free(frame);

    st->pending[pslot] = (PendingRpc){
        .used = true,
        .bridge_id = bridge_id,
        .client_slot = slot,
        .client_gen = c->gen,
        .is_subscriber = c->is_subscriber,
        .deadline_ms = now_ms() + RPC_TIMEOUT_MS,
        .orig_id_json = orig_id,
    };
}

static bool pump_stdin(BridgeState *st) {
    for (;;) {
        if (st->in_hdr_pos < 4) {
            ssize_t n = read(STDIN_FILENO, st->in_hdr + st->in_hdr_pos, 4 - st->in_hdr_pos);
            if (n > 0) {
                st->in_hdr_pos += (size_t)n;
                if (st->in_hdr_pos < 4) continue;
                st->in_body_len = (uint32_t)st->in_hdr[0] |
                                  ((uint32_t)st->in_hdr[1] << 8) |
                                  ((uint32_t)st->in_hdr[2] << 16) |
                                  ((uint32_t)st->in_hdr[3] << 24);
                if (st->in_body_len == 0 || st->in_body_len > MAX_NATIVE_FRAME_BYTES) {
                    return false;
                }
                st->in_body = malloc((size_t)st->in_body_len + 1);
                if (!st->in_body) return false;
                st->in_body_pos = 0;
            } else if (n == 0) {
                return false;
            } else if (errno == EINTR) {
                continue;
            } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
                return true;
            } else {
                return false;
            }
        }

        while (st->in_body_pos < st->in_body_len) {
            ssize_t n = read(STDIN_FILENO,
                             st->in_body + st->in_body_pos,
                             st->in_body_len - st->in_body_pos);
            if (n > 0) {
                st->in_body_pos += (uint32_t)n;
            } else if (n == 0) {
                return false;
            } else if (errno == EINTR) {
                continue;
            } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
                return true;
            } else {
                return false;
            }
        }

        st->in_body[st->in_body_len] = '\0';
        handle_native_message(st, st->in_body, st->in_body_len);
        free(st->in_body);
        st->in_body = NULL;
        st->in_body_len = 0;
        st->in_body_pos = 0;
        st->in_hdr_pos = 0;
    }
}

static void accept_clients(BridgeState *st) {
    for (;;) {
        int cfd = accept4(st->listen_fd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            break;
        }
        int slot = -1;
        for (int i = 0; i < MAX_CLIENTS; i++) {
            if (!st->clients[i].active) {
                slot = i;
                break;
            }
        }
        if (slot < 0) {
            close(cfd);
            continue;
        }
        st->clients[slot] = (BridgeClient){
            .active = true,
            .fd = cfd,
            .gen = st->next_client_gen++,
            .connect_ms = now_ms(),
        };
    }
}

static void pump_client_read(BridgeState *st, int slot) {
    BridgeClient *c = &st->clients[slot];
    char tmp[4096];

    for (;;) {
        if (!c->active) return;
        ssize_t n = read(c->fd, tmp, sizeof(tmp));
        if (n > 0) {
            if (c->rlen + (size_t)n > MAX_CLIENT_LINE_BYTES) {
                close_client(st, slot);
                return;
            }
            if (c->rlen + (size_t)n > c->rcap) {
                size_t ncap = c->rcap ? c->rcap : 4096;
                while (ncap < c->rlen + (size_t)n) ncap *= 2;
                char *nb = realloc(c->rbuf, ncap);
                if (!nb) {
                    close_client(st, slot);
                    return;
                }
                c->rbuf = nb;
                c->rcap = ncap;
            }
            memcpy(c->rbuf + c->rlen, tmp, (size_t)n);
            c->rlen += (size_t)n;

            size_t scan_start = 0;
            while (c->active) {
                const char *nl = memchr(c->rbuf + scan_start, '\n', c->rlen - scan_start);
                if (!nl) break;
                size_t line_len = (size_t)(nl - (c->rbuf + scan_start));
                handle_client_line(st, slot, c->rbuf + scan_start, line_len);
                scan_start += line_len + 1;
            }
            if (c->active && scan_start > 0) {
                size_t rem = c->rlen - scan_start;
                if (rem > 0) {
                    memmove(c->rbuf, c->rbuf + scan_start, rem);
                } else {
                    shrink_client_buf_if_idle(&c->rbuf, &c->rcap);
                }
                c->rlen = rem;
            }
        } else if (n == 0) {
            close_client(st, slot);
            return;
        } else if (errno == EINTR) {
            continue;
        } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return;
        } else {
            close_client(st, slot);
            return;
        }
    }
}

static void pump_client_write(BridgeState *st, int slot) {
    BridgeClient *c = &st->clients[slot];
    while (c->active && c->wpos < c->wlen) {
        ssize_t n = write(c->fd, c->wbuf + c->wpos, c->wlen - c->wpos);
        if (n > 0) {
            c->wpos += (size_t)n;
        } else if (errno == EINTR) {
            continue;
        } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return;
        } else {
            close_client(st, slot);
            return;
        }
    }
    if (c->active && c->wpos == c->wlen) {
        c->wpos = 0;
        c->wlen = 0;
        if (c->close_after_write) {
            close_client(st, slot);
        } else {
            shrink_client_buf_if_idle(&c->wbuf, &c->wcap);
        }
    }
}

static void check_timeouts(BridgeState *st, bool *need_tick) {
    uint64_t now = now_ms();
    bool tick = false;

    for (size_t i = 0; i < MAX_PENDING_RPCS; i++) {
        PendingRpc *pr = &st->pending[i];
        if (!pr->used) continue;
        if (now >= pr->deadline_ms) {
            enqueue_client_error(st,
                                 pr->client_slot,
                                 pr->is_subscriber,
                                 pr->orig_id_json,
                                 "Browser RPC timed out");
            free(pr->orig_id_json);
            memset(pr, 0, sizeof(*pr));
        } else {
            tick = true;
        }
    }

    for (int i = 0; i < MAX_CLIENTS; i++) {
        BridgeClient *c = &st->clients[i];
        if (!c->active || c->is_subscriber || c->received_first_line) continue;
        if (now - c->connect_ms >= HANDSHAKE_TIMEOUT_MS) {
            close_client(st, i);
        } else {
            tick = true;
        }
    }

    *need_tick = tick;
}

int main(int argc, char **argv) {
    if (argc >= 2 && strcmp(argv[1], "--reload") == 0) {
        return run_cli_cmd("{\"cmd\":\"reload_extension\"}\n");
    }
    if (argc >= 2 && strcmp(argv[1], "--pip-toggle") == 0) {
        return run_cli_cmd("{\"cmd\":\"pip_toggle\"}\n");
    }
    if (argc >= 3 && strcmp(argv[1], "--open-app") == 0 && argv[2][0]) {
        BridgeState st = {0};
        detect_browser_exe(&st);
        return launch_app_window(&st, argv[2]) ? 0 : 1;
    }
    if (argc >= 2 && strncmp(argv[1], "--open-app=", 11) == 0 && argv[1][11]) {
        BridgeState st = {0};
        detect_browser_exe(&st);
        return launch_app_window(&st, argv[1] + 11) ? 0 : 1;
    }

    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa_chld;
    memset(&sa_chld, 0, sizeof(sa_chld));
    sa_chld.sa_handler = SIG_IGN;
    sa_chld.sa_flags = SA_NOCLDWAIT;
    sigaction(SIGCHLD, &sa_chld, NULL);

    struct sigaction sa_term;
    memset(&sa_term, 0, sizeof(sa_term));
    sa_term.sa_handler = on_signal;
    sigaction(SIGTERM, &sa_term, NULL);
    sigaction(SIGINT, &sa_term, NULL);

    BridgeState st;
    memset(&st, 0, sizeof(st));
    st.next_client_gen = 1;
    st.next_rpc_id = 1;
    st.listen_fd = -1;
    st.running = true;
    for (int i = 0; i < MAX_CLIENTS; i++) st.clients[i].fd = -1;

    for (int i = 0; i < CH_COUNT; i++) {
        const char *init_val = (i == CH_CONFIG) ? "{\"noTabsEnabled\":true}" : "[]";
        st.channel_lens[i] = strlen(init_val);
        st.channels[i] = strdup(init_val);
        if (!st.channels[i]) return 1;
    }

    detect_browser_exe(&st);
    resolve_primary_sock_path(st.sock_path, sizeof(st.sock_path));

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(st.sock_path) >= sizeof(addr.sun_path)) {
        fprintf(stderr, "[browser-bridge] Socket path too long: %s\n", st.sock_path);
        return 1;
    }
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", st.sock_path);

    unlink(st.sock_path);
    st.listen_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (st.listen_fd < 0) {
        fprintf(stderr, "[browser-bridge] socket() failed: %s\n", strerror(errno));
        return 1;
    }
    if (bind(st.listen_fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
        fprintf(stderr, "[browser-bridge] bind(%s) failed: %s\n", st.sock_path, strerror(errno));
        close(st.listen_fd);
        return 1;
    }
    chmod(st.sock_path, 0600);
    if (listen(st.listen_fd, 16) != 0) {
        fprintf(stderr, "[browser-bridge] listen() failed: %s\n", strerror(errno));
        close(st.listen_fd);
        unlink(st.sock_path);
        return 1;
    }

    struct stat sock_st;
    if (stat(st.sock_path, &sock_st) == 0) {
        st.sock_inode = sock_st.st_ino;
        st.sock_dev = sock_st.st_dev;
    }

    int in_flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (in_flags >= 0) {
        (void)fcntl(STDIN_FILENO, F_SETFL, in_flags | O_NONBLOCK);
    }

    while (st.running && !g_stop) {
        bool need_tick = false;
        check_timeouts(&st, &need_tick);

        struct pollfd pfds[2 + MAX_CLIENTS];
        int slot_map[2 + MAX_CLIENTS];
        nfds_t nfds = 0;

        pfds[nfds] = (struct pollfd){.fd = STDIN_FILENO, .events = POLLIN, .revents = 0};
        slot_map[nfds++] = -1;

        pfds[nfds] = (struct pollfd){.fd = st.listen_fd, .events = POLLIN, .revents = 0};
        slot_map[nfds++] = -2;

        for (int i = 0; i < MAX_CLIENTS; i++) {
            BridgeClient *c = &st.clients[i];
            if (!c->active) continue;
            short ev = POLLIN;
            if (c->wpos < c->wlen) ev |= POLLOUT;
            pfds[nfds] = (struct pollfd){.fd = c->fd, .events = ev, .revents = 0};
            slot_map[nfds++] = i;
        }

        int rc = poll(pfds, nfds, need_tick ? POLL_PENDING_TICK_MS : -1);
        if (rc < 0) {
            if (errno == EINTR) continue;
            break;
        }

        for (nfds_t idx = 0; idx < nfds && st.running; idx++) {
            short rev = pfds[idx].revents;
            if (rev == 0) continue;
            int tag = slot_map[idx];

            if (tag == -1) {
                if (rev & (POLLIN | POLLHUP | POLLERR)) {
                    if (!pump_stdin(&st)) {
                        st.running = false;
                        break;
                    }
                }
            } else if (tag == -2) {
                if (rev & POLLIN) {
                    accept_clients(&st);
                }
            } else if (tag >= 0) {
                if (rev & POLLOUT) pump_client_write(&st, tag);
                if (st.clients[tag].active && (rev & (POLLIN | POLLHUP))) {
                    pump_client_read(&st, tag);
                } else if (st.clients[tag].active && (rev & POLLERR)) {
                    close_client(&st, tag);
                }
            }
        }
    }

    for (int i = 0; i < MAX_CLIENTS; i++) close_client(&st, i);
    for (size_t i = 0; i < MAX_PENDING_RPCS; i++) free(st.pending[i].orig_id_json);
    free(st.in_body);
    if (st.listen_fd >= 0) close(st.listen_fd);

    struct stat cur_st;
    if (st.sock_inode != 0 && stat(st.sock_path, &cur_st) == 0 &&
        cur_st.st_ino == st.sock_inode && cur_st.st_dev == st.sock_dev) {
        unlink(st.sock_path);
    }

    for (int i = 0; i < CH_COUNT; i++) free(st.channels[i]);
    return 0;
}
