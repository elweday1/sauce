/**
 * Geometry-accurate native Wayland backdrop blur (`ext-background-effect-v1`) for GTK4
 * LayerShell windows and GTK4 popovers on compositors supporting ext-background-effect-v1 (e.g. Niri).
 *
 * Key features:
 * - Hooks `GtkWidget::map` via GLib signal emission hook (works transparently with GJS / GI).
 * - Zero re-entrant `wl_display_roundtrip()` inside GTK signal hooks: binds Wayland globals
 *   asynchronously via the compositor's normal event stream and re-applies blur on idle once
 *   `EXT_BACKGROUND_EFFECT_MANAGER_V1_CAPABILITY_BLUR` is advertised.
 * - Keeps `wl_registry` alive for the display's lifetime so `registry_global_remove` tears down
 *   child `ext_background_effect_surface_v1` proxies safely and rebinds cleanly if globals return.
 * - Zero per-frame `gtk_widget_get_css_classes()` heap allocations: caches parsed corner radius
 *   and flush/defloated state per widget and invalidates ONLY via `notify::css-classes`.
 * - Uses GLib weak pointers on tracked widgets and disconnects all signal handlers on teardown.
 * - Lets GTK4 own all `wl_surface.commit` calls (zero out-of-band commits racing GTK's frames).
 * - Supports CSS class directives on any `GtkWindow` or child widget:
 *     • `no-blur` on a `GtkWindow`: skips or clears compositor blur effect.
 *     • `blur-target` on one or more descendant widgets inside a `GtkWindow`: builds the
 *       `wl_region` strictly from those widgets' exact surface-space rounded rects.
 *     • `blur-r-<N>` (arbitrary non-negative integer radius): overrides the corner radius
 *       for that specific widget/window.
 *     • `blur-r-<token>` (e.g. `blur-r-modal`, `blur-r-popover`, `blur-r-card`, `blur-r-pill`):
 *       follows the live theme radius. Resolved by measuring an off-tree probe widget styled
 *       by `.shell-blur-radius-probe.blur-r-<token>` (src/styles/primitives.css), which maps
 *       the token onto `min-width: var(--shell-radius-…)`; re-probed at most once per second.
 *       Without a matching rule, `blur-r-pill` falls back to a capsule and others to default.
 *     • `defloated` / `docked` / `radius-0`: seamlessly switches corner radius to `0` and
 *       edge-flush geometry without losing the bound Wayland blur surface.
 * - Adds `no-compositor-blur` to every toplevel `GtkWindow` once the compositor is known not to
 *   offer `ext-background-effect-v1` blur, so themes can raise glass opacity for legibility.
 */

#define _GNU_SOURCE
#include <errno.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif

#include <gtk/gtk.h>
#include <gdk/wayland/gdkwayland.h>
#include <wayland-client.h>

#include "ext-background-effect-v1-client-protocol.h"
#include "alpha-modifier-v1-client-protocol.h"
#include "ext-container-chrome-v1-client-protocol.h"

#define MAX_BLUR_RECTS_HARD_CAP 4096
#define BLUR_RECT_STACK_CAP     16
#define RADIUS_TOKEN_TTL_US     10000000 /* re-probe theme radius tokens at most once per 10s */
#define NO_BLUR_CLASS           "no-compositor-blur"
#define COMPOSITOR_ALPHA_CLASS  "compositor-alpha"
#define ALPHA_DRIVER_CLASS      "blur-alpha-driver"

typedef struct {
    int x;
    int y;
    int w;
    int h;
    int r;
} BlurRect;

typedef struct {
    BlurRect *items;
    size_t count;
    size_t cap;
    BlurRect stack_items[BLUR_RECT_STACK_CAP];
} BlurRectList;

typedef struct {
    int mode;          /* 0 = unset/fallback, 1 = explicit px, 2 = theme token */
    int value;
    const char *token; /* interned `blur-r-<token>` class when mode == 2 */
    gboolean is_flush; /* TRUE when .defloated or .docked (flush edge-to-edge, no 1px inset) */
    gboolean valid;
} CachedRadius;

typedef struct _BlurSurfaceState BlurSurfaceState;

/* Heap-allocated stable slot so weak pointer address never moves across array reallocs */
typedef struct {
    BlurSurfaceState *owner;
    GtkWidget *widget;
    gulong css_handler_id;
    CachedRadius radius;
    gboolean seen_in_scan;
    gboolean last_above_opacity_thresh;
} WeakWidgetSlot;

typedef struct {
    GdkDisplay *gdk_display;
    gulong display_closed_id;
    struct wl_display *wl_display;
    struct wl_registry *registry;
    struct wl_compositor *compositor;
    uint32_t compositor_id;
    struct ext_background_effect_manager_v1 *blur_manager;
    uint32_t blur_manager_id;
    struct wp_alpha_modifier_v1 *alpha_manager;
    uint32_t alpha_manager_id;
    gboolean supports_blur;
    gboolean caps_known; /* registry + manager capabilities fully received */
    struct wl_callback *sync_cb;
    gboolean sync_after_bind;
    GPtrArray *surfaces; /* non-owning BlurSurfaceState* */
    guint rebind_idle_id;
    guint class_idle_id;
} BlurDisplayState;

struct _BlurSurfaceState {
    BlurDisplayState *display_state;
    GtkWidget *widget; /* GtkWindow or GtkPopover (weak-referenced) */
    gulong widget_css_handler_id;
    gulong widget_unmap_handler_id;
    gulong map_handler_id;
    CachedRadius widget_radius;
    gboolean widget_no_blur;
    GtkWidget *painted_widget; /* Default-mode painted child (weak-referenced) */
    gulong painted_css_handler_id;
    CachedRadius painted_radius;
    GdkSurface *gdk_surface;
    gulong layout_handler_id;
    GdkFrameClock *frame_clock;
    gulong clock_handler_id;
    struct ext_background_effect_surface_v1 *effect;
    struct wl_surface *effect_wl_surface;
    struct wp_alpha_modifier_surface_v1 *alpha_surface;
    struct wl_surface *alpha_wl_surface;
    GtkWidget *alpha_driver; /* Optional invisible .blur-alpha-driver widget (weak-referenced) */
    gboolean alpha_driver_searched;
    uint32_t last_alpha_u32;
    gboolean has_alpha_synced;
    gboolean scanned_once;
    gboolean has_blur_targets;
    gboolean has_synced;
    gboolean dirty;
    gboolean last_mapped;
    int last_surf_w;
    int last_surf_h;
    double last_surf_scale;
    int default_radius;
    BlurRect *last_rects;
    size_t last_count;
    size_t last_cap;
    WeakWidgetSlot **cached_targets;
    size_t cached_target_count;
    size_t cached_target_cap;
    guint pending_idle;
};

static GHashTable *display_states = NULL;
static GHashTable *clock_surfaces = NULL; /* GdkFrameClock* -> GPtrArray* of BlurSurfaceState* */
static GHashTable *chrome_managers = NULL; /* BlurDisplayState* -> ChromeManagerEntry* */
static gboolean hook_installed = FALSE;
static gboolean realize_hook_installed = FALSE;
static gboolean paint_hook_installed = FALSE;
static gboolean dmabuf_hook_installed = FALSE;
static gboolean blur_debug = FALSE;

/* ==================== ZERO-COPY Gdk.DmabufTexture BRIDGE ==================== */

typedef struct {
    int n_planes;
    int fds[4];
} DmabufFdsBox;

static void dmabuf_fds_box_free(gpointer data) {
    DmabufFdsBox *box = (DmabufFdsBox *)data;
    if (!box) return;
    for (int i = 0; i < box->n_planes && i < 4; i++) {
        if (box->fds[i] >= 0) close(box->fds[i]);
    }
    g_free(box);
}

static gboolean parse_u32_token(const char **p, uint32_t *out) {
    if (!p || !*p || **p == '\0') return FALSE;
    char *end = NULL;
    unsigned long v = strtoul(*p, &end, 10);
    if (end == *p) return FALSE;
    if (*end == ',') end++;
    *p = end;
    *out = (uint32_t)v;
    return TRUE;
}

static gboolean parse_i32_token(const char **p, int *out) {
    if (!p || !*p || **p == '\0') return FALSE;
    char *end = NULL;
    long v = strtol(*p, &end, 10);
    if (end == *p) return FALSE;
    if (*end == ',') end++;
    *p = end;
    *out = (int)v;
    return TRUE;
}

static gboolean on_widget_mnemonic_emission(GSignalInvocationHint *ihint,
                                            guint n_param_values,
                                            const GValue *param_values,
                                            gpointer user_data) {
    (void)ihint;
    (void)user_data;
    if (n_param_values < 1) return TRUE;

    GObject *obj = g_value_get_object(&param_values[0]);
    if (!GTK_IS_PICTURE(obj)) return TRUE;

    GtkPicture *pic = GTK_PICTURE(obj);
    const char *raw = gtk_picture_get_alternative_text(pic);
    if (!raw) return TRUE;

    if (strcmp(raw, "__sauce_dmabuf_ping__") == 0) {
        gtk_picture_set_alternative_text(pic, "__sauce_dmabuf_pong__");
        return TRUE;
    }

    static const char PREFIX[] = "__sauce_dmabuf_build__:";
    const size_t prefix_len = sizeof(PREFIX) - 1;
    if (strncmp(raw, PREFIX, prefix_len) != 0) {
        return TRUE;
    }

    char *copy = g_strdup(raw + prefix_len);
    gtk_picture_set_alternative_text(pic, NULL);
    if (!copy) return TRUE;

    const char *cur = copy;
    uint32_t w = 0, h = 0, fourcc = 0, mod_hi = 0, mod_lo = 0, premult = 1, n_planes = 0;
    DmabufFdsBox *box = g_new0(DmabufFdsBox, 1);
    for (int i = 0; i < 4; i++) box->fds[i] = -1;

    uint32_t strides[4] = {0};
    uint32_t offsets[4] = {0};

    gboolean parsed = parse_u32_token(&cur, &w) &&
                      parse_u32_token(&cur, &h) &&
                      parse_u32_token(&cur, &fourcc) &&
                      parse_u32_token(&cur, &mod_hi) &&
                      parse_u32_token(&cur, &mod_lo) &&
                      parse_u32_token(&cur, &premult) &&
                      parse_u32_token(&cur, &n_planes) &&
                      w > 0 && w <= 16384 &&
                      h > 0 && h <= 16384 &&
                      fourcc != 0 &&
                      n_planes >= 1 && n_planes <= 4;

    if (parsed) {
        box->n_planes = (int)n_planes;
        for (uint32_t i = 0; i < n_planes; i++) {
            if (!parse_i32_token(&cur, &box->fds[i]) ||
                !parse_u32_token(&cur, &strides[i]) ||
                !parse_u32_token(&cur, &offsets[i]) ||
                box->fds[i] < 0 || strides[i] == 0) {
                parsed = FALSE;
                break;
            }
        }
    }
    g_free(copy);

    GdkDisplay *display = gdk_display_get_default();
    if (!parsed || !display) {
        dmabuf_fds_box_free(box);
        gtk_picture_set_paintable(pic, NULL);
        return TRUE;
    }

    GdkDmabufTextureBuilder *builder = gdk_dmabuf_texture_builder_new();
    gdk_dmabuf_texture_builder_set_display(builder, display);
    gdk_dmabuf_texture_builder_set_width(builder, w);
    gdk_dmabuf_texture_builder_set_height(builder, h);
    gdk_dmabuf_texture_builder_set_fourcc(builder, fourcc);
    gdk_dmabuf_texture_builder_set_modifier(builder, ((uint64_t)mod_hi << 32) | (uint64_t)mod_lo);
    gdk_dmabuf_texture_builder_set_premultiplied(builder, premult != 0);
    gdk_dmabuf_texture_builder_set_n_planes(builder, n_planes);
    for (uint32_t i = 0; i < n_planes; i++) {
        gdk_dmabuf_texture_builder_set_fd(builder, i, box->fds[i]);
        gdk_dmabuf_texture_builder_set_stride(builder, i, strides[i]);
        gdk_dmabuf_texture_builder_set_offset(builder, i, offsets[i]);
    }

    GError *err = NULL;
    GdkTexture *tex = gdk_dmabuf_texture_builder_build(builder, dmabuf_fds_box_free, box, &err);
    g_object_unref(builder);

    if (tex) {
        gtk_picture_set_paintable(pic, GDK_PAINTABLE(tex));
        g_object_unref(tex);
    } else {
        if (err) {
            g_printerr("[wayland_blur] GdkDmabufTextureBuilder failed: %s\n", err->message);
            g_clear_error(&err);
        }
        dmabuf_fds_box_free(box);
        gtk_picture_set_paintable(pic, NULL);
    }
    return TRUE;
}

typedef enum {
    CHROME_TARGET_COLUMN = 0,
    CHROME_TARGET_WINDOW = 1
} ChromeTargetKind;

typedef struct {
    ChromeTargetKind target_kind;
    uint64_t target_id;
    uint32_t anchor;
    int32_t margin_top;
    int32_t margin_right;
    int32_t margin_bottom;
    int32_t margin_left;
    int32_t exclusive_zone;
    uint32_t merge_frame;
    int32_t z_order;
} ContainerChromeSpec;

typedef struct {
    struct ext_container_chrome_manager_v1 *mgr;
    uint32_t id;
    GPtrArray *windows; /* elements: ContainerChromeState* */
} ChromeManagerEntry;

typedef struct {
    GtkWidget *widget; /* weak ref */
    BlurDisplayState *display_state;
    struct ext_container_chrome_v1 *proxy;
    struct wl_surface *attached_wl_surface;
    ContainerChromeSpec spec;
    GSimpleActionGroup *actions;
    gulong realize_id;
    gulong unrealize_id;
    gulong name_notify_id;
} ContainerChromeState;

static void register_clock_surface(BlurSurfaceState *bs, GdkFrameClock *clock) {
    if (!bs || !clock) return;
    if (!clock_surfaces) {
        clock_surfaces = g_hash_table_new(g_direct_hash, g_direct_equal);
    }
    GPtrArray *arr = (GPtrArray *)g_hash_table_lookup(clock_surfaces, clock);
    if (!arr) {
        arr = g_ptr_array_new();
        g_hash_table_insert(clock_surfaces, clock, arr);
    }
    if (!g_ptr_array_find(arr, bs, NULL)) {
        g_ptr_array_add(arr, bs);
    }
}

static void unregister_clock_surface(BlurSurfaceState *bs, GdkFrameClock *clock) {
    if (!bs || !clock || !clock_surfaces) return;
    GPtrArray *arr = (GPtrArray *)g_hash_table_lookup(clock_surfaces, clock);
    if (!arr) return;
    g_ptr_array_remove_fast(arr, bs);
    if (arr->len == 0) {
        g_hash_table_remove(clock_surfaces, clock);
        g_ptr_array_unref(arr);
    }
}

static void sync_blur_region(BlurSurfaceState *bs,
                             gboolean allow_fast_cache,
                             gboolean request_gtk_draw_if_changed,
                             gboolean allow_probe);
static void schedule_sync(BlurSurfaceState *bs);
static void attach_blur_to_widget(GtkWidget *w);
static gboolean ensure_surface_effect(BlurSurfaceState *bs);
static BlurDisplayState *get_blur_display_state(GdkDisplay *gdk_display);

static int parse_env_int(const char *name, int fallback) {
    const char *v = getenv(name);
    if (!v || !*v) return fallback;
    char *end = NULL;
    errno = 0;
    long n = strtol(v, &end, 10);
    if (errno != 0 || end == v || *end != '\0' || n < 0 || n > 256) return fallback;
    return (int)n;
}

typedef struct {
    int px; /* -1 when the stylesheet has no probe rule for this token */
    gint64 probed_us;
} RadiusToken;

static GHashTable *radius_tokens = NULL; /* interned class -> RadiusToken* */

static int probe_radius_token(const char *cls) {
    GtkWidget *probe = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 0);
    g_object_ref_sink(probe);
    gtk_widget_add_css_class(probe, "shell-blur-radius-probe");
    gtk_widget_add_css_class(probe, cls);
    int min_w = 0, min_h = 0;
    gtk_widget_measure(probe, GTK_ORIENTATION_HORIZONTAL, -1, &min_w, NULL, NULL, NULL);
    gtk_widget_measure(probe, GTK_ORIENTATION_VERTICAL, -1, &min_h, NULL, NULL, NULL);
    g_object_unref(probe);
    /* Probe rules carry a 1px min-height sentinel to tell "radius 0" from "no rule" */
    return min_h > 0 ? min_w : -1;
}

static int resolve_radius_token(const char *cls, gboolean allow_probe) {
    if (!radius_tokens) {
        radius_tokens = g_hash_table_new_full(g_direct_hash, g_direct_equal, NULL, g_free);
    }
    RadiusToken *tok = (RadiusToken *)g_hash_table_lookup(radius_tokens, cls);
    gint64 now_us = g_get_monotonic_time();
    if (tok && (!allow_probe || (now_us - tok->probed_us) < RADIUS_TOKEN_TTL_US)) {
        return tok->px;
    }
    if (!allow_probe) {
        return -1;
    }
    if (!tok) {
        tok = g_new0(RadiusToken, 1);
        g_hash_table_insert(radius_tokens, (gpointer)cls, tok);
    }
    tok->px = probe_radius_token(cls);
    tok->probed_us = now_us;
    return tok->px;
}

static void update_cached_radius(GtkWidget *w, CachedRadius *cr) {
    cr->mode = 0;
    cr->value = 0;
    cr->token = NULL;
    cr->is_flush = FALSE;
    cr->valid = TRUE;
    if (!w) return;

    char **classes = gtk_widget_get_css_classes(w);
    if (!classes) return;

    gboolean explicit_found = FALSE;
    for (size_t i = 0; classes[i] != NULL; i++) {
        const char *cls = classes[i];
        if (strncmp(cls, "blur-r-", 7) == 0 && g_ascii_isalpha(cls[7])) {
            cr->mode = 2;
            cr->value = 0;
            cr->token = g_intern_string(cls);
            explicit_found = TRUE;
        } else if (strncmp(cls, "blur-r-", 7) == 0 && cls[7] >= '0' && cls[7] <= '9') {
            char *end = NULL;
            errno = 0;
            long val = strtol(cls + 7, &end, 10);
            if (errno == 0 && end != cls + 7 && *end == '\0' && val >= 0 && val <= 4096) {
                cr->mode = 1;
                cr->value = (int)val;
                explicit_found = TRUE;
            }
        } else if (strcmp(cls, "defloated") == 0 || strcmp(cls, "docked") == 0) {
            cr->is_flush = TRUE;
            if (!explicit_found) {
                cr->mode = 1;
                cr->value = 0;
            }
        } else if (strcmp(cls, "radius-0") == 0) {
            if (!explicit_found) {
                cr->mode = 1;
                cr->value = 0;
            }
        }
    }

    g_strfreev(classes);
}

static int resolve_cached_radius(GtkWidget *w,
                                 CachedRadius *cr,
                                 int fallback,
                                 int rect_w,
                                 int rect_h,
                                 gboolean *out_flush,
                                 gboolean allow_probe) {
    if (!cr->valid) {
        update_cached_radius(w, cr);
    }
    if (out_flush) {
        *out_flush = cr->is_flush;
    }
    if (cr->mode == 2) {
        int px = resolve_radius_token(cr->token, allow_probe);
        if (px >= 0) return px; /* add_rounded_rect_to_region clamps to a capsule */
        if (strcmp(cr->token, "blur-r-pill") == 0) {
            return (rect_w < rect_h ? rect_w : rect_h) / 2;
        }
        return fallback;
    }
    if (cr->mode == 1) {
        return cr->value;
    }
    return fallback;
}

static double get_surface_scale(GdkSurface *surface) {
    if (!surface) return 1.0;
#if GTK_CHECK_VERSION(4, 12, 0)
    return gdk_surface_get_scale(surface);
#else
    return (double)gdk_surface_get_scale_factor(surface);
#endif
}

static void disconnect_widget_signal(GtkWidget *w, gulong *handler_id) {
    if (!handler_id || *handler_id == 0) return;
    if (w && G_IS_OBJECT(w) && g_signal_handler_is_connected(w, *handler_id)) {
        g_signal_handler_disconnect(w, *handler_id);
    }
    *handler_id = 0;
}

static void reset_surface_effect(BlurSurfaceState *bs) {
    if (!bs) return;
    if (bs->effect) {
        ext_background_effect_surface_v1_destroy(bs->effect);
        bs->effect = NULL;
    }
    bs->effect_wl_surface = NULL;
    bs->has_synced = FALSE;
}

static void reset_surface_alpha(BlurSurfaceState *bs) {
    if (!bs) return;
    if (bs->alpha_surface) {
        wp_alpha_modifier_surface_v1_destroy(bs->alpha_surface);
        bs->alpha_surface = NULL;
    }
    bs->alpha_wl_surface = NULL;
    bs->has_alpha_synced = FALSE;
    bs->last_alpha_u32 = UINT32_MAX;
    bs->alpha_driver_searched = FALSE;
}

static void destroy_all_display_effects(BlurDisplayState *st) {
    if (!st || !st->surfaces) return;
    for (guint i = 0; i < st->surfaces->len; i++) {
        BlurSurfaceState *bs = (BlurSurfaceState *)g_ptr_array_index(st->surfaces, i);
        reset_surface_effect(bs);
    }
}

static void destroy_all_display_alpha(BlurDisplayState *st) {
    if (!st || !st->surfaces) return;
    for (guint i = 0; i < st->surfaces->len; i++) {
        BlurSurfaceState *bs = (BlurSurfaceState *)g_ptr_array_index(st->surfaces, i);
        reset_surface_alpha(bs);
    }
}

static gboolean compositor_blur_missing(const BlurDisplayState *st) {
    return st && st->caps_known && !st->supports_blur;
}

static void sync_window_fallback_class(GtkWidget *win, gboolean missing) {
    if (missing == gtk_widget_has_css_class(win, NO_BLUR_CLASS)) return;
    if (missing) {
        gtk_widget_add_css_class(win, NO_BLUR_CLASS);
    } else {
        gtk_widget_remove_css_class(win, NO_BLUR_CLASS);
    }
}

static void sync_window_alpha_class(GtkWidget *win, gboolean supported) {
    if (supported == gtk_widget_has_css_class(win, COMPOSITOR_ALPHA_CLASS)) return;
    if (supported) {
        gtk_widget_add_css_class(win, COMPOSITOR_ALPHA_CLASS);
    } else {
        gtk_widget_remove_css_class(win, COMPOSITOR_ALPHA_CLASS);
    }
}

static gboolean on_display_rebind_idle(gpointer user_data) {
    BlurDisplayState *st = (BlurDisplayState *)user_data;
    st->rebind_idle_id = 0;

    if (!st->blur_manager || !st->compositor || !st->supports_blur) {
        return G_SOURCE_REMOVE;
    }

    if (blur_debug) {
        g_printerr("[wayland_blur] async globals ready: manager=%p compositor=%p supports_blur=%d surfaces=%u\n",
                   (void *)st->blur_manager, (void *)st->compositor, st->supports_blur,
                   st->surfaces ? st->surfaces->len : 0u);
    }

    /* Re-apply blur to every tracked surface that mapped before the compositor advertised capabilities */
    if (st->surfaces) {
        for (guint i = 0; i < st->surfaces->len; i++) {
            BlurSurfaceState *bs = (BlurSurfaceState *)g_ptr_array_index(st->surfaces, i);
            if (!bs || !bs->widget || !bs->gdk_surface) continue;
            bs->alpha_driver_searched = FALSE;
            if (ensure_surface_effect(bs)) {
                bs->dirty = TRUE;
                bs->has_synced = FALSE;
                sync_blur_region(bs, FALSE, TRUE, !bs->widget_no_blur);
            }
        }
    }

    /* Also attach to any already-mapped toplevel windows not yet tracked */
    GListModel *toplevels = gtk_window_get_toplevels();
    if (toplevels) {
        guint n = g_list_model_get_n_items(toplevels);
        for (guint i = 0; i < n; i++) {
            gpointer item = g_list_model_get_item(toplevels, i);
            if (GTK_IS_WINDOW(item)) {
                if (gtk_widget_get_display(GTK_WIDGET(item)) == st->gdk_display) {
                    sync_window_fallback_class(GTK_WIDGET(item), FALSE);
                }
                if (gtk_widget_get_mapped(GTK_WIDGET(item))) {
                    attach_blur_to_widget(GTK_WIDGET(item));
                }
            }
            if (item) g_object_unref(item);
        }
    }

    return G_SOURCE_REMOVE;
}

static void schedule_display_rebind(BlurDisplayState *st) {
    if (!st || st->rebind_idle_id != 0) return;
    st->rebind_idle_id = g_idle_add_full(G_PRIORITY_DEFAULT_IDLE, on_display_rebind_idle, st, NULL);
}

static gboolean on_display_class_idle(gpointer user_data) {
    BlurDisplayState *st = (BlurDisplayState *)user_data;
    st->class_idle_id = 0;
    gboolean missing = compositor_blur_missing(st);
    gboolean has_alpha = st->alpha_manager != NULL;
    GListModel *toplevels = gtk_window_get_toplevels();
    if (toplevels) {
        guint n = g_list_model_get_n_items(toplevels);
        for (guint i = 0; i < n; i++) {
            gpointer item = g_list_model_get_item(toplevels, i);
            if (GTK_IS_WINDOW(item) && gtk_widget_get_display(GTK_WIDGET(item)) == st->gdk_display) {
                sync_window_fallback_class(GTK_WIDGET(item), missing);
                sync_window_alpha_class(GTK_WIDGET(item), has_alpha);
            }
            if (item) g_object_unref(item);
        }
    }
    if (st->surfaces) {
        for (guint i = 0; i < st->surfaces->len; i++) {
            BlurSurfaceState *bs = (BlurSurfaceState *)g_ptr_array_index(st->surfaces, i);
            if (bs && bs->widget && GTK_IS_POPOVER(bs->widget)) {
                sync_window_alpha_class(bs->widget, has_alpha);
            }
        }
    }
    return G_SOURCE_REMOVE;
}

/* Deferred to idle: never mutate widget CSS from inside Wayland event dispatch */
static void schedule_display_class_update(BlurDisplayState *st) {
    if (!st || !st->caps_known || st->class_idle_id != 0) return;
    st->class_idle_id = g_idle_add_full(G_PRIORITY_DEFAULT_IDLE, on_display_class_idle, st, NULL);
}

static void request_registry_sync(BlurDisplayState *st);

static void on_registry_synced(void *data, struct wl_callback *cb, uint32_t serial) {
    (void)serial;
    BlurDisplayState *st = (BlurDisplayState *)data;
    wl_callback_destroy(cb);
    st->sync_cb = NULL;
    /* The manager's capabilities event follows its bind; one more sync guarantees it arrived */
    if (st->blur_manager && !st->sync_after_bind) {
        st->sync_after_bind = TRUE;
        request_registry_sync(st);
        return;
    }
    st->caps_known = TRUE;
    schedule_display_class_update(st);
}

static const struct wl_callback_listener registry_sync_listener = {
    .done = on_registry_synced,
};

static void request_registry_sync(BlurDisplayState *st) {
    st->sync_cb = wl_display_sync(st->wl_display);
    if (!st->sync_cb) return;
    wl_callback_add_listener(st->sync_cb, &registry_sync_listener, st);
    (void)wl_display_flush(st->wl_display);
}

static ChromeManagerEntry *chrome_entry_for_display(BlurDisplayState *dst, gboolean create) {
    if (!dst) return NULL;
    if (!chrome_managers) {
        if (!create) return NULL;
        chrome_managers = g_hash_table_new(g_direct_hash, g_direct_equal);
    }
    ChromeManagerEntry *cm = (ChromeManagerEntry *)g_hash_table_lookup(chrome_managers, dst);
    if (!cm && create) {
        cm = g_new0(ChromeManagerEntry, 1);
        cm->windows = g_ptr_array_new();
        g_hash_table_insert(chrome_managers, dst, cm);
    }
    return cm;
}

static void destroy_chrome_proxy(ContainerChromeState *cs) {
    if (!cs) return;
    if (cs->proxy) {
        ext_container_chrome_v1_destroy(cs->proxy);
        cs->proxy = NULL;
    }
    cs->attached_wl_surface = NULL;
}

static void on_chrome_state(void *data, struct ext_container_chrome_v1 *proxy, uint32_t flags) {
    (void)proxy;
    ContainerChromeState *cs = (ContainerChromeState *)data;
    if (!cs || !cs->widget || gtk_widget_in_destruction(cs->widget)) return;
    gboolean focused = (flags & EXT_CONTAINER_CHROME_V1_STATE_FLAG_FOCUSED) != 0;
    gboolean in_overview = (flags & EXT_CONTAINER_CHROME_V1_STATE_FLAG_IN_OVERVIEW) != 0;
    if (focused) {
        gtk_widget_add_css_class(cs->widget, "chrome-focused");
    } else {
        gtk_widget_remove_css_class(cs->widget, "chrome-focused");
    }
    if (in_overview) {
        gtk_widget_add_css_class(cs->widget, "chrome-in-overview");
    } else {
        gtk_widget_remove_css_class(cs->widget, "chrome-in-overview");
    }
}

static void on_chrome_closed(void *data, struct ext_container_chrome_v1 *proxy) {
    ContainerChromeState *cs = (ContainerChromeState *)data;
    if (!cs) return;
    if (cs->proxy == proxy) {
        ext_container_chrome_v1_destroy(proxy);
        cs->proxy = NULL;
        cs->attached_wl_surface = NULL;
    }
}

static const struct ext_container_chrome_v1_listener chrome_listener = {
    .state = on_chrome_state,
    .closed = on_chrome_closed,
};

static struct wl_seat *chrome_wl_seat_for_widget(GtkWidget *w) {
    if (!w) return NULL;
    GdkDisplay *display = gtk_widget_get_display(w);
    if (!display) return NULL;
    GdkSeat *seat = gdk_display_get_default_seat(display);
    if (!seat || !GDK_IS_WAYLAND_SEAT(seat)) return NULL;
    return gdk_wayland_seat_get_wl_seat(seat);
}

static void on_chrome_action_start_move(GSimpleAction *action,
                                        GVariant *parameter,
                                        gpointer user_data) {
    (void)action;
    ContainerChromeState *cs = (ContainerChromeState *)user_data;
    if (!cs || !cs->proxy || !cs->widget) return;
    struct wl_seat *wl_seat = chrome_wl_seat_for_widget(cs->widget);
    if (!wl_seat) return;
    uint64_t target_win_id = parameter ? g_variant_get_uint64(parameter) : 0;
    ext_container_chrome_v1_start_move(
        cs->proxy,
        wl_seat,
        0,
        (uint32_t)(target_win_id >> 32),
        (uint32_t)(target_win_id & 0xffffffffu));
    if (cs->display_state && cs->display_state->wl_display) {
        (void)wl_display_flush(cs->display_state->wl_display);
    }
}

static void on_chrome_action_start_resize(GSimpleAction *action,
                                          GVariant *parameter,
                                          gpointer user_data) {
    (void)action;
    ContainerChromeState *cs = (ContainerChromeState *)user_data;
    if (!cs || !cs->proxy || !cs->widget) return;
    struct wl_seat *wl_seat = chrome_wl_seat_for_widget(cs->widget);
    if (!wl_seat) return;
    uint32_t edges = parameter ? g_variant_get_uint32(parameter) : 0;
    if (edges == 0) return;
    ext_container_chrome_v1_start_resize(cs->proxy, wl_seat, 0, edges);
    if (cs->display_state && cs->display_state->wl_display) {
        (void)wl_display_flush(cs->display_state->wl_display);
    }
}

static gboolean parse_i32_field(const char **cursor, char expected_delim, int32_t *out) {
    const char *p = *cursor;
    char *end = NULL;
    errno = 0;
    long v = strtol(p, &end, 10);
    if (errno != 0 || end == p || *end != expected_delim) {
        return FALSE;
    }
    *out = (int32_t)v;
    *cursor = (expected_delim == '\0') ? end : (end + 1);
    return TRUE;
}

/* Format: container-chrome:<col|win>:<id>:<anchor>:<mt>:<mr>:<mb>:<ml>:<excl>:<merge>:<z> */
static gboolean parse_container_chrome_name(const char *name, ContainerChromeSpec *out) {
    static const char prefix[] = "container-chrome:";
    if (!name || strncmp(name, prefix, sizeof(prefix) - 1) != 0) {
        return FALSE;
    }
    const char *p = name + sizeof(prefix) - 1;
    ChromeTargetKind kind;
    if (strncmp(p, "col:", 4) == 0) {
        kind = CHROME_TARGET_COLUMN;
        p += 4;
    } else if (strncmp(p, "win:", 4) == 0) {
        kind = CHROME_TARGET_WINDOW;
        p += 4;
    } else {
        return FALSE;
    }

    char *end = NULL;
    errno = 0;
    unsigned long long target_id = strtoull(p, &end, 10);
    if (errno != 0 || end == p || target_id == 0 || *end != ':') {
        return FALSE;
    }
    p = end + 1;

    int32_t anchor = 0, mt = 0, mr = 0, mb = 0, ml = 0, excl = 0, merge = 0, z = 0;
    if (!parse_i32_field(&p, ':', &anchor)) return FALSE;
    if (!parse_i32_field(&p, ':', &mt)) return FALSE;
    if (!parse_i32_field(&p, ':', &mr)) return FALSE;
    if (!parse_i32_field(&p, ':', &mb)) return FALSE;
    if (!parse_i32_field(&p, ':', &ml)) return FALSE;
    if (!parse_i32_field(&p, ':', &excl)) return FALSE;
    if (!parse_i32_field(&p, ':', &merge)) return FALSE;
    if (!parse_i32_field(&p, '\0', &z)) return FALSE;

    out->target_kind = kind;
    out->target_id = (uint64_t)target_id;
    out->anchor = (uint32_t)(anchor & 0x0f);
    out->margin_top = mt < -512 ? -512 : (mt > 512 ? 512 : mt);
    out->margin_right = mr < -512 ? -512 : (mr > 512 ? 512 : mr);
    out->margin_bottom = mb < -512 ? -512 : (mb > 512 ? 512 : mb);
    out->margin_left = ml < -512 ? -512 : (ml > 512 ? 512 : ml);
    out->exclusive_zone = excl < -1 ? -1 : (excl > 512 ? 512 : excl);
    out->merge_frame = merge != 0 ? 1u : 0u;
    out->z_order = z < -1000 ? -1000 : (z > 1000 ? 1000 : z);
    return TRUE;
}

static gboolean chrome_layout_equal(const ContainerChromeSpec *a, const ContainerChromeSpec *b) {
    return a->anchor == b->anchor &&
           a->margin_top == b->margin_top &&
           a->margin_right == b->margin_right &&
           a->margin_bottom == b->margin_bottom &&
           a->margin_left == b->margin_left &&
           a->exclusive_zone == b->exclusive_zone &&
           a->merge_frame == b->merge_frame &&
           a->z_order == b->z_order;
}

static void sync_container_chrome_widget(GtkWidget *w);

static void free_container_chrome_state(gpointer p) {
    ContainerChromeState *cs = (ContainerChromeState *)p;
    if (!cs) return;
    if (cs->widget) {
        if (cs->realize_id != 0 && g_signal_handler_is_connected(cs->widget, cs->realize_id)) {
            g_signal_handler_disconnect(cs->widget, cs->realize_id);
        }
        if (cs->unrealize_id != 0 && g_signal_handler_is_connected(cs->widget, cs->unrealize_id)) {
            g_signal_handler_disconnect(cs->widget, cs->unrealize_id);
        }
        if (cs->name_notify_id != 0 &&
            g_signal_handler_is_connected(cs->widget, cs->name_notify_id)) {
            g_signal_handler_disconnect(cs->widget, cs->name_notify_id);
        }
        gtk_widget_insert_action_group(cs->widget, "chrome", NULL);
        g_object_remove_weak_pointer(G_OBJECT(cs->widget), (gpointer *)&cs->widget);
        cs->widget = NULL;
    }
    if (cs->actions) {
        g_object_unref(cs->actions);
        cs->actions = NULL;
    }
    if (cs->display_state) {
        ChromeManagerEntry *cm = chrome_entry_for_display(cs->display_state, FALSE);
        if (cm && cm->windows) {
            g_ptr_array_remove_fast(cm->windows, cs);
        }
        cs->display_state = NULL;
    }
    destroy_chrome_proxy(cs);
    g_free(cs);
}

static void on_chrome_window_realize(GtkWidget *w, gpointer data) {
    (void)data;
    sync_container_chrome_widget(w);
}

static void on_chrome_window_unrealize(GtkWidget *w, gpointer data) {
    (void)data;
    ContainerChromeState *cs =
        (ContainerChromeState *)g_object_get_data(G_OBJECT(w), "svelte-gjs-container-chrome");
    destroy_chrome_proxy(cs);
}

static void on_chrome_window_name_changed(GObject *obj, GParamSpec *pspec, gpointer data) {
    (void)pspec;
    (void)data;
    sync_container_chrome_widget(GTK_WIDGET(obj));
}

static void sync_container_chrome_widget(GtkWidget *w) {
    if (!w || !GTK_IS_WINDOW(w)) return;
    if (gtk_widget_in_destruction(w)) return;

    const char *name = gtk_widget_get_name(w);
    ContainerChromeSpec spec;
    if (!parse_container_chrome_name(name, &spec)) {
        if (g_object_get_data(G_OBJECT(w), "svelte-gjs-container-chrome")) {
            g_object_set_data(G_OBJECT(w), "svelte-gjs-container-chrome", NULL);
        }
        return;
    }

    GdkDisplay *gdk_display = gtk_widget_get_display(w);
    BlurDisplayState *dst = get_blur_display_state(gdk_display);
    if (!dst) return;

    ContainerChromeState *cs =
        (ContainerChromeState *)g_object_get_data(G_OBJECT(w), "svelte-gjs-container-chrome");
    if (!cs) {
        cs = g_new0(ContainerChromeState, 1);
        cs->widget = w;
        g_object_add_weak_pointer(G_OBJECT(w), (gpointer *)&cs->widget);
        cs->display_state = dst;
        cs->spec = spec;
        cs->realize_id = g_signal_connect_after(
            w, "realize", G_CALLBACK(on_chrome_window_realize), NULL);
        cs->unrealize_id = g_signal_connect(
            w, "unrealize", G_CALLBACK(on_chrome_window_unrealize), NULL);
        cs->name_notify_id = g_signal_connect(
            w, "notify::name", G_CALLBACK(on_chrome_window_name_changed), NULL);

        cs->actions = g_simple_action_group_new();
        GSimpleAction *move_act = g_simple_action_new("start-move", G_VARIANT_TYPE_UINT64);
        g_signal_connect(move_act, "activate", G_CALLBACK(on_chrome_action_start_move), cs);
        g_action_map_add_action(G_ACTION_MAP(cs->actions), G_ACTION(move_act));
        g_object_unref(move_act);

        GSimpleAction *resize_act = g_simple_action_new("start-resize", G_VARIANT_TYPE_UINT32);
        g_signal_connect(resize_act, "activate", G_CALLBACK(on_chrome_action_start_resize), cs);
        g_action_map_add_action(G_ACTION_MAP(cs->actions), G_ACTION(resize_act));
        g_object_unref(resize_act);

        gtk_widget_insert_action_group(w, "chrome", G_ACTION_GROUP(cs->actions));

        ChromeManagerEntry *cm = chrome_entry_for_display(dst, TRUE);
        if (cm && cm->windows && !g_ptr_array_find(cm->windows, cs, NULL)) {
            g_ptr_array_add(cm->windows, cs);
        }
        g_object_set_data_full(
            G_OBJECT(w), "svelte-gjs-container-chrome", cs, free_container_chrome_state);
    }

    if (!gtk_widget_get_realized(w)) {
        cs->spec = spec;
        return;
    }

    GdkSurface *gs = gtk_native_get_surface(GTK_NATIVE(w));
    struct wl_surface *wl_surf =
        (gs && GDK_IS_WAYLAND_SURFACE(gs)) ? gdk_wayland_surface_get_wl_surface(gs) : NULL;
    if (!wl_surf) {
        return;
    }

    if (cs->proxy && cs->attached_wl_surface == wl_surf &&
        cs->spec.target_kind == spec.target_kind && cs->spec.target_id == spec.target_id) {
        if (!chrome_layout_equal(&cs->spec, &spec)) {
            cs->spec = spec;
            ext_container_chrome_v1_set_layout(
                cs->proxy,
                spec.anchor,
                spec.margin_top,
                spec.margin_right,
                spec.margin_bottom,
                spec.margin_left,
                spec.exclusive_zone,
                spec.merge_frame,
                spec.z_order);
            if (dst->wl_display) {
                (void)wl_display_flush(dst->wl_display);
            }
        }
        return;
    }

    destroy_chrome_proxy(cs);
    cs->spec = spec;

    ChromeManagerEntry *cm = chrome_entry_for_display(dst, FALSE);
    if (!cm || !cm->mgr) {
        return;
    }

    uint32_t id_hi = (uint32_t)(spec.target_id >> 32);
    uint32_t id_lo = (uint32_t)(spec.target_id & 0xffffffffu);
    if (spec.target_kind == CHROME_TARGET_COLUMN) {
        cs->proxy = ext_container_chrome_manager_v1_attach_column(cm->mgr, wl_surf, id_hi, id_lo);
    } else {
        cs->proxy = ext_container_chrome_manager_v1_attach_window(cm->mgr, wl_surf, id_hi, id_lo);
    }
    if (cs->proxy) {
        ext_container_chrome_v1_add_listener(cs->proxy, &chrome_listener, cs);
        ext_container_chrome_v1_set_layout(
            cs->proxy,
            spec.anchor,
            spec.margin_top,
            spec.margin_right,
            spec.margin_bottom,
            spec.margin_left,
            spec.exclusive_zone,
            spec.merge_frame,
            spec.z_order);
        cs->attached_wl_surface = wl_surf;
        if (dst->wl_display) {
            (void)wl_display_flush(dst->wl_display);
        }
    }
}

static void blur_mgr_capabilities(void *data,
                                  struct ext_background_effect_manager_v1 *mgr,
                                  uint32_t capabilities) {
    (void)mgr;
    BlurDisplayState *st = (BlurDisplayState *)data;
    if (!st) return;
    gboolean supported = (capabilities & EXT_BACKGROUND_EFFECT_MANAGER_V1_CAPABILITY_BLUR) != 0;
    st->supports_blur = supported;
    if (supported) {
        schedule_display_rebind(st);
    } else {
        destroy_all_display_effects(st);
    }
    schedule_display_class_update(st);
}

static const struct ext_background_effect_manager_v1_listener blur_mgr_listener = {
    .capabilities = blur_mgr_capabilities,
};

static void registry_global(void *data,
                            struct wl_registry *registry,
                            uint32_t name,
                            const char *interface,
                            uint32_t version) {
    BlurDisplayState *st = (BlurDisplayState *)data;
    if (!st) return;
    if (strcmp(interface, wl_compositor_interface.name) == 0 && !st->compositor) {
        uint32_t bind_ver = version < 4 ? version : 4;
        st->compositor = (struct wl_compositor *)wl_registry_bind(
            registry, name, &wl_compositor_interface, bind_ver);
        st->compositor_id = name;
        if (st->blur_manager && st->supports_blur) {
            schedule_display_rebind(st);
        }
    } else if (strcmp(interface, ext_background_effect_manager_v1_interface.name) == 0 && !st->blur_manager) {
        st->blur_manager = (struct ext_background_effect_manager_v1 *)wl_registry_bind(
            registry, name, &ext_background_effect_manager_v1_interface, 1);
        st->blur_manager_id = name;
        ext_background_effect_manager_v1_add_listener(st->blur_manager, &blur_mgr_listener, st);
        /* Non-blocking flush so the compositor dispatches manager capabilities asynchronously */
        if (st->wl_display) {
            (void)wl_display_flush(st->wl_display);
        }
    } else if (strcmp(interface, wp_alpha_modifier_v1_interface.name) == 0 && !st->alpha_manager) {
        st->alpha_manager = (struct wp_alpha_modifier_v1 *)wl_registry_bind(
            registry, name, &wp_alpha_modifier_v1_interface, 1);
        st->alpha_manager_id = name;
        schedule_display_class_update(st);
    } else if (strcmp(interface, ext_container_chrome_manager_v1_interface.name) == 0) {
        ChromeManagerEntry *cm = chrome_entry_for_display(st, TRUE);
        if (cm && !cm->mgr) {
            cm->mgr = (struct ext_container_chrome_manager_v1 *)wl_registry_bind(
                registry, name, &ext_container_chrome_manager_v1_interface, 1);
            cm->id = name;
            for (guint i = 0; cm->windows && i < cm->windows->len; i++) {
                ContainerChromeState *cs =
                    (ContainerChromeState *)g_ptr_array_index(cm->windows, i);
                if (cs && cs->widget) {
                    sync_container_chrome_widget(cs->widget);
                }
            }
            if (st->wl_display) {
                (void)wl_display_flush(st->wl_display);
            }
        }
    }
}

static void registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)registry;
    BlurDisplayState *st = (BlurDisplayState *)data;
    if (!st) return;
    ChromeManagerEntry *cm = chrome_entry_for_display(st, FALSE);
    if (cm && cm->id != 0 && name == cm->id) {
        for (guint i = 0; cm->windows && i < cm->windows->len; i++) {
            ContainerChromeState *cs =
                (ContainerChromeState *)g_ptr_array_index(cm->windows, i);
            destroy_chrome_proxy(cs);
        }
        if (cm->mgr) {
            ext_container_chrome_manager_v1_destroy(cm->mgr);
            cm->mgr = NULL;
        }
        cm->id = 0;
        return;
    }
    if (name == st->blur_manager_id) {
        st->supports_blur = FALSE;
        /* Destroy all child effect surfaces BEFORE destroying their parent manager */
        destroy_all_display_effects(st);
        if (st->blur_manager) {
            ext_background_effect_manager_v1_destroy(st->blur_manager);
            st->blur_manager = NULL;
        }
        st->blur_manager_id = 0;
        schedule_display_class_update(st);
    } else if (name == st->alpha_manager_id) {
        destroy_all_display_alpha(st);
        if (st->alpha_manager) {
            wp_alpha_modifier_v1_destroy(st->alpha_manager);
            st->alpha_manager = NULL;
        }
        st->alpha_manager_id = 0;
        schedule_display_class_update(st);
    } else if (name == st->compositor_id) {
        if (st->compositor) {
            wl_compositor_destroy(st->compositor);
            st->compositor = NULL;
        }
        st->compositor_id = 0;
    }
}

static const struct wl_registry_listener registry_listener = {
    .global = registry_global,
    .global_remove = registry_global_remove,
};

static void on_gdk_display_closed(GdkDisplay *display, gboolean is_error, gpointer user_data) {
    (void)display;
    (void)is_error;
    BlurDisplayState *st = (BlurDisplayState *)user_data;
    if (!st) return;

    if (st->rebind_idle_id != 0) {
        g_source_remove(st->rebind_idle_id);
        st->rebind_idle_id = 0;
    }
    if (st->class_idle_id != 0) {
        g_source_remove(st->class_idle_id);
        st->class_idle_id = 0;
    }

    if (st->gdk_display) {
        if (st->display_closed_id != 0 &&
            g_signal_handler_is_connected(st->gdk_display, st->display_closed_id)) {
            g_signal_handler_disconnect(st->gdk_display, st->display_closed_id);
        }
        g_object_remove_weak_pointer(G_OBJECT(st->gdk_display), (gpointer *)&st->gdk_display);
        st->gdk_display = NULL;
        st->display_closed_id = 0;
    }

    if (display_states && st->wl_display) {
        g_hash_table_remove(display_states, st->wl_display);
    }

    if (st->surfaces) {
        for (guint i = 0; i < st->surfaces->len; i++) {
            BlurSurfaceState *bs = (BlurSurfaceState *)g_ptr_array_index(st->surfaces, i);
            if (!bs) continue;
            reset_surface_effect(bs);
            reset_surface_alpha(bs);
            bs->display_state = NULL;
        }
        g_ptr_array_free(st->surfaces, TRUE);
        st->surfaces = NULL;
    }

    if (chrome_managers) {
        ChromeManagerEntry *cm = (ChromeManagerEntry *)g_hash_table_lookup(chrome_managers, st);
        if (cm) {
            g_hash_table_remove(chrome_managers, st);
            if (cm->windows) {
                for (guint i = 0; i < cm->windows->len; i++) {
                    ContainerChromeState *cs =
                        (ContainerChromeState *)g_ptr_array_index(cm->windows, i);
                    if (!cs) continue;
                    destroy_chrome_proxy(cs);
                    cs->display_state = NULL;
                }
                g_ptr_array_free(cm->windows, TRUE);
                cm->windows = NULL;
            }
            if (cm->mgr) {
                ext_container_chrome_manager_v1_destroy(cm->mgr);
                cm->mgr = NULL;
            }
            g_free(cm);
        }
    }

    if (st->alpha_manager) {
        wp_alpha_modifier_v1_destroy(st->alpha_manager);
        st->alpha_manager = NULL;
    }
    if (st->blur_manager) {
        ext_background_effect_manager_v1_destroy(st->blur_manager);
        st->blur_manager = NULL;
    }
    if (st->compositor) {
        wl_compositor_destroy(st->compositor);
        st->compositor = NULL;
    }
    if (st->sync_cb) {
        wl_callback_destroy(st->sync_cb);
        st->sync_cb = NULL;
    }
    if (st->registry) {
        wl_registry_destroy(st->registry);
        st->registry = NULL;
    }
    g_free(st);
}

static BlurDisplayState *get_blur_display_state(GdkDisplay *gdk_display) {
    if (!gdk_display || !GDK_IS_WAYLAND_DISPLAY(gdk_display)) {
        return NULL;
    }

    struct wl_display *wl_dpy = gdk_wayland_display_get_wl_display(gdk_display);
    if (!wl_dpy) return NULL;

    if (!display_states) {
        display_states = g_hash_table_new(g_direct_hash, g_direct_equal);
    }

    BlurDisplayState *st = (BlurDisplayState *)g_hash_table_lookup(display_states, wl_dpy);
    if (st) return st;

    st = g_new0(BlurDisplayState, 1);
    st->wl_display = wl_dpy;
    st->gdk_display = gdk_display;
    g_object_add_weak_pointer(G_OBJECT(gdk_display), (gpointer *)&st->gdk_display);
    st->display_closed_id = g_signal_connect(
        gdk_display, "closed", G_CALLBACK(on_gdk_display_closed), st);
    st->surfaces = g_ptr_array_new();
    /* Pessimistic default: only enable once compositor advertises BLUR capability */
    st->supports_blur = FALSE;

    /* Bind registry asynchronously — NEVER call wl_display_roundtrip() inside GTK hooks!
     * Keep st->registry alive so registry_global_remove works cleanly. */
    st->registry = wl_display_get_registry(wl_dpy);
    if (st->registry) {
        wl_registry_add_listener(st->registry, &registry_listener, st);
        request_registry_sync(st);
    }

    g_hash_table_insert(display_states, wl_dpy, st);
    return st;
}

static void rect_list_init(BlurRectList *list) {
    list->items = list->stack_items;
    list->count = 0;
    list->cap = BLUR_RECT_STACK_CAP;
}

static void rect_list_free(BlurRectList *list) {
    if (list->items && list->items != list->stack_items) {
        g_free(list->items);
    }
    list->items = list->stack_items;
    list->count = 0;
    list->cap = BLUR_RECT_STACK_CAP;
}

static void rect_list_push(BlurRectList *list,
                           int bx, int by, int bw, int bh, int r,
                           gboolean is_flush) {
    if (bw <= 0 || bh <= 0 || list->count >= MAX_BLUR_RECTS_HARD_CAP) return;

    if (list->count == list->cap) {
        size_t new_cap = list->cap == 0 ? BLUR_RECT_STACK_CAP : list->cap * 2;
        if (new_cap > MAX_BLUR_RECTS_HARD_CAP) new_cap = MAX_BLUR_RECTS_HARD_CAP;
        if (list->items == list->stack_items) {
            BlurRect *heap = (BlurRect *)g_malloc_n(new_cap, sizeof(BlurRect));
            memcpy(heap, list->stack_items, list->count * sizeof(BlurRect));
            list->items = heap;
        } else {
            list->items = (BlurRect *)g_realloc_n(list->items, new_cap, sizeof(BlurRect));
        }
        list->cap = new_cap;
    }

    /* Keep exact widget geometry so Niri's subpixel-AA GPU Liquid Glass SDF aligns
     * 1:1 with GTK's surface box and drop shadow with zero double-rim inset gap. */
    (void)is_flush;

    BlurRect *dst = &list->items[list->count++];
    dst->x = bx;
    dst->y = by;
    dst->w = bw;
    dst->h = bh;
    dst->r = r;
}

static void on_target_css_classes_changed(GObject *obj, GParamSpec *pspec, gpointer user_data) {
    (void)obj;
    (void)pspec;
    WeakWidgetSlot *slot = (WeakWidgetSlot *)user_data;
    if (!slot || !slot->owner) return;
    slot->radius.valid = FALSE;
    slot->owner->alpha_driver_searched = FALSE;
    slot->owner->dirty = TRUE;
    schedule_sync(slot->owner);
}

static void free_weak_slot(WeakWidgetSlot *slot) {
    if (!slot) return;
    if (slot->widget) {
        if (slot->css_handler_id != 0 &&
            G_IS_OBJECT(slot->widget) &&
            g_signal_handler_is_connected(slot->widget, slot->css_handler_id)) {
            g_signal_handler_disconnect(slot->widget, slot->css_handler_id);
        }
        g_object_remove_weak_pointer(G_OBJECT(slot->widget), (gpointer *)&slot->widget);
        slot->widget = NULL;
    }
    slot->css_handler_id = 0;
    slot->owner = NULL;
    g_free(slot);
}

static void clear_cached_targets(BlurSurfaceState *bs) {
    if (!bs) return;
    if (bs->cached_target_count > 0) {
        bs->alpha_driver_searched = FALSE;
    }
    for (size_t i = 0; i < bs->cached_target_count; i++) {
        free_weak_slot(bs->cached_targets[i]);
        bs->cached_targets[i] = NULL;
    }
    bs->cached_target_count = 0;
}

static WeakWidgetSlot *find_or_add_cached_target(BlurSurfaceState *bs, GtkWidget *node) {
    if (!bs || !node) return NULL;
    for (size_t i = 0; i < bs->cached_target_count; i++) {
        WeakWidgetSlot *slot = bs->cached_targets[i];
        if (slot && slot->widget == node) {
            slot->seen_in_scan = TRUE;
            return slot;
        }
    }
    if (bs->cached_target_count >= MAX_BLUR_RECTS_HARD_CAP) return NULL;
    if (bs->cached_target_count == bs->cached_target_cap) {
        size_t new_cap = bs->cached_target_cap == 0 ? 8 : bs->cached_target_cap * 2;
        if (new_cap > MAX_BLUR_RECTS_HARD_CAP) new_cap = MAX_BLUR_RECTS_HARD_CAP;
        bs->cached_targets = (WeakWidgetSlot **)g_realloc_n(
            bs->cached_targets, new_cap, sizeof(WeakWidgetSlot *));
        bs->cached_target_cap = new_cap;
    }
    WeakWidgetSlot *slot = g_new0(WeakWidgetSlot, 1);
    slot->owner = bs;
    slot->widget = node;
    slot->seen_in_scan = TRUE;
    g_object_add_weak_pointer(G_OBJECT(node), (gpointer *)&slot->widget);
    slot->css_handler_id = g_signal_connect(
        node, "notify::css-classes", G_CALLBACK(on_target_css_classes_changed), slot);
    bs->cached_targets[bs->cached_target_count++] = slot;
    bs->alpha_driver_searched = FALSE;
    return slot;
}

static void prune_unseen_cached_targets(BlurSurfaceState *bs) {
    if (!bs) return;
    size_t write_idx = 0;
    for (size_t i = 0; i < bs->cached_target_count; i++) {
        WeakWidgetSlot *slot = bs->cached_targets[i];
        if (slot && slot->widget && slot->seen_in_scan) {
            bs->cached_targets[write_idx++] = slot;
        } else {
            free_weak_slot(slot);
        }
    }
    if (write_idx != bs->cached_target_count) {
        bs->alpha_driver_searched = FALSE;
    }
    bs->cached_target_count = write_idx;
}

static void on_painted_css_classes_changed(GObject *obj, GParamSpec *pspec, gpointer user_data) {
    (void)obj;
    (void)pspec;
    BlurSurfaceState *bs = (BlurSurfaceState *)user_data;
    if (!bs) return;
    bs->painted_radius.valid = FALSE;
    bs->alpha_driver_searched = FALSE;
    bs->dirty = TRUE;
    schedule_sync(bs);
}

static void detach_painted_widget(BlurSurfaceState *bs) {
    if (!bs) return;
    if (bs->painted_widget) {
        if (bs->painted_css_handler_id != 0 &&
            G_IS_OBJECT(bs->painted_widget) &&
            g_signal_handler_is_connected(bs->painted_widget, bs->painted_css_handler_id)) {
            g_signal_handler_disconnect(bs->painted_widget, bs->painted_css_handler_id);
        }
        g_object_remove_weak_pointer(G_OBJECT(bs->painted_widget), (gpointer *)&bs->painted_widget);
        bs->painted_widget = NULL;
    }
    bs->painted_css_handler_id = 0;
    bs->painted_radius.valid = FALSE;
}

static void track_painted_widget(BlurSurfaceState *bs, GtkWidget *painted) {
    if (!bs) return;
    if (bs->painted_widget == painted) return;
    detach_painted_widget(bs);
    bs->alpha_driver_searched = FALSE;
    if (!painted) return;
    bs->painted_widget = painted;
    g_object_add_weak_pointer(G_OBJECT(painted), (gpointer *)&bs->painted_widget);
    bs->painted_css_handler_id = g_signal_connect(
        painted, "notify::css-classes", G_CALLBACK(on_painted_css_classes_changed), bs);
    bs->painted_radius.valid = FALSE;
}

/**
 * Adds a rounded rectangle (x, y, w, h) with corner radius `r` to `region` using 1px scanlines
 * for the top/bottom circular arcs and a single rectangle for the middle band.
 */
static void add_rounded_rect_to_region(struct wl_region *region,
                                       int x, int y, int w, int h, int r) {
    if (w <= 0 || h <= 0) return;
    if (r <= 0) {
        wl_region_add(region, x, y, w, h);
        return;
    }

    int max_r = (w < h ? w : h) / 2;
    if (r > max_r) r = max_r;

    for (int dy = 0; dy < r; dy++) {
        double cy = (double)r - ((double)dy + 0.5);
        double inside = (double)r * (double)r - cy * cy;
        double chord = inside > 0.0 ? sqrt(inside) : 0.0;
        /* Slightly conservative inset (+0.25) avoids fractional-scale corner bleed (e.g. 1.5x) */
        int dx = (int)ceil((double)r - chord + 0.25);
        if (dx < 0) dx = 0;
        int row_w = w - 2 * dx;
        if (row_w > 0) {
            wl_region_add(region, x + dx, y + dy, row_w, 1);
            wl_region_add(region, x + dx, y + h - 1 - dy, row_w, 1);
        }
    }

    int mid_h = h - 2 * r;
    if (mid_h > 0) {
        wl_region_add(region, x, y + r, w, mid_h);
    }
}

static void append_target_slot_rect(BlurSurfaceState *bs,
                                    WeakWidgetSlot *slot,
                                    GtkWidget *native_widget,
                                    double tx, double ty,
                                    int sw, int sh,
                                    BlurRectList *rects,
                                    gboolean allow_probe) {
    if (!slot || !slot->widget) return;
    /* Clear blur cleanly once a closing/fading target drops below 8% opacity */
    gboolean above_thresh = (gtk_widget_get_opacity(slot->widget) >= 0.08);
    slot->last_above_opacity_thresh = above_thresh;
    if (!above_thresh) return;
    graphene_rect_t bounds;
    if (!gtk_widget_compute_bounds(slot->widget, native_widget, &bounds)) return;

    int bx = (int)round(tx + bounds.origin.x);
    int by = (int)round(ty + bounds.origin.y);
    int bw = (int)round(bounds.size.width);
    int bh = (int)round(bounds.size.height);

    if (bw > 1 && bh > 1 && bx < sw && by < sh && bx + bw > 0 && by + bh > 0) {
        int raw_bw = bw;
        if (bx < 0) { bw += bx; bx = 0; }
        if (by < 0) { bh += by; by = 0; }
        if (bx + bw > sw) bw = sw - bx;
        if (by + bh > sh) bh = sh - by;

        gboolean win_flush = FALSE;
        int fallback_r = resolve_cached_radius(
            native_widget, &bs->widget_radius, bs->default_radius, bw, bh, &win_flush, allow_probe);
        gboolean target_flush = FALSE;
        int r = resolve_cached_radius(
            slot->widget, &slot->radius, fallback_r, bw, bh, &target_flush, allow_probe);
        int unscaled_w = gtk_widget_get_width(slot->widget);
        if (unscaled_w > 0 && raw_bw > 0 && raw_bw < unscaled_w) {
            r = (int)round((double)r * ((double)raw_bw / (double)unscaled_w));
        }
        rect_list_push(rects, bx, by, bw, bh, r, win_flush || target_flush);
    }
}

/**
 * Recursively collects all visible descendants with the `blur-target` CSS class,
 * reusing existing cached slots to avoid heap allocation or repeated CSS class queries.
 */
static void collect_blur_targets(BlurSurfaceState *bs,
                                 GtkWidget *node,
                                 GtkWidget *native_widget,
                                 double tx, double ty,
                                 int sw, int sh,
                                 BlurRectList *rects,
                                 gboolean *found_any_target,
                                 gboolean allow_probe) {
    if (!node || !gtk_widget_get_visible(node)) return;

    if (gtk_widget_has_css_class(node, "blur-target")) {
        *found_any_target = TRUE;
        WeakWidgetSlot *slot = find_or_add_cached_target(bs, node);
        if (slot) {
            append_target_slot_rect(bs, slot, native_widget, tx, ty, sw, sh, rects, allow_probe);
        }
        /* Don't descend inside a blur-target */
        return;
    }

    GtkWidget *child = gtk_widget_get_first_child(node);
    while (child) {
        collect_blur_targets(bs, child, native_widget, tx, ty, sw, sh, rects, found_any_target, allow_probe);
        child = gtk_widget_get_next_sibling(child);
    }
}

/**
 * Fast path for frame-clock ticks: recomputes bounds only for cached `.blur-target` widgets
 * without traversing the entire widget tree or allocating CSS class arrays.
 */
static gboolean compute_cached_target_rects(BlurSurfaceState *bs,
                                            double tx, double ty,
                                            int sw, int sh,
                                            BlurRectList *rects,
                                            gboolean *out_ready,
                                            gboolean allow_probe) {
    if (!bs || !bs->widget || bs->cached_target_count == 0) {
        return FALSE;
    }

    for (size_t i = 0; i < bs->cached_target_count; i++) {
        WeakWidgetSlot *slot = bs->cached_targets[i];
        if (!slot || !slot->widget ||
            !gtk_widget_get_visible(slot->widget) ||
            !gtk_widget_has_css_class(slot->widget, "blur-target")) {
            return FALSE;
        }
        append_target_slot_rect(bs, slot, bs->widget, tx, ty, sw, sh, rects, allow_probe);
    }

    *out_ready = TRUE;
    return TRUE;
}

/**
 * Computes all surface-space rounded blur rectangles for a GtkWindow or GtkPopover.
 */
static gboolean widget_has_no_blur(GtkWidget *w) {
    if (!w) return FALSE;
    if (gtk_widget_has_css_class(w, "no-blur") || gtk_widget_has_css_class(w, "theme-opaque")) {
        return TRUE;
    }
    if (GTK_IS_POPOVER(w)) {
        GtkWidget *anc = gtk_widget_get_ancestor(w, GTK_TYPE_WINDOW);
        if (anc && (gtk_widget_has_css_class(anc, "no-blur") ||
                    gtk_widget_has_css_class(anc, "theme-opaque"))) {
            return TRUE;
        }
    }
    return FALSE;
}

static gboolean compute_blur_rects(BlurSurfaceState *bs,
                                   BlurRectList *rects,
                                   gboolean allow_fast_cache,
                                   gboolean allow_probe) {
    if (!bs || !bs->widget || !bs->gdk_surface) return FALSE;

    GtkWidget *native_widget = bs->widget;
    GdkSurface *surface = bs->gdk_surface;

    int sw = gdk_surface_get_width(surface);
    int sh = gdk_surface_get_height(surface);
    if (sw <= 1 || sh <= 1) {
        return FALSE;
    }

    double tx = 0.0, ty = 0.0;
    if (!native_widget || !GTK_IS_NATIVE(native_widget)) return FALSE;
    gtk_native_get_surface_transform(GTK_NATIVE(native_widget), &tx, &ty);

    /* Explicit `.blur-target` mode: ONLY blur marked descendants (works on both GtkWindow and GtkPopover) */
    if ((GTK_IS_WINDOW(native_widget) || GTK_IS_POPOVER(native_widget)) &&
        (!bs->scanned_once || bs->has_blur_targets || bs->dirty)) {
        if (allow_fast_cache && bs->scanned_once && bs->has_blur_targets && !bs->dirty &&
            bs->cached_target_count > 0) {
            gboolean ready = FALSE;
            if (compute_cached_target_rects(bs, tx, ty, sw, sh, rects, &ready, allow_probe)) {
                return ready;
            }
            /* Cache invalidated (target hidden/destroyed) — fall through to full rescan */
            rects->count = 0;
        }

        GtkWidget *root = GTK_IS_WINDOW(native_widget)
            ? gtk_window_get_child(GTK_WINDOW(native_widget))
            : gtk_popover_get_child(GTK_POPOVER(native_widget));
        for (size_t i = 0; i < bs->cached_target_count; i++) {
            if (bs->cached_targets[i]) bs->cached_targets[i]->seen_in_scan = FALSE;
        }
        bs->scanned_once = TRUE;

        if (root) {
            gboolean found_any_target = FALSE;
            collect_blur_targets(bs, root, native_widget, tx, ty, sw, sh, rects, &found_any_target, allow_probe);
            prune_unseen_cached_targets(bs);
            bs->has_blur_targets = found_any_target;
            if (found_any_target) {
                /* Always return TRUE (even when 0 rects while collapsed) so empty wl_region suppresses fallback box */
                return TRUE;
            }
        } else {
            clear_cached_targets(bs);
            bs->has_blur_targets = FALSE;
        }
    }

    /* Default mode: blur the window's primary child or the popover's internal `contents` node.
     * For GTK4 `GtkTooltipWindow` (CSS name "tooltip"), blur the full tooltip window bounds so
     * the Wayland glass bezel matches `tooltip.background` 1:1 with zero nested inner border. */
    const char *native_css_name = gtk_widget_get_css_name(native_widget);
    gboolean is_tooltip = (native_css_name && strcmp(native_css_name, "tooltip") == 0);

    GtkWidget *painted = NULL;
    if (is_tooltip) {
        painted = NULL;
    } else if (GTK_IS_WINDOW(native_widget)) {
        painted = gtk_window_get_child(GTK_WINDOW(native_widget));
    } else if (GTK_IS_POPOVER(native_widget)) {
        GtkWidget *child = gtk_widget_get_first_child(native_widget);
        while (child) {
            const char *css_name = gtk_widget_get_css_name(child);
            if (css_name && strcmp(css_name, "contents") == 0) {
                painted = child;
                break;
            }
            child = gtk_widget_get_next_sibling(child);
        }
        if (!painted) {
            painted = gtk_popover_get_child(GTK_POPOVER(native_widget));
        }
    }

    track_painted_widget(bs, painted);

    graphene_rect_t bounds;
    if (painted && gtk_widget_compute_bounds(painted, native_widget, &bounds)) {
        int bx = (int)round(tx + bounds.origin.x);
        int by = (int)round(ty + bounds.origin.y);
        int bw = (int)round(bounds.size.width);
        int bh = (int)round(bounds.size.height);
        if (bw > 1 && bh > 1 && bx < sw && by < sh && bx + bw > 0 && by + bh > 0) {
            /* Clamp transformed bounds cleanly inside the surface instead of falling back to full shadow area */
            if (bx < 0) { bw += bx; bx = 0; }
            if (by < 0) { bh += by; by = 0; }
            if (bx + bw > sw) bw = sw - bx;
            if (by + bh > sh) bh = sh - by;
            if (bw > 1 && bh > 1) {
                gboolean win_flush = FALSE;
                int fallback_r = resolve_cached_radius(
                    native_widget, &bs->widget_radius, bs->default_radius, bw, bh, &win_flush, allow_probe);
                gboolean painted_flush = FALSE;
                int r = resolve_cached_radius(
                    painted, &bs->painted_radius, fallback_r, bw, bh, &painted_flush, allow_probe);
                rect_list_push(rects, bx, by, bw, bh, r, win_flush || painted_flush);
                return TRUE;
            }
        }
    }

    gboolean win_flush = FALSE;
    int r = resolve_cached_radius(
        native_widget, &bs->widget_radius, bs->default_radius, sw, sh, &win_flush, allow_probe);
    rect_list_push(rects, 0, 0, sw, sh, r, win_flush);
    return TRUE;
}

static gboolean ensure_surface_effect(BlurSurfaceState *bs) {
    if (!bs || !bs->widget || !bs->gdk_surface) return FALSE;
    if (!gtk_widget_get_mapped(bs->widget)) {
        reset_surface_effect(bs);
        return FALSE;
    }

    struct wl_surface *wl_surf = gdk_wayland_surface_get_wl_surface(bs->gdk_surface);
    if (!wl_surf) {
        reset_surface_effect(bs);
        return FALSE;
    }

    if (bs->effect) {
        if (bs->effect_wl_surface == wl_surf) return TRUE;
        /* GTK4 recreated the underlying wl_surface across unmap/remap — drop the inert proxy! */
        reset_surface_effect(bs);
    }

    BlurDisplayState *dst = bs->display_state;
    if (!dst) {
        GdkDisplay *dpy = gdk_surface_get_display(bs->gdk_surface);
        dst = get_blur_display_state(dpy);
        if (dst) {
            bs->display_state = dst;
            if (dst->surfaces && !g_ptr_array_find(dst->surfaces, bs, NULL)) {
                g_ptr_array_add(dst->surfaces, bs);
            }
        }
    }
    if (!dst || !dst->blur_manager || !dst->compositor || !dst->supports_blur) {
        return FALSE;
    }

    bs->effect = ext_background_effect_manager_v1_get_background_effect(dst->blur_manager, wl_surf);
    if (!bs->effect) return FALSE;
    bs->effect_wl_surface = wl_surf;
    return TRUE;
}

static void sync_blur_region(BlurSurfaceState *bs,
                             gboolean allow_fast_cache,
                             gboolean request_gtk_draw_if_changed,
                             gboolean allow_probe) {
    if (!bs || !bs->widget || !bs->gdk_surface) return;
    gboolean mapped = gtk_widget_get_mapped(bs->widget);
    if (!mapped) {
        bs->last_mapped = FALSE;
        return;
    }
    if (!ensure_surface_effect(bs)) return;

    int sw = gdk_surface_get_width(bs->gdk_surface);
    int sh = gdk_surface_get_height(bs->gdk_surface);
    double scale = get_surface_scale(bs->gdk_surface);
    if (sw != bs->last_surf_w || sh != bs->last_surf_h ||
        scale != bs->last_surf_scale || !bs->last_mapped) {
        bs->dirty = TRUE;
    }

    BlurRectList rects;
    rect_list_init(&rects);
    if (!bs->widget_no_blur && !compute_blur_rects(bs, &rects, allow_fast_cache, allow_probe)) {
        rect_list_free(&rects);
        return;
    }

    bs->last_surf_w = sw;
    bs->last_surf_h = sh;
    bs->last_surf_scale = scale;
    bs->last_mapped = TRUE;
    bs->dirty = FALSE;

    if (bs->has_synced &&
        rects.count == bs->last_count &&
        (rects.count == 0 ||
         memcmp(rects.items, bs->last_rects, rects.count * sizeof(BlurRect)) == 0)) {
        rect_list_free(&rects);
        return;
    }

    BlurDisplayState *dst = bs->display_state;
    if (!dst || !dst->compositor || !dst->supports_blur) {
        rect_list_free(&rects);
        return;
    }

    /* Always send an explicit wl_region (empty when 0 rects) — never NULL, which tells Niri to fall back to full-surface blur. */
    struct wl_region *region = wl_compositor_create_region(dst->compositor);
    for (size_t i = 0; i < rects.count; i++) {
        add_rounded_rect_to_region(region,
                                   rects.items[i].x, rects.items[i].y,
                                   rects.items[i].w, rects.items[i].h,
                                   rects.items[i].r);
    }
    ext_background_effect_surface_v1_set_blur_region(bs->effect, region);
    wl_region_destroy(region);

    /* Never call wl_surface_commit() out-of-band; let GTK4 own all surface commits! */
    if (request_gtk_draw_if_changed && bs->widget &&
        gtk_widget_get_mapped(bs->widget) &&
        gtk_widget_get_width(bs->widget) > 0 &&
        gtk_widget_get_height(bs->widget) > 0) {
        gtk_widget_queue_draw(bs->widget);
    }

    if (blur_debug) {
        g_printerr("[wayland_blur] synced %zu rect(s) on %s (surf %dx%d)%s\n",
                   rects.count,
                   GTK_IS_POPOVER(bs->widget) ? "GtkPopover" : "GtkWindow",
                   sw, sh,
                   rects.count > 0 ? "" : " (empty)");
        for (size_t i = 0; i < rects.count; i++) {
            g_printerr("  rect[%zu]: (%d, %d, %dx%d, r=%d)\n",
                       i, rects.items[i].x, rects.items[i].y,
                       rects.items[i].w, rects.items[i].h, rects.items[i].r);
        }
    }

    if (rects.count > bs->last_cap) {
        bs->last_rects = (BlurRect *)g_realloc_n(bs->last_rects, rects.count, sizeof(BlurRect));
        bs->last_cap = rects.count;
    }
    if (rects.count > 0) {
        memcpy(bs->last_rects, rects.items, rects.count * sizeof(BlurRect));
    }
    bs->last_count = rects.count;
    bs->has_synced = TRUE;

    rect_list_free(&rects);
}

static gboolean on_post_layout_idle(gpointer user_data) {
    BlurSurfaceState *bs = (BlurSurfaceState *)user_data;
    bs->pending_idle = 0;
    if (!bs->widget || !bs->gdk_surface) {
        return G_SOURCE_REMOVE;
    }
    /* Sync without out-of-band wl_surface_commit; if changed, queue GTK draw so GTK commits */
    sync_blur_region(bs, FALSE, TRUE, !bs->widget_no_blur);
    return G_SOURCE_REMOVE;
}

static void schedule_sync(BlurSurfaceState *bs) {
    if (!bs || bs->pending_idle != 0) return;
    bs->pending_idle = g_idle_add_full(G_PRIORITY_DEFAULT_IDLE, on_post_layout_idle, bs, NULL);
}

static void on_widget_css_classes_changed(GObject *obj, GParamSpec *pspec, gpointer user_data) {
    (void)pspec;
    GtkWidget *w = GTK_WIDGET(obj);
    BlurSurfaceState *bs = (BlurSurfaceState *)user_data;
    if (!bs || !w) return;

    bs->widget_radius.valid = FALSE;
    bs->alpha_driver_searched = FALSE;
    gboolean now_no_blur = widget_has_no_blur(w);
    if (now_no_blur) {
        bs->widget_no_blur = TRUE;
        bs->dirty = TRUE;
        schedule_sync(bs);
        return;
    }

    bs->widget_no_blur = FALSE;
    bs->dirty = TRUE;
    schedule_sync(bs);
}

static void on_surface_layout(GdkSurface *surface, int width, int height, gpointer user_data) {
    BlurSurfaceState *bs = (BlurSurfaceState *)user_data;
    if (!bs || !bs->widget) return;
    gboolean now_no_blur = widget_has_no_blur(bs->widget);
    if (now_no_blur) {
        bs->widget_no_blur = TRUE;
        sync_blur_region(bs, FALSE, FALSE, FALSE);
        return;
    }
    if (bs->widget_no_blur) {
        bs->widget_no_blur = FALSE;
        bs->dirty = TRUE;
    }
    double scale = get_surface_scale(surface);
    gboolean size_changed = (width != bs->last_surf_w || height != bs->last_surf_h ||
                             scale != bs->last_surf_scale);
    if (size_changed) {
        bs->dirty = TRUE;
    }
    /* Always re-check painted/target bounds on layout (memcmp skips Wayland IPC if unchanged) */
    sync_blur_region(bs, !bs->dirty, FALSE, FALSE);
    if (size_changed || !bs->has_synced) {
        schedule_sync(bs);
    }
}

static void detach_alpha_driver(BlurSurfaceState *bs) {
    if (!bs) return;
    if (bs->alpha_driver) {
        g_object_remove_weak_pointer(G_OBJECT(bs->alpha_driver), (gpointer *)&bs->alpha_driver);
        bs->alpha_driver = NULL;
    }
    bs->alpha_driver_searched = FALSE;
}

static GtkWidget *find_alpha_driver_recursive(GtkWidget *node, int depth) {
    if (!node || depth > 4) return NULL;
    if (gtk_widget_has_css_class(node, ALPHA_DRIVER_CLASS)) {
        return node;
    }
    GtkWidget *child = gtk_widget_get_first_child(node);
    while (child) {
        GtkWidget *found = find_alpha_driver_recursive(child, depth + 1);
        if (found) return found;
        child = gtk_widget_get_next_sibling(child);
    }
    return NULL;
}

static void on_widget_unmap(GtkWidget *w, gpointer user_data) {
    (void)w;
    BlurSurfaceState *bs = (BlurSurfaceState *)user_data;
    if (!bs) return;
    /* Destroy Wayland surface-extension proxies BEFORE GTK4 destroys wl_surface on unmap,
     * preventing fatal Wayland Error 71 (no_surface / surface_destroyed) on remap or teardown. */
    reset_surface_effect(bs);
    reset_surface_alpha(bs);
    disconnect_widget_signal(bs->widget, &bs->map_handler_id);
    bs->last_mapped = FALSE;
    bs->dirty = TRUE;
}

static void sync_surface_alpha(BlurSurfaceState *bs) {
    if (!bs || !bs->widget || !bs->gdk_surface) return;
    BlurDisplayState *dst = bs->display_state;
    if (!dst || !dst->alpha_manager) return;

    if (!gtk_widget_get_mapped(bs->widget)) {
        reset_surface_alpha(bs);
        return;
    }

    if (!bs->alpha_driver && bs->alpha_driver_searched && !bs->alpha_surface) {
        return;
    }

    struct wl_surface *wl_surf = gdk_wayland_surface_get_wl_surface(bs->gdk_surface);
    if (!wl_surf) {
        reset_surface_alpha(bs);
        return;
    }

    if (bs->alpha_surface && bs->alpha_wl_surface != wl_surf) {
        /* GTK4 recreated wl_surface across unmap/remap — drop the inert alpha proxy! */
        reset_surface_alpha(bs);
    }

    if (!bs->alpha_driver && !bs->alpha_driver_searched) {
        GtkWidget *root = NULL;
        if (GTK_IS_WINDOW(bs->widget)) {
            root = gtk_window_get_child(GTK_WINDOW(bs->widget));
        } else if (GTK_IS_POPOVER(bs->widget)) {
            root = gtk_popover_get_child(GTK_POPOVER(bs->widget));
        }
        bs->alpha_driver_searched = TRUE;
        GtkWidget *found = find_alpha_driver_recursive(root, 0);
        if (found) {
            bs->alpha_driver = found;
            g_object_add_weak_pointer(G_OBJECT(found), (gpointer *)&bs->alpha_driver);
        }
    }

    if (!bs->alpha_driver) {
        if (bs->alpha_surface) {
            /* Destroying wp_alpha_modifier_surface_v1 restores multiplier=1.0 per protocol spec */
            reset_surface_alpha(bs);
        }
        return;
    }

    double a = gtk_widget_get_opacity(bs->alpha_driver);
    if (a < 0.0) a = 0.0;
    if (a > 1.0) a = 1.0;
    uint32_t factor = (uint32_t)llround(a * (double)UINT32_MAX);

    if (!bs->alpha_surface) {
        bs->alpha_surface = wp_alpha_modifier_v1_get_surface(dst->alpha_manager, wl_surf);
        if (!bs->alpha_surface) return;
        bs->alpha_wl_surface = wl_surf;
    }

    if (!bs->has_alpha_synced || factor != bs->last_alpha_u32) {
        wp_alpha_modifier_surface_v1_set_multiplier(bs->alpha_surface, factor);
        bs->last_alpha_u32 = factor;
        bs->has_alpha_synced = TRUE;
    }
}

static void on_frame_clock_layout(GdkFrameClock *clock, gpointer user_data) {
    (void)clock;
    BlurSurfaceState *bs = (BlurSurfaceState *)user_data;
    if (!bs || !bs->widget || !bs->gdk_surface) return;

    gboolean mapped = gtk_widget_get_mapped(bs->widget);
    if (!mapped) {
        bs->last_mapped = FALSE;
        return;
    }

    /* Always synchronize compositor-level wp_alpha_modifier_v1 before GTK commits wl_surface */
    sync_surface_alpha(bs);
    gboolean now_no_blur = (bs->dirty || !bs->has_synced || GTK_IS_POPOVER(bs->widget))
        ? widget_has_no_blur(bs->widget)
        : bs->widget_no_blur;
    if (now_no_blur) {
        if (!bs->widget_no_blur || !bs->has_synced || bs->last_count > 0) {
            bs->widget_no_blur = TRUE;
            sync_blur_region(bs, FALSE, FALSE, FALSE);
        } else {
            bs->dirty = FALSE;
        }
        return;
    }
    if (bs->widget_no_blur) {
        bs->widget_no_blur = FALSE;
        bs->dirty = TRUE;
    }

    int sw = gdk_surface_get_width(bs->gdk_surface);
    int sh = gdk_surface_get_height(bs->gdk_surface);
    double scale = get_surface_scale(bs->gdk_surface);
    gboolean geom_changed = (!bs->has_synced || !bs->last_mapped ||
                             sw != bs->last_surf_w || sh != bs->last_surf_h ||
                             scale != bs->last_surf_scale);

    if (!bs->dirty && !geom_changed && bs->has_blur_targets) {
        for (size_t i = 0; i < bs->cached_target_count; i++) {
            WeakWidgetSlot *slot = bs->cached_targets[i];
            if (!slot || !slot->widget ||
                !gtk_widget_get_visible(slot->widget) ||
                (gtk_widget_get_opacity(slot->widget) >= 0.08) != slot->last_above_opacity_thresh) {
                bs->dirty = TRUE;
                break;
            }
        }
    }

    if (!bs->dirty && !geom_changed) {
        if (bs->has_blur_targets && bs->cached_target_count > 0) {
            sync_blur_region(bs, TRUE, FALSE, FALSE);
        }
        return;
    }

    if (geom_changed) {
        bs->dirty = TRUE;
    }

    /* Fast cached path avoids full widget-tree traversal, CSS class allocations, and widget probes */
    sync_blur_region(bs, !bs->dirty, FALSE, FALSE);
}

static void free_blur_surface_state(gpointer data) {
    BlurSurfaceState *bs = (BlurSurfaceState *)data;
    if (!bs) return;

    if (bs->pending_idle != 0) {
        g_source_remove(bs->pending_idle);
        bs->pending_idle = 0;
    }

    if (bs->display_state && bs->display_state->surfaces) {
        g_ptr_array_remove_fast(bs->display_state->surfaces, bs);
    }
    bs->display_state = NULL;

    if (bs->gdk_surface && bs->layout_handler_id != 0) {
        if (G_IS_OBJECT(bs->gdk_surface) &&
            g_signal_handler_is_connected(bs->gdk_surface, bs->layout_handler_id)) {
            g_signal_handler_disconnect(bs->gdk_surface, bs->layout_handler_id);
        }
        bs->layout_handler_id = 0;
    }
    bs->gdk_surface = NULL;

    if (bs->frame_clock) {
        unregister_clock_surface(bs, bs->frame_clock);
        g_object_unref(bs->frame_clock);
        bs->clock_handler_id = 0;
        bs->frame_clock = NULL;
    }

    detach_painted_widget(bs);
    detach_alpha_driver(bs);

    if (bs->widget) {
        disconnect_widget_signal(bs->widget, &bs->widget_css_handler_id);
        disconnect_widget_signal(bs->widget, &bs->widget_unmap_handler_id);
        disconnect_widget_signal(bs->widget, &bs->map_handler_id);
        g_object_remove_weak_pointer(G_OBJECT(bs->widget), (gpointer *)&bs->widget);
        bs->widget = NULL;
    }
    bs->widget_css_handler_id = 0;
    bs->widget_unmap_handler_id = 0;
    bs->map_handler_id = 0;

    clear_cached_targets(bs);
    g_free(bs->cached_targets);
    bs->cached_targets = NULL;
    bs->cached_target_cap = 0;

    g_free(bs->last_rects);
    bs->last_rects = NULL;
    bs->last_count = 0;
    bs->last_cap = 0;

    reset_surface_effect(bs);
    reset_surface_alpha(bs);

    g_free(bs);
}

static void on_widget_mapped_after(GtkWidget *w, gpointer user_data) {
    (void)user_data;
    attach_blur_to_widget(w);
}

static void ensure_widget_map_hook(BlurSurfaceState *bs, GtkWidget *w) {
    if (!bs || !w || bs->widget != w) return;
    if (bs->map_handler_id != 0 && g_signal_handler_is_connected(w, bs->map_handler_id)) {
        return;
    }
    bs->map_handler_id = g_signal_connect_after(
        w, "map", G_CALLBACK(on_widget_mapped_after), NULL);
}

static void attach_blur_to_widget(GtkWidget *w) {
    if (!w || !GTK_IS_NATIVE(w) || (!GTK_IS_WINDOW(w) && !GTK_IS_POPOVER(w))) return;

    gboolean is_no_blur = widget_has_no_blur(w);

    GdkSurface *surface = gtk_native_get_surface(GTK_NATIVE(w));
    if (!surface || !GDK_IS_WAYLAND_SURFACE(surface)) return;

    BlurSurfaceState *existing =
        (BlurSurfaceState *)g_object_get_data(G_OBJECT(surface), "svelte-gjs-blur-state");
    if (existing) {
        ensure_widget_map_hook(existing, w);
        existing->widget_no_blur = is_no_blur;
        existing->widget_radius.valid = FALSE;
        existing->painted_radius.valid = FALSE;
        existing->alpha_driver_searched = FALSE;
        for (size_t i = 0; i < existing->cached_target_count; i++) {
            if (existing->cached_targets[i]) {
                existing->cached_targets[i]->radius.valid = FALSE;
            }
        }
        if (is_no_blur) {
            ensure_surface_effect(existing);
            sync_blur_region(existing, FALSE, FALSE, FALSE);
            schedule_sync(existing);
            return;
        }
        existing->scanned_once = FALSE;
        existing->dirty = TRUE;
        if (!existing->frame_clock) {
            GdkFrameClock *clock = gdk_surface_get_frame_clock(surface);
            if (clock) {
                existing->frame_clock = (GdkFrameClock *)g_object_ref(clock);
                register_clock_surface(existing, clock);
            }
        }
        ensure_surface_effect(existing);
        sync_blur_region(existing, FALSE, FALSE, TRUE);
        schedule_sync(existing);
        return;
    }

    GdkDisplay *gdk_display = gdk_surface_get_display(surface);
    BlurDisplayState *dst = get_blur_display_state(gdk_display);
    if (!dst) {
        return;
    }

    /* Track the surface even if compositor blur globals are still binding asynchronously or
     * `.no-blur` is initially set (so removing `.no-blur` dynamically attaches blur cleanly). */
    BlurSurfaceState *bs = g_new0(BlurSurfaceState, 1);
    bs->display_state = dst;
    bs->widget = w;
    g_object_add_weak_pointer(G_OBJECT(w), (gpointer *)&bs->widget);
    bs->widget_css_handler_id = g_signal_connect(
        w, "notify::css-classes", G_CALLBACK(on_widget_css_classes_changed), bs);
    bs->widget_unmap_handler_id = g_signal_connect(
        w, "unmap", G_CALLBACK(on_widget_unmap), bs);
    ensure_widget_map_hook(bs, w);
    bs->gdk_surface = surface;
    const char *w_css_name = gtk_widget_get_css_name(w);
    gboolean is_tooltip = (w_css_name && strcmp(w_css_name, "tooltip") == 0);
    bs->default_radius = is_tooltip
        ? 10
        : GTK_IS_POPOVER(w)
            ? parse_env_int("SVELTE_GJS_POPOVER_BLUR_RADIUS", 24)
            : parse_env_int("SVELTE_GJS_BLUR_RADIUS", 16);
    bs->dirty = TRUE;
    bs->has_synced = FALSE;
    bs->widget_no_blur = is_no_blur;

    if (dst->surfaces) {
        g_ptr_array_add(dst->surfaces, bs);
    }

    g_object_set_data_full(G_OBJECT(surface), "svelte-gjs-blur-state", bs, free_blur_surface_state);
    bs->layout_handler_id = g_signal_connect(surface, "layout", G_CALLBACK(on_surface_layout), bs);

    GdkFrameClock *clock = gdk_surface_get_frame_clock(surface);
    if (clock) {
        bs->frame_clock = (GdkFrameClock *)g_object_ref(clock);
        register_clock_surface(bs, clock);
    }

    if (ensure_surface_effect(bs)) {
        sync_blur_region(bs, FALSE, FALSE, !is_no_blur);
        schedule_sync(bs);
    }
    sync_surface_alpha(bs);
}

static gboolean on_widget_map_emission(GSignalInvocationHint *ihint,
                                       guint n_param_values,
                                       const GValue *param_values,
                                       gpointer data) {
    (void)ihint;
    (void)data;
    if (n_param_values >= 1 && G_VALUE_HOLDS_OBJECT(&param_values[0])) {
        GObject *obj = g_value_get_object(&param_values[0]);
        if (GTK_IS_WINDOW(obj) || GTK_IS_POPOVER(obj)) {
            GtkWidget *w = GTK_WIDGET(obj);
            BlurDisplayState *st = get_blur_display_state(gtk_widget_get_display(w));
            if (GTK_IS_WINDOW(obj) && compositor_blur_missing(st)) {
                sync_window_fallback_class(w, TRUE);
            }
            if (st && st->alpha_manager) {
                sync_window_alpha_class(w, TRUE);
            }
            if (GTK_IS_WINDOW(obj)) {
                sync_container_chrome_widget(w);
            }
            GdkSurface *surface = gtk_native_get_surface(GTK_NATIVE(w));
            BlurSurfaceState *existing = (surface && GDK_IS_WAYLAND_SURFACE(surface))
                ? (BlurSurfaceState *)g_object_get_data(G_OBJECT(surface), "svelte-gjs-blur-state")
                : NULL;
            if (!existing || existing->map_handler_id == 0 ||
                !g_signal_handler_is_connected(w, existing->map_handler_id)) {
                attach_blur_to_widget(w);
            }
        }
    }
    return TRUE;
}

static gboolean on_widget_realize_emission(GSignalInvocationHint *ihint,
                                           guint n_param_values,
                                           const GValue *param_values,
                                           gpointer data) {
    (void)ihint;
    (void)data;
    if (n_param_values >= 1 && G_VALUE_HOLDS_OBJECT(&param_values[0])) {
        GObject *obj = g_value_get_object(&param_values[0]);
        if (GTK_IS_WINDOW(obj)) {
            sync_container_chrome_widget(GTK_WIDGET(obj));
        }
    }
    return TRUE;
}

static int hook_attempts = 0;

static gboolean on_frame_clock_paint_emission(GSignalInvocationHint *ihint,
                                              guint n_param_values,
                                              const GValue *param_values,
                                              gpointer data) {
    (void)ihint;
    (void)data;
    if (!clock_surfaces || n_param_values < 1 || !G_VALUE_HOLDS_OBJECT(&param_values[0])) {
        return TRUE;
    }
    GdkFrameClock *clock = GDK_FRAME_CLOCK(g_value_get_object(&param_values[0]));
    GPtrArray *arr = (GPtrArray *)g_hash_table_lookup(clock_surfaces, clock);
    if (!arr) return TRUE;

    /* Runs strictly AFTER `update` + `layout` AND BEFORE GdkSurface::paint commits wl_surface! */
    for (guint i = 0; i < arr->len; i++) {
        BlurSurfaceState *bs = (BlurSurfaceState *)g_ptr_array_index(arr, i);
        on_frame_clock_layout(clock, bs);
    }
    return TRUE;
}

static gboolean install_blur_hook(gpointer user_data) {
    (void)user_data;
    if (hook_installed) return G_SOURCE_REMOVE;

    GType widget_type = g_type_from_name("GtkWidget");
    if (widget_type == 0) {
        /* Bounded timeout (max ~3s): NEVER spin in a non-GTK GLib process! */
        if (++hook_attempts > 120) {
            return G_SOURCE_REMOVE;
        }
        return G_SOURCE_CONTINUE;
    }

    gpointer klass = g_type_class_ref(widget_type);
    guint map_signal = g_signal_lookup("map", widget_type);
    if (map_signal != 0) {
        g_signal_add_emission_hook(map_signal, 0, on_widget_map_emission, NULL, NULL);
        hook_installed = TRUE;
        if (blur_debug) {
            g_printerr("[wayland_blur] installed GtkWidget::map emission hook\n");
        }
    }
    if (!realize_hook_installed) {
        guint realize_signal = g_signal_lookup("realize", widget_type);
        if (realize_signal != 0) {
            g_signal_add_emission_hook(realize_signal, 0, on_widget_realize_emission, NULL, NULL);
            realize_hook_installed = TRUE;
        }
    }
    if (!dmabuf_hook_installed) {
        guint mnemonic_signal = g_signal_lookup("mnemonic-activate", widget_type);
        if (mnemonic_signal != 0) {
            g_signal_add_emission_hook(mnemonic_signal, 0, on_widget_mnemonic_emission, NULL, NULL);
            dmabuf_hook_installed = TRUE;
        }
    }
    g_type_class_unref(klass);

    if (!paint_hook_installed) {
        GType clock_type = GDK_TYPE_FRAME_CLOCK;
        gpointer cklass = g_type_class_ref(clock_type);
        guint paint_sig = g_signal_lookup("paint", clock_type);
        if (paint_sig != 0) {
            g_signal_add_emission_hook(paint_sig, 0, on_frame_clock_paint_emission, NULL, NULL);
            paint_hook_installed = TRUE;
            if (blur_debug) {
                g_printerr("[wayland_blur] installed GdkFrameClock::paint pre-commit emission hook\n");
            }
        }
        g_type_class_unref(cklass);
    }

    /* Kick off asynchronous Wayland registry binding immediately if default display exists */
    GdkDisplay *default_display = gdk_display_get_default();
    if (default_display) {
        (void)get_blur_display_state(default_display);
    }

    GListModel *toplevels = gtk_window_get_toplevels();
    if (toplevels) {
        guint n = g_list_model_get_n_items(toplevels);
        for (guint i = 0; i < n; i++) {
            gpointer item = g_list_model_get_item(toplevels, i);
            if (GTK_IS_WINDOW(item)) {
                sync_container_chrome_widget(GTK_WIDGET(item));
                if (gtk_widget_get_mapped(GTK_WIDGET(item))) {
                    attach_blur_to_widget(GTK_WIDGET(item));
                }
            }
            if (item) g_object_unref(item);
        }
    }

    return G_SOURCE_REMOVE;
}

#ifdef __GLIBC__
static gboolean on_initial_malloc_trim(gpointer data) {
    (void)data;
    (void)malloc_trim(0);
    return G_SOURCE_REMOVE;
}

static gboolean on_periodic_malloc_trim(gpointer data) {
    (void)data;
    (void)malloc_trim(0);
    return G_SOURCE_CONTINUE;
}

static void install_malloc_trim_timers(void) {
    guint interval = 30u;
    const char *env = getenv("SVELTE_GJS_MALLOC_TRIM_SEC");
    if (env && *env) {
        char *end = NULL;
        errno = 0;
        long parsed = strtol(env, &end, 10);
        if (errno == 0 && end && end != env && *end == '\0') {
            if (parsed <= 0) {
                return;
            }
            interval = (parsed > 3600) ? 3600u : (guint)parsed;
        }
    }
    guint initial_sec = (interval < 5u) ? interval : 5u;
    g_timeout_add_seconds_full(G_PRIORITY_LOW, initial_sec, on_initial_malloc_trim, NULL, NULL);
    g_timeout_add_seconds_full(G_PRIORITY_LOW, interval, on_periodic_malloc_trim, NULL, NULL);
}
#endif

__attribute__((constructor))
static void wayland_blur_init(void) {
    blur_debug = (getenv("SVELTE_GJS_BLUR_DEBUG") != NULL);
    /* Only install hook in GTK/GJS processes — never interfere with CLI tools if LD_PRELOAD is inherited */
    if (getenv("SVELTE_GJS_BLUR_FORCE") == NULL) {
        FILE *f = fopen("/proc/self/comm", "r");
        char comm[64] = {0};
        if (f) {
            if (fgets(comm, sizeof(comm), f)) {
                comm[strcspn(comm, "\r\n")] = '\0';
            }
            fclose(f);
        }
        if (comm[0] != '\0' && strstr(comm, "gjs") == NULL && strstr(comm, "gtk") == NULL) {
            return;
        }
    }
    /* Lightweight 10ms timeout with bounded retries — installs before first UI capture */
    g_timeout_add(10, install_blur_hook, NULL);
#ifdef __GLIBC__
    install_malloc_trim_timers();
#endif
}
