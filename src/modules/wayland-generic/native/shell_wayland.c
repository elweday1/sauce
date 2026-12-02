/*
 * shell-wayland — Generic Multi-Compositor Wayland State, Toplevel, Workspace & XKB Daemon.
 *
 * Implements standard Wayland protocols (`ext-workspace-v1`, `zwlr_foreign_toplevel_manager_v1`,
 * `ext-foreign-toplevel-list-v1`, `xdg-output-unstable-v1`, `wl_output` v4, and `wl_seat` /
 * `wl_keyboard` + `libxkbcommon`) so `shell` works natively across Niri, Hyprland, Sway, River,
 * COSMIC, Labwc, Wayfire, Cage, and any Wayland compositor supporting these protocols!
 *
 * Hardening:
 * - `prctl(PR_SET_PDEATHSIG, SIGTERM)` + parent-PID race guard.
 * - `poll()` on Wayland fd + stdin with `POLLOUT` `EAGAIN` flush handling and clean
 *   exit on `POLLHUP`/`POLLERR`/EOF.
 * - Proper `wl_output`, `wl_seat`/`wl_keyboard`, workspace group, workspace, and toplevel
 *   lifecycle & cleanup with zero leaks.
 * - Atomic state snapshots coalesced per Wayland dispatch batch on `done` events.
 *
 * Output (stdout, NDJSON):
 *   {"event":"state","capabilities":{"workspaces":true,"toplevels":true,"wlrToplevels":true,"keyboardLayouts":true},
 *    "outputs":[...],"workspaces":[...],"windows":[...],"keyboardLayouts":{"names":[...],"currentIdx":0}}
 *
 * Input (stdin, line-delimited):
 *   activate-workspace <id_or_name>
 *   deactivate-workspace <id_or_name>
 *   activate-window <id>
 *   close-window <id>
 *   set-fullscreen <id> <0|1>
 *   set-maximized <id> <0|1>
 *   refresh
 *   quit
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <wayland-client.h>
#include <xkbcommon/xkbcommon.h>
#include "ext-workspace-v1-client-protocol.h"
#include "ext-foreign-toplevel-list-v1-client-protocol.h"
#include "wlr-foreign-toplevel-management-unstable-v1-client-protocol.h"
#include "wlr-output-management-unstable-v1-client-protocol.h"
#include "wlr-output-power-management-unstable-v1-client-protocol.h"
#include "xdg-output-unstable-v1-client-protocol.h"

#define MAX_STDIN_LINE_BYTES 65536

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

typedef struct OutputNode {
    uint32_t global_id;
    struct wl_output *proxy;
    struct zxdg_output_v1 *xdg_output;
    struct zwlr_output_power_v1 *power_ctrl;
    char *name;
    char *description;
    char *make;
    char *model;
    int32_t x;
    int32_t y;
    int32_t width;
    int32_t height;
    bool has_logical_pos;
    int32_t logical_x;
    int32_t logical_y;
    bool has_logical_size;
    int32_t logical_width;
    int32_t logical_height;
    int32_t refresh_mhz;
    int32_t scale;
    int32_t transform;
    struct OutputNode *next;
} OutputNode;

typedef struct WorkspaceGroupNode {
    uint32_t group_id;
    struct ext_workspace_group_handle_v1 *handle;
    uint32_t capabilities;
    struct wl_output **outputs;
    size_t output_count;
    size_t output_cap;
    struct WorkspaceGroupNode *next;
} WorkspaceGroupNode;

typedef struct WorkspaceNode {
    uint32_t seq_id;
    struct ext_workspace_handle_v1 *handle;
    char *id;
    char *name;
    uint32_t *coords;
    size_t coord_count;
    uint32_t state;
    uint32_t capabilities;
    WorkspaceGroupNode *group;
    struct WorkspaceNode *next;
} WorkspaceNode;

typedef struct ToplevelNode {
    struct ext_foreign_toplevel_handle_v1 *handle;
    char *identifier;
    char *title;
    char *app_id;
    char *pending_title;
    char *pending_app_id;
    bool ready;
    struct ToplevelNode *next;
} ToplevelNode;

typedef struct WlrToplevelNode {
    uint32_t seq_id;
    struct zwlr_foreign_toplevel_handle_v1 *handle;
    char *title;
    char *app_id;
    char *pending_title;
    char *pending_app_id;
    bool maximized;
    bool minimized;
    bool activated;
    bool fullscreen;
    bool pending_maximized;
    bool pending_minimized;
    bool pending_activated;
    bool pending_fullscreen;
    struct wl_output **outputs;
    size_t output_count;
    size_t output_cap;
    bool ready;
    struct WlrToplevelNode *next;
} WlrToplevelNode;

typedef struct WlrModeNode {
    struct zwlr_output_mode_v1 *handle;
    int32_t width;
    int32_t height;
    int32_t refresh_mhz;
    bool preferred;
    struct WlrModeNode *next;
} WlrModeNode;

typedef struct WlrHeadNode {
    struct zwlr_output_head_v1 *handle;
    char *name;
    char *description;
    char *make;
    char *model;
    char *serial;
    bool enabled;
    int32_t x;
    int32_t y;
    int32_t transform;
    double scale;
    bool adaptive_sync;
    WlrModeNode *modes;
    struct zwlr_output_mode_v1 *current_mode;
    struct WlrHeadNode *next;
} WlrHeadNode;

typedef struct {
    struct wl_display *display;
    struct wl_registry *registry;

    struct ext_workspace_manager_v1 *ws_mgr;
    uint32_t ws_mgr_id;
    struct ext_foreign_toplevel_list_v1 *tl_list;
    uint32_t tl_list_id;
    struct zwlr_foreign_toplevel_manager_v1 *wlr_tl_mgr;
    uint32_t wlr_tl_mgr_id;
    uint32_t wlr_tl_mgr_ver;
    struct zwlr_output_manager_v1 *wlr_out_mgr;
    uint32_t wlr_out_mgr_id;
    uint32_t wlr_out_mgr_ver;
    uint32_t wlr_out_mgr_serial;
    bool wlr_out_mgr_ready;
    struct zwlr_output_power_manager_v1 *wlr_power_mgr;
    uint32_t wlr_power_mgr_id;
    struct zxdg_output_manager_v1 *xdg_out_mgr;
    uint32_t xdg_out_mgr_id;

    struct wl_seat *seat;
    uint32_t seat_id;
    uint32_t seat_ver;
    struct wl_keyboard *keyboard;
    struct xkb_context *xkb_ctx;
    char **kbd_layouts;
    size_t kbd_layout_count;
    uint32_t kbd_group;

    OutputNode *outputs;
    WlrHeadNode *wlr_heads;
    WorkspaceGroupNode *groups;
    WorkspaceNode *workspaces;
    ToplevelNode *toplevels;
    WlrToplevelNode *wlr_toplevels;

    uint32_t next_group_id;
    uint32_t next_ws_seq;
    uint32_t next_wlr_tl_seq;

    bool state_dirty;
    bool flush_pending;
    bool wl_fatal;
} App;

/* ---------- Utilities ---------- */

static char *xstrdup(const char *s) {
    if (!s) return NULL;
    size_t n = strlen(s);
    char *out = (char *)malloc(n + 1);
    if (!out) return NULL;
    memcpy(out, s, n + 1);
    return out;
}

static void replace_str(char **dst, const char *src) {
    free(*dst);
    *dst = src ? xstrdup(src) : NULL;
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

static OutputNode *find_output_by_proxy(const App *app, struct wl_output *proxy) {
    for (OutputNode *o = app->outputs; o; o = o->next) {
        if (o->proxy == proxy) return o;
    }
    return NULL;
}

static WorkspaceNode *find_workspace_by_handle(const App *app, struct ext_workspace_handle_v1 *h) {
    for (WorkspaceNode *w = app->workspaces; w; w = w->next) {
        if (w->handle == h) return w;
    }
    return NULL;
}

/* ---------- JSON State Snapshot Emission ---------- */

static const char *wl_transform_to_str(int32_t t) {
    switch (t) {
        case WL_OUTPUT_TRANSFORM_90:          return "90";
        case WL_OUTPUT_TRANSFORM_180:         return "180";
        case WL_OUTPUT_TRANSFORM_270:         return "270";
        case WL_OUTPUT_TRANSFORM_FLIPPED:     return "flipped";
        case WL_OUTPUT_TRANSFORM_FLIPPED_90:  return "flipped-90";
        case WL_OUTPUT_TRANSFORM_FLIPPED_180: return "flipped-180";
        case WL_OUTPUT_TRANSFORM_FLIPPED_270: return "flipped-270";
        default:                              return "normal";
    }
}

static bool wl_transform_is_rotated(int32_t t) {
    return t == WL_OUTPUT_TRANSFORM_90 ||
           t == WL_OUTPUT_TRANSFORM_270 ||
           t == WL_OUTPUT_TRANSFORM_FLIPPED_90 ||
           t == WL_OUTPUT_TRANSFORM_FLIPPED_270;
}

static double compute_fractional_scale(int32_t phys_w, int32_t phys_h,
                                       int32_t log_w, int32_t log_h,
                                       int32_t fallback_scale) {
    double fb = fallback_scale > 0 ? (double)fallback_scale : 1.0;
    if (log_w <= 0 || log_h <= 0 || phys_w <= 0 || phys_h <= 0) return fb;
    double sw = (double)phys_w / (double)log_w;
    double sh = (double)phys_h / (double)log_h;
    double avg = (sw + sh) * 0.5;
    if (avg <= 0.0) return fb;

    /* Snap to Wayland's 1/120 fractional-scale grid when within rounding tolerance */
    double scaled120 = avg * 120.0;
    long snapped = (long)(scaled120 + 0.5);
    double diff = scaled120 - (double)snapped;
    if (diff < 0.0) diff = -diff;
    if (snapped > 0 && diff < 0.25) {
        return (double)snapped / 120.0;
    }
    long milli = (long)(avg * 1000.0 + 0.5);
    return milli > 0 ? (double)milli / 1000.0 : fb;
}

static void format_scale_json(char *buf, size_t cap, double scale) {
    if (scale <= 0.0) scale = 1.0;
    snprintf(buf, cap, "%.4f", scale);
    char *dot = strchr(buf, '.');
    if (dot) {
        char *end = buf + strlen(buf) - 1;
        while (end > dot && *end == '0') *end-- = '\0';
        if (end == dot) *end = '\0';
    }
}

static void emit_state(App *app) {
    app->state_dirty = false;

    bool has_wlr = app->wlr_tl_mgr != NULL;
    bool has_out_cfg = app->wlr_out_mgr != NULL && app->wlr_out_mgr_ready && app->wlr_heads != NULL;
    fprintf(stdout,
            "{\"event\":\"state\",\"capabilities\":{\"workspaces\":%s,\"toplevels\":%s,\"wlrToplevels\":%s,\"keyboardLayouts\":%s,\"outputConfig\":%s,\"outputPower\":%s},\"outputs\":[",
            app->ws_mgr ? "true" : "false",
            (has_wlr || app->tl_list) ? "true" : "false",
            has_wlr ? "true" : "false",
            app->kbd_layout_count > 0 ? "true" : "false",
            has_out_cfg ? "true" : "false",
            app->wlr_power_mgr ? "true" : "false");

    bool first = true;
    if (has_out_cfg) {
        for (WlrHeadNode *h = app->wlr_heads; h; h = h->next) {
            if (!first) fputc(',', stdout);
            first = false;
            fputs("{\"name\":", stdout);
            print_json_str(stdout, h->name ? h->name : "");
            fputs(",\"description\":", stdout);
            print_json_str(stdout, h->description);
            fputs(",\"make\":", stdout);
            print_json_str(stdout, h->make);
            fputs(",\"model\":", stdout);
            print_json_str(stdout, h->model);
            fputs(",\"serial\":", stdout);
            print_json_str(stdout, h->serial);

            int32_t phys_w = 0;
            int32_t phys_h = 0;
            int32_t refresh_mhz = 60000;
            for (WlrModeNode *m = h->modes; m; m = m->next) {
                if (m->handle == h->current_mode || (phys_w == 0 && m->preferred)) {
                    phys_w = m->width;
                    phys_h = m->height;
                    refresh_mhz = m->refresh_mhz;
                    if (m->handle == h->current_mode) break;
                }
            }
            if (phys_w == 0 && h->modes) {
                phys_w = h->modes->width;
                phys_h = h->modes->height;
                refresh_mhz = h->modes->refresh_mhz;
            }
            double sc = h->scale > 0.0 ? h->scale : 1.0;
            bool rotated = wl_transform_is_rotated(h->transform);
            int32_t oriented_w = rotated ? phys_h : phys_w;
            int32_t oriented_h = rotated ? phys_w : phys_h;
            int32_t out_w = oriented_w > 0 ? (int32_t)((double)oriented_w / sc + 0.5) : 0;
            int32_t out_h = oriented_h > 0 ? (int32_t)((double)oriented_h / sc + 0.5) : 0;

            char scale_buf[32];
            format_scale_json(scale_buf, sizeof(scale_buf), sc);

            fprintf(stdout,
                    ",\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d,"
                    "\"physicalWidth\":%d,\"physicalHeight\":%d,"
                    "\"refreshMhz\":%d,\"scale\":%s,\"enabled\":%s,"
                    "\"vrrSupported\":%s,\"vrrEnabled\":%s,\"transform\":",
                    h->x, h->y, out_w, out_h,
                    phys_w, phys_h,
                    refresh_mhz, scale_buf,
                    h->enabled ? "true" : "false",
                    app->wlr_out_mgr_ver >= 4 ? "true" : "false",
                    h->adaptive_sync ? "true" : "false");
            print_json_str(stdout, wl_transform_to_str(h->transform));
            fputs(",\"modes\":[", stdout);
            bool mfirst = true;
            for (WlrModeNode *m = h->modes; m; m = m->next) {
                if (!mfirst) fputc(',', stdout);
                mfirst = false;
                fprintf(stdout,
                        "{\"width\":%d,\"height\":%d,\"refreshMhz\":%d,\"preferred\":%s,\"current\":%s}",
                        m->width, m->height, m->refresh_mhz,
                        m->preferred ? "true" : "false",
                        (m->handle == h->current_mode) ? "true" : "false");
            }
            fputs("]}", stdout);
        }
    } else {
        for (OutputNode *o = app->outputs; o; o = o->next) {
            if (!first) fputc(',', stdout);
            first = false;
            fputs("{\"name\":", stdout);
            if (o->name) {
                print_json_str(stdout, o->name);
            } else {
                char fb[32];
                snprintf(fb, sizeof(fb), "output-%u", o->global_id);
                print_json_str(stdout, fb);
            }
            fputs(",\"description\":", stdout);
            print_json_str(stdout, o->description);
            fputs(",\"make\":", stdout);
            print_json_str(stdout, o->make);
            fputs(",\"model\":", stdout);
            print_json_str(stdout, o->model);

            bool rotated = wl_transform_is_rotated(o->transform);
            int32_t oriented_w = rotated ? o->height : o->width;
            int32_t oriented_h = rotated ? o->width : o->height;
            int32_t out_x = o->has_logical_pos ? o->logical_x : o->x;
            int32_t out_y = o->has_logical_pos ? o->logical_y : o->y;
            int32_t out_w;
            int32_t out_h;
            double derived_scale;

            if (o->has_logical_size && o->logical_width > 0 && o->logical_height > 0) {
                out_w = o->logical_width;
                out_h = o->logical_height;
                derived_scale = compute_fractional_scale(oriented_w, oriented_h, out_w, out_h, o->scale);
            } else {
                int32_t iscale = o->scale > 0 ? o->scale : 1;
                derived_scale = (double)iscale;
                out_w = oriented_w > 0 ? (oriented_w + iscale / 2) / iscale : 0;
                out_h = oriented_h > 0 ? (oriented_h + iscale / 2) / iscale : 0;
            }

            char scale_buf[32];
            format_scale_json(scale_buf, sizeof(scale_buf), derived_scale);

            fprintf(stdout,
                    ",\"x\":%d,\"y\":%d,\"width\":%d,\"height\":%d,"
                    "\"physicalWidth\":%d,\"physicalHeight\":%d,"
                    "\"refreshMhz\":%d,\"scale\":%s,\"transform\":",
                    out_x, out_y, out_w, out_h,
                    o->width, o->height,
                    o->refresh_mhz, scale_buf);
            print_json_str(stdout, wl_transform_to_str(o->transform));
            fputc('}', stdout);
        }
    }

    fputs("],\"workspaces\":[", stdout);
    first = true;
    for (WorkspaceNode *w = app->workspaces; w; w = w->next) {
        if (!first) fputc(',', stdout);
        first = false;

        char fallback_id[32];
        snprintf(fallback_id, sizeof(fallback_id), "ws-%u", w->seq_id);
        const char *ws_id = (w->id && w->id[0]) ? w->id : fallback_id;

        fputs("{\"id\":", stdout);
        print_json_str(stdout, ws_id);
        fputs(",\"name\":", stdout);
        print_json_str(stdout, w->name ? w->name : "");
        fputs(",\"coordinates\":[", stdout);
        for (size_t i = 0; i < w->coord_count; i++) {
            if (i > 0) fputc(',', stdout);
            fprintf(stdout, "%u", w->coords[i]);
        }
        bool active = (w->state & EXT_WORKSPACE_HANDLE_V1_STATE_ACTIVE) != 0;
        bool urgent = (w->state & EXT_WORKSPACE_HANDLE_V1_STATE_URGENT) != 0;
        bool hidden = (w->state & EXT_WORKSPACE_HANDLE_V1_STATE_HIDDEN) != 0;
        fprintf(stdout, "],\"active\":%s,\"urgent\":%s,\"hidden\":%s",
                active ? "true" : "false",
                urgent ? "true" : "false",
                hidden ? "true" : "false");

        if (w->group) {
            fprintf(stdout, ",\"groupId\":%u", w->group->group_id);
            const char *primary_out = NULL;
            if (w->group->output_count > 0) {
                OutputNode *on = find_output_by_proxy(app, w->group->outputs[0]);
                if (on && on->name) primary_out = on->name;
            }
            fputs(",\"output\":", stdout);
            print_json_str(stdout, primary_out);
            fputs(",\"outputs\":[", stdout);
            bool ofirst = true;
            for (size_t i = 0; i < w->group->output_count; i++) {
                OutputNode *on = find_output_by_proxy(app, w->group->outputs[i]);
                if (!on) continue;
                if (!ofirst) fputc(',', stdout);
                ofirst = false;
                if (on->name) {
                    print_json_str(stdout, on->name);
                } else {
                    char fb[32];
                    snprintf(fb, sizeof(fb), "output-%u", on->global_id);
                    print_json_str(stdout, fb);
                }
            }
            fputc(']', stdout);
        } else {
            fputs(",\"groupId\":null,\"output\":null,\"outputs\":[]", stdout);
        }
        fputc('}', stdout);
    }

    fputs("],\"windows\":[", stdout);
    first = true;
    if (app->wlr_tl_mgr) {
        for (WlrToplevelNode *t = app->wlr_toplevels; t; t = t->next) {
            if (!t->ready) continue;
            if (!first) fputc(',', stdout);
            first = false;
            char id_buf[32];
            snprintf(id_buf, sizeof(id_buf), "wlr-%u", t->seq_id);
            fputs("{\"id\":", stdout);
            print_json_str(stdout, id_buf);
            fputs(",\"title\":", stdout);
            print_json_str(stdout, t->title ? t->title : "");
            fputs(",\"appId\":", stdout);
            print_json_str(stdout, t->app_id ? t->app_id : "");

            const char *primary_out = NULL;
            if (t->output_count > 0) {
                OutputNode *on = find_output_by_proxy(app, t->outputs[0]);
                if (on && on->name) primary_out = on->name;
            }
            fputs(",\"output\":", stdout);
            print_json_str(stdout, primary_out);
            fputs(",\"outputs\":[", stdout);
            bool ofirst = true;
            for (size_t i = 0; i < t->output_count; i++) {
                OutputNode *on = find_output_by_proxy(app, t->outputs[i]);
                if (!on) continue;
                if (!ofirst) fputc(',', stdout);
                ofirst = false;
                if (on->name) {
                    print_json_str(stdout, on->name);
                } else {
                    char fb[32];
                    snprintf(fb, sizeof(fb), "output-%u", on->global_id);
                    print_json_str(stdout, fb);
                }
            }
            fprintf(stdout,
                    "],\"focused\":%s,\"maximized\":%s,\"fullscreen\":%s,\"minimized\":%s}",
                    t->activated ? "true" : "false",
                    t->maximized ? "true" : "false",
                    t->fullscreen ? "true" : "false",
                    t->minimized ? "true" : "false");
        }
    } else {
        for (ToplevelNode *t = app->toplevels; t; t = t->next) {
            if (!t->ready) continue;
            if (!first) fputc(',', stdout);
            first = false;
            fputs("{\"id\":", stdout);
            print_json_str(stdout, t->identifier ? t->identifier : "");
            fputs(",\"identifier\":", stdout);
            print_json_str(stdout, t->identifier ? t->identifier : "");
            fputs(",\"title\":", stdout);
            print_json_str(stdout, t->title ? t->title : "");
            fputs(",\"appId\":", stdout);
            print_json_str(stdout, t->app_id ? t->app_id : "");
            fputc('}', stdout);
        }
    }

    fputs("],\"keyboardLayouts\":{\"names\":[", stdout);
    for (size_t i = 0; i < app->kbd_layout_count; i++) {
        if (i > 0) fputc(',', stdout);
        print_json_str(stdout, app->kbd_layouts[i]);
    }
    uint32_t cur_group = (app->kbd_layout_count > 0 && app->kbd_group < app->kbd_layout_count)
                             ? app->kbd_group
                             : 0;
    fprintf(stdout, "],\"currentIdx\":%u}}\n", cur_group);
    fflush(stdout);
}

/* ---------- wl_output Listener ---------- */

typedef struct {
    App *app;
    OutputNode *node;
} OutputCtx;

static void on_output_geometry(void *data, struct wl_output *wl_output,
                               int32_t x, int32_t y, int32_t phys_w, int32_t phys_h,
                               int32_t subpixel, const char *make, const char *model,
                               int32_t transform) {
    (void)wl_output; (void)phys_w; (void)phys_h; (void)subpixel;
    OutputCtx *ctx = (OutputCtx *)data;
    ctx->node->x = x;
    ctx->node->y = y;
    ctx->node->transform = transform;
    replace_str(&ctx->node->make, make);
    replace_str(&ctx->node->model, model);
}

static void on_output_mode(void *data, struct wl_output *wl_output,
                           uint32_t flags, int32_t width, int32_t height, int32_t refresh) {
    (void)wl_output;
    OutputCtx *ctx = (OutputCtx *)data;
    if (flags & WL_OUTPUT_MODE_CURRENT) {
        ctx->node->width = width;
        ctx->node->height = height;
        ctx->node->refresh_mhz = refresh;
    }
}

static void on_output_done(void *data, struct wl_output *wl_output) {
    (void)wl_output;
    OutputCtx *ctx = (OutputCtx *)data;
    ctx->app->state_dirty = true;
}

static void on_output_scale(void *data, struct wl_output *wl_output, int32_t factor) {
    (void)wl_output;
    OutputCtx *ctx = (OutputCtx *)data;
    ctx->node->scale = factor;
}

static void on_output_name(void *data, struct wl_output *wl_output, const char *name) {
    (void)wl_output;
    OutputCtx *ctx = (OutputCtx *)data;
    replace_str(&ctx->node->name, name);
}

static void on_output_description(void *data, struct wl_output *wl_output, const char *desc) {
    (void)wl_output;
    OutputCtx *ctx = (OutputCtx *)data;
    replace_str(&ctx->node->description, desc);
}

static const struct wl_output_listener g_output_listener = {
    .geometry = on_output_geometry,
    .mode = on_output_mode,
    .done = on_output_done,
    .scale = on_output_scale,
    .name = on_output_name,
    .description = on_output_description,
};

/* ---------- zxdg_output_v1 Listener (Exact Fractional Scale & Logical Geometry) ---------- */

static void on_xdg_output_logical_position(void *data, struct zxdg_output_v1 *xdg_out,
                                           int32_t x, int32_t y) {
    (void)xdg_out;
    OutputCtx *ctx = (OutputCtx *)data;
    ctx->node->logical_x = x;
    ctx->node->logical_y = y;
    ctx->node->has_logical_pos = true;
}

static void on_xdg_output_logical_size(void *data, struct zxdg_output_v1 *xdg_out,
                                       int32_t width, int32_t height) {
    (void)xdg_out;
    OutputCtx *ctx = (OutputCtx *)data;
    ctx->node->logical_width = width;
    ctx->node->logical_height = height;
    ctx->node->has_logical_size = true;
}

static void on_xdg_output_done(void *data, struct zxdg_output_v1 *xdg_out) {
    (void)xdg_out;
    OutputCtx *ctx = (OutputCtx *)data;
    ctx->app->state_dirty = true;
}

static void on_xdg_output_name(void *data, struct zxdg_output_v1 *xdg_out, const char *name) {
    (void)xdg_out;
    OutputCtx *ctx = (OutputCtx *)data;
    if (!ctx->node->name && name && name[0]) {
        replace_str(&ctx->node->name, name);
    }
}

static void on_xdg_output_description(void *data, struct zxdg_output_v1 *xdg_out, const char *desc) {
    (void)xdg_out;
    OutputCtx *ctx = (OutputCtx *)data;
    if (!ctx->node->description && desc && desc[0]) {
        replace_str(&ctx->node->description, desc);
    }
}

static const struct zxdg_output_v1_listener g_xdg_output_listener = {
    .logical_position = on_xdg_output_logical_position,
    .logical_size = on_xdg_output_logical_size,
    .done = on_xdg_output_done,
    .name = on_xdg_output_name,
    .description = on_xdg_output_description,
};

static void attach_xdg_output(App *app, OutputNode *node) {
    if (!app->xdg_out_mgr || !node || !node->proxy || node->xdg_output) return;
    OutputCtx *ctx = (OutputCtx *)calloc(1, sizeof(OutputCtx));
    if (!ctx) return;
    ctx->app = app;
    ctx->node = node;
    node->xdg_output = zxdg_output_manager_v1_get_xdg_output(app->xdg_out_mgr, node->proxy);
    if (!node->xdg_output) {
        free(ctx);
        return;
    }
    zxdg_output_v1_add_listener(node->xdg_output, &g_xdg_output_listener, ctx);
}

static void group_remove_output_proxy(WorkspaceGroupNode *g, struct wl_output *out) {
    for (size_t i = 0; i < g->output_count; i++) {
        if (g->outputs[i] == out) {
            size_t tail = g->output_count - 1 - i;
            if (tail > 0) {
                memmove(&g->outputs[i], &g->outputs[i + 1], tail * sizeof(struct wl_output *));
            }
            g->output_count--;
            return;
        }
    }
}

static void wlr_tl_remove_output_proxy(WlrToplevelNode *t, struct wl_output *out) {
    for (size_t i = 0; i < t->output_count; i++) {
        if (t->outputs[i] == out) {
            size_t tail = t->output_count - 1 - i;
            if (tail > 0) {
                memmove(&t->outputs[i], &t->outputs[i + 1], tail * sizeof(struct wl_output *));
            }
            t->output_count--;
            return;
        }
    }
}

static void free_output_node(App *app, OutputNode *node) {
    for (WorkspaceGroupNode *g = app->groups; g; g = g->next) {
        group_remove_output_proxy(g, node->proxy);
    }
    for (WlrToplevelNode *t = app->wlr_toplevels; t; t = t->next) {
        wlr_tl_remove_output_proxy(t, node->proxy);
    }
    if (node->power_ctrl) {
        zwlr_output_power_v1_destroy(node->power_ctrl);
        node->power_ctrl = NULL;
    }
    if (node->xdg_output) {
        OutputCtx *xctx = (OutputCtx *)zxdg_output_v1_get_user_data(node->xdg_output);
        zxdg_output_v1_destroy(node->xdg_output);
        free(xctx);
        node->xdg_output = NULL;
    }
    if (node->proxy) {
        OutputCtx *ctx = (OutputCtx *)wl_output_get_user_data(node->proxy);
        wl_output_destroy(node->proxy);
        free(ctx);
    }
    free(node->name);
    free(node->description);
    free(node->make);
    free(node->model);
    free(node);
}

/* ---------- ext_workspace_group_handle_v1 Listener ---------- */

typedef struct {
    App *app;
    WorkspaceGroupNode *group;
} GroupCtx;

static void on_group_capabilities(void *data, struct ext_workspace_group_handle_v1 *h, uint32_t caps) {
    (void)h;
    GroupCtx *ctx = (GroupCtx *)data;
    ctx->group->capabilities = caps;
}

static void on_group_output_enter(void *data, struct ext_workspace_group_handle_v1 *h,
                                  struct wl_output *output) {
    (void)h;
    GroupCtx *ctx = (GroupCtx *)data;
    WorkspaceGroupNode *g = ctx->group;
    for (size_t i = 0; i < g->output_count; i++) {
        if (g->outputs[i] == output) return;
    }
    if (g->output_count == g->output_cap) {
        size_t nc = g->output_cap ? g->output_cap * 2 : 4;
        struct wl_output **p = (struct wl_output **)realloc(g->outputs, nc * sizeof(struct wl_output *));
        if (!p) return;
        g->outputs = p;
        g->output_cap = nc;
    }
    g->outputs[g->output_count++] = output;
}

static void on_group_output_leave(void *data, struct ext_workspace_group_handle_v1 *h,
                                  struct wl_output *output) {
    (void)h;
    GroupCtx *ctx = (GroupCtx *)data;
    group_remove_output_proxy(ctx->group, output);
}

static void on_group_workspace_enter(void *data, struct ext_workspace_group_handle_v1 *h,
                                     struct ext_workspace_handle_v1 *ws_handle) {
    (void)h;
    GroupCtx *ctx = (GroupCtx *)data;
    WorkspaceNode *ws = find_workspace_by_handle(ctx->app, ws_handle);
    if (ws) ws->group = ctx->group;
}

static void on_group_workspace_leave(void *data, struct ext_workspace_group_handle_v1 *h,
                                     struct ext_workspace_handle_v1 *ws_handle) {
    (void)h;
    GroupCtx *ctx = (GroupCtx *)data;
    WorkspaceNode *ws = find_workspace_by_handle(ctx->app, ws_handle);
    if (ws && ws->group == ctx->group) ws->group = NULL;
}

static void free_group_node(App *app, WorkspaceGroupNode *g) {
    for (WorkspaceNode *w = app->workspaces; w; w = w->next) {
        if (w->group == g) w->group = NULL;
    }
    if (g->handle) {
        GroupCtx *ctx = (GroupCtx *)ext_workspace_group_handle_v1_get_user_data(g->handle);
        ext_workspace_group_handle_v1_destroy(g->handle);
        free(ctx);
    }
    free(g->outputs);
    free(g);
}

static void on_group_removed(void *data, struct ext_workspace_group_handle_v1 *h) {
    (void)h;
    GroupCtx *ctx = (GroupCtx *)data;
    App *app = ctx->app;
    WorkspaceGroupNode *target = ctx->group;
    WorkspaceGroupNode **pp = &app->groups;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            break;
        }
        pp = &(*pp)->next;
    }
    free_group_node(app, target);
}

static const struct ext_workspace_group_handle_v1_listener g_group_listener = {
    .capabilities = on_group_capabilities,
    .output_enter = on_group_output_enter,
    .output_leave = on_group_output_leave,
    .workspace_enter = on_group_workspace_enter,
    .workspace_leave = on_group_workspace_leave,
    .removed = on_group_removed,
};

/* ---------- ext_workspace_handle_v1 Listener ---------- */

typedef struct {
    App *app;
    WorkspaceNode *ws;
} WorkspaceCtx;

static void on_ws_id(void *data, struct ext_workspace_handle_v1 *h, const char *id) {
    (void)h;
    WorkspaceCtx *ctx = (WorkspaceCtx *)data;
    replace_str(&ctx->ws->id, id);
}

static void on_ws_name(void *data, struct ext_workspace_handle_v1 *h, const char *name) {
    (void)h;
    WorkspaceCtx *ctx = (WorkspaceCtx *)data;
    replace_str(&ctx->ws->name, name);
}

static void on_ws_coordinates(void *data, struct ext_workspace_handle_v1 *h,
                              struct wl_array *coordinates) {
    (void)h;
    WorkspaceCtx *ctx = (WorkspaceCtx *)data;
    free(ctx->ws->coords);
    ctx->ws->coords = NULL;
    ctx->ws->coord_count = 0;

    if (!coordinates || coordinates->size == 0) return;
    size_t count = coordinates->size / sizeof(uint32_t);
    uint32_t *copy = (uint32_t *)malloc(count * sizeof(uint32_t));
    if (!copy) return;
    memcpy(copy, coordinates->data, count * sizeof(uint32_t));
    ctx->ws->coords = copy;
    ctx->ws->coord_count = count;
}

static void on_ws_state(void *data, struct ext_workspace_handle_v1 *h, uint32_t state) {
    (void)h;
    WorkspaceCtx *ctx = (WorkspaceCtx *)data;
    ctx->ws->state = state;
}

static void on_ws_capabilities(void *data, struct ext_workspace_handle_v1 *h, uint32_t caps) {
    (void)h;
    WorkspaceCtx *ctx = (WorkspaceCtx *)data;
    ctx->ws->capabilities = caps;
}

static void free_workspace_node(WorkspaceNode *ws) {
    if (ws->handle) {
        WorkspaceCtx *ctx = (WorkspaceCtx *)ext_workspace_handle_v1_get_user_data(ws->handle);
        ext_workspace_handle_v1_destroy(ws->handle);
        free(ctx);
    }
    free(ws->id);
    free(ws->name);
    free(ws->coords);
    free(ws);
}

static void on_ws_removed(void *data, struct ext_workspace_handle_v1 *h) {
    (void)h;
    WorkspaceCtx *ctx = (WorkspaceCtx *)data;
    App *app = ctx->app;
    WorkspaceNode *target = ctx->ws;
    WorkspaceNode **pp = &app->workspaces;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            break;
        }
        pp = &(*pp)->next;
    }
    free_workspace_node(target);
}

static const struct ext_workspace_handle_v1_listener g_ws_listener = {
    .id = on_ws_id,
    .name = on_ws_name,
    .coordinates = on_ws_coordinates,
    .state = on_ws_state,
    .capabilities = on_ws_capabilities,
    .removed = on_ws_removed,
};

/* ---------- ext_workspace_manager_v1 Listener ---------- */

static void on_ws_mgr_group(void *data, struct ext_workspace_manager_v1 *mgr,
                            struct ext_workspace_group_handle_v1 *handle) {
    (void)mgr;
    App *app = (App *)data;
    WorkspaceGroupNode *g = (WorkspaceGroupNode *)calloc(1, sizeof(WorkspaceGroupNode));
    GroupCtx *ctx = (GroupCtx *)calloc(1, sizeof(GroupCtx));
    if (!g || !ctx) {
        free(g);
        free(ctx);
        ext_workspace_group_handle_v1_destroy(handle);
        return;
    }
    g->group_id = ++app->next_group_id;
    g->handle = handle;
    ctx->app = app;
    ctx->group = g;

    /* Append at tail to preserve compositor order */
    WorkspaceGroupNode **pp = &app->groups;
    while (*pp) pp = &(*pp)->next;
    *pp = g;

    ext_workspace_group_handle_v1_add_listener(handle, &g_group_listener, ctx);
}

static void on_ws_mgr_workspace(void *data, struct ext_workspace_manager_v1 *mgr,
                                struct ext_workspace_handle_v1 *handle) {
    (void)mgr;
    App *app = (App *)data;
    WorkspaceNode *ws = (WorkspaceNode *)calloc(1, sizeof(WorkspaceNode));
    WorkspaceCtx *ctx = (WorkspaceCtx *)calloc(1, sizeof(WorkspaceCtx));
    if (!ws || !ctx) {
        free(ws);
        free(ctx);
        ext_workspace_handle_v1_destroy(handle);
        return;
    }
    ws->seq_id = ++app->next_ws_seq;
    ws->handle = handle;
    ctx->app = app;
    ctx->ws = ws;

    WorkspaceNode **pp = &app->workspaces;
    while (*pp) pp = &(*pp)->next;
    *pp = ws;

    ext_workspace_handle_v1_add_listener(handle, &g_ws_listener, ctx);
}

static void on_ws_mgr_done(void *data, struct ext_workspace_manager_v1 *mgr) {
    (void)mgr;
    App *app = (App *)data;
    app->state_dirty = true;
}

static void clear_workspace_children(App *app) {
    while (app->workspaces) {
        WorkspaceNode *w = app->workspaces;
        app->workspaces = w->next;
        free_workspace_node(w);
    }
    while (app->groups) {
        WorkspaceGroupNode *g = app->groups;
        app->groups = g->next;
        free_group_node(app, g);
    }
}

static void on_ws_mgr_finished(void *data, struct ext_workspace_manager_v1 *mgr) {
    App *app = (App *)data;
    clear_workspace_children(app);
    if (app->ws_mgr == mgr) {
        ext_workspace_manager_v1_destroy(mgr);
        app->ws_mgr = NULL;
        app->ws_mgr_id = 0;
    }
    app->state_dirty = true;
}

static const struct ext_workspace_manager_v1_listener g_ws_mgr_listener = {
    .workspace_group = on_ws_mgr_group,
    .workspace = on_ws_mgr_workspace,
    .done = on_ws_mgr_done,
    .finished = on_ws_mgr_finished,
};

/* ---------- ext_foreign_toplevel_list_v1 Listener ---------- */

typedef struct {
    App *app;
    ToplevelNode *tl;
} ToplevelCtx;

static void free_toplevel_node(ToplevelNode *tl) {
    if (tl->handle) {
        ToplevelCtx *ctx = (ToplevelCtx *)ext_foreign_toplevel_handle_v1_get_user_data(tl->handle);
        ext_foreign_toplevel_handle_v1_destroy(tl->handle);
        free(ctx);
    }
    free(tl->identifier);
    free(tl->title);
    free(tl->app_id);
    free(tl->pending_title);
    free(tl->pending_app_id);
    free(tl);
}

static void on_tl_closed(void *data, struct ext_foreign_toplevel_handle_v1 *h) {
    (void)h;
    ToplevelCtx *ctx = (ToplevelCtx *)data;
    App *app = ctx->app;
    ToplevelNode *target = ctx->tl;
    ToplevelNode **pp = &app->toplevels;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            break;
        }
        pp = &(*pp)->next;
    }
    free_toplevel_node(target);
    app->state_dirty = true;
}

static void on_tl_done(void *data, struct ext_foreign_toplevel_handle_v1 *h) {
    (void)h;
    ToplevelCtx *ctx = (ToplevelCtx *)data;
    ToplevelNode *tl = ctx->tl;
    if (tl->pending_title) {
        free(tl->title);
        tl->title = tl->pending_title;
        tl->pending_title = NULL;
    }
    if (tl->pending_app_id) {
        free(tl->app_id);
        tl->app_id = tl->pending_app_id;
        tl->pending_app_id = NULL;
    }
    tl->ready = true;
    ctx->app->state_dirty = true;
}

static void on_tl_title(void *data, struct ext_foreign_toplevel_handle_v1 *h, const char *title) {
    (void)h;
    ToplevelCtx *ctx = (ToplevelCtx *)data;
    replace_str(&ctx->tl->pending_title, title ? title : "");
}

static void on_tl_app_id(void *data, struct ext_foreign_toplevel_handle_v1 *h, const char *app_id) {
    (void)h;
    ToplevelCtx *ctx = (ToplevelCtx *)data;
    replace_str(&ctx->tl->pending_app_id, app_id ? app_id : "");
}

static void on_tl_identifier(void *data, struct ext_foreign_toplevel_handle_v1 *h, const char *ident) {
    (void)h;
    ToplevelCtx *ctx = (ToplevelCtx *)data;
    replace_str(&ctx->tl->identifier, ident ? ident : "");
}

static const struct ext_foreign_toplevel_handle_v1_listener g_tl_handle_listener = {
    .closed = on_tl_closed,
    .done = on_tl_done,
    .title = on_tl_title,
    .app_id = on_tl_app_id,
    .identifier = on_tl_identifier,
};

static void on_tl_list_toplevel(void *data, struct ext_foreign_toplevel_list_v1 *list,
                                struct ext_foreign_toplevel_handle_v1 *handle) {
    (void)list;
    App *app = (App *)data;
    ToplevelNode *tl = (ToplevelNode *)calloc(1, sizeof(ToplevelNode));
    ToplevelCtx *ctx = (ToplevelCtx *)calloc(1, sizeof(ToplevelCtx));
    if (!tl || !ctx) {
        free(tl);
        free(ctx);
        ext_foreign_toplevel_handle_v1_destroy(handle);
        return;
    }
    tl->handle = handle;
    ctx->app = app;
    ctx->tl = tl;

    ToplevelNode **pp = &app->toplevels;
    while (*pp) pp = &(*pp)->next;
    *pp = tl;

    ext_foreign_toplevel_handle_v1_add_listener(handle, &g_tl_handle_listener, ctx);
}

static void clear_toplevel_children(App *app) {
    while (app->toplevels) {
        ToplevelNode *t = app->toplevels;
        app->toplevels = t->next;
        free_toplevel_node(t);
    }
}

static void on_tl_list_finished(void *data, struct ext_foreign_toplevel_list_v1 *list) {
    App *app = (App *)data;
    clear_toplevel_children(app);
    if (app->tl_list == list) {
        ext_foreign_toplevel_list_v1_destroy(list);
        app->tl_list = NULL;
        app->tl_list_id = 0;
    }
    app->state_dirty = true;
}

static const struct ext_foreign_toplevel_list_v1_listener g_tl_list_listener = {
    .toplevel = on_tl_list_toplevel,
    .finished = on_tl_list_finished,
};

/* ---------- zwlr_foreign_toplevel_manager_v1 Listener ---------- */

typedef struct {
    App *app;
    WlrToplevelNode *tl;
} WlrToplevelCtx;

static void free_wlr_toplevel_node(WlrToplevelNode *tl) {
    if (tl->handle) {
        WlrToplevelCtx *ctx = (WlrToplevelCtx *)zwlr_foreign_toplevel_handle_v1_get_user_data(tl->handle);
        zwlr_foreign_toplevel_handle_v1_destroy(tl->handle);
        free(ctx);
    }
    free(tl->title);
    free(tl->app_id);
    free(tl->pending_title);
    free(tl->pending_app_id);
    free(tl->outputs);
    free(tl);
}

static void on_wlr_tl_title(void *data, struct zwlr_foreign_toplevel_handle_v1 *h, const char *title) {
    (void)h;
    WlrToplevelCtx *ctx = (WlrToplevelCtx *)data;
    replace_str(&ctx->tl->pending_title, title ? title : "");
}

static void on_wlr_tl_app_id(void *data, struct zwlr_foreign_toplevel_handle_v1 *h, const char *app_id) {
    (void)h;
    WlrToplevelCtx *ctx = (WlrToplevelCtx *)data;
    replace_str(&ctx->tl->pending_app_id, app_id ? app_id : "");
}

static void on_wlr_tl_output_enter(void *data, struct zwlr_foreign_toplevel_handle_v1 *h,
                                   struct wl_output *output) {
    (void)h;
    WlrToplevelCtx *ctx = (WlrToplevelCtx *)data;
    WlrToplevelNode *t = ctx->tl;
    for (size_t i = 0; i < t->output_count; i++) {
        if (t->outputs[i] == output) return;
    }
    if (t->output_count == t->output_cap) {
        size_t nc = t->output_cap ? t->output_cap * 2 : 2;
        struct wl_output **p = (struct wl_output **)realloc(t->outputs, nc * sizeof(struct wl_output *));
        if (!p) return;
        t->outputs = p;
        t->output_cap = nc;
    }
    t->outputs[t->output_count++] = output;
}

static void on_wlr_tl_output_leave(void *data, struct zwlr_foreign_toplevel_handle_v1 *h,
                                   struct wl_output *output) {
    (void)h;
    WlrToplevelCtx *ctx = (WlrToplevelCtx *)data;
    wlr_tl_remove_output_proxy(ctx->tl, output);
}

static void on_wlr_tl_state(void *data, struct zwlr_foreign_toplevel_handle_v1 *h,
                            struct wl_array *state) {
    (void)h;
    WlrToplevelCtx *ctx = (WlrToplevelCtx *)data;
    WlrToplevelNode *t = ctx->tl;
    t->pending_maximized = false;
    t->pending_minimized = false;
    t->pending_activated = false;
    t->pending_fullscreen = false;
    if (!state) return;
    uint32_t *entry;
    wl_array_for_each(entry, state) {
        switch (*entry) {
            case ZWLR_FOREIGN_TOPLEVEL_HANDLE_V1_STATE_MAXIMIZED:
                t->pending_maximized = true;
                break;
            case ZWLR_FOREIGN_TOPLEVEL_HANDLE_V1_STATE_MINIMIZED:
                t->pending_minimized = true;
                break;
            case ZWLR_FOREIGN_TOPLEVEL_HANDLE_V1_STATE_ACTIVATED:
                t->pending_activated = true;
                break;
            case ZWLR_FOREIGN_TOPLEVEL_HANDLE_V1_STATE_FULLSCREEN:
                t->pending_fullscreen = true;
                break;
            default:
                break;
        }
    }
}

static void on_wlr_tl_done(void *data, struct zwlr_foreign_toplevel_handle_v1 *h) {
    (void)h;
    WlrToplevelCtx *ctx = (WlrToplevelCtx *)data;
    WlrToplevelNode *t = ctx->tl;
    if (t->pending_title) {
        free(t->title);
        t->title = t->pending_title;
        t->pending_title = NULL;
    }
    if (t->pending_app_id) {
        free(t->app_id);
        t->app_id = t->pending_app_id;
        t->pending_app_id = NULL;
    }
    t->maximized = t->pending_maximized;
    t->minimized = t->pending_minimized;
    t->activated = t->pending_activated;
    t->fullscreen = t->pending_fullscreen;
    t->ready = true;
    ctx->app->state_dirty = true;
}

static void on_wlr_tl_closed(void *data, struct zwlr_foreign_toplevel_handle_v1 *h) {
    (void)h;
    WlrToplevelCtx *ctx = (WlrToplevelCtx *)data;
    App *app = ctx->app;
    WlrToplevelNode *target = ctx->tl;
    WlrToplevelNode **pp = &app->wlr_toplevels;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            break;
        }
        pp = &(*pp)->next;
    }
    free_wlr_toplevel_node(target);
    app->state_dirty = true;
}

static void on_wlr_tl_parent(void *data, struct zwlr_foreign_toplevel_handle_v1 *h,
                             struct zwlr_foreign_toplevel_handle_v1 *parent) {
    (void)data;
    (void)h;
    (void)parent;
}

static const struct zwlr_foreign_toplevel_handle_v1_listener g_wlr_tl_handle_listener = {
    .title = on_wlr_tl_title,
    .app_id = on_wlr_tl_app_id,
    .output_enter = on_wlr_tl_output_enter,
    .output_leave = on_wlr_tl_output_leave,
    .state = on_wlr_tl_state,
    .done = on_wlr_tl_done,
    .closed = on_wlr_tl_closed,
    .parent = on_wlr_tl_parent,
};

static void on_wlr_tl_mgr_toplevel(void *data, struct zwlr_foreign_toplevel_manager_v1 *mgr,
                                   struct zwlr_foreign_toplevel_handle_v1 *handle) {
    (void)mgr;
    App *app = (App *)data;
    WlrToplevelNode *t = (WlrToplevelNode *)calloc(1, sizeof(WlrToplevelNode));
    WlrToplevelCtx *ctx = (WlrToplevelCtx *)calloc(1, sizeof(WlrToplevelCtx));
    if (!t || !ctx) {
        free(t);
        free(ctx);
        zwlr_foreign_toplevel_handle_v1_destroy(handle);
        return;
    }
    t->seq_id = ++app->next_wlr_tl_seq;
    t->handle = handle;
    ctx->app = app;
    ctx->tl = t;

    WlrToplevelNode **pp = &app->wlr_toplevels;
    while (*pp) pp = &(*pp)->next;
    *pp = t;

    zwlr_foreign_toplevel_handle_v1_add_listener(handle, &g_wlr_tl_handle_listener, ctx);
}

static void clear_wlr_toplevel_children(App *app) {
    while (app->wlr_toplevels) {
        WlrToplevelNode *t = app->wlr_toplevels;
        app->wlr_toplevels = t->next;
        free_wlr_toplevel_node(t);
    }
}

static void on_wlr_tl_mgr_finished(void *data, struct zwlr_foreign_toplevel_manager_v1 *mgr) {
    App *app = (App *)data;
    clear_wlr_toplevel_children(app);
    if (app->wlr_tl_mgr == mgr) {
        zwlr_foreign_toplevel_manager_v1_destroy(mgr);
        app->wlr_tl_mgr = NULL;
        app->wlr_tl_mgr_id = 0;
        app->wlr_tl_mgr_ver = 0;
    }
    app->state_dirty = true;
}

static const struct zwlr_foreign_toplevel_manager_v1_listener g_wlr_tl_mgr_listener = {
    .toplevel = on_wlr_tl_mgr_toplevel,
    .finished = on_wlr_tl_mgr_finished,
};

/* ---------- wl_seat / wl_keyboard + libxkbcommon Listener ---------- */

static void clear_kbd_layouts(App *app) {
    for (size_t i = 0; i < app->kbd_layout_count; i++) {
        free(app->kbd_layouts[i]);
    }
    free(app->kbd_layouts);
    app->kbd_layouts = NULL;
    app->kbd_layout_count = 0;
    app->kbd_group = 0;
}

static void on_kbd_keymap(void *data, struct wl_keyboard *kbd,
                          uint32_t format, int32_t fd, uint32_t size) {
    (void)kbd;
    App *app = (App *)data;
    if (format != WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1 || size == 0) {
        if (fd >= 0) close(fd);
        return;
    }
    char *map = (char *)mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0);
    close(fd);
    if (map == MAP_FAILED) {
        return;
    }
    if (!app->xkb_ctx) {
        app->xkb_ctx = xkb_context_new(XKB_CONTEXT_NO_FLAGS);
    }
    if (app->xkb_ctx) {
        size_t text_len = strnlen(map, size);
        struct xkb_keymap *km = xkb_keymap_new_from_buffer(
            app->xkb_ctx, map, text_len, XKB_KEYMAP_FORMAT_TEXT_V1, XKB_KEYMAP_COMPILE_NO_FLAGS);
        if (km) {
            uint32_t prev_group = app->kbd_group;
            clear_kbd_layouts(app);
            xkb_layout_index_t n = xkb_keymap_num_layouts(km);
            if (n > 0) {
                char **names = (char **)calloc(n, sizeof(char *));
                if (names) {
                    for (xkb_layout_index_t i = 0; i < n; i++) {
                        const char *ln = xkb_keymap_layout_get_name(km, i);
                        names[i] = xstrdup(ln && ln[0] ? ln : "Default");
                    }
                    app->kbd_layouts = names;
                    app->kbd_layout_count = (size_t)n;
                    app->kbd_group = prev_group < n ? prev_group : 0;
                }
            }
            xkb_keymap_unref(km);
            app->state_dirty = true;
        }
    }
    munmap(map, size);
}

static void on_kbd_enter(void *data, struct wl_keyboard *kbd, uint32_t serial,
                         struct wl_surface *surface, struct wl_array *keys) {
    (void)data; (void)kbd; (void)serial; (void)surface; (void)keys;
}

static void on_kbd_leave(void *data, struct wl_keyboard *kbd, uint32_t serial,
                         struct wl_surface *surface) {
    (void)data; (void)kbd; (void)serial; (void)surface;
}

static void on_kbd_key(void *data, struct wl_keyboard *kbd, uint32_t serial,
                       uint32_t time, uint32_t key, uint32_t state) {
    (void)data; (void)kbd; (void)serial; (void)time; (void)key; (void)state;
}

static void on_kbd_modifiers(void *data, struct wl_keyboard *kbd, uint32_t serial,
                             uint32_t mods_depressed, uint32_t mods_latched,
                             uint32_t mods_locked, uint32_t group) {
    (void)kbd; (void)serial; (void)mods_depressed; (void)mods_latched; (void)mods_locked;
    App *app = (App *)data;
    if (group != app->kbd_group) {
        app->kbd_group = group;
        app->state_dirty = true;
    }
}

static void on_kbd_repeat_info(void *data, struct wl_keyboard *kbd, int32_t rate, int32_t delay) {
    (void)data; (void)kbd; (void)rate; (void)delay;
}

static const struct wl_keyboard_listener g_kbd_listener = {
    .keymap = on_kbd_keymap,
    .enter = on_kbd_enter,
    .leave = on_kbd_leave,
    .key = on_kbd_key,
    .modifiers = on_kbd_modifiers,
    .repeat_info = on_kbd_repeat_info,
};

static void destroy_keyboard(App *app) {
    if (!app->keyboard) return;
    if (app->seat_ver >= 3) {
        wl_keyboard_release(app->keyboard);
    } else {
        wl_keyboard_destroy(app->keyboard);
    }
    app->keyboard = NULL;
}

static void on_seat_capabilities(void *data, struct wl_seat *seat, uint32_t caps) {
    App *app = (App *)data;
    if ((caps & WL_SEAT_CAPABILITY_KEYBOARD) != 0) {
        if (!app->keyboard) {
            app->keyboard = wl_seat_get_keyboard(seat);
            if (app->keyboard) {
                wl_keyboard_add_listener(app->keyboard, &g_kbd_listener, app);
            }
        }
    } else if (app->keyboard) {
        destroy_keyboard(app);
    }
}

static void on_seat_name(void *data, struct wl_seat *seat, const char *name) {
    (void)data; (void)seat; (void)name;
}

static const struct wl_seat_listener g_seat_listener = {
    .capabilities = on_seat_capabilities,
    .name = on_seat_name,
};

/* ---------- zwlr_output_power_manager_v1 Listener ---------- */

static void on_out_power_mode(void *data, struct zwlr_output_power_v1 *p, uint32_t mode) {
    (void)data; (void)p; (void)mode;
}

static void on_out_power_failed(void *data, struct zwlr_output_power_v1 *p) {
    OutputNode *node = (OutputNode *)data;
    if (node && node->power_ctrl == p) {
        zwlr_output_power_v1_destroy(p);
        node->power_ctrl = NULL;
    }
}

static const struct zwlr_output_power_v1_listener g_out_power_listener = {
    .mode = on_out_power_mode,
    .failed = on_out_power_failed,
};

static void attach_output_power(App *app, OutputNode *node) {
    if (!app->wlr_power_mgr || !node || !node->proxy || node->power_ctrl) return;
    node->power_ctrl = zwlr_output_power_manager_v1_get_output_power(app->wlr_power_mgr, node->proxy);
    if (node->power_ctrl) {
        zwlr_output_power_v1_add_listener(node->power_ctrl, &g_out_power_listener, node);
    }
}

/* ---------- zwlr_output_manager_v1 Listener & Config Apply ---------- */

typedef struct {
    App *app;
    WlrHeadNode *head;
} WlrHeadCtx;

typedef struct {
    WlrHeadNode *head;
    WlrModeNode *mode;
} WlrModeCtx;

static void free_wlr_mode_node(WlrModeNode *m, uint32_t ver) {
    if (m->handle) {
        WlrModeCtx *ctx = (WlrModeCtx *)zwlr_output_mode_v1_get_user_data(m->handle);
        if (ver >= 3) {
            zwlr_output_mode_v1_release(m->handle);
        } else {
            zwlr_output_mode_v1_destroy(m->handle);
        }
        free(ctx);
    }
    free(m);
}

static void free_wlr_head_node(WlrHeadNode *h, uint32_t ver) {
    while (h->modes) {
        WlrModeNode *m = h->modes;
        h->modes = m->next;
        free_wlr_mode_node(m, ver);
    }
    if (h->handle) {
        WlrHeadCtx *ctx = (WlrHeadCtx *)zwlr_output_head_v1_get_user_data(h->handle);
        if (ver >= 3) {
            zwlr_output_head_v1_release(h->handle);
        } else {
            zwlr_output_head_v1_destroy(h->handle);
        }
        free(ctx);
    }
    free(h->name);
    free(h->description);
    free(h->make);
    free(h->model);
    free(h->serial);
    free(h);
}

static void on_wlr_mode_size(void *data, struct zwlr_output_mode_v1 *m, int32_t w, int32_t h) {
    (void)m;
    WlrModeCtx *ctx = (WlrModeCtx *)data;
    ctx->mode->width = w;
    ctx->mode->height = h;
}

static void on_wlr_mode_refresh(void *data, struct zwlr_output_mode_v1 *m, int32_t refresh) {
    (void)m;
    WlrModeCtx *ctx = (WlrModeCtx *)data;
    ctx->mode->refresh_mhz = refresh;
}

static void on_wlr_mode_preferred(void *data, struct zwlr_output_mode_v1 *m) {
    (void)m;
    WlrModeCtx *ctx = (WlrModeCtx *)data;
    ctx->mode->preferred = true;
}

static void on_wlr_mode_finished(void *data, struct zwlr_output_mode_v1 *m) {
    WlrModeCtx *ctx = (WlrModeCtx *)data;
    WlrHeadNode *head = ctx->head;
    WlrModeNode *target = ctx->mode;
    if (head->current_mode == m) head->current_mode = NULL;
    WlrModeNode **pp = &head->modes;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            break;
        }
        pp = &(*pp)->next;
    }
    uint32_t ver = wl_proxy_get_version((struct wl_proxy *)m);
    free_wlr_mode_node(target, ver);
}

static const struct zwlr_output_mode_v1_listener g_wlr_mode_listener = {
    .size = on_wlr_mode_size,
    .refresh = on_wlr_mode_refresh,
    .preferred = on_wlr_mode_preferred,
    .finished = on_wlr_mode_finished,
};

static void on_wlr_head_name(void *data, struct zwlr_output_head_v1 *h, const char *name) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    replace_str(&ctx->head->name, name);
}

static void on_wlr_head_description(void *data, struct zwlr_output_head_v1 *h, const char *desc) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    replace_str(&ctx->head->description, desc);
}

static void on_wlr_head_physical_size(void *data, struct zwlr_output_head_v1 *h, int32_t w, int32_t hh) {
    (void)data; (void)h; (void)w; (void)hh;
}

static void on_wlr_head_mode(void *data, struct zwlr_output_head_v1 *h, struct zwlr_output_mode_v1 *mode) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    WlrModeNode *m = (WlrModeNode *)calloc(1, sizeof(WlrModeNode));
    WlrModeCtx *mctx = (WlrModeCtx *)calloc(1, sizeof(WlrModeCtx));
    if (!m || !mctx) {
        free(m);
        free(mctx);
        if (ctx->app->wlr_out_mgr_ver >= 3) zwlr_output_mode_v1_release(mode);
        else zwlr_output_mode_v1_destroy(mode);
        return;
    }
    m->handle = mode;
    mctx->head = ctx->head;
    mctx->mode = m;
    WlrModeNode **pp = &ctx->head->modes;
    while (*pp) pp = &(*pp)->next;
    *pp = m;
    zwlr_output_mode_v1_add_listener(mode, &g_wlr_mode_listener, mctx);
}

static void on_wlr_head_enabled(void *data, struct zwlr_output_head_v1 *h, int32_t enabled) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    ctx->head->enabled = enabled != 0;
}

static void on_wlr_head_current_mode(void *data, struct zwlr_output_head_v1 *h, struct zwlr_output_mode_v1 *mode) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    ctx->head->current_mode = mode;
}

static void on_wlr_head_position(void *data, struct zwlr_output_head_v1 *h, int32_t x, int32_t y) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    ctx->head->x = x;
    ctx->head->y = y;
}

static void on_wlr_head_transform(void *data, struct zwlr_output_head_v1 *h, int32_t transform) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    ctx->head->transform = transform;
}

static void on_wlr_head_scale(void *data, struct zwlr_output_head_v1 *h, wl_fixed_t scale) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    ctx->head->scale = wl_fixed_to_double(scale);
}

static void on_wlr_head_finished(void *data, struct zwlr_output_head_v1 *h) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    App *app = ctx->app;
    WlrHeadNode *target = ctx->head;
    WlrHeadNode **pp = &app->wlr_heads;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            break;
        }
        pp = &(*pp)->next;
    }
    free_wlr_head_node(target, app->wlr_out_mgr_ver);
    app->state_dirty = true;
}

static void on_wlr_head_make(void *data, struct zwlr_output_head_v1 *h, const char *make) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    replace_str(&ctx->head->make, make);
}

static void on_wlr_head_model(void *data, struct zwlr_output_head_v1 *h, const char *model) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    replace_str(&ctx->head->model, model);
}

static void on_wlr_head_serial(void *data, struct zwlr_output_head_v1 *h, const char *serial) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    replace_str(&ctx->head->serial, serial);
}

static void on_wlr_head_adaptive_sync(void *data, struct zwlr_output_head_v1 *h, uint32_t state) {
    (void)h;
    WlrHeadCtx *ctx = (WlrHeadCtx *)data;
    ctx->head->adaptive_sync = (state == ZWLR_OUTPUT_HEAD_V1_ADAPTIVE_SYNC_STATE_ENABLED);
}

static const struct zwlr_output_head_v1_listener g_wlr_head_listener = {
    .name = on_wlr_head_name,
    .description = on_wlr_head_description,
    .physical_size = on_wlr_head_physical_size,
    .mode = on_wlr_head_mode,
    .enabled = on_wlr_head_enabled,
    .current_mode = on_wlr_head_current_mode,
    .position = on_wlr_head_position,
    .transform = on_wlr_head_transform,
    .scale = on_wlr_head_scale,
    .finished = on_wlr_head_finished,
    .make = on_wlr_head_make,
    .model = on_wlr_head_model,
    .serial_number = on_wlr_head_serial,
    .adaptive_sync = on_wlr_head_adaptive_sync,
};

static void clear_wlr_heads(App *app) {
    while (app->wlr_heads) {
        WlrHeadNode *h = app->wlr_heads;
        app->wlr_heads = h->next;
        free_wlr_head_node(h, app->wlr_out_mgr_ver);
    }
}

static void on_wlr_out_mgr_head(void *data, struct zwlr_output_manager_v1 *mgr,
                                struct zwlr_output_head_v1 *head) {
    (void)mgr;
    App *app = (App *)data;
    WlrHeadNode *h = (WlrHeadNode *)calloc(1, sizeof(WlrHeadNode));
    WlrHeadCtx *ctx = (WlrHeadCtx *)calloc(1, sizeof(WlrHeadCtx));
    if (!h || !ctx) {
        free(h);
        free(ctx);
        if (app->wlr_out_mgr_ver >= 3) zwlr_output_head_v1_release(head);
        else zwlr_output_head_v1_destroy(head);
        return;
    }
    h->handle = head;
    h->scale = 1.0;
    ctx->app = app;
    ctx->head = h;
    WlrHeadNode **pp = &app->wlr_heads;
    while (*pp) pp = &(*pp)->next;
    *pp = h;
    zwlr_output_head_v1_add_listener(head, &g_wlr_head_listener, ctx);
}

static void on_wlr_out_mgr_done(void *data, struct zwlr_output_manager_v1 *mgr, uint32_t serial) {
    (void)mgr;
    App *app = (App *)data;
    app->wlr_out_mgr_serial = serial;
    app->wlr_out_mgr_ready = true;
    app->state_dirty = true;
}

static void on_wlr_out_mgr_finished(void *data, struct zwlr_output_manager_v1 *mgr) {
    App *app = (App *)data;
    clear_wlr_heads(app);
    if (app->wlr_out_mgr == mgr) {
        zwlr_output_manager_v1_destroy(mgr);
        app->wlr_out_mgr = NULL;
        app->wlr_out_mgr_id = 0;
        app->wlr_out_mgr_ver = 0;
        app->wlr_out_mgr_ready = false;
    }
    app->state_dirty = true;
}

static const struct zwlr_output_manager_v1_listener g_wlr_out_mgr_listener = {
    .head = on_wlr_out_mgr_head,
    .done = on_wlr_out_mgr_done,
    .finished = on_wlr_out_mgr_finished,
};

static void on_out_cfg_done(void *data, struct zwlr_output_configuration_v1 *cfg) {
    (void)data;
    zwlr_output_configuration_v1_destroy(cfg);
}

static const struct zwlr_output_configuration_v1_listener g_out_cfg_listener = {
    .succeeded = on_out_cfg_done,
    .failed = on_out_cfg_done,
    .cancelled = on_out_cfg_done,
};

typedef enum {
    OUT_ACT_MODE = 0,
    OUT_ACT_SCALE,
    OUT_ACT_TRANSFORM,
    OUT_ACT_VRR,
    OUT_ACT_POSITION,
    OUT_ACT_ENABLED,
} OutActionKind;

static int32_t parse_wl_transform(const char *s) {
    if (!s) return WL_OUTPUT_TRANSFORM_NORMAL;
    if (strcmp(s, "90") == 0) return WL_OUTPUT_TRANSFORM_90;
    if (strcmp(s, "180") == 0) return WL_OUTPUT_TRANSFORM_180;
    if (strcmp(s, "270") == 0) return WL_OUTPUT_TRANSFORM_270;
    if (strcmp(s, "flipped") == 0) return WL_OUTPUT_TRANSFORM_FLIPPED;
    if (strcmp(s, "flipped-90") == 0) return WL_OUTPUT_TRANSFORM_FLIPPED_90;
    if (strcmp(s, "flipped-180") == 0) return WL_OUTPUT_TRANSFORM_FLIPPED_180;
    if (strcmp(s, "flipped-270") == 0) return WL_OUTPUT_TRANSFORM_FLIPPED_270;
    return WL_OUTPUT_TRANSFORM_NORMAL;
}

static void apply_wlr_output_change(App *app, const char *target_name, OutActionKind kind,
                                    int32_t a, int32_t b, int32_t c, double fval) {
    if (!app->wlr_out_mgr || !app->wlr_out_mgr_ready || !target_name || !target_name[0]) return;
    bool found = false;
    for (WlrHeadNode *h = app->wlr_heads; h; h = h->next) {
        if (h->name && strcmp(h->name, target_name) == 0) {
            found = true;
            break;
        }
    }
    if (!found) return;

    struct zwlr_output_configuration_v1 *cfg =
        zwlr_output_manager_v1_create_configuration(app->wlr_out_mgr, app->wlr_out_mgr_serial);
    if (!cfg) return;
    zwlr_output_configuration_v1_add_listener(cfg, &g_out_cfg_listener, app);

    for (WlrHeadNode *h = app->wlr_heads; h; h = h->next) {
        bool is_target = (h->name && strcmp(h->name, target_name) == 0);
        bool want_enabled = (is_target && kind == OUT_ACT_ENABLED) ? (a != 0) : h->enabled;
        if (!want_enabled) {
            zwlr_output_configuration_v1_disable_head(cfg, h->handle);
            continue;
        }
        struct zwlr_output_configuration_head_v1 *ch =
            zwlr_output_configuration_v1_enable_head(cfg, h->handle);
        if (!ch) continue;

        if (is_target && kind == OUT_ACT_MODE) {
            WlrModeNode *best = NULL;
            for (WlrModeNode *m = h->modes; m; m = m->next) {
                if (m->width == a && m->height == b) {
                    if (c <= 0 || abs(m->refresh_mhz - c) <= 1500) {
                        best = m;
                        break;
                    }
                    if (!best) best = m;
                }
            }
            if (best && best->handle) {
                zwlr_output_configuration_head_v1_set_mode(ch, best->handle);
            } else {
                zwlr_output_configuration_head_v1_set_custom_mode(ch, a, b, c > 0 ? c : 0);
            }
        } else if (h->current_mode) {
            zwlr_output_configuration_head_v1_set_mode(ch, h->current_mode);
        }

        int32_t pos_x = (is_target && kind == OUT_ACT_POSITION) ? a : h->x;
        int32_t pos_y = (is_target && kind == OUT_ACT_POSITION) ? b : h->y;
        zwlr_output_configuration_head_v1_set_position(ch, pos_x, pos_y);

        int32_t tr = (is_target && kind == OUT_ACT_TRANSFORM) ? a : h->transform;
        zwlr_output_configuration_head_v1_set_transform(ch, tr);

        double sc = (is_target && kind == OUT_ACT_SCALE && fval > 0.0) ? fval : (h->scale > 0.0 ? h->scale : 1.0);
        zwlr_output_configuration_head_v1_set_scale(ch, wl_fixed_from_double(sc));

        if (app->wlr_out_mgr_ver >= 4) {
            bool vrr = (is_target && kind == OUT_ACT_VRR) ? (a != 0) : h->adaptive_sync;
            zwlr_output_configuration_head_v1_set_adaptive_sync(
                ch,
                vrr ? ZWLR_OUTPUT_HEAD_V1_ADAPTIVE_SYNC_STATE_ENABLED
                    : ZWLR_OUTPUT_HEAD_V1_ADAPTIVE_SYNC_STATE_DISABLED);
        }
    }

    zwlr_output_configuration_v1_apply(cfg);
    flush_wl(app);
}

/* ---------- Registry ---------- */

static void on_registry_global(void *data, struct wl_registry *reg,
                               uint32_t name, const char *interface, uint32_t version) {
    App *app = (App *)data;
    if (strcmp(interface, wl_output_interface.name) == 0) {
        OutputNode *o = (OutputNode *)calloc(1, sizeof(OutputNode));
        OutputCtx *ctx = (OutputCtx *)calloc(1, sizeof(OutputCtx));
        if (!o || !ctx) {
            free(o);
            free(ctx);
            return;
        }
        uint32_t v = version < 4 ? version : 4;
        o->global_id = name;
        o->scale = 1;
        o->proxy = (struct wl_output *)wl_registry_bind(reg, name, &wl_output_interface, v);
        ctx->app = app;
        ctx->node = o;

        OutputNode **pp = &app->outputs;
        while (*pp) pp = &(*pp)->next;
        *pp = o;

        wl_output_add_listener(o->proxy, &g_output_listener, ctx);
        if (app->xdg_out_mgr) {
            attach_xdg_output(app, o);
        }
        if (app->wlr_power_mgr) {
            attach_output_power(app, o);
        }
    } else if (strcmp(interface, zxdg_output_manager_v1_interface.name) == 0 && !app->xdg_out_mgr) {
        uint32_t v = version < 3 ? version : 3;
        app->xdg_out_mgr = (struct zxdg_output_manager_v1 *)wl_registry_bind(
            reg, name, &zxdg_output_manager_v1_interface, v);
        app->xdg_out_mgr_id = name;
        for (OutputNode *o = app->outputs; o; o = o->next) {
            attach_xdg_output(app, o);
        }
    } else if (strcmp(interface, ext_workspace_manager_v1_interface.name) == 0 && !app->ws_mgr) {
        app->ws_mgr = (struct ext_workspace_manager_v1 *)wl_registry_bind(
            reg, name, &ext_workspace_manager_v1_interface, 1);
        app->ws_mgr_id = name;
        ext_workspace_manager_v1_add_listener(app->ws_mgr, &g_ws_mgr_listener, app);
    } else if (strcmp(interface, ext_foreign_toplevel_list_v1_interface.name) == 0 && !app->tl_list) {
        app->tl_list = (struct ext_foreign_toplevel_list_v1 *)wl_registry_bind(
            reg, name, &ext_foreign_toplevel_list_v1_interface, 1);
        app->tl_list_id = name;
        ext_foreign_toplevel_list_v1_add_listener(app->tl_list, &g_tl_list_listener, app);
    } else if (strcmp(interface, zwlr_foreign_toplevel_manager_v1_interface.name) == 0 &&
               !app->wlr_tl_mgr) {
        uint32_t v = version < 3 ? version : 3;
        app->wlr_tl_mgr = (struct zwlr_foreign_toplevel_manager_v1 *)wl_registry_bind(
            reg, name, &zwlr_foreign_toplevel_manager_v1_interface, v);
        app->wlr_tl_mgr_id = name;
        app->wlr_tl_mgr_ver = v;
        zwlr_foreign_toplevel_manager_v1_add_listener(app->wlr_tl_mgr, &g_wlr_tl_mgr_listener, app);
    } else if (strcmp(interface, wl_seat_interface.name) == 0 && !app->seat) {
        uint32_t v = version < 7 ? version : 7;
        app->seat = (struct wl_seat *)wl_registry_bind(reg, name, &wl_seat_interface, v);
        app->seat_id = name;
        app->seat_ver = v;
        wl_seat_add_listener(app->seat, &g_seat_listener, app);
    } else if (strcmp(interface, zwlr_output_manager_v1_interface.name) == 0 && !app->wlr_out_mgr) {
        uint32_t v = version < 4 ? version : 4;
        app->wlr_out_mgr = (struct zwlr_output_manager_v1 *)wl_registry_bind(
            reg, name, &zwlr_output_manager_v1_interface, v);
        app->wlr_out_mgr_id = name;
        app->wlr_out_mgr_ver = v;
        zwlr_output_manager_v1_add_listener(app->wlr_out_mgr, &g_wlr_out_mgr_listener, app);
    } else if (strcmp(interface, zwlr_output_power_manager_v1_interface.name) == 0 &&
               !app->wlr_power_mgr) {
        app->wlr_power_mgr = (struct zwlr_output_power_manager_v1 *)wl_registry_bind(
            reg, name, &zwlr_output_power_manager_v1_interface, 1);
        app->wlr_power_mgr_id = name;
        for (OutputNode *o = app->outputs; o; o = o->next) {
            attach_output_power(app, o);
        }
    }
}

static void on_registry_global_remove(void *data, struct wl_registry *reg, uint32_t name) {
    (void)reg;
    App *app = (App *)data;

    if (app->wlr_out_mgr && name == app->wlr_out_mgr_id) {
        clear_wlr_heads(app);
        zwlr_output_manager_v1_destroy(app->wlr_out_mgr);
        app->wlr_out_mgr = NULL;
        app->wlr_out_mgr_id = 0;
        app->wlr_out_mgr_ver = 0;
        app->wlr_out_mgr_ready = false;
        app->state_dirty = true;
        return;
    }
    if (app->wlr_power_mgr && name == app->wlr_power_mgr_id) {
        for (OutputNode *o = app->outputs; o; o = o->next) {
            if (o->power_ctrl) {
                zwlr_output_power_v1_destroy(o->power_ctrl);
                o->power_ctrl = NULL;
            }
        }
        zwlr_output_power_manager_v1_destroy(app->wlr_power_mgr);
        app->wlr_power_mgr = NULL;
        app->wlr_power_mgr_id = 0;
        app->state_dirty = true;
        return;
    }

    if (app->ws_mgr && name == app->ws_mgr_id) {
        clear_workspace_children(app);
        ext_workspace_manager_v1_destroy(app->ws_mgr);
        app->ws_mgr = NULL;
        app->ws_mgr_id = 0;
        app->state_dirty = true;
        return;
    }
    if (app->wlr_tl_mgr && name == app->wlr_tl_mgr_id) {
        clear_wlr_toplevel_children(app);
        zwlr_foreign_toplevel_manager_v1_destroy(app->wlr_tl_mgr);
        app->wlr_tl_mgr = NULL;
        app->wlr_tl_mgr_id = 0;
        app->wlr_tl_mgr_ver = 0;
        app->state_dirty = true;
        return;
    }
    if (app->tl_list && name == app->tl_list_id) {
        clear_toplevel_children(app);
        ext_foreign_toplevel_list_v1_destroy(app->tl_list);
        app->tl_list = NULL;
        app->tl_list_id = 0;
        app->state_dirty = true;
        return;
    }
    if (app->seat && name == app->seat_id) {
        destroy_keyboard(app);
        if (app->seat_ver >= 5) {
            wl_seat_release(app->seat);
        } else {
            wl_seat_destroy(app->seat);
        }
        app->seat = NULL;
        app->seat_id = 0;
        app->seat_ver = 0;
        return;
    }
    if (app->xdg_out_mgr && name == app->xdg_out_mgr_id) {
        zxdg_output_manager_v1_destroy(app->xdg_out_mgr);
        app->xdg_out_mgr = NULL;
        app->xdg_out_mgr_id = 0;
        return;
    }

    OutputNode **pp = &app->outputs;
    while (*pp) {
        if ((*pp)->global_id == name) {
            OutputNode *dead = *pp;
            *pp = dead->next;
            free_output_node(app, dead);
            app->state_dirty = true;
            return;
        }
        pp = &(*pp)->next;
    }
}

static const struct wl_registry_listener g_registry_listener = {
    .global = on_registry_global,
    .global_remove = on_registry_global_remove,
};

/* ---------- Stdin Commands ---------- */

static WorkspaceNode *find_workspace_by_id_or_name(const App *app, const char *target) {
    if (!target || !target[0]) return NULL;
    /* Exact id match first (including synthetic ws-<seq> fallback) */
    for (WorkspaceNode *w = app->workspaces; w; w = w->next) {
        if (w->id && strcmp(w->id, target) == 0) return w;
        char fb[32];
        snprintf(fb, sizeof(fb), "ws-%u", w->seq_id);
        if (strcmp(fb, target) == 0) return w;
    }
    /* Exact name match second */
    for (WorkspaceNode *w = app->workspaces; w; w = w->next) {
        if (w->name && strcmp(w->name, target) == 0) return w;
    }
    return NULL;
}

static WlrToplevelNode *find_wlr_toplevel_by_id(const App *app, const char *target) {
    if (!target || !target[0]) return NULL;
    for (WlrToplevelNode *t = app->wlr_toplevels; t; t = t->next) {
        char id_buf[32];
        snprintf(id_buf, sizeof(id_buf), "wlr-%u", t->seq_id);
        if (strcmp(id_buf, target) == 0) return t;
    }
    return NULL;
}

static void handle_stdin_line(App *app, char *line) {
    size_t len = strlen(line);
    while (len > 0 && (line[len - 1] == '\r' || line[len - 1] == ' ' || line[len - 1] == '\t')) {
        line[--len] = '\0';
    }
    while (*line == ' ' || *line == '\t') line++;
    if (!*line) return;

    if (strcmp(line, "quit") == 0) {
        g_stop = 1;
        return;
    }
    if (strcmp(line, "refresh") == 0) {
        emit_state(app);
        return;
    }
    if (strncmp(line, "activate-workspace ", 19) == 0) {
        if (!app->ws_mgr) return;
        const char *target = line + 19;
        while (*target == ' ' || *target == '\t') target++;
        WorkspaceNode *ws = find_workspace_by_id_or_name(app, target);
        if (ws && ws->handle) {
            ext_workspace_handle_v1_activate(ws->handle);
            ext_workspace_manager_v1_commit(app->ws_mgr);
            flush_wl(app);
        }
        return;
    }
    if (strncmp(line, "deactivate-workspace ", 21) == 0) {
        if (!app->ws_mgr) return;
        const char *target = line + 21;
        while (*target == ' ' || *target == '\t') target++;
        WorkspaceNode *ws = find_workspace_by_id_or_name(app, target);
        if (ws && ws->handle) {
            ext_workspace_handle_v1_deactivate(ws->handle);
            ext_workspace_manager_v1_commit(app->ws_mgr);
            flush_wl(app);
        }
        return;
    }
    if (strncmp(line, "activate-window ", 16) == 0) {
        if (!app->wlr_tl_mgr || !app->seat) return;
        const char *target = line + 16;
        while (*target == ' ' || *target == '\t') target++;
        WlrToplevelNode *tl = find_wlr_toplevel_by_id(app, target);
        if (tl && tl->handle) {
            zwlr_foreign_toplevel_handle_v1_activate(tl->handle, app->seat);
            flush_wl(app);
        }
        return;
    }
    if (strncmp(line, "close-window ", 13) == 0) {
        if (!app->wlr_tl_mgr) return;
        const char *target = line + 13;
        while (*target == ' ' || *target == '\t') target++;
        WlrToplevelNode *tl = find_wlr_toplevel_by_id(app, target);
        if (tl && tl->handle) {
            zwlr_foreign_toplevel_handle_v1_close(tl->handle);
            flush_wl(app);
        }
        return;
    }
    if (strncmp(line, "set-fullscreen ", 15) == 0) {
        if (!app->wlr_tl_mgr || app->wlr_tl_mgr_ver < 2) return;
        char *p = line + 15;
        while (*p == ' ' || *p == '\t') p++;
        char *sp = strchr(p, ' ');
        if (!sp) return;
        *sp++ = '\0';
        while (*sp == ' ' || *sp == '\t') sp++;
        WlrToplevelNode *tl = find_wlr_toplevel_by_id(app, p);
        if (tl && tl->handle) {
            if (*sp == '1') {
                zwlr_foreign_toplevel_handle_v1_set_fullscreen(tl->handle, NULL);
            } else {
                zwlr_foreign_toplevel_handle_v1_unset_fullscreen(tl->handle);
            }
            flush_wl(app);
        }
        return;
    }
    if (strncmp(line, "set-maximized ", 14) == 0) {
        if (!app->wlr_tl_mgr) return;
        char *p = line + 14;
        while (*p == ' ' || *p == '\t') p++;
        char *sp = strchr(p, ' ');
        if (!sp) return;
        *sp++ = '\0';
        while (*sp == ' ' || *sp == '\t') sp++;
        WlrToplevelNode *tl = find_wlr_toplevel_by_id(app, p);
        if (tl && tl->handle) {
            if (*sp == '1') {
                zwlr_foreign_toplevel_handle_v1_set_maximized(tl->handle);
            } else {
                zwlr_foreign_toplevel_handle_v1_unset_maximized(tl->handle);
            }
            flush_wl(app);
        }
        return;
    }
    if (strncmp(line, "set-outputs-power ", 18) == 0) {
        if (!app->wlr_power_mgr) return;
        const char *p = line + 18;
        while (*p == ' ' || *p == '\t') p++;
        uint32_t mode = (*p == '1') ? ZWLR_OUTPUT_POWER_V1_MODE_ON : ZWLR_OUTPUT_POWER_V1_MODE_OFF;
        for (OutputNode *o = app->outputs; o; o = o->next) {
            if (o->power_ctrl) {
                zwlr_output_power_v1_set_mode(o->power_ctrl, mode);
            }
        }
        flush_wl(app);
        return;
    }
    if (strncmp(line, "output-mode ", 12) == 0) {
        char name[128];
        int32_t w = 0, h = 0, refresh_mhz = 0;
        if (sscanf(line + 12, "%127s %d %d %d", name, &w, &h, &refresh_mhz) >= 3 && w > 0 && h > 0) {
            apply_wlr_output_change(app, name, OUT_ACT_MODE, w, h, refresh_mhz, 0.0);
        }
        return;
    }
    if (strncmp(line, "output-scale ", 13) == 0) {
        char name[128];
        double sc = 1.0;
        if (sscanf(line + 13, "%127s %lf", name, &sc) == 2 && sc > 0.1 && sc <= 8.0) {
            apply_wlr_output_change(app, name, OUT_ACT_SCALE, 0, 0, 0, sc);
        }
        return;
    }
    if (strncmp(line, "output-transform ", 17) == 0) {
        char name[128], tr_str[32];
        if (sscanf(line + 17, "%127s %31s", name, tr_str) == 2) {
            apply_wlr_output_change(app, name, OUT_ACT_TRANSFORM, parse_wl_transform(tr_str), 0, 0, 0.0);
        }
        return;
    }
    if (strncmp(line, "output-vrr ", 11) == 0) {
        char name[128];
        int32_t on = 0;
        if (sscanf(line + 11, "%127s %d", name, &on) == 2) {
            apply_wlr_output_change(app, name, OUT_ACT_VRR, on, 0, 0, 0.0);
        }
        return;
    }
    if (strncmp(line, "output-position ", 16) == 0) {
        char name[128];
        int32_t x = 0, y = 0;
        if (sscanf(line + 16, "%127s %d %d", name, &x, &y) == 3) {
            apply_wlr_output_change(app, name, OUT_ACT_POSITION, x, y, 0, 0.0);
        }
        return;
    }
    if (strncmp(line, "output-enabled ", 15) == 0) {
        char name[128];
        int32_t on = 1;
        if (sscanf(line + 15, "%127s %d", name, &on) == 2) {
            apply_wlr_output_change(app, name, OUT_ACT_ENABLED, on, 0, 0, 0.0);
        }
        return;
    }
}

static void cleanup_app(App *app) {
    clear_workspace_children(app);
    clear_wlr_toplevel_children(app);
    clear_toplevel_children(app);
    clear_wlr_heads(app);
    clear_kbd_layouts(app);
    destroy_keyboard(app);
    if (app->xkb_ctx) {
        xkb_context_unref(app->xkb_ctx);
        app->xkb_ctx = NULL;
    }
    if (app->seat) {
        if (app->seat_ver >= 5) {
            wl_seat_release(app->seat);
        } else {
            wl_seat_destroy(app->seat);
        }
        app->seat = NULL;
    }
    while (app->outputs) {
        OutputNode *o = app->outputs;
        app->outputs = o->next;
        free_output_node(app, o);
    }
    if (app->wlr_power_mgr) {
        zwlr_output_power_manager_v1_destroy(app->wlr_power_mgr);
        app->wlr_power_mgr = NULL;
    }
    if (app->wlr_out_mgr) {
        zwlr_output_manager_v1_destroy(app->wlr_out_mgr);
        app->wlr_out_mgr = NULL;
    }
    if (app->xdg_out_mgr) {
        zxdg_output_manager_v1_destroy(app->xdg_out_mgr);
        app->xdg_out_mgr = NULL;
    }
    if (app->ws_mgr) {
        ext_workspace_manager_v1_destroy(app->ws_mgr);
        app->ws_mgr = NULL;
    }
    if (app->wlr_tl_mgr) {
        zwlr_foreign_toplevel_manager_v1_destroy(app->wlr_tl_mgr);
        app->wlr_tl_mgr = NULL;
    }
    if (app->tl_list) {
        ext_foreign_toplevel_list_v1_destroy(app->tl_list);
        app->tl_list = NULL;
    }
    if (app->registry) {
        wl_registry_destroy(app->registry);
        app->registry = NULL;
    }
    if (app->display) {
        wl_display_disconnect(app->display);
        app->display = NULL;
    }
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

    app.display = wl_display_connect(NULL);
    if (!app.display) {
        fprintf(stderr, "shell-wayland: failed to connect to Wayland display\n");
        return 1;
    }

    app.registry = wl_display_get_registry(app.display);
    wl_registry_add_listener(app.registry, &g_registry_listener, &app);
    if (wl_display_roundtrip(app.display) < 0 || wl_display_roundtrip(app.display) < 0) {
        fprintf(stderr, "shell-wayland: Wayland roundtrip failed\n");
        cleanup_app(&app);
        return 1;
    }
    if (app.xdg_out_mgr && wl_display_roundtrip(app.display) < 0) {
        fprintf(stderr, "shell-wayland: Wayland xdg-output roundtrip failed\n");
        cleanup_app(&app);
        return 1;
    }

    if (!app.ws_mgr && !app.wlr_tl_mgr && !app.tl_list && !app.seat && !app.outputs) {
        fprintf(stderr,
                "shell-wayland: compositor exposes no usable Wayland state globals\n");
        cleanup_app(&app);
        return 2;
    }

    emit_state(&app);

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
        cleanup_app(&app);
        return 1;
    }

    int wl_fd = wl_display_get_fd(app.display);

    while (!g_stop) {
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
            if (app.state_dirty) emit_state(&app);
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

        struct pollfd fds[2];
        fds[0].fd = wl_fd;
        fds[0].events = (short)(POLLIN | (app.flush_pending ? POLLOUT : 0));
        fds[0].revents = 0;
        fds[1].fd = STDIN_FILENO;
        fds[1].events = stdin_is_stream ? POLLIN : 0;
        fds[1].revents = 0;

        int ret = poll(fds, 2, -1);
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
            if (app.state_dirty) emit_state(&app);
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
    cleanup_app(&app);
    return exit_code;
}
