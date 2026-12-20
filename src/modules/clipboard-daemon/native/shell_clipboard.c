/*
 * shell-clipboard — Native Wayland `ext-data-control-v1` Clipboard Manager Daemon.
 *
 * Security & reliability features:
 * - Zero shell-out / zero command-injection risk (pure Wayland `ext-data-control-v1`).
 * - `prctl(PR_SET_PDEATHSIG, SIGTERM)` + parent-PID race guard.
 * - Privacy Filter: inspects offered MIME types BEFORE requesting transfer; immediately skips
 *   storing if `x-kde-passwordManagerHint` or `application/x-kde-passwordManagerHint` is present
 *   (KeePassXC, Bitwarden, 1Password, etc.) — zero secret bytes ever read!
 * - Fully asynchronous non-blocking `poll()` receive & send pipe transfers with stall timeouts,
 *   so hung/slow clients can never freeze or deadlock the daemon.
 * - Prefers `image/png` (validated PNG magic, saved with `0700`/`0600` + `O_NOFOLLOW` to
 *   `$XDG_RUNTIME_DIR/shell/clip/<id>.png`, max 10 MiB) or UTF-8 text (max 256 KiB).
 * - FNV-1a 64-bit consecutive deduplication + LRU cap at 60 items (evicting & unlinking old PNGs).
 *
 * Output (stdout, NDJSON):
 *   {"event":"ready"}
 *   {"event":"added","id":1,"kind":"text"|"image","mime":"...","preview":"...","text":...,"imagePath":...,"size":...,"ts":...}
 *   {"event":"selected","id":1}
 *   {"event":"deleted","id":1}
 *   {"event":"wiped"}
 *   {"event":"list","items":[...]}
 *
 * Input (stdin, line-delimited):
 *   set <id>
 *   delete <id>
 *   put <mime> <b64>
 *   wipe
 *   list
 *   quit
 */

#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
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
#include <strings.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <wayland-client.h>
#include "ext-data-control-v1-client-protocol.h"

#define MAX_HISTORY_ITEMS     60
#define MAX_TEXT_BYTES        (256u * 1024u)
#define MAX_IMAGE_BYTES       (10u * 1024u * 1024u)
#define MAX_PENDING_SENDS     16
#define TRANSFER_TIMEOUT_MS   3000LL
#define MAX_STDIN_LINE_BYTES  (32u * 1024u * 1024u)
#define STDIN_IDLE_CAP_BYTES  4096
#define SELF_MARKER_MIME      "application/x-shell-clip-self"

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

typedef enum {
    CLIP_TEXT = 0,
    CLIP_IMAGE = 1,
} ClipKind;

typedef struct {
    uint64_t id;
    ClipKind kind;
    char *mime;
    char *preview;
    char *text;       /* non-NULL for CLIP_TEXT */
    char *html;       /* optional text/html alongside plain text */
    char *image_path; /* non-NULL for CLIP_IMAGE */
    size_t size;
    uint64_t hash;
    int64_t ts_ms;
} ClipItem;

typedef struct OfferNode {
    struct ext_data_control_offer_v1 *offer;
    bool is_secret;
    bool is_self;
    bool has_png;
    bool has_jpeg;
    bool has_webp;
    bool has_uri_list;
    bool has_html;
    bool has_utf8;
    bool has_text;
    bool has_utf8_string;
    char utf8_mime[128];
    struct OfferNode *next;
} OfferNode;

typedef struct {
    int fd;
    struct ext_data_control_offer_v1 *offer;
    ClipKind kind;
    char mime[128];
    uint8_t *buf;
    size_t len;
    size_t cap;
    size_t max_bytes;
    int64_t deadline_ms;
    /* Optional second phase to fetch text/html alongside plain text */
    bool fetch_html_next;
    bool in_html_phase;
    uint8_t *primary_buf;
    size_t primary_len;
} PendingRecv;

typedef struct {
    int fd;
    uint8_t *data;
    size_t len;
    size_t offset;
    int64_t deadline_ms;
} PendingSend;

typedef struct {
    struct ext_data_control_source_v1 *source;
    uint64_t item_id;
    ClipKind kind;
    char mime[128];
    uint8_t *data;
    size_t len;
    uint8_t *html_data;
    size_t html_len;
} ActiveSource;

typedef struct {
    struct wl_display *display;
    struct wl_registry *registry;
    struct wl_seat *seat;
    uint32_t seat_name;
    struct ext_data_control_manager_v1 *mgr;
    uint32_t mgr_name;
    struct ext_data_control_device_v1 *device;

    char clip_dir[PATH_MAX];
    bool flush_pending;
    bool wl_fatal;
    bool last_selection_was_secret;
    bool suppress_persist_once;

    OfferNode *offers;
    PendingRecv recv;
    ActiveSource *active_source;
    PendingSend sends[MAX_PENDING_SENDS];

    ClipItem items[MAX_HISTORY_ITEMS];
    size_t item_count;
    uint64_t next_id;
} App;

/* ---------- Utilities ---------- */

static int64_t now_realtime_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static int64_t now_monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static uint64_t fnv1a_64(const uint8_t *data, size_t len) {
    uint64_t h = 14695981039346656037ULL;
    for (size_t i = 0; i < len; i++) {
        h ^= (uint64_t)data[i];
        h *= 1099511628211ULL;
    }
    return h;
}

static char *xstrdup(const char *s) {
    if (!s) return NULL;
    size_t n = strlen(s);
    char *out = (char *)malloc(n + 1);
    if (!out) return NULL;
    memcpy(out, s, n + 1);
    return out;
}

static void print_json_str(FILE *out, const char *s) {
    if (!s) {
        fputs("null", out);
        return;
    }
    fputc('"', out);
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        switch (*p) {
            case '"':  fputs("\\\"", out); break;
            case '\\': fputs("\\\\", out); break;
            case '\b': fputs("\\b", out); break;
            case '\f': fputs("\\f", out); break;
            case '\n': fputs("\\n", out); break;
            case '\r': fputs("\\r", out); break;
            case '\t': fputs("\\t", out); break;
            default:
                if (*p < 0x20) {
                    fprintf(out, "\\u%04x", *p);
                } else {
                    fputc((int)*p, out);
                }
                break;
        }
    }
    fputc('"', out);
}

static void flush_wl(App *app) {
    if (!app->display) return;
    if (wl_display_flush(app->display) < 0) {
        if (errno == EAGAIN) {
            app->flush_pending = true;
        } else if (errno != EPIPE) {
            app->wl_fatal = true;
            g_stop = 1;
        }
    } else {
        app->flush_pending = false;
    }
}

static bool ensure_dir_0700(const char *path) {
    if (mkdir(path, 0700) == 0) {
        (void)chmod(path, 0700);
        return true;
    }
    if (errno == EEXIST) {
        struct stat st;
        if (lstat(path, &st) == 0 && S_ISDIR(st.st_mode) && st.st_uid == getuid()) {
            (void)chmod(path, 0700);
            return true;
        }
    }
    return false;
}

static bool init_clip_dir(App *app) {
    const char *xdg = getenv("XDG_RUNTIME_DIR");
    if (!xdg || !xdg[0]) {
        fprintf(stderr, "shell-clipboard: XDG_RUNTIME_DIR must be set\n");
        return false;
    }
    char parent[PATH_MAX];
    int n1 = snprintf(parent, sizeof(parent), "%s/shell", xdg);
    if (n1 < 0 || (size_t)n1 >= sizeof(parent)) return false;
    if (!ensure_dir_0700(parent)) {
        fprintf(stderr, "shell-clipboard: failed to create secure dir %s\n", parent);
        return false;
    }

    int n2 = snprintf(app->clip_dir, sizeof(app->clip_dir), "%s/clip", parent);
    if (n2 < 0 || (size_t)n2 >= sizeof(app->clip_dir)) return false;
    if (!ensure_dir_0700(app->clip_dir)) {
        fprintf(stderr, "shell-clipboard: failed to create secure dir %s\n", app->clip_dir);
        return false;
    }
    return true;
}

/* Build a single-line UTF-8-safe preview string (up to ~160 bytes) */
static char *make_text_preview(const char *text, size_t len) {
    char out[192];
    size_t pos = 0;
    bool prev_space = true;

    for (size_t i = 0; i < len && pos < 160; i++) {
        unsigned char c = (unsigned char)text[i];
        if (c == '\0') break;
        if (c == '\n' || c == '\r' || c == '\t' || c == ' ') {
            if (!prev_space && pos < 160) {
                out[pos++] = ' ';
                prev_space = true;
            }
            continue;
        }
        if (c < 0x20) continue;
        /* Avoid splitting a multi-byte UTF-8 sequence at boundary */
        if ((c & 0xC0) == 0xC0) {
            size_t seq_len = 1;
            if ((c & 0xE0) == 0xC0) seq_len = 2;
            else if ((c & 0xF0) == 0xE0) seq_len = 3;
            else if ((c & 0xF8) == 0xF0) seq_len = 4;
            if (pos + seq_len > 160 || i + seq_len > len) break;
        }
        out[pos++] = (char)c;
        prev_space = false;
    }
    while (pos > 0 && out[pos - 1] == ' ') pos--;
    out[pos] = '\0';
    return xstrdup(out);
}

static bool has_valid_image_magic(const char *mime, const uint8_t *buf, size_t len) {
    if (!mime || !buf) return false;
    if (strcmp(mime, "image/png") == 0) {
        static const uint8_t magic[8] = { 0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n' };
        return len >= 8 && memcmp(buf, magic, 8) == 0;
    }
    if (strcmp(mime, "image/jpeg") == 0) {
        return len >= 3 && buf[0] == 0xFF && buf[1] == 0xD8 && buf[2] == 0xFF;
    }
    if (strcmp(mime, "image/webp") == 0) {
        return len >= 12 && memcmp(buf, "RIFF", 4) == 0 && memcmp(buf + 8, "WEBP", 4) == 0;
    }
    return false;
}

static const char *image_ext_for_mime(const char *mime) {
    if (mime && strcmp(mime, "image/jpeg") == 0) return "jpg";
    if (mime && strcmp(mime, "image/webp") == 0) return "webp";
    return "png";
}

/* Replace any invalid UTF-8 byte sequences in-place with '?' so NDJSON output is always valid UTF-8. */
static void sanitize_utf8_inplace(char *s, size_t len) {
    unsigned char *p = (unsigned char *)s;
    size_t i = 0;
    while (i < len) {
        unsigned char c = p[i];
        if (c < 0x80) {
            i += 1;
        } else if (c >= 0xC2 && c <= 0xDF && i + 1 < len &&
                   (p[i + 1] & 0xC0) == 0x80) {
            i += 2;
        } else if (c == 0xE0 && i + 2 < len &&
                   p[i + 1] >= 0xA0 && p[i + 1] <= 0xBF &&
                   (p[i + 2] & 0xC0) == 0x80) {
            i += 3;
        } else if (((c >= 0xE1 && c <= 0xEC) || c == 0xEE || c == 0xEF) && i + 2 < len &&
                   (p[i + 1] & 0xC0) == 0x80 &&
                   (p[i + 2] & 0xC0) == 0x80) {
            i += 3;
        } else if (c == 0xED && i + 2 < len &&
                   p[i + 1] >= 0x80 && p[i + 1] <= 0x9F &&
                   (p[i + 2] & 0xC0) == 0x80) {
            i += 3;
        } else if (c == 0xF0 && i + 3 < len &&
                   p[i + 1] >= 0x90 && p[i + 1] <= 0xBF &&
                   (p[i + 2] & 0xC0) == 0x80 &&
                   (p[i + 3] & 0xC0) == 0x80) {
            i += 4;
        } else if (c >= 0xF1 && c <= 0xF3 && i + 3 < len &&
                   (p[i + 1] & 0xC0) == 0x80 &&
                   (p[i + 2] & 0xC0) == 0x80 &&
                   (p[i + 3] & 0xC0) == 0x80) {
            i += 4;
        } else if (c == 0xF4 && i + 3 < len &&
                   p[i + 1] >= 0x80 && p[i + 1] <= 0x8F &&
                   (p[i + 2] & 0xC0) == 0x80 &&
                   (p[i + 3] & 0xC0) == 0x80) {
            i += 4;
        } else {
            p[i] = '?';
            i += 1;
        }
    }
}

static void emit_item_fields(const ClipItem *it) {
    fprintf(stdout, "\"id\":%llu,\"kind\":\"%s\",\"mime\":",
            (unsigned long long)it->id,
            it->kind == CLIP_IMAGE ? "image" : "text");
    print_json_str(stdout, it->mime);
    fputs(",\"preview\":", stdout);
    print_json_str(stdout, it->preview);
    fputs(",\"text\":", stdout);
    print_json_str(stdout, it->text);
    if (it->html) {
        fputs(",\"html\":", stdout);
        print_json_str(stdout, it->html);
    }
    fputs(",\"imagePath\":", stdout);
    print_json_str(stdout, it->image_path);
    fprintf(stdout, ",\"hash\":\"%016llx\",\"size\":%zu,\"ts\":%lld",
            (unsigned long long)it->hash, it->size, (long long)it->ts_ms);
}

static void emit_added(const ClipItem *it) {
    fputs("{\"event\":\"added\",", stdout);
    emit_item_fields(it);
    fputs("}\n", stdout);
    fflush(stdout);
}

/* ---------- History Management ---------- */

static bool is_ephemeral_clip_image_name(const char *name) {
    if (!name || !name[0]) return false;
    size_t digits = 0;
    while (name[digits] >= '0' && name[digits] <= '9') digits++;
    if (digits == 0) return false;
    const char *ext = name + digits;
    return strcmp(ext, ".png") == 0 || strcmp(ext, ".jpg") == 0 || strcmp(ext, ".webp") == 0;
}

/* Unlinks only ephemeral numeric `<id>.(png|jpg|webp)` regular files in `$XDG_RUNTIME_DIR/shell/clip/`
 * without recursing into subdirectories or touching persisted pinned copies. */
static void purge_ephemeral_clip_files(const char *clip_dir) {
    if (!clip_dir || !clip_dir[0]) return;
    DIR *dir = opendir(clip_dir);
    if (!dir) return;
    int dfd = dirfd(dir);
    if (dfd >= 0) {
        struct dirent *ent;
        while ((ent = readdir(dir)) != NULL) {
            if (!is_ephemeral_clip_image_name(ent->d_name)) continue;
            struct stat st;
            if (fstatat(dfd, ent->d_name, &st, AT_SYMLINK_NOFOLLOW) == 0 && S_ISREG(st.st_mode)) {
                (void)unlinkat(dfd, ent->d_name, 0);
            }
        }
    }
    closedir(dir);
}

static void free_clip_item(ClipItem *it, bool unlink_file) {
    if (unlink_file && it->image_path) {
        (void)unlink(it->image_path);
    }
    free(it->mime);
    free(it->preview);
    free(it->text);
    free(it->html);
    free(it->image_path);
    memset(it, 0, sizeof(*it));
}

static bool write_secure_file(const char *path, const uint8_t *data, size_t len) {
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) return false;
    size_t written = 0;
    while (written < len) {
        ssize_t n = write(fd, data + written, len - written);
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            (void)unlink(path);
            return false;
        }
        written += (size_t)n;
    }
    if (close(fd) < 0) {
        (void)unlink(path);
        return false;
    }
    return true;
}

static uint8_t *read_secure_file(const char *path, size_t max_bytes, size_t *out_len) {
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return NULL;

    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < 0 ||
        (size_t)st.st_size > max_bytes) {
        close(fd);
        return NULL;
    }

    size_t target = (size_t)st.st_size;
    uint8_t *buf = (uint8_t *)malloc(target > 0 ? target : 1);
    if (!buf) {
        close(fd);
        return NULL;
    }

    size_t got = 0;
    while (got < target) {
        ssize_t n = read(fd, buf + got, target - got);
        if (n < 0) {
            if (errno == EINTR) continue;
            free(buf);
            close(fd);
            return NULL;
        }
        if (n == 0) break;
        got += (size_t)n;
    }
    close(fd);
    *out_len = got;
    return buf;
}

static void store_received_item(App *app, ClipKind kind, const char *mime,
                                const uint8_t *data, size_t len,
                                const uint8_t *html_data, size_t html_len) {
    if (!data || len == 0) return;

    size_t effective_len = len;
    if (kind == CLIP_IMAGE) {
        if (!has_valid_image_magic(mime, data, len)) {
            return;
        }
    } else {
        effective_len = strnlen((const char *)data, len);
        if (effective_len == 0) {
            return;
        }
    }

    uint64_t hash = fnv1a_64(data, effective_len);
    /* Consecutive deduplication */
    if (app->item_count > 0 &&
        app->items[0].kind == kind &&
        app->items[0].size == effective_len &&
        app->items[0].hash == hash) {
        return;
    }

    ClipItem item;
    memset(&item, 0, sizeof(item));
    item.id = ++app->next_id;
    item.kind = kind;
    item.mime = xstrdup(mime);
    item.size = effective_len;
    item.hash = hash;
    item.ts_ms = now_realtime_ms();

    if (kind == CLIP_IMAGE) {
        char path[PATH_MAX];
        int n = snprintf(path, sizeof(path), "%s/%llu.%s",
                         app->clip_dir, (unsigned long long)item.id,
                         image_ext_for_mime(mime));
        if (n < 0 || (size_t)n >= sizeof(path) || !write_secure_file(path, data, effective_len)) {
            free_clip_item(&item, false);
            return;
        }
        char prev[64];
        snprintf(prev, sizeof(prev), "Image (%zu bytes)", effective_len);
        item.image_path = xstrdup(path);
        item.preview = xstrdup(prev);
        item.text = NULL;
    } else {
        char *txt = (char *)malloc(effective_len + 1);
        if (!txt) {
            free_clip_item(&item, false);
            return;
        }
        memcpy(txt, data, effective_len);
        txt[effective_len] = '\0';
        sanitize_utf8_inplace(txt, effective_len);
        item.text = txt;
        item.size = effective_len;
        item.preview = make_text_preview(txt, effective_len);
        item.image_path = NULL;
        if (html_data && html_len > 0) {
            size_t actual_html_len = strnlen((const char *)html_data, html_len);
            if (actual_html_len > 0) {
                char *ht = (char *)malloc(actual_html_len + 1);
                if (ht) {
                    memcpy(ht, html_data, actual_html_len);
                    ht[actual_html_len] = '\0';
                    sanitize_utf8_inplace(ht, actual_html_len);
                    item.html = ht;
                }
            }
        }
    }

    /* LRU cap at MAX_HISTORY_ITEMS (evict oldest & unlink its image blob) */
    if (app->item_count >= MAX_HISTORY_ITEMS) {
        free_clip_item(&app->items[MAX_HISTORY_ITEMS - 1], true);
        app->item_count = MAX_HISTORY_ITEMS - 1;
    }

    if (app->item_count > 0) {
        memmove(&app->items[1], &app->items[0], app->item_count * sizeof(ClipItem));
    }
    app->items[0] = item;
    app->item_count++;

    emit_added(&app->items[0]);
}

/* ---------- Pending Async Receive / Send Management ---------- */

static void cancel_pending_recv(App *app) {
    if (app->recv.fd >= 0) {
        close(app->recv.fd);
        app->recv.fd = -1;
    }
    if (app->recv.offer) {
        ext_data_control_offer_v1_destroy(app->recv.offer);
        app->recv.offer = NULL;
    }
    free(app->recv.buf);
    app->recv.buf = NULL;
    app->recv.len = 0;
    app->recv.cap = 0;
    app->recv.deadline_ms = 0;
    free(app->recv.primary_buf);
    app->recv.primary_buf = NULL;
    app->recv.primary_len = 0;
    app->recv.fetch_html_next = false;
    app->recv.in_html_phase = false;
}

static void close_pending_send(PendingSend *ps) {
    if (ps->fd >= 0) {
        close(ps->fd);
        ps->fd = -1;
    }
    free(ps->data);
    ps->data = NULL;
    ps->len = 0;
    ps->offset = 0;
    ps->deadline_ms = 0;
}

static void enqueue_pending_send(App *app, int fd, const uint8_t *data, size_t len) {
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl >= 0) (void)fcntl(fd, F_SETFL, fl | O_NONBLOCK);

    for (int i = 0; i < MAX_PENDING_SENDS; i++) {
        if (app->sends[i].fd < 0) {
            uint8_t *copy = (uint8_t *)malloc(len > 0 ? len : 1);
            if (!copy) {
                close(fd);
                return;
            }
            if (len > 0) memcpy(copy, data, len);
            app->sends[i].fd = fd;
            app->sends[i].data = copy;
            app->sends[i].len = len;
            app->sends[i].offset = 0;
            app->sends[i].deadline_ms = now_monotonic_ms() + TRANSFER_TIMEOUT_MS;
            return;
        }
    }
    /* All slots busy — drop gracefully */
    close(fd);
}

/* ---------- Wayland Offer Tracking ---------- */

static OfferNode *detach_offer_node(App *app, struct ext_data_control_offer_v1 *offer) {
    OfferNode **pp = &app->offers;
    while (*pp) {
        if ((*pp)->offer == offer) {
            OfferNode *found = *pp;
            *pp = found->next;
            found->next = NULL;
            return found;
        }
        pp = &(*pp)->next;
    }
    return NULL;
}

static void on_offer_mime(void *data, struct ext_data_control_offer_v1 *offer, const char *mime) {
    (void)offer;
    OfferNode *node = (OfferNode *)data;
    if (!node || !mime) return;

    if (strcmp(mime, "x-kde-passwordManagerHint") == 0 ||
        strcmp(mime, "application/x-kde-passwordManagerHint") == 0) {
        node->is_secret = true;
    } else if (strcmp(mime, SELF_MARKER_MIME) == 0) {
        node->is_self = true;
    } else if (strcmp(mime, "image/png") == 0) {
        node->has_png = true;
    } else if (strcmp(mime, "image/jpeg") == 0) {
        node->has_jpeg = true;
    } else if (strcmp(mime, "image/webp") == 0) {
        node->has_webp = true;
    } else if (strcmp(mime, "text/uri-list") == 0) {
        node->has_uri_list = true;
    } else if (strcmp(mime, "text/html") == 0) {
        node->has_html = true;
    } else if (strcasecmp(mime, "text/plain;charset=utf-8") == 0 ||
               strcasecmp(mime, "text/plain; charset=utf-8") == 0) {
        node->has_utf8 = true;
        snprintf(node->utf8_mime, sizeof(node->utf8_mime), "%s", mime);
    } else if (strcmp(mime, "text/plain") == 0) {
        node->has_text = true;
    } else if (strcmp(mime, "UTF8_STRING") == 0) {
        node->has_utf8_string = true;
    }
}

static const struct ext_data_control_offer_v1_listener g_offer_listener = {
    .offer = on_offer_mime,
};

/* Forward declaration for clipboard persistence when owner disappears */
static bool offer_item_as_selection(App *app, const ClipItem *it, bool emit_event);

/* ---------- Wayland Data Device Callbacks ---------- */

static void on_data_offer(void *data, struct ext_data_control_device_v1 *dev,
                          struct ext_data_control_offer_v1 *offer) {
    (void)dev;
    App *app = (App *)data;
    if (!offer) return;

    OfferNode *node = (OfferNode *)calloc(1, sizeof(OfferNode));
    if (!node) {
        ext_data_control_offer_v1_destroy(offer);
        return;
    }
    node->offer = offer;
    node->next = app->offers;
    app->offers = node;
    ext_data_control_offer_v1_add_listener(offer, &g_offer_listener, node);
}

static void on_selection(void *data, struct ext_data_control_device_v1 *dev,
                         struct ext_data_control_offer_v1 *offer) {
    (void)dev;
    App *app = (App *)data;
    cancel_pending_recv(app);

    if (!offer) {
        /* Previous clipboard owner disappeared (e.g. app exited): re-offer last non-secret item
         * via ext_data_control_source so the clipboard survives app exit. */
        if (!app->last_selection_was_secret && !app->suppress_persist_once &&
            !app->active_source && app->item_count > 0) {
            offer_item_as_selection(app, &app->items[0], false);
        }
        app->suppress_persist_once = false;
        return;
    }

    OfferNode *node = detach_offer_node(app, offer);
    if (!node) {
        ext_data_control_offer_v1_destroy(offer);
        return;
    }

    /* Privacy Filter: NEVER read or store password-manager secrets! */
    if (node->is_secret) {
        app->last_selection_was_secret = true;
        ext_data_control_offer_v1_destroy(offer);
        free(node);
        return;
    }
    if (node->is_self) {
        ext_data_control_offer_v1_destroy(offer);
        free(node);
        return;
    }

    app->last_selection_was_secret = false;
    app->suppress_persist_once = false;

    char utf8_mime_copy[128];
    utf8_mime_copy[0] = '\0';
    if (node->has_utf8 && node->utf8_mime[0]) {
        snprintf(utf8_mime_copy, sizeof(utf8_mime_copy), "%s", node->utf8_mime);
    }

    const char *chosen_mime = NULL;
    ClipKind kind = CLIP_TEXT;
    size_t max_bytes = MAX_TEXT_BYTES;
    bool fetch_html_next = false;

    if (node->has_png) {
        chosen_mime = "image/png";
        kind = CLIP_IMAGE;
        max_bytes = MAX_IMAGE_BYTES;
    } else if (node->has_jpeg) {
        chosen_mime = "image/jpeg";
        kind = CLIP_IMAGE;
        max_bytes = MAX_IMAGE_BYTES;
    } else if (node->has_webp) {
        chosen_mime = "image/webp";
        kind = CLIP_IMAGE;
        max_bytes = MAX_IMAGE_BYTES;
    } else if (node->has_uri_list) {
        chosen_mime = "text/uri-list";
        kind = CLIP_TEXT;
        max_bytes = MAX_TEXT_BYTES;
    } else if (node->has_utf8) {
        chosen_mime = utf8_mime_copy[0] ? utf8_mime_copy : "text/plain;charset=utf-8";
        kind = CLIP_TEXT;
        max_bytes = MAX_TEXT_BYTES;
        fetch_html_next = node->has_html;
    } else if (node->has_text) {
        chosen_mime = "text/plain";
        kind = CLIP_TEXT;
        max_bytes = MAX_TEXT_BYTES;
        fetch_html_next = node->has_html;
    } else if (node->has_utf8_string) {
        chosen_mime = "UTF8_STRING";
        kind = CLIP_TEXT;
        max_bytes = MAX_TEXT_BYTES;
        fetch_html_next = node->has_html;
    } else if (node->has_html) {
        chosen_mime = "text/html";
        kind = CLIP_TEXT;
        max_bytes = MAX_TEXT_BYTES;
    }

    free(node);

    if (!chosen_mime) {
        ext_data_control_offer_v1_destroy(offer);
        return;
    }

    int pfd[2];
    if (pipe2(pfd, O_CLOEXEC | O_NONBLOCK) != 0) {
        ext_data_control_offer_v1_destroy(offer);
        return;
    }

    ext_data_control_offer_v1_receive(offer, chosen_mime, pfd[1]);
    close(pfd[1]);
    flush_wl(app);

    app->recv.fd = pfd[0];
    app->recv.offer = offer;
    app->recv.kind = kind;
    snprintf(app->recv.mime, sizeof(app->recv.mime), "%s", chosen_mime);
    app->recv.buf = NULL;
    app->recv.len = 0;
    app->recv.cap = 0;
    app->recv.max_bytes = max_bytes;
    app->recv.deadline_ms = now_monotonic_ms() + TRANSFER_TIMEOUT_MS;
    app->recv.fetch_html_next = fetch_html_next;
    app->recv.in_html_phase = false;
    app->recv.primary_buf = NULL;
    app->recv.primary_len = 0;
}

static void on_primary_selection(void *data, struct ext_data_control_device_v1 *dev,
                                 struct ext_data_control_offer_v1 *offer) {
    (void)dev;
    App *app = (App *)data;
    if (!offer) return;
    OfferNode *node = detach_offer_node(app, offer);
    free(node);
    ext_data_control_offer_v1_destroy(offer);
}

static void on_device_finished(void *data, struct ext_data_control_device_v1 *dev) {
    App *app = (App *)data;
    if (app->device == dev) {
        ext_data_control_device_v1_destroy(dev);
        app->device = NULL;
    }
    app->wl_fatal = true;
    g_stop = 1;
}

static const struct ext_data_control_device_v1_listener g_device_listener = {
    .data_offer = on_data_offer,
    .selection = on_selection,
    .finished = on_device_finished,
    .primary_selection = on_primary_selection,
};

/* ---------- Wayland Data Source (Re-serving Selected Items) ---------- */

static void destroy_active_source(App *app) {
    if (!app->active_source) return;
    if (app->active_source->source) {
        ext_data_control_source_v1_destroy(app->active_source->source);
    }
    free(app->active_source->data);
    free(app->active_source->html_data);
    free(app->active_source);
    app->active_source = NULL;
}

static void on_source_send(void *data, struct ext_data_control_source_v1 *src,
                           const char *mime_type, int32_t fd) {
    App *app = (App *)data;
    if (!app->active_source || app->active_source->source != src) {
        close(fd);
        return;
    }
    if (mime_type && strcmp(mime_type, SELF_MARKER_MIME) == 0) {
        close(fd);
        return;
    }
    if (mime_type && strcmp(mime_type, "text/html") == 0 &&
        app->active_source->html_data && app->active_source->html_len > 0) {
        enqueue_pending_send(app, fd, app->active_source->html_data, app->active_source->html_len);
        return;
    }
    enqueue_pending_send(app, fd, app->active_source->data, app->active_source->len);
}

static void on_source_cancelled(void *data, struct ext_data_control_source_v1 *src) {
    App *app = (App *)data;
    if (app->active_source && app->active_source->source == src) {
        destroy_active_source(app);
    } else {
        ext_data_control_source_v1_destroy(src);
    }
}

static const struct ext_data_control_source_v1_listener g_source_listener = {
    .send = on_source_send,
    .cancelled = on_source_cancelled,
};

/* ---------- Registry ---------- */

static void on_registry_global(void *data, struct wl_registry *reg,
                               uint32_t name, const char *interface, uint32_t version) {
    (void)version;
    App *app = (App *)data;
    if (strcmp(interface, wl_seat_interface.name) == 0 && !app->seat) {
        app->seat = (struct wl_seat *)wl_registry_bind(reg, name, &wl_seat_interface, 1);
        app->seat_name = name;
    } else if (strcmp(interface, ext_data_control_manager_v1_interface.name) == 0 && !app->mgr) {
        app->mgr = (struct ext_data_control_manager_v1 *)wl_registry_bind(
            reg, name, &ext_data_control_manager_v1_interface, 1);
        app->mgr_name = name;
    }
}

static void on_registry_global_remove(void *data, struct wl_registry *reg, uint32_t name) {
    (void)reg;
    App *app = (App *)data;
    if (app->seat && name == app->seat_name) {
        app->wl_fatal = true;
        g_stop = 1;
    } else if (app->mgr && name == app->mgr_name) {
        app->wl_fatal = true;
        g_stop = 1;
    }
}

static const struct wl_registry_listener g_registry_listener = {
    .global = on_registry_global,
    .global_remove = on_registry_global_remove,
};

/* ---------- Stdin Commands ---------- */

static ssize_t find_item_index(const App *app, uint64_t id) {
    for (size_t i = 0; i < app->item_count; i++) {
        if (app->items[i].id == id) return (ssize_t)i;
    }
    return -1;
}

static bool offer_item_as_selection(App *app, const ClipItem *it, bool emit_event) {
    if (!app->mgr || !app->device || !it) return false;

    uint8_t *payload = NULL;
    size_t payload_len = 0;
    uint8_t *html_payload = NULL;
    size_t html_len = 0;

    if (it->kind == CLIP_IMAGE) {
        if (!it->image_path) return false;
        payload = read_secure_file(it->image_path, MAX_IMAGE_BYTES, &payload_len);
        if (!payload || payload_len == 0) {
            free(payload);
            return false;
        }
    } else {
        if (!it->text) return false;
        payload_len = strlen(it->text);
        payload = (uint8_t *)malloc(payload_len > 0 ? payload_len : 1);
        if (!payload) return false;
        if (payload_len > 0) memcpy(payload, it->text, payload_len);
        if (it->html && it->html[0]) {
            html_len = strlen(it->html);
            html_payload = (uint8_t *)malloc(html_len);
            if (html_payload) {
                memcpy(html_payload, it->html, html_len);
            } else {
                html_len = 0;
            }
        }
    }

    destroy_active_source(app);

    ActiveSource *as = (ActiveSource *)calloc(1, sizeof(ActiveSource));
    if (!as) {
        free(payload);
        free(html_payload);
        return false;
    }
    as->source = ext_data_control_manager_v1_create_data_source(app->mgr);
    if (!as->source) {
        free(payload);
        free(html_payload);
        free(as);
        return false;
    }
    as->item_id = it->id;
    as->kind = it->kind;
    snprintf(as->mime, sizeof(as->mime), "%s", it->mime ? it->mime : "");
    as->data = payload;
    as->len = payload_len;
    as->html_data = html_payload;
    as->html_len = html_len;

    ext_data_control_source_v1_add_listener(as->source, &g_source_listener, app);
    if (it->kind == CLIP_IMAGE) {
        ext_data_control_source_v1_offer(as->source,
            (it->mime && it->mime[0]) ? it->mime : "image/png");
    } else if (it->mime && strcmp(it->mime, "text/uri-list") == 0) {
        ext_data_control_source_v1_offer(as->source, "text/uri-list");
        ext_data_control_source_v1_offer(as->source, "text/plain;charset=utf-8");
        ext_data_control_source_v1_offer(as->source, "text/plain");
    } else if (it->mime && strcmp(it->mime, "text/html") == 0) {
        ext_data_control_source_v1_offer(as->source, "text/html");
        ext_data_control_source_v1_offer(as->source, "text/plain;charset=utf-8");
    } else {
        ext_data_control_source_v1_offer(as->source, "text/plain;charset=utf-8");
        ext_data_control_source_v1_offer(as->source, "text/plain");
        ext_data_control_source_v1_offer(as->source, "UTF8_STRING");
        ext_data_control_source_v1_offer(as->source, "TEXT");
        ext_data_control_source_v1_offer(as->source, "STRING");
        if (html_payload && html_len > 0) {
            ext_data_control_source_v1_offer(as->source, "text/html");
        }
    }
    ext_data_control_source_v1_offer(as->source, SELF_MARKER_MIME);

    app->active_source = as;
    ext_data_control_device_v1_set_selection(app->device, as->source);
    flush_wl(app);

    if (emit_event) {
        fprintf(stdout, "{\"event\":\"selected\",\"id\":%llu}\n", (unsigned long long)it->id);
        fflush(stdout);
    }
    return true;
}

static void cmd_set(App *app, uint64_t id) {
    ssize_t idx = find_item_index(app, id);
    if (idx < 0) return;
    if (!offer_item_as_selection(app, &app->items[idx], true)) return;
    if (idx > 0) {
        ClipItem picked = app->items[idx];
        memmove(&app->items[1], &app->items[0], (size_t)idx * sizeof(ClipItem));
        app->items[0] = picked;
    }
}

static void cmd_delete(App *app, uint64_t id) {
    ssize_t idx = find_item_index(app, id);
    if (idx < 0) return;

    if (app->active_source && app->active_source->item_id == id) {
        app->suppress_persist_once = true;
        destroy_active_source(app);
        if (app->device) {
            ext_data_control_device_v1_set_selection(app->device, NULL);
            flush_wl(app);
        }
    }

    free_clip_item(&app->items[idx], true);
    size_t tail = app->item_count - 1 - (size_t)idx;
    if (tail > 0) {
        memmove(&app->items[idx], &app->items[idx + 1], tail * sizeof(ClipItem));
    }
    app->item_count--;
    memset(&app->items[app->item_count], 0, sizeof(ClipItem));

    fprintf(stdout, "{\"event\":\"deleted\",\"id\":%llu}\n", (unsigned long long)id);
    fflush(stdout);
}

static void cmd_wipe(App *app) {
    app->suppress_persist_once = true;
    app->last_selection_was_secret = false;
    cancel_pending_recv(app);
    for (int i = 0; i < MAX_PENDING_SENDS; i++) {
        close_pending_send(&app->sends[i]);
    }
    for (size_t i = 0; i < app->item_count; i++) {
        free_clip_item(&app->items[i], true);
    }
    app->item_count = 0;
    if (app->active_source) {
        destroy_active_source(app);
    }
    /* Clear live Wayland selection even when an external client owns it (active_source == NULL) */
    if (app->device) {
        ext_data_control_device_v1_set_selection(app->device, NULL);
        ext_data_control_device_v1_set_primary_selection(app->device, NULL);
        flush_wl(app);
    }
    fputs("{\"event\":\"wiped\"}\n", stdout);
    fflush(stdout);
}

static void cmd_list(const App *app) {
    fputs("{\"event\":\"list\",\"items\":[", stdout);
    for (size_t i = 0; i < app->item_count; i++) {
        if (i > 0) fputc(',', stdout);
        fputc('{', stdout);
        emit_item_fields(&app->items[i]);
        fputc('}', stdout);
    }
    fputs("]}\n", stdout);
    fflush(stdout);
}

static int b64_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') return (int)(c - 'A');
    if (c >= 'a' && c <= 'z') return (int)(c - 'a' + 26);
    if (c >= '0' && c <= '9') return (int)(c - '0' + 52);
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static bool decode_base64(const char *src, size_t src_len,
                          uint8_t *dst, size_t dst_cap, size_t *out_len) {
    if (!src || !dst || !out_len || src_len == 0 || (src_len % 4) != 0) {
        return false;
    }
    size_t pos = 0;
    for (size_t i = 0; i < src_len; i += 4) {
        unsigned char c0 = (unsigned char)src[i];
        unsigned char c1 = (unsigned char)src[i + 1];
        unsigned char c2 = (unsigned char)src[i + 2];
        unsigned char c3 = (unsigned char)src[i + 3];
        int v0 = b64_val(c0);
        int v1 = b64_val(c1);
        if (v0 < 0 || v1 < 0) return false;

        bool pad2 = (c2 == '=');
        bool pad3 = (c3 == '=');
        if (pad2 && !pad3) return false;
        if ((pad2 || pad3) && i + 4 != src_len) return false;

        int v2 = pad2 ? 0 : b64_val(c2);
        int v3 = pad3 ? 0 : b64_val(c3);
        if (v2 < 0 || v3 < 0) return false;

        if (pos >= dst_cap) return false;
        dst[pos++] = (uint8_t)((v0 << 2) | (v1 >> 4));
        if (!pad2) {
            if (pos >= dst_cap) return false;
            dst[pos++] = (uint8_t)(((v1 & 0x0f) << 4) | (v2 >> 2));
        }
        if (!pad3) {
            if (pos >= dst_cap) return false;
            dst[pos++] = (uint8_t)(((v2 & 0x03) << 6) | v3);
        }
    }
    *out_len = pos;
    return true;
}

static void cmd_put(App *app, const char *mime, const char *b64) {
    if (!app->mgr || !app->device || !mime || !b64 || !b64[0]) return;

    ClipKind kind;
    size_t max_bytes;
    if (strcmp(mime, "image/png") == 0 ||
        strcmp(mime, "image/jpeg") == 0 ||
        strcmp(mime, "image/webp") == 0) {
        kind = CLIP_IMAGE;
        max_bytes = MAX_IMAGE_BYTES;
    } else if (strcasecmp(mime, "text/plain;charset=utf-8") == 0 ||
               strcmp(mime, "text/plain") == 0 ||
               strcmp(mime, "text/html") == 0 ||
               strcmp(mime, "text/uri-list") == 0 ||
               strcmp(mime, "UTF8_STRING") == 0) {
        kind = CLIP_TEXT;
        max_bytes = MAX_TEXT_BYTES;
    } else {
        return;
    }

    size_t b64_len = strlen(b64);
    if (b64_len == 0 || b64_len >= MAX_STDIN_LINE_BYTES || (b64_len % 4) != 0) {
        return;
    }

    size_t dst_cap = (b64_len / 4) * 3;
    uint8_t *decoded = (uint8_t *)malloc(dst_cap > 0 ? dst_cap : 1);
    if (!decoded) return;

    size_t decoded_len = 0;
    if (!decode_base64(b64, b64_len, decoded, dst_cap, &decoded_len) ||
        decoded_len == 0 || decoded_len > max_bytes) {
        free(decoded);
        return;
    }

    size_t effective_len = decoded_len;
    if (kind == CLIP_IMAGE) {
        if (!has_valid_image_magic(mime, decoded, decoded_len)) {
            free(decoded);
            return;
        }
    } else {
        effective_len = strnlen((const char *)decoded, decoded_len);
        if (effective_len == 0) {
            free(decoded);
            return;
        }
    }

    uint64_t prev_id = app->item_count > 0 ? app->items[0].id : 0;
    uint64_t hash = fnv1a_64(decoded, effective_len);
    app->last_selection_was_secret = false;
    store_received_item(app, kind, mime, decoded, decoded_len, NULL, 0);
    free(decoded);

    if (app->item_count > 0 &&
        (app->items[0].id != prev_id ||
         (app->items[0].kind == kind &&
          app->items[0].size == effective_len &&
          app->items[0].hash == hash))) {
        offer_item_as_selection(app, &app->items[0], true);
    }
}

static void handle_stdin_line(App *app, char *line) {
    size_t len = strlen(line);
    while (len > 0 && (line[len - 1] == '\r' || line[len - 1] == ' ' || line[len - 1] == '\t')) {
        line[--len] = '\0';
    }
    while (*line == ' ' || *line == '\t') line++;
    if (!*line) return;

    if (strncmp(line, "put ", 4) == 0 || strncmp(line, "put\t", 4) == 0) {
        char *p = line + 4;
        while (*p == ' ' || *p == '\t') p++;
        char mime[128] = {0};
        size_t mlen = 0;
        while (*p && *p != ' ' && *p != '\t' && mlen + 1 < sizeof(mime)) {
            mime[mlen++] = *p++;
        }
        mime[mlen] = '\0';
        if (mlen == 0 || (*p != ' ' && *p != '\t')) return;
        while (*p == ' ' || *p == '\t') p++;
        if (!*p) return;
        cmd_put(app, mime, p);
        return;
    }

    char cmd[32] = {0};
    unsigned long long id = 0;
    int n = sscanf(line, "%31s %llu", cmd, &id);
    if (n < 1) return;

    if (strcmp(cmd, "quit") == 0) {
        g_stop = 1;
    } else if (strcmp(cmd, "list") == 0) {
        cmd_list(app);
    } else if (strcmp(cmd, "wipe") == 0) {
        cmd_wipe(app);
    } else if (strcmp(cmd, "set") == 0 && n == 2 && id > 0) {
        cmd_set(app, (uint64_t)id);
    } else if (strcmp(cmd, "delete") == 0 && n == 2 && id > 0) {
        cmd_delete(app, (uint64_t)id);
    }
}

/* ---------- Async Transfer I/O Step ---------- */

static void step_pending_recv(App *app) {
    if (app->recv.fd < 0) return;

    uint8_t chunk[16384];
    for (;;) {
        ssize_t n = read(app->recv.fd, chunk, sizeof(chunk));
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return;
            if (app->recv.in_html_phase && app->recv.primary_buf && app->recv.primary_len > 0) {
                store_received_item(app, app->recv.kind, app->recv.mime,
                                    app->recv.primary_buf, app->recv.primary_len,
                                    NULL, 0);
            }
            cancel_pending_recv(app);
            return;
        }
        if (n == 0) {
            /* Transfer complete */
            if (app->recv.fetch_html_next && !app->recv.in_html_phase && app->recv.offer && app->recv.len > 0) {
                /* Start second phase to capture text/html alongside plain text */
                int pfd[2];
                if (pipe2(pfd, O_CLOEXEC | O_NONBLOCK) == 0) {
                    close(app->recv.fd);
                    app->recv.primary_buf = app->recv.buf;
                    app->recv.primary_len = app->recv.len;
                    app->recv.buf = NULL;
                    app->recv.len = 0;
                    app->recv.cap = 0;
                    app->recv.in_html_phase = true;
                    app->recv.fetch_html_next = false;
                    app->recv.fd = pfd[0];
                    app->recv.max_bytes = MAX_TEXT_BYTES;
                    app->recv.deadline_ms = now_monotonic_ms() + TRANSFER_TIMEOUT_MS;
                    ext_data_control_offer_v1_receive(app->recv.offer, "text/html", pfd[1]);
                    close(pfd[1]);
                    flush_wl(app);
                    return;
                }
            }
            if (app->recv.in_html_phase) {
                store_received_item(app, app->recv.kind, app->recv.mime,
                                    app->recv.primary_buf, app->recv.primary_len,
                                    app->recv.buf, app->recv.len);
            } else {
                store_received_item(app, app->recv.kind, app->recv.mime,
                                    app->recv.buf, app->recv.len,
                                    NULL, 0);
            }
            cancel_pending_recv(app);
            return;
        }
        if (app->recv.len + (size_t)n > app->recv.max_bytes) {
            /* Exceeds size limit — if in HTML phase, still store the already-captured plain text */
            if (app->recv.in_html_phase && app->recv.primary_buf && app->recv.primary_len > 0) {
                store_received_item(app, app->recv.kind, app->recv.mime,
                                    app->recv.primary_buf, app->recv.primary_len,
                                    NULL, 0);
            }
            cancel_pending_recv(app);
            return;
        }
        if (app->recv.len + (size_t)n > app->recv.cap) {
            size_t nc = app->recv.cap ? app->recv.cap * 2 : 4096;
            while (nc < app->recv.len + (size_t)n) nc *= 2;
            if (nc > app->recv.max_bytes) nc = app->recv.max_bytes;
            uint8_t *nb = (uint8_t *)realloc(app->recv.buf, nc);
            if (!nb) {
                cancel_pending_recv(app);
                return;
            }
            app->recv.buf = nb;
            app->recv.cap = nc;
        }
        memcpy(app->recv.buf + app->recv.len, chunk, (size_t)n);
        app->recv.len += (size_t)n;
    }
}

static void step_pending_send(PendingSend *ps) {
    if (ps->fd < 0) return;
    while (ps->offset < ps->len) {
        ssize_t n = write(ps->fd, ps->data + ps->offset, ps->len - ps->offset);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) return;
            close_pending_send(ps);
            return;
        }
        if (n == 0) break;
        ps->offset += (size_t)n;
    }
    close_pending_send(ps);
}

static void expire_stalled_transfers(App *app) {
    int64_t now = now_monotonic_ms();
    if (app->recv.fd >= 0 && now >= app->recv.deadline_ms) {
        if (app->recv.in_html_phase && app->recv.primary_buf && app->recv.primary_len > 0) {
            store_received_item(app, app->recv.kind, app->recv.mime,
                                app->recv.primary_buf, app->recv.primary_len,
                                NULL, 0);
        }
        cancel_pending_recv(app);
    }
    for (int i = 0; i < MAX_PENDING_SENDS; i++) {
        if (app->sends[i].fd >= 0 && now >= app->sends[i].deadline_ms) {
            close_pending_send(&app->sends[i]);
        }
    }
}

static int compute_transfer_timeout_ms(const App *app) {
    int64_t now = now_monotonic_ms();
    int64_t nearest = -1;
    if (app->recv.fd >= 0) {
        int64_t rem = app->recv.deadline_ms - now;
        if (rem < 0) rem = 0;
        nearest = rem;
    }
    for (int i = 0; i < MAX_PENDING_SENDS; i++) {
        if (app->sends[i].fd >= 0) {
            int64_t rem = app->sends[i].deadline_ms - now;
            if (rem < 0) rem = 0;
            if (nearest < 0 || rem < nearest) nearest = rem;
        }
    }
    if (nearest < 0) return -1;
    if (nearest > INT32_MAX) return INT32_MAX;
    return (int)nearest;
}

int main(void) {
    pid_t initial_ppid = getppid();
    (void)prctl(PR_SET_PDEATHSIG, SIGTERM);
    if (getppid() != initial_ppid) {
        return 0;
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    App app;
    memset(&app, 0, sizeof(app));
    app.recv.fd = -1;
    for (int i = 0; i < MAX_PENDING_SENDS; i++) {
        app.sends[i].fd = -1;
    }

    if (!init_clip_dir(&app)) {
        return 1;
    }
    purge_ephemeral_clip_files(app.clip_dir);

    app.display = wl_display_connect(NULL);
    if (!app.display) {
        fprintf(stderr, "shell-clipboard: failed to connect to Wayland display\n");
        return 1;
    }

    app.registry = wl_display_get_registry(app.display);
    wl_registry_add_listener(app.registry, &g_registry_listener, &app);
    if (wl_display_roundtrip(app.display) < 0) {
        fprintf(stderr, "shell-clipboard: Wayland roundtrip failed\n");
        wl_registry_destroy(app.registry);
        wl_display_disconnect(app.display);
        return 1;
    }

    if (!app.seat || !app.mgr) {
        fprintf(stderr, "shell-clipboard: compositor does not expose wl_seat + ext_data_control_manager_v1\n");
        if (app.mgr) ext_data_control_manager_v1_destroy(app.mgr);
        if (app.seat) wl_seat_destroy(app.seat);
        wl_registry_destroy(app.registry);
        wl_display_disconnect(app.display);
        return 2;
    }

    app.device = ext_data_control_manager_v1_get_data_device(app.mgr, app.seat);
    ext_data_control_device_v1_add_listener(app.device, &g_device_listener, &app);
    if (wl_display_roundtrip(app.display) < 0) {
        fprintf(stderr, "shell-clipboard: Wayland roundtrip failed after device bind\n");
        ext_data_control_device_v1_destroy(app.device);
        ext_data_control_manager_v1_destroy(app.mgr);
        wl_seat_destroy(app.seat);
        wl_registry_destroy(app.registry);
        wl_display_disconnect(app.display);
        return 1;
    }

    fputs("{\"event\":\"ready\"}\n", stdout);
    fflush(stdout);

    struct stat stdin_sb;
    bool stdin_is_stream = (fstat(STDIN_FILENO, &stdin_sb) == 0 &&
                            (S_ISFIFO(stdin_sb.st_mode) || S_ISSOCK(stdin_sb.st_mode) ||
                             isatty(STDIN_FILENO)));
    if (stdin_is_stream) {
        int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
        if (fl >= 0) (void)fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK);
    }

    size_t stdin_cap = 1024;
    size_t stdin_len = 0;
    bool stdin_discard = false;
    char *stdin_buf = (char *)malloc(stdin_cap);
    if (!stdin_buf) {
        app.wl_fatal = true;
        g_stop = 1;
    }

    int wl_fd = wl_display_get_fd(app.display);

    while (!g_stop) {
        expire_stalled_transfers(&app);

        bool read_prepared = false;
        while (!g_stop) {
            if (wl_display_prepare_read(app.display) == 0) {
                read_prepared = true;
                break;
            }
            if (wl_display_dispatch_pending(app.display) < 0) {
                app.wl_fatal = true;
                g_stop = 1;
                break;
            }
        }
        if (g_stop) {
            if (read_prepared) {
                wl_display_cancel_read(app.display);
            }
            break;
        }

        flush_wl(&app);
        if (g_stop) {
            wl_display_cancel_read(app.display);
            break;
        }

        /* Build pollfd array: [0]=wl_fd, [1]=stdin, optional recv, optional pending sends */
        struct pollfd fds[2 + 1 + MAX_PENDING_SENDS];
        int send_slot_map[MAX_PENDING_SENDS];
        nfds_t nfds = 0;

        fds[nfds].fd = wl_fd;
        fds[nfds].events = (short)(POLLIN | (app.flush_pending ? POLLOUT : 0));
        fds[nfds].revents = 0;
        nfds++;

        fds[nfds].fd = STDIN_FILENO;
        fds[nfds].events = stdin_is_stream ? POLLIN : 0;
        fds[nfds].revents = 0;
        nfds++;

        int recv_poll_idx = -1;
        if (app.recv.fd >= 0) {
            recv_poll_idx = (int)nfds;
            fds[nfds].fd = app.recv.fd;
            fds[nfds].events = POLLIN;
            fds[nfds].revents = 0;
            nfds++;
        }

        int send_poll_start = (int)nfds;
        int send_poll_count = 0;
        for (int i = 0; i < MAX_PENDING_SENDS; i++) {
            if (app.sends[i].fd >= 0) {
                send_slot_map[send_poll_count++] = i;
                fds[nfds].fd = app.sends[i].fd;
                fds[nfds].events = POLLOUT;
                fds[nfds].revents = 0;
                nfds++;
            }
        }

        int timeout_ms = compute_transfer_timeout_ms(&app);
        int ret = poll(fds, nfds, timeout_ms);
        if (ret < 0) {
            wl_display_cancel_read(app.display);
            if (errno == EINTR) continue;
            app.wl_fatal = true;
            break;
        }

        if (fds[0].revents & POLLIN) {
            if (wl_display_read_events(app.display) < 0 ||
                wl_display_dispatch_pending(app.display) < 0) {
                app.wl_fatal = true;
                break;
            }
        } else {
            wl_display_cancel_read(app.display);
        }

        if (fds[0].revents & POLLOUT) {
            flush_wl(&app);
        }

        if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) {
            app.wl_fatal = true;
            break;
        }

        if (recv_poll_idx >= 0 && (fds[recv_poll_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
            step_pending_recv(&app);
        }

        for (int s = 0; s < send_poll_count; s++) {
            short rev = fds[send_poll_start + s].revents;
            int slot = send_slot_map[s];
            if (rev & (POLLERR | POLLHUP | POLLNVAL)) {
                close_pending_send(&app.sends[slot]);
            } else if (rev & POLLOUT) {
                step_pending_send(&app.sends[slot]);
            }
        }

        if (fds[1].revents & (POLLHUP | POLLERR | POLLNVAL)) {
            if (!stdin_is_stream || !(fds[1].revents & POLLIN)) {
                break;
            }
        }

        if (stdin_is_stream && (fds[1].revents & (POLLIN | POLLHUP))) {
            char chunk[1024];
            for (;;) {
                ssize_t n = read(STDIN_FILENO, chunk, sizeof(chunk));
                if (n < 0) {
                    if (errno == EINTR) continue;
                    if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                    g_stop = 1;
                    break;
                }
                if (n == 0) {
                    g_stop = 1;
                    break;
                }
                for (ssize_t i = 0; i < n; i++) {
                    char c = chunk[i];
                    if (c == '\n') {
                        if (!stdin_discard) {
                            stdin_buf[stdin_len] = '\0';
                            handle_stdin_line(&app, stdin_buf);
                        }
                        stdin_len = 0;
                        stdin_discard = false;
                        if (stdin_cap > STDIN_IDLE_CAP_BYTES) {
                            /* Release large put-line buffers; keep steady-state memory small. */
                            char *sb = (char *)realloc(stdin_buf, STDIN_IDLE_CAP_BYTES);
                            if (sb) {
                                stdin_buf = sb;
                                stdin_cap = STDIN_IDLE_CAP_BYTES;
                            }
                        }
                        if (g_stop) break;
                        continue;
                    }
                    if (stdin_discard) continue;
                    if (stdin_len + 1 >= stdin_cap) {
                        if (stdin_cap >= MAX_STDIN_LINE_BYTES) {
                            stdin_len = 0;
                            stdin_discard = true;
                            continue;
                        }
                        size_t nc = stdin_cap * 2;
                        if (nc > MAX_STDIN_LINE_BYTES) nc = MAX_STDIN_LINE_BYTES;
                        char *nb = (char *)realloc(stdin_buf, nc);
                        if (!nb) {
                            stdin_len = 0;
                            stdin_discard = true;
                            continue;
                        }
                        stdin_buf = nb;
                        stdin_cap = nc;
                    }
                    stdin_buf[stdin_len++] = c;
                }
                if (g_stop) break;
            }
        }
    }

    int exit_code = (app.wl_fatal || wl_display_get_error(app.display) != 0) ? 1 : 0;

    free(stdin_buf);
    cancel_pending_recv(&app);
    for (int i = 0; i < MAX_PENDING_SENDS; i++) {
        close_pending_send(&app.sends[i]);
    }
    destroy_active_source(&app);
    while (app.offers) {
        OfferNode *n = app.offers;
        app.offers = n->next;
        if (n->offer) ext_data_control_offer_v1_destroy(n->offer);
        free(n);
    }
    for (size_t i = 0; i < app.item_count; i++) {
        free_clip_item(&app.items[i], true);
    }
    purge_ephemeral_clip_files(app.clip_dir);
    if (app.device) ext_data_control_device_v1_destroy(app.device);
    if (app.mgr) ext_data_control_manager_v1_destroy(app.mgr);
    if (app.seat) wl_seat_destroy(app.seat);
    if (app.registry) wl_registry_destroy(app.registry);
    wl_display_disconnect(app.display);
    return exit_code;
}
