/*
 * shell-wayland — Generic Multi-Compositor Wayland State & Workspace Daemon.
 *
 * Implements standard Wayland staging protocols (`ext-workspace-v1` and
 * `ext-foreign-toplevel-list-v1` + `wl_output` v4) so `shell` works natively across
 * Niri, Hyprland, Sway, River, COSMIC, Labwc, and any Wayland compositor supporting
 * these protocols!
 *
 * Hardening:
 * - `prctl(PR_SET_PDEATHSIG, SIGTERM)` + parent-PID race guard.
 * - `poll()` on Wayland fd + stdin with `POLLOUT` `EAGAIN` flush handling and clean
 *   exit on `POLLHUP`/`POLLERR`/EOF.
 * - Proper `wl_output`, workspace group, workspace, and foreign toplevel lifecycle &
 *   cleanup with zero leaks.
 * - Atomic state snapshots coalesced per Wayland dispatch batch on `done` events.
 *
 * Output (stdout, NDJSON):
 *   {"event":"state","capabilities":{"workspaces":true,"toplevels":true},
 *    "outputs":[...],"workspaces":[...],"windows":[...]}
 *
 * Input (stdin, line-delimited):
 *   activate-workspace <id_or_name>
 *   deactivate-workspace <id_or_name>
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
#include <sys/prctl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <wayland-client.h>
#include "ext-workspace-v1-client-protocol.h"
#include "ext-foreign-toplevel-list-v1-client-protocol.h"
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

typedef struct {
    struct wl_display *display;
    struct wl_registry *registry;

    struct ext_workspace_manager_v1 *ws_mgr;
    uint32_t ws_mgr_id;
    struct ext_foreign_toplevel_list_v1 *tl_list;
    uint32_t tl_list_id;
    struct zxdg_output_manager_v1 *xdg_out_mgr;
    uint32_t xdg_out_mgr_id;

    OutputNode *outputs;
    WorkspaceGroupNode *groups;
    WorkspaceNode *workspaces;
    ToplevelNode *toplevels;

    uint32_t next_group_id;
    uint32_t next_ws_seq;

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

    fprintf(stdout,
            "{\"event\":\"state\",\"capabilities\":{\"workspaces\":%s,\"toplevels\":%s},\"outputs\":[",
            app->ws_mgr ? "true" : "false",
            app->tl_list ? "true" : "false");

    bool first = true;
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

    fputs("]}\n", stdout);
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

static void free_output_node(App *app, OutputNode *node) {
    for (WorkspaceGroupNode *g = app->groups; g; g = g->next) {
        group_remove_output_proxy(g, node->proxy);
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
    }
}

static void on_registry_global_remove(void *data, struct wl_registry *reg, uint32_t name) {
    (void)reg;
    App *app = (App *)data;

    if (app->ws_mgr && name == app->ws_mgr_id) {
        clear_workspace_children(app);
        ext_workspace_manager_v1_destroy(app->ws_mgr);
        app->ws_mgr = NULL;
        app->ws_mgr_id = 0;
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
}

static void cleanup_app(App *app) {
    clear_workspace_children(app);
    clear_toplevel_children(app);
    while (app->outputs) {
        OutputNode *o = app->outputs;
        app->outputs = o->next;
        free_output_node(app, o);
    }
    if (app->xdg_out_mgr) {
        zxdg_output_manager_v1_destroy(app->xdg_out_mgr);
        app->xdg_out_mgr = NULL;
    }
    if (app->ws_mgr) {
        ext_workspace_manager_v1_destroy(app->ws_mgr);
        app->ws_mgr = NULL;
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

    if (!app.ws_mgr && !app.tl_list) {
        fprintf(stderr,
                "shell-wayland: compositor exposes neither ext_workspace_manager_v1 nor ext_foreign_toplevel_list_v1\n");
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
