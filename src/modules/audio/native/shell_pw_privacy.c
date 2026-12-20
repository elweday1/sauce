/*
 * shell-pw-privacy — Native zero-idle-CPU PipeWire camera & screen-share privacy monitor.
 *
 * Connects directly to PipeWire via `libpipewire-0.3` (`pw_main_loop` + `pw_registry`)
 * and binds ONLY video nodes (`Video/Source`, `Stream/Input/Video`, `Stream/Output/Video`)
 * plus links touching those video nodes. All audio/MIDI graph churn is ignored in C with
 * 0.00% idle CPU and zero `pw-mon` startup flood.
 *
 * Output (stdout, NDJSON, deduplicated, 30ms coalesced):
 *   {"event":"privacy","cameraActive":false,"cameraBlocked":false,"cameraCanBlock":false,"cameraCanKill":false,"cameraApps":[],"screenShareActive":false,"screenBlocked":false,"screenCanBlock":false,"screenShareApps":[]}
 *
 * Input (stdin, line-delimited):
 *   refresh
 *   block-camera
 *   unblock-camera
 *   kill-camera
 *   block-screen
 *   unblock-screen
 *   quit
 */

#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include <linux/videodev2.h>

#include <pipewire/pipewire.h>
#include <pipewire/extensions/metadata.h>
#include <pipewire/impl-module.h>
#include <spa/param/audio/format-utils.h>
#include <spa/param/param.h>
#include <spa/param/profile.h>
#include <spa/param/props.h>
#include <spa/param/route.h>
#include <spa/pod/builder.h>
#include <spa/pod/iter.h>
#include <spa/pod/parser.h>
#include <spa/utils/dict.h>
#include <spa/utils/hook.h>

#define DEBOUNCE_MS 30LL
#define AUDIO_DEBOUNCE_MS 40LL
#define V4L2_SCAN_DEBOUNCE_MS 40LL
#define MAX_V4L2_LOCKS 16
#define V4L2_RETRY_MS 25LL
#define V4L2_RETRY_MAX 40
#define KILL_GUARD_MS 3000LL
#define MAX_AUDIO_CHANNELS 32

typedef enum {
    NODE_KIND_CAMERA = 1,
    NODE_KIND_SCREEN = 2,
    NODE_KIND_CONSUMER = 3,
} VideoNodeKind;

typedef enum {
    AUDIO_KIND_SINK = 1,
    AUDIO_KIND_SOURCE = 2,
    AUDIO_KIND_STREAM = 3,
    AUDIO_KIND_RECORDER = 4,
} AudioNodeKind;

typedef struct App App;

typedef struct AudioNode {
    App *app;
    uint32_t id;
    AudioNodeKind kind;
    struct pw_proxy *proxy;
    struct spa_hook node_listener;
    struct spa_hook proxy_listener;
    char *name;
    char *description;
    char *app_name;
    char *app_id;
    char *icon_name;
    char *media_name;
    char *form_factor;
    char *target_object;
    bool capture_sink;
    float volume_linear;
    int volume_pct;
    uint32_t channels;
    uint32_t pid;
    uint32_t card_id;
    bool muted;
    bool corked;
    struct AudioNode *next;
} AudioNode;

typedef struct AudioLink {
    uint32_t id;
    uint32_t output_node_id;
    uint32_t input_node_id;
    struct AudioLink *next;
} AudioLink;

typedef struct AudioProfile {
    int32_t index;
    char *name;
    char *description;
    uint32_t available; /* enum spa_param_availability */
    struct AudioProfile *next;
} AudioProfile;

typedef struct AudioRoute {
    int32_t index;
    int32_t device;
    uint32_t direction; /* enum spa_direction */
    uint32_t available; /* enum spa_param_availability */
    char *name;
    char *description;
    bool active;
    struct AudioRoute *next;
} AudioRoute;

typedef struct AudioActiveRoute {
    int32_t index;
    int32_t device;
    struct AudioActiveRoute *next;
} AudioActiveRoute;

typedef struct AudioDevice {
    App *app;
    uint32_t id;
    struct pw_proxy *proxy;
    struct spa_hook device_listener;
    struct spa_hook proxy_listener;
    char *name;
    char *description;
    char *api;
    int32_t active_profile_index;
    char *active_profile_name;
    bool has_active_profile;
    int enum_profile_seq;
    bool has_enum_profile_seq;
    int enum_route_seq;
    bool has_enum_route_seq;
    int active_route_seq;
    bool has_active_route_seq;
    AudioProfile *profiles;
    AudioRoute *routes;
    AudioActiveRoute *active_routes;
    struct AudioDevice *next;
} AudioDevice;

typedef struct VideoNode {
    App *app;
    uint32_t id;
    VideoNodeKind kind;
    enum pw_node_state state;
    struct pw_proxy *proxy;
    struct spa_hook node_listener;
    struct spa_hook proxy_listener;
    char *app_name;
    char *app_id;
    char *icon_name;
    struct VideoNode *next;
} VideoNode;

typedef struct VideoLink {
    App *app;
    uint32_t id;
    uint32_t output_node_id;
    uint32_t output_port_id;
    uint32_t input_node_id;
    uint32_t input_port_id;
    enum pw_link_state state;
    struct pw_proxy *proxy;
    struct spa_hook link_listener;
    struct spa_hook proxy_listener;
    struct VideoLink *next;
} VideoLink;

typedef struct BlockedLink {
    VideoNodeKind source_kind;
    uint32_t output_node_id;
    uint32_t output_port_id;
    uint32_t input_node_id;
    uint32_t input_port_id;
    char *app_name;
    char *app_id;
    char *icon_name;
    struct BlockedLink *next;
} BlockedLink;

typedef struct RecreateLinkCtx {
    struct pw_proxy *proxy;
    struct spa_hook listener;
} RecreateLinkCtx;

typedef struct V4l2Holder {
    pid_t pid;
    bool is_video_capture_helper;
    char *app_name;
    char *app_id;
    struct V4l2Holder *next;
} V4l2Holder;

typedef struct V4l2Lock {
    int fd;
    char path[320];
} V4l2Lock;

struct App {
    struct pw_main_loop *loop;
    struct pw_loop *pwloop;
    struct pw_context *context;
    struct pw_core *core;
    struct spa_hook core_listener;
    struct pw_registry *registry;
    struct spa_hook registry_listener;

    struct spa_source *sigterm_src;
    struct spa_source *sigint_src;
    struct spa_source *stdin_src;
    struct spa_source *inotify_src;
    struct spa_source *debounce_timer;
    struct spa_source *v4l2_scan_timer;
    struct spa_source *v4l2_retry_timer;
    struct spa_source *kill_guard_timer;

    int inotify_fd;
    int dev_wd;

    VideoNode *nodes;
    VideoLink *links;
    AudioLink *audio_links;
    BlockedLink *blocked_links;
    V4l2Holder *v4l2_holders;
    V4l2Lock v4l2_locks[MAX_V4L2_LOCKS];
    size_t v4l2_lock_count;
    char v4l2_skip_paths[MAX_V4L2_LOCKS][320];
    size_t v4l2_skip_count;
    int v4l2_retry_remaining;
    bool v4l2_needs_lock;

    /* Phase A unified audio tracking (passive until audio-* stdin commands) */
    struct pw_proxy *audio_meta_proxy;
    struct spa_hook audio_meta_listener;
    struct spa_hook audio_meta_proxy_listener;
    uint32_t audio_meta_id;
    char *audio_default_sink;
    char *audio_default_source;
    AudioNode *audio_nodes;
    AudioDevice *audio_devices;
    bool audio_subscribed;
    struct spa_source *audio_emit_timer;
    bool audio_emit_pending;

    /* Phase C passive mic level meter & in-process filter-chain modules */
    struct pw_stream *mic_meter_stream;
    struct spa_hook mic_meter_listener;
    int mic_meter_last_pct;
    int64_t mic_meter_last_emit_ms;
    int64_t mic_meter_window_start_ms;
    float mic_meter_ema;
    double mic_meter_sum_sq;
    size_t mic_meter_count;
    uint32_t mic_meter_format;
    struct pw_impl_module *mono_module;
    struct pw_impl_module *rnnoise_module;

    bool camera_blocked;
    bool camera_kill_guard;
    bool screen_blocked;

    int initial_sync_seq;
    bool synced;
    bool quitting;
    int exit_code;

    char *last_json;
    char stdin_buf[1024];
    size_t stdin_len;
};

/* ---------- String & JSON Helpers ---------- */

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
    *dst = (src && src[0]) ? xstrdup(src) : NULL;
}

static bool str_eq_ci(const char *a, const char *b) {
    if (!a || !b) return false;
    while (*a && *b) {
        if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
        a++;
        b++;
    }
    return *a == '\0' && *b == '\0';
}

static bool has_prefix_ci(const char *s, const char *pre) {
    if (!s || !pre) return false;
    while (*pre) {
        if (!*s || tolower((unsigned char)*s) != tolower((unsigned char)*pre)) return false;
        s++;
        pre++;
    }
    return true;
}

static bool contains_ci(const char *hay, const char *needle) {
    if (!hay || !needle || !needle[0]) return false;
    size_t nlen = strlen(needle);
    for (const char *p = hay; *p; p++) {
        size_t i = 0;
        while (i < nlen && p[i] &&
               tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) {
            i++;
        }
        if (i == nlen) return true;
    }
    return false;
}

static bool parse_u32(const char *s, uint32_t *out) {
    if (!s || !isdigit((unsigned char)s[0])) return false;
    errno = 0;
    char *end = NULL;
    unsigned long v = strtoul(s, &end, 10);
    if (errno == ERANGE || end == s || *end != '\0' || v > UINT32_MAX) return false;
    *out = (uint32_t)v;
    return true;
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

/* ---------- Node Classification ---------- */

static bool is_camera_video_source(const struct spa_dict *props) {
    if (!props) return false;
    const char *mc = spa_dict_lookup(props, PW_KEY_MEDIA_CLASS);
    if (!mc || strcmp(mc, "Video/Source") != 0) return false;

    const char *role = spa_dict_lookup(props, PW_KEY_MEDIA_ROLE);
    const char *name = spa_dict_lookup(props, PW_KEY_NODE_NAME);
    if (role && str_eq_ci(role, "camera")) return true;
    if (name && (has_prefix_ci(name, "v4l2_input.") || has_prefix_ci(name, "libcamera_input."))) {
        return true;
    }
    if (spa_dict_lookup(props, "api.v4l2.path") != NULL) return true;
    if (spa_dict_lookup(props, "api.libcamera.path") != NULL) return true;
    return false;
}

static bool is_screen_video_source(const struct spa_dict *props) {
    if (!props) return false;
    const char *mc = spa_dict_lookup(props, PW_KEY_MEDIA_CLASS);
    if (!mc) return false;
    if (strcmp(mc, "Video/Source") == 0) {
        return !is_camera_video_source(props);
    }
    if (strcmp(mc, "Stream/Output/Video") == 0) {
        const char *keys[] = {
            PW_KEY_NODE_NAME,
            PW_KEY_APP_NAME,
            PW_KEY_MEDIA_NAME,
            PW_KEY_NODE_DESCRIPTION
        };
        for (size_t i = 0; i < sizeof(keys) / sizeof(keys[0]); i++) {
            const char *v = spa_dict_lookup(props, keys[i]);
            if (v && (contains_ci(v, "xdg-desktop-portal") ||
                      contains_ci(v, "screencast") ||
                      contains_ci(v, "xdpw"))) {
                return true;
            }
        }
    }
    return false;
}

static bool classify_video_node(const struct spa_dict *props, VideoNodeKind *out_kind) {
    if (!props) return false;
    const char *mc = spa_dict_lookup(props, PW_KEY_MEDIA_CLASS);
    if (!mc) return false;

    if (strcmp(mc, "Video/Source") == 0) {
        *out_kind = is_camera_video_source(props) ? NODE_KIND_CAMERA : NODE_KIND_SCREEN;
        return true;
    }
    if (strncmp(mc, "Stream/Input/Video", 18) == 0) {
        *out_kind = NODE_KIND_CONSUMER;
        return true;
    }
    if (strcmp(mc, "Stream/Output/Video") == 0 && is_screen_video_source(props)) {
        *out_kind = NODE_KIND_SCREEN;
        return true;
    }
    return false;
}

static const char *pick_app_name(const struct spa_dict *props) {
    if (!props) return NULL;
    const char *keys[] = {
        PW_KEY_APP_NAME,
        PW_KEY_NODE_DESCRIPTION,
        PW_KEY_MEDIA_NAME,
        PW_KEY_NODE_NAME
    };
    for (size_t i = 0; i < sizeof(keys) / sizeof(keys[0]); i++) {
        const char *v = spa_dict_lookup(props, keys[i]);
        if (!v || !v[0]) continue;
        if (str_eq_ci(v, "pipewire") || str_eq_ci(v, "wireplumber")) continue;
        return v;
    }
    return NULL;
}

static void update_node_props(VideoNode *node, const struct spa_dict *props) {
    if (!props) return;
    VideoNodeKind next_kind;
    if (classify_video_node(props, &next_kind)) {
        node->kind = next_kind;
    }
    const char *name = pick_app_name(props);
    if (name) replace_str(&node->app_name, name);
    const char *bin = spa_dict_lookup(props, PW_KEY_APP_PROCESS_BINARY);
    if (bin) replace_str(&node->app_id, bin);
    const char *icon = spa_dict_lookup(props, PW_KEY_APP_ICON_NAME);
    if (icon) replace_str(&node->icon_name, icon);
}

static VideoNode *find_node(const App *app, uint32_t id) {
    for (VideoNode *n = app->nodes; n; n = n->next) {
        if (n->id == id) return n;
    }
    return NULL;
}

static VideoLink *find_link(const App *app, uint32_t id) {
    for (VideoLink *l = app->links; l; l = l->next) {
        if (l->id == id) return l;
    }
    return NULL;
}

static void free_blocked_link(BlockedLink *bl) {
    if (!bl) return;
    free(bl->app_name);
    free(bl->app_id);
    free(bl->icon_name);
    free(bl);
}

static void free_all_blocked_links(App *app) {
    while (app->blocked_links) {
        BlockedLink *bl = app->blocked_links;
        app->blocked_links = bl->next;
        free_blocked_link(bl);
    }
}

static void save_blocked_link(App *app, VideoNodeKind source_kind,
                              uint32_t out_node, uint32_t out_port,
                              uint32_t in_node, uint32_t in_port,
                              const VideoNode *consumer) {
    const char *cname = (consumer && consumer->app_name) ? consumer->app_name : NULL;
    const char *cid = (consumer && consumer->app_id) ? consumer->app_id : NULL;
    const char *cicon = (consumer && consumer->icon_name) ? consumer->icon_name : NULL;

    for (BlockedLink *bl = app->blocked_links; bl; bl = bl->next) {
        if (bl->source_kind == source_kind &&
            bl->output_node_id == out_node &&
            bl->input_node_id == in_node) {
            if (out_port != 0) bl->output_port_id = out_port;
            if (in_port != 0) bl->input_port_id = in_port;
            if (cname) replace_str(&bl->app_name, cname);
            if (cid) replace_str(&bl->app_id, cid);
            if (cicon) replace_str(&bl->icon_name, cicon);
            return;
        }
    }

    BlockedLink *bl = (BlockedLink *)calloc(1, sizeof(BlockedLink));
    if (!bl) return;
    bl->source_kind = source_kind;
    bl->output_node_id = out_node;
    bl->output_port_id = out_port;
    bl->input_node_id = in_node;
    bl->input_port_id = in_port;
    if (cname) bl->app_name = xstrdup(cname);
    if (cid) bl->app_id = xstrdup(cid);
    if (cicon) bl->icon_name = xstrdup(cicon);
    bl->next = app->blocked_links;
    app->blocked_links = bl;
}

static bool enforce_block_on_link(App *app, VideoLink *link) {
    if (!app || !link || !app->registry) return false;
    if (!app->camera_blocked && !app->camera_kill_guard && !app->screen_blocked) return false;

    VideoNode *out_n = find_node(app, link->output_node_id);
    VideoNode *in_n = find_node(app, link->input_node_id);
    if (!out_n || !in_n || in_n->kind != NODE_KIND_CONSUMER) return false;

    if (app->camera_kill_guard && out_n->kind == NODE_KIND_CAMERA) {
        uint32_t link_id = link->id;
        uint32_t consumer_id = in_n->id;
        pw_registry_destroy(app->registry, link_id);
        pw_registry_destroy(app->registry, consumer_id);
        return true;
    }

    bool should_block = (app->camera_blocked && out_n->kind == NODE_KIND_CAMERA) ||
                        (app->screen_blocked && out_n->kind == NODE_KIND_SCREEN);
    if (!should_block) return false;

    save_blocked_link(app, out_n->kind,
                      link->output_node_id, link->output_port_id,
                      link->input_node_id, link->input_port_id,
                      in_n);
    pw_registry_destroy(app->registry, link->id);
    return true;
}

static void on_recreated_link_bound(void *data, uint32_t global_id) {
    (void)global_id;
    RecreateLinkCtx *ctx = (RecreateLinkCtx *)data;
    if (ctx->proxy) pw_proxy_destroy(ctx->proxy);
}

static void on_recreated_link_removed(void *data) {
    RecreateLinkCtx *ctx = (RecreateLinkCtx *)data;
    if (ctx->proxy) pw_proxy_destroy(ctx->proxy);
}

static void on_recreated_link_error(void *data, int seq, int res, const char *message) {
    (void)seq;
    (void)res;
    (void)message;
    RecreateLinkCtx *ctx = (RecreateLinkCtx *)data;
    if (ctx->proxy) pw_proxy_destroy(ctx->proxy);
}

static void on_recreated_link_destroy(void *data) {
    RecreateLinkCtx *ctx = (RecreateLinkCtx *)data;
    spa_hook_remove(&ctx->listener);
    ctx->proxy = NULL;
    free(ctx);
}

static const struct pw_proxy_events g_recreate_link_proxy_events = {
    PW_VERSION_PROXY_EVENTS,
    .destroy = on_recreated_link_destroy,
    .bound = on_recreated_link_bound,
    .removed = on_recreated_link_removed,
    .error = on_recreated_link_error,
};

static void recreate_video_link(App *app, const BlockedLink *bl) {
    if (!app || !app->core || !bl) return;
    if (!find_node(app, bl->output_node_id) || !find_node(app, bl->input_node_id)) return;

    struct pw_properties *props = pw_properties_new(NULL, NULL);
    if (!props) return;
    pw_properties_setf(props, PW_KEY_LINK_OUTPUT_NODE, "%u", bl->output_node_id);
    pw_properties_setf(props, PW_KEY_LINK_INPUT_NODE, "%u", bl->input_node_id);
    if (bl->output_port_id != 0) {
        pw_properties_setf(props, PW_KEY_LINK_OUTPUT_PORT, "%u", bl->output_port_id);
    }
    if (bl->input_port_id != 0) {
        pw_properties_setf(props, PW_KEY_LINK_INPUT_PORT, "%u", bl->input_port_id);
    }
    pw_properties_set(props, PW_KEY_OBJECT_LINGER, "true");

    struct pw_proxy *proxy = (struct pw_proxy *)pw_core_create_object(
        app->core, "link-factory", PW_TYPE_INTERFACE_Link, PW_VERSION_LINK, &props->dict, 0);
    pw_properties_free(props);
    if (!proxy) return;

    RecreateLinkCtx *ctx = (RecreateLinkCtx *)calloc(1, sizeof(RecreateLinkCtx));
    if (!ctx) {
        pw_proxy_destroy(proxy);
        return;
    }
    ctx->proxy = proxy;
    pw_proxy_add_listener(proxy, &ctx->listener, &g_recreate_link_proxy_events, ctx);
}

static void prune_blocked_links_for_node(App *app, uint32_t node_id) {
    BlockedLink **pp = &app->blocked_links;
    while (*pp) {
        BlockedLink *bl = *pp;
        if (bl->output_node_id == node_id || bl->input_node_id == node_id) {
            *pp = bl->next;
            free_blocked_link(bl);
        } else {
            pp = &bl->next;
        }
    }

    /* Auto-reset screen pause once every paused screen-share stream has closed */
    if (app->screen_blocked) {
        bool has_screen = false;
        for (BlockedLink *bl = app->blocked_links; bl; bl = bl->next) {
            if (bl->source_kind == NODE_KIND_SCREEN) {
                has_screen = true;
                break;
            }
        }
        if (!has_screen) {
            for (VideoNode *n = app->nodes; n; n = n->next) {
                if (n->kind == NODE_KIND_SCREEN) {
                    has_screen = true;
                    break;
                }
            }
        }
        if (!has_screen) {
            app->screen_blocked = false;
        }
    }
}

static void emit_privacy_snapshot(App *app, bool force);
static void schedule_audio_emit(App *app);
static void scan_v4l2_proc_holders(App *app);
static void schedule_v4l2_scan(App *app);
static void drain_self_v4l2_inotify(App *app);
static bool is_video_dev_name(const char *name);

/* ---------- Kernel V4L2 Capture Queue Lock (Zero LED, Zero CPU, Returns -EBUSY) ---------- */

static bool v4l2_lock_holds_path(const App *app, const char *path) {
    for (size_t i = 0; i < app->v4l2_lock_count; i++) {
        if (strcmp(app->v4l2_locks[i].path, path) == 0) return true;
    }
    return false;
}

static bool v4l2_path_is_skipped(const App *app, const char *path) {
    for (size_t i = 0; i < app->v4l2_skip_count; i++) {
        if (strcmp(app->v4l2_skip_paths[i], path) == 0) return true;
    }
    return false;
}

static void v4l2_mark_path_skipped(App *app, const char *path) {
    if (!app || !path || v4l2_path_is_skipped(app, path)) return;
    if (app->v4l2_skip_count < MAX_V4L2_LOCKS) {
        snprintf(app->v4l2_skip_paths[app->v4l2_skip_count++], 320, "%s", path);
    }
}

static void arm_timer_ms(App *app, struct spa_source *timer, long long ms) {
    if (!app || !app->pwloop || !timer) return;
    struct timespec zero = {0, 0};
    if (ms <= 0) {
        pw_loop_update_timer(app->pwloop, timer, &zero, &zero, false);
        return;
    }
    struct timespec value = {
        .tv_sec = ms / 1000,
        .tv_nsec = (ms % 1000) * 1000000LL,
    };
    pw_loop_update_timer(app->pwloop, timer, &value, &zero, false);
}

static void release_v4l2_locks(App *app) {
    if (!app) return;
    app->v4l2_retry_remaining = 0;
    app->v4l2_needs_lock = false;
    app->v4l2_skip_count = 0;
    arm_timer_ms(app, app->v4l2_retry_timer, 0);
    for (size_t i = 0; i < app->v4l2_lock_count; i++) {
        if (app->v4l2_locks[i].fd >= 0) {
            close(app->v4l2_locks[i].fd);
            app->v4l2_locks[i].fd = -1;
        }
        app->v4l2_locks[i].path[0] = '\0';
    }
    app->v4l2_lock_count = 0;
}

/* Claims V4L2 streaming queue ownership (VIDIOC_REQBUFS without VIDIOC_STREAMON)
 * on every video capture node so other processes receive -EBUSY without lighting
 * the webcam hardware LED. Returns true if any capture node was still busy. */
static bool acquire_v4l2_locks(App *app) {
    if (!app) return false;
    DIR *dir = opendir("/dev");
    if (!dir) return false;

    bool any_busy = false;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL && app->v4l2_lock_count < MAX_V4L2_LOCKS) {
        if (!is_video_dev_name(ent->d_name)) continue;
        char path[320];
        snprintf(path, sizeof(path), "/dev/%s", ent->d_name);
        if (v4l2_lock_holds_path(app, path) || v4l2_path_is_skipped(app, path)) continue;

        int fd = open(path, O_RDWR | O_NONBLOCK | O_CLOEXEC);
        if (fd < 0) {
            if (errno == EBUSY) any_busy = true;
            continue;
        }

        struct v4l2_capability cap;
        memset(&cap, 0, sizeof(cap));
        if (ioctl(fd, VIDIOC_QUERYCAP, &cap) < 0) {
            close(fd);
            v4l2_mark_path_skipped(app, path);
            continue;
        }
        uint32_t caps = (cap.capabilities & V4L2_CAP_DEVICE_CAPS)
                      ? cap.device_caps
                      : cap.capabilities;
        uint32_t buf_type = 0;
        if (caps & V4L2_CAP_VIDEO_CAPTURE) {
            buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
        } else if (caps & V4L2_CAP_VIDEO_CAPTURE_MPLANE) {
            buf_type = V4L2_BUF_TYPE_VIDEO_CAPTURE_MPLANE;
        } else {
            /* Skip metadata/output nodes (/dev/video1, /dev/video3, etc.) */
            close(fd);
            v4l2_mark_path_skipped(app, path);
            continue;
        }

        uint32_t prio = V4L2_PRIORITY_RECORD;
        (void)ioctl(fd, VIDIOC_S_PRIORITY, &prio);

        struct v4l2_requestbuffers req;
        memset(&req, 0, sizeof(req));
        req.count = 1;
        req.type = buf_type;
        req.memory = V4L2_MEMORY_MMAP;
        if (ioctl(fd, VIDIOC_REQBUFS, &req) == 0) {
            V4l2Lock *slot = &app->v4l2_locks[app->v4l2_lock_count++];
            slot->fd = fd;
            snprintf(slot->path, sizeof(slot->path), "%s", path);
        } else {
            if (errno == EBUSY) any_busy = true;
            close(fd);
        }
    }
    closedir(dir);
    drain_self_v4l2_inotify(app);
    app->v4l2_needs_lock = any_busy;
    return any_busy;
}

static void start_v4l2_lock_capture(App *app) {
    if (!app) return;
    app->v4l2_skip_count = 0;
    bool busy = acquire_v4l2_locks(app);
    if (busy) {
        app->v4l2_retry_remaining = V4L2_RETRY_MAX;
        arm_timer_ms(app, app->v4l2_retry_timer, V4L2_RETRY_MS);
    } else {
        app->v4l2_retry_remaining = 0;
        arm_timer_ms(app, app->v4l2_retry_timer, 0);
    }
}

static void on_v4l2_retry_timer(void *data, uint64_t expirations) {
    (void)expirations;
    App *app = (App *)data;
    if (!app || app->quitting) return;
    if (!app->camera_blocked && !app->camera_kill_guard) {
        app->v4l2_retry_remaining = 0;
        return;
    }
    bool busy = acquire_v4l2_locks(app);
    if (busy && app->v4l2_retry_remaining > 0) {
        app->v4l2_retry_remaining--;
        arm_timer_ms(app, app->v4l2_retry_timer, V4L2_RETRY_MS);
    } else {
        app->v4l2_retry_remaining = 0;
        scan_v4l2_proc_holders(app);
        emit_privacy_snapshot(app, false);
    }
}

static void on_kill_guard_timer(void *data, uint64_t expirations) {
    (void)expirations;
    App *app = (App *)data;
    if (!app || app->quitting) return;
    app->camera_kill_guard = false;
    if (!app->camera_blocked) {
        release_v4l2_locks(app);
    }
    scan_v4l2_proc_holders(app);
    emit_privacy_snapshot(app, true);
}

static void terminate_safe_v4l2_helpers(App *app) {
    if (!app) return;
    scan_v4l2_proc_holders(app);
    for (V4l2Holder *h = app->v4l2_holders; h; h = h->next) {
        if (h->is_video_capture_helper && h->pid > 1) {
            (void)kill(h->pid, SIGTERM);
        }
    }
}

static void set_kind_blocked(App *app, VideoNodeKind kind, bool blocked) {
    if (!app) return;
    if (kind == NODE_KIND_CAMERA) {
        app->camera_blocked = blocked;
        app->camera_kill_guard = false;
        arm_timer_ms(app, app->kill_guard_timer, 0);
    } else if (kind == NODE_KIND_SCREEN) {
        app->screen_blocked = blocked;
    } else {
        return;
    }

    if (blocked) {
        VideoLink *l = app->links;
        while (l) {
            VideoLink *next = l->next;
            (void)enforce_block_on_link(app, l);
            l = next;
        }
        if (kind == NODE_KIND_CAMERA) {
            terminate_safe_v4l2_helpers(app);
            start_v4l2_lock_capture(app);
            scan_v4l2_proc_holders(app);
        }
    } else {
        if (kind == NODE_KIND_CAMERA) {
            release_v4l2_locks(app);
        }
        BlockedLink **pp = &app->blocked_links;
        while (*pp) {
            BlockedLink *bl = *pp;
            if (bl->source_kind == kind) {
                *pp = bl->next;
                recreate_video_link(app, bl);
                free_blocked_link(bl);
            } else {
                pp = &bl->next;
            }
        }
    }

    emit_privacy_snapshot(app, true);
}

/* ---------- Raw V4L2 (/dev/video*) Inotify & /proc/<pid>/fd Scanner ---------- */

static bool is_video_dev_name(const char *name) {
    if (!name || strncmp(name, "video", 5) != 0) return false;
    if (!isdigit((unsigned char)name[5])) return false;
    for (const char *p = name + 5; *p; p++) {
        if (!isdigit((unsigned char)*p)) return false;
    }
    return true;
}

static void free_v4l2_holders(App *app) {
    while (app->v4l2_holders) {
        V4l2Holder *h = app->v4l2_holders;
        app->v4l2_holders = h->next;
        free(h->app_name);
        free(h->app_id);
        free(h);
    }
}

static bool is_ignored_v4l2_daemon(const char *name) {
    if (!name || !name[0]) return true;
    return str_eq_ci(name, "pipewire") ||
           str_eq_ci(name, "wireplumber") ||
           str_eq_ci(name, "pipewire-pulse") ||
           str_eq_ci(name, "pipewire-media-session") ||
           str_eq_ci(name, "pw-privacy") ||
           str_eq_ci(name, "shell-pw-privacy") ||
           str_eq_ci(name, "systemd-udevd") ||
           str_eq_ci(name, "udevadm");
}

static void read_proc_comm(pid_t pid, char *out, size_t cap) {
    out[0] = '\0';
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/comm", (int)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return;
    ssize_t n = read(fd, out, cap - 1);
    close(fd);
    if (n <= 0) return;
    out[n] = '\0';
    while (n > 0 && (out[n - 1] == '\n' || out[n - 1] == '\r')) {
        out[--n] = '\0';
    }
}

static void read_proc_exe_basename(pid_t pid, char *out, size_t cap) {
    if (cap == 0) return;
    out[0] = '\0';
    char path[64];
    char link_buf[PATH_MAX];
    snprintf(path, sizeof(path), "/proc/%d/exe", (int)pid);
    ssize_t n = readlink(path, link_buf, sizeof(link_buf) - 1);
    if (n <= 0) return;
    link_buf[n] = '\0';
    char *del = strstr(link_buf, " (deleted)");
    if (del) *del = '\0';
    const char *base = strrchr(link_buf, '/');
    base = base ? base + 1 : link_buf;
    size_t blen = strlen(base);
    if (blen >= cap) blen = cap - 1;
    memcpy(out, base, blen);
    out[blen] = '\0';
}

/* Returns true ONLY for isolated browser/Electron video capture utility subprocesses
 * so terminating them cuts the camera feed without closing the parent app. */
static bool is_safe_v4l2_capture_helper(pid_t pid) {
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/cmdline", (int)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    char buf[2048];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) return false;
    for (ssize_t i = 0; i < n; i++) {
        if (buf[i] == '\0') buf[i] = ' ';
    }
    buf[n] = '\0';
    if (strstr(buf, "video_capture.mojom.VideoCaptureService") != NULL) return true;
    if (strstr(buf, "--type=utility") != NULL && strstr(buf, "video_capture") != NULL) return true;
    return false;
}

static void watch_v4l2_dev_nodes(App *app) {
    if (app->inotify_fd < 0) return;
    DIR *dir = opendir("/dev");
    if (!dir) return;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        if (!is_video_dev_name(ent->d_name)) continue;
        char path[320];
        snprintf(path, sizeof(path), "/dev/%s", ent->d_name);
        (void)inotify_add_watch(app->inotify_fd, path, IN_OPEN | IN_CLOSE | IN_ATTRIB | IN_DELETE_SELF);
    }
    closedir(dir);
}

static void scan_v4l2_proc_holders(App *app) {
    free_v4l2_holders(app);

    DIR *proc_dir = opendir("/proc");
    if (!proc_dir) return;

    pid_t self_pid = getpid();
    struct dirent *pent;
    while ((pent = readdir(proc_dir)) != NULL) {
        if (!isdigit((unsigned char)pent->d_name[0])) continue;
        uint32_t pid_u32 = 0;
        if (!parse_u32(pent->d_name, &pid_u32) || (pid_t)pid_u32 == self_pid) continue;

        char fd_dir_path[64];
        snprintf(fd_dir_path, sizeof(fd_dir_path), "/proc/%u/fd", pid_u32);
        DIR *fd_dir = opendir(fd_dir_path);
        if (!fd_dir) continue;

        bool holds_video = false;
        struct dirent *fent;
        while ((fent = readdir(fd_dir)) != NULL) {
            if (!isdigit((unsigned char)fent->d_name[0])) continue;
            char link_path[320];
            char target[PATH_MAX];
            snprintf(link_path, sizeof(link_path), "/proc/%u/fd/%s", pid_u32, fent->d_name);
            ssize_t len = readlink(link_path, target, sizeof(target) - 1);
            if (len <= 0) continue;
            target[len] = '\0';
            if (strncmp(target, "/dev/video", 10) == 0 && isdigit((unsigned char)target[10])) {
                holds_video = true;
                break;
            }
        }
        closedir(fd_dir);

        if (!holds_video) continue;

        char comm[128];
        char exe_base[256];
        read_proc_comm((pid_t)pid_u32, comm, sizeof(comm));
        read_proc_exe_basename((pid_t)pid_u32, exe_base, sizeof(exe_base));

        if (is_ignored_v4l2_daemon(comm) || is_ignored_v4l2_daemon(exe_base)) {
            continue;
        }

        const char *name = exe_base[0] ? exe_base : (comm[0] ? comm : "Camera App");
        const char *app_id = exe_base[0] ? exe_base : (comm[0] ? comm : NULL);

        V4l2Holder *holder = (V4l2Holder *)calloc(1, sizeof(V4l2Holder));
        if (!holder) continue;
        holder->pid = (pid_t)pid_u32;
        holder->is_video_capture_helper = is_safe_v4l2_capture_helper((pid_t)pid_u32);
        holder->app_name = xstrdup(name);
        holder->app_id = app_id ? xstrdup(app_id) : NULL;
        holder->next = app->v4l2_holders;
        app->v4l2_holders = holder;
    }

    closedir(proc_dir);
}

/* ---------- Privacy Snapshot Computation & Coalesced Emission ---------- */

typedef struct {
    const char *name;
    const char *app_id;
    const char *icon_name;
} AppRef;

typedef struct {
    AppRef *items;
    size_t count;
    size_t cap;
} AppRefList;

static void app_list_push_unique(AppRefList *list, const char *name,
                                 const char *app_id, const char *icon_name) {
    if (!name || !name[0]) return;
    for (size_t i = 0; i < list->count; i++) {
        if (str_eq_ci(list->items[i].name, name)) return;
        if (app_id && app_id[0] && list->items[i].app_id &&
            str_eq_ci(list->items[i].app_id, app_id)) {
            return;
        }
        if (app_id && app_id[0] && str_eq_ci(list->items[i].name, app_id)) return;
        if (list->items[i].app_id && str_eq_ci(list->items[i].app_id, name)) return;
    }
    if (list->count == list->cap) {
        size_t nc = list->cap ? list->cap * 2 : 8;
        AppRef *p = (AppRef *)realloc(list->items, nc * sizeof(AppRef));
        if (!p) return;
        list->items = p;
        list->cap = nc;
    }
    list->items[list->count].name = name;
    list->items[list->count].app_id = app_id;
    list->items[list->count].icon_name = icon_name;
    list->count++;
}

static void emit_app_list(FILE *out, const AppRefList *list) {
    fputc('[', out);
    for (size_t i = 0; i < list->count; i++) {
        if (i > 0) fputc(',', out);
        fputs("{\"name\":", out);
        print_json_str(out, list->items[i].name);
        fputs(",\"appId\":", out);
        print_json_str(out, list->items[i].app_id);
        fputs(",\"iconName\":", out);
        print_json_str(out, list->items[i].icon_name);
        fputc('}', out);
    }
    fputc(']', out);
}

static void emit_privacy_snapshot(App *app, bool force) {
    bool camera_active = false;
    bool camera_pw_active = false;
    bool screen_active = false;
    bool screen_pw_active = false;
    AppRefList cam_apps = {0};
    AppRefList scr_apps = {0};

    /* 1. Active links between video sources and video consumer streams */
    for (VideoLink *l = app->links; l; l = l->next) {
        if (l->state != PW_LINK_STATE_ACTIVE) continue;
        VideoNode *out_n = find_node(app, l->output_node_id);
        VideoNode *in_n = find_node(app, l->input_node_id);
        if (!out_n || !in_n || in_n->kind != NODE_KIND_CONSUMER) continue;

        const char *cname = in_n->app_name ? in_n->app_name : "Video App";
        if (out_n->kind == NODE_KIND_CAMERA) {
            camera_active = true;
            camera_pw_active = true;
            app_list_push_unique(&cam_apps, cname, in_n->app_id, in_n->icon_name);
        } else if (out_n->kind == NODE_KIND_SCREEN) {
            screen_active = true;
            screen_pw_active = true;
            app_list_push_unique(&scr_apps, cname, in_n->app_id, in_n->icon_name);
        }
    }

    /* 2. Directly running camera or screencast Video/Source nodes */
    for (VideoNode *n = app->nodes; n; n = n->next) {
        if (n->state != PW_NODE_STATE_RUNNING) continue;
        if (n->kind != NODE_KIND_CAMERA && n->kind != NODE_KIND_SCREEN) continue;

        bool has_linked_consumer = false;
        for (VideoLink *l = app->links; l; l = l->next) {
            if (l->state == PW_LINK_STATE_ACTIVE && l->output_node_id == n->id) {
                VideoNode *in_n = find_node(app, l->input_node_id);
                if (in_n) {
                    has_linked_consumer = true;
                    const char *cname = in_n->app_name ? in_n->app_name
                                      : (n->kind == NODE_KIND_CAMERA ? "Camera" : "Screen Share");
                    if (n->kind == NODE_KIND_CAMERA) {
                        camera_active = true;
                        camera_pw_active = true;
                        app_list_push_unique(&cam_apps, cname, in_n->app_id, in_n->icon_name);
                    } else {
                        screen_active = true;
                        screen_pw_active = true;
                        app_list_push_unique(&scr_apps, cname, in_n->app_id, in_n->icon_name);
                    }
                }
            }
        }

        if (n->kind == NODE_KIND_CAMERA) {
            camera_active = true;
            camera_pw_active = true;
            if (!has_linked_consumer) {
                app_list_push_unique(&cam_apps, n->app_name ? n->app_name : "Camera",
                                     n->app_id, n->icon_name);
            }
        } else if (n->kind == NODE_KIND_SCREEN) {
            screen_active = true;
            screen_pw_active = true;
            if (!has_linked_consumer) {
                app_list_push_unique(&scr_apps, n->app_name ? n->app_name : "Screen Share",
                                     n->app_id, n->icon_name);
            }
        }
    }

    /* 3. Temporarily paused/blocked PipeWire video links (keep consumer app names visible) */
    for (BlockedLink *bl = app->blocked_links; bl; bl = bl->next) {
        const char *cname = bl->app_name ? bl->app_name
                          : (bl->source_kind == NODE_KIND_CAMERA ? "Camera" : "Screen Share");
        if (bl->source_kind == NODE_KIND_CAMERA) {
            camera_pw_active = true;
            app_list_push_unique(&cam_apps, cname, bl->app_id, bl->icon_name);
        } else if (bl->source_kind == NODE_KIND_SCREEN) {
            screen_pw_active = true;
            app_list_push_unique(&scr_apps, cname, bl->app_id, bl->icon_name);
        }
    }

    /* 4. Direct V4L2 (/dev/video*) process holders (deduplicated against PipeWire nodes) */
    bool any_v4l2_killable = false;
    for (V4l2Holder *h = app->v4l2_holders; h; h = h->next) {
        camera_active = true;
        if (h->is_video_capture_helper) any_v4l2_killable = true;
        app_list_push_unique(&cam_apps, h->app_name ? h->app_name : "Camera",
                             h->app_id, NULL);
    }

    bool camera_can_block = camera_pw_active || any_v4l2_killable || app->camera_blocked;
    bool camera_can_kill = camera_pw_active || any_v4l2_killable || app->camera_blocked;
    bool screen_can_block = screen_pw_active || app->screen_blocked;

    char *buf = NULL;
    size_t buf_len = 0;
    FILE *mem = open_memstream(&buf, &buf_len);
    if (mem) {
        fprintf(mem,
                "{\"event\":\"privacy\",\"cameraActive\":%s,\"cameraBlocked\":%s,\"cameraCanBlock\":%s,\"cameraCanKill\":%s,\"cameraApps\":",
                camera_active ? "true" : "false",
                app->camera_blocked ? "true" : "false",
                camera_can_block ? "true" : "false",
                camera_can_kill ? "true" : "false");
        emit_app_list(mem, &cam_apps);
        fprintf(mem,
                ",\"screenShareActive\":%s,\"screenBlocked\":%s,\"screenCanBlock\":%s,\"screenShareApps\":",
                screen_active ? "true" : "false",
                app->screen_blocked ? "true" : "false",
                screen_can_block ? "true" : "false");
        emit_app_list(mem, &scr_apps);
        fputs("}\n", mem);
        fclose(mem);
    }

    free(cam_apps.items);
    free(scr_apps.items);

    if (!buf) return;

    if (force || !app->last_json || strcmp(app->last_json, buf) != 0) {
        fputs(buf, stdout);
        fflush(stdout);
        free(app->last_json);
        app->last_json = buf;
    } else {
        free(buf);
    }
}

static void on_debounce_timer(void *data, uint64_t expirations) {
    (void)expirations;
    App *app = (App *)data;
    if (app->quitting) return;
    emit_privacy_snapshot(app, false);
}

static void schedule_emit(App *app) {
    if (!app || app->quitting || !app->synced || !app->debounce_timer) return;
    struct timespec value = {
        .tv_sec = DEBOUNCE_MS / 1000,
        .tv_nsec = (DEBOUNCE_MS % 1000) * 1000000LL,
    };
    struct timespec zero = {0, 0};
    pw_loop_update_timer(app->pwloop, app->debounce_timer, &value, &zero, false);
}

static void on_v4l2_scan_timer(void *data, uint64_t expirations) {
    (void)expirations;
    App *app = (App *)data;
    if (!app || app->quitting) return;
    scan_v4l2_proc_holders(app);
    schedule_emit(app);
}

static void schedule_v4l2_scan(App *app) {
    if (!app || app->quitting || !app->v4l2_scan_timer) return;
    arm_timer_ms(app, app->v4l2_scan_timer, V4L2_SCAN_DEBOUNCE_MS);
}

/* Drains self-triggered IN_OPEN / IN_CLOSE / IN_ATTRIB events queued by our own
 * open()/close() calls inside acquire_v4l2_locks(), while preserving any
 * hotplug IN_CREATE events for /dev/video*. */
static void drain_self_v4l2_inotify(App *app) {
    if (!app || app->inotify_fd < 0) return;
    char buf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
    bool need_scan = false;

    for (;;) {
        ssize_t len = read(app->inotify_fd, buf, sizeof(buf));
        if (len < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (len == 0) break;

        const char *ptr = buf;
        while (ptr < buf + len) {
            const struct inotify_event *ev = (const struct inotify_event *)ptr;
            if (ev->wd == app->dev_wd && (ev->mask & IN_CREATE) && ev->len > 0 &&
                is_video_dev_name(ev->name)) {
                char dev_path[320];
                snprintf(dev_path, sizeof(dev_path), "/dev/%s", ev->name);
                (void)inotify_add_watch(app->inotify_fd, dev_path,
                                        IN_OPEN | IN_CLOSE | IN_ATTRIB | IN_DELETE_SELF);
                if (app->camera_blocked || app->camera_kill_guard) {
                    app->v4l2_needs_lock = true;
                }
                need_scan = true;
            } else if (ev->wd != app->dev_wd && (ev->mask & IN_DELETE_SELF)) {
                need_scan = true;
            }
            ptr += sizeof(struct inotify_event) + ev->len;
        }
    }

    if (need_scan) {
        schedule_v4l2_scan(app);
    }
}

/* ---------- PipeWire Node & Link Proxies ---------- */

static void on_node_info(void *data, const struct pw_node_info *info) {
    VideoNode *node = (VideoNode *)data;
    if (!info) return;
    bool changed = false;
    if (node->state != info->state) {
        node->state = info->state;
        changed = true;
    }
    if ((info->change_mask & PW_NODE_CHANGE_MASK_PROPS) && info->props) {
        update_node_props(node, info->props);
        changed = true;
    }
    if (changed) schedule_emit(node->app);
}

static const struct pw_node_events g_node_events = {
    PW_VERSION_NODE_EVENTS,
    .info = on_node_info,
};

static void on_node_proxy_removed(void *data) {
    VideoNode *node = (VideoNode *)data;
    if (node->proxy) pw_proxy_destroy(node->proxy);
}

static void on_node_proxy_destroy(void *data) {
    VideoNode *node = (VideoNode *)data;
    App *app = node->app;
    spa_hook_remove(&node->node_listener);
    spa_hook_remove(&node->proxy_listener);
    node->proxy = NULL;

    VideoNode **pp = &app->nodes;
    while (*pp) {
        if (*pp == node) {
            *pp = node->next;
            break;
        }
        pp = &(*pp)->next;
    }
    uint32_t removed_id = node->id;
    free(node->app_name);
    free(node->app_id);
    free(node->icon_name);
    free(node);

    prune_blocked_links_for_node(app, removed_id);
    schedule_emit(app);
}

static const struct pw_proxy_events g_node_proxy_events = {
    PW_VERSION_PROXY_EVENTS,
    .removed = on_node_proxy_removed,
    .destroy = on_node_proxy_destroy,
};

static void on_link_info(void *data, const struct pw_link_info *info) {
    VideoLink *link = (VideoLink *)data;
    if (!info) return;
    bool changed = false;
    if (link->output_node_id != info->output_node_id) {
        link->output_node_id = info->output_node_id;
        changed = true;
    }
    if (link->output_port_id != info->output_port_id) {
        link->output_port_id = info->output_port_id;
    }
    if (link->input_node_id != info->input_node_id) {
        link->input_node_id = info->input_node_id;
        changed = true;
    }
    if (link->input_port_id != info->input_port_id) {
        link->input_port_id = info->input_port_id;
    }
    if (link->state != info->state) {
        link->state = info->state;
        changed = true;
    }
    if (enforce_block_on_link(link->app, link)) {
        schedule_emit(link->app);
        return;
    }
    if (changed) schedule_emit(link->app);
}

static const struct pw_link_events g_link_events = {
    PW_VERSION_LINK_EVENTS,
    .info = on_link_info,
};

static void on_link_proxy_removed(void *data) {
    VideoLink *link = (VideoLink *)data;
    if (link->proxy) pw_proxy_destroy(link->proxy);
}

static void on_link_proxy_destroy(void *data) {
    VideoLink *link = (VideoLink *)data;
    App *app = link->app;
    spa_hook_remove(&link->link_listener);
    spa_hook_remove(&link->proxy_listener);
    link->proxy = NULL;

    VideoLink **pp = &app->links;
    while (*pp) {
        if (*pp == link) {
            *pp = link->next;
            break;
        }
        pp = &(*pp)->next;
    }
    free(link);

    schedule_emit(app);
}

static const struct pw_proxy_events g_link_proxy_events = {
    PW_VERSION_PROXY_EVENTS,
    .removed = on_link_proxy_removed,
    .destroy = on_link_proxy_destroy,
};

/* ---------- Phase A Audio Tracking (Metadata, Nodes, Cubic Volume, Props) ---------- */

static double audio_cbrt(double x) {
    if (x <= 0.0) return 0.0;
    double g = x > 1.0 ? x : 1.0;
    for (int i = 0; i < 40; i++) {
        double next = (2.0 * g + x / (g * g)) / 3.0;
        double diff = next - g;
        if (diff < 0.0) diff = -diff;
        g = next;
        if (diff <= 1e-12 * g) break;
    }
    return g;
}

static int audio_linear_to_pct(float linear) {
    if (linear <= 0.0f) return 0;
    double pct = audio_cbrt((double)linear) * 100.0;
    if (pct < 0.0) pct = 0.0;
    if (pct > 150.0) pct = 150.0;
    return (int)(pct + 0.5);
}

static float audio_pct_to_linear(double pct) {
    if (pct < 0.0) pct = 0.0;
    if (pct > 150.0) pct = 150.0;
    double t = pct / 100.0;
    return (float)(t * t * t);
}

static bool has_suffix_ci(const char *s, const char *suf) {
    if (!s || !suf) return false;
    size_t slen = strlen(s);
    size_t flen = strlen(suf);
    if (slen < flen) return false;
    return str_eq_ci(s + slen - flen, suf);
}

static bool classify_audio_node(const struct spa_dict *props, AudioNodeKind *out_kind) {
    if (!props) return false;
    const char *mc = spa_dict_lookup(props, PW_KEY_MEDIA_CLASS);
    if (!mc) return false;

    if (strcmp(mc, "Audio/Sink") == 0) {
        *out_kind = AUDIO_KIND_SINK;
        return true;
    }
    if (strcmp(mc, "Audio/Source") == 0) {
        const char *name = spa_dict_lookup(props, PW_KEY_NODE_NAME);
        if (name && has_suffix_ci(name, ".monitor")) return false;
        *out_kind = AUDIO_KIND_SOURCE;
        return true;
    }
    if (strcmp(mc, "Stream/Output/Audio") == 0) {
        *out_kind = AUDIO_KIND_STREAM;
        return true;
    }
    if (strcmp(mc, "Stream/Input/Audio") == 0) {
        const char *name = spa_dict_lookup(props, PW_KEY_NODE_NAME);
        if (name && strcmp(name, "sauce-audio-mic-meter") == 0) return false;
        const char *app_name = spa_dict_lookup(props, PW_KEY_APP_NAME);
        const char *media_name = spa_dict_lookup(props, PW_KEY_MEDIA_NAME);
        if (app_name && strcmp(app_name, "shell-audio") == 0 &&
            media_name && strcmp(media_name, "Peak detect") == 0) {
            return false;
        }
        *out_kind = AUDIO_KIND_RECORDER;
        return true;
    }
    return false;
}

static AudioLink *find_audio_link(const App *app, uint32_t id) {
    for (AudioLink *l = app->audio_links; l; l = l->next) {
        if (l->id == id) return l;
    }
    return NULL;
}

static AudioNode *find_audio_node(const App *app, uint32_t id) {
    for (AudioNode *n = app->audio_nodes; n; n = n->next) {
        if (n->id == id) return n;
    }
    return NULL;
}

static AudioNode *find_audio_node_by_target(const App *app, const char *target) {
    if (!target || !target[0]) return NULL;
    if (strcmp(target, "@DEFAULT_SINK@") == 0) {
        target = app->audio_default_sink;
        if (!target || !target[0]) return NULL;
    } else if (strcmp(target, "@DEFAULT_SOURCE@") == 0) {
        target = app->audio_default_source;
        if (!target || !target[0]) return NULL;
    }
    uint32_t id = 0;
    if (parse_u32(target, &id)) {
        AudioNode *by_id = find_audio_node(app, id);
        if (by_id) return by_id;
    }
    for (AudioNode *n = app->audio_nodes; n; n = n->next) {
        if (n->name && strcmp(n->name, target) == 0) return n;
    }
    return NULL;
}

static void update_audio_node_props(AudioNode *node, const struct spa_dict *props) {
    if (!props) return;
    AudioNodeKind next_kind;
    if (classify_audio_node(props, &next_kind)) {
        node->kind = next_kind;
    }
    const char *v = spa_dict_lookup(props, PW_KEY_NODE_NAME);
    if (v) replace_str(&node->name, v);
    v = spa_dict_lookup(props, PW_KEY_NODE_DESCRIPTION);
    if (v) replace_str(&node->description, v);
    v = spa_dict_lookup(props, PW_KEY_APP_NAME);
    if (v) replace_str(&node->app_name, v);
    v = spa_dict_lookup(props, PW_KEY_APP_ID);
    if (v) replace_str(&node->app_id, v);
    v = spa_dict_lookup(props, PW_KEY_APP_ICON_NAME);
    if (!v || !v[0]) {
        v = spa_dict_lookup(props, "node.icon-name");
    }
    if (v) replace_str(&node->icon_name, v);
    v = spa_dict_lookup(props, PW_KEY_MEDIA_NAME);
    if (v) replace_str(&node->media_name, v);
    v = spa_dict_lookup(props, "application.process.id");
    if (!v || !v[0]) {
        v = spa_dict_lookup(props, "pipewire.sec.pid");
    }
    uint32_t parsed_pid = 0;
    if (v && parse_u32(v, &parsed_pid)) {
        node->pid = parsed_pid;
    }
    v = spa_dict_lookup(props, "device.form-factor");
    if (v) replace_str(&node->form_factor, v);
    v = spa_dict_lookup(props, PW_KEY_TARGET_OBJECT);
    if (!v || !v[0]) v = spa_dict_lookup(props, "node.target");
    if (v) replace_str(&node->target_object, v);
    v = spa_dict_lookup(props, "stream.capture.sink");
    if (v) node->capture_sink = (strcmp(v, "true") == 0 || strcmp(v, "1") == 0);
    v = spa_dict_lookup(props, "device.id");
    uint32_t parsed_card = 0;
    if (v && parse_u32(v, &parsed_card)) {
        node->card_id = parsed_card;
    }
}

static void parse_metadata_name(const char *raw, char *out, size_t cap) {
    if (cap == 0) return;
    out[0] = '\0';
    if (!raw) return;
    const char *p = raw;
    while (*p && isspace((unsigned char)*p)) p++;
    if (*p == '{') {
        const char *k = strstr(p, "\"name\"");
        if (!k) return;
        p = k + 6;
        while (*p && isspace((unsigned char)*p)) p++;
        if (*p != ':') return;
        p++;
        while (*p && isspace((unsigned char)*p)) p++;
        if (*p != '"') return;
        p++;
        size_t i = 0;
        while (*p && *p != '"' && i + 1 < cap) {
            if (*p == '\\' && p[1] != '\0') p++;
            out[i++] = *p++;
        }
        out[i] = '\0';
        return;
    }
    size_t len = strlen(p);
    while (len > 0 && isspace((unsigned char)p[len - 1])) len--;
    if (len >= cap) len = cap - 1;
    memcpy(out, p, len);
    out[len] = '\0';
}

static int on_audio_metadata_property(void *data, uint32_t subject,
                                      const char *key, const char *type,
                                      const char *value) {
    (void)subject;
    (void)type;
    App *app = (App *)data;
    if (!key) return 0;

    if (strcmp(key, "default.audio.sink") == 0) {
        if (!value || !value[0]) {
            replace_str(&app->audio_default_sink, NULL);
        } else {
            char name[256];
            parse_metadata_name(value, name, sizeof(name));
            replace_str(&app->audio_default_sink, name[0] ? name : NULL);
        }
        schedule_audio_emit(app);
    } else if (strcmp(key, "default.audio.source") == 0) {
        if (!value || !value[0]) {
            replace_str(&app->audio_default_source, NULL);
        } else {
            char name[256];
            parse_metadata_name(value, name, sizeof(name));
            replace_str(&app->audio_default_source, name[0] ? name : NULL);
        }
        schedule_audio_emit(app);
    }
    return 0;
}

static const struct pw_metadata_events g_audio_metadata_events = {
    PW_VERSION_METADATA_EVENTS,
    .property = on_audio_metadata_property,
};

static void on_audio_meta_proxy_removed(void *data) {
    App *app = (App *)data;
    if (app->audio_meta_proxy) pw_proxy_destroy(app->audio_meta_proxy);
}

static void on_audio_meta_proxy_destroy(void *data) {
    App *app = (App *)data;
    spa_hook_remove(&app->audio_meta_listener);
    spa_hook_remove(&app->audio_meta_proxy_listener);
    app->audio_meta_proxy = NULL;
    app->audio_meta_id = 0;
    schedule_audio_emit(app);
}

static const struct pw_proxy_events g_audio_meta_proxy_events = {
    PW_VERSION_PROXY_EVENTS,
    .removed = on_audio_meta_proxy_removed,
    .destroy = on_audio_meta_proxy_destroy,
};

static void on_audio_node_info(void *data, const struct pw_node_info *info) {
    AudioNode *node = (AudioNode *)data;
    if (!info) return;
    bool changed = false;
    bool next_corked = (info->state != PW_NODE_STATE_RUNNING);
    if (node->corked != next_corked) {
        node->corked = next_corked;
        changed = true;
    }
    if ((info->change_mask & PW_NODE_CHANGE_MASK_PROPS) && info->props) {
        update_audio_node_props(node, info->props);
        changed = true;
    }
    if (changed) {
        schedule_audio_emit(node->app);
    }
}

static void on_audio_node_param(void *data, int seq, uint32_t id,
                                uint32_t index, uint32_t next,
                                const struct spa_pod *param) {
    (void)seq;
    (void)index;
    (void)next;
    AudioNode *node = (AudioNode *)data;
    if (id != SPA_PARAM_Props || !param || !spa_pod_is_object(param)) return;

    const struct spa_pod_object *obj = (const struct spa_pod_object *)param;
    const struct spa_pod_prop *prop;
    bool has_channel_vols = false;
    bool has_fallback_vol = false;
    float fallback_vol = 0.0f;

    SPA_POD_OBJECT_FOREACH(obj, prop) {
        if (prop->key == SPA_PROP_channelVolumes && spa_pod_is_array(&prop->value)) {
            const struct spa_pod_array *arr = (const struct spa_pod_array *)&prop->value;
            if (arr->body.child.type == SPA_TYPE_Float &&
                arr->body.child.size == sizeof(float)) {
                uint32_t n_vals = SPA_POD_ARRAY_N_VALUES(arr);
                const float *vals = (const float *)SPA_POD_ARRAY_VALUES(arr);
                if (n_vals > 0 && vals) {
                    double sum = 0.0;
                    for (uint32_t i = 0; i < n_vals; i++) {
                        sum += (double)vals[i];
                    }
                    node->channels = n_vals;
                    node->volume_linear = (float)(sum / (double)n_vals);
                    node->volume_pct = audio_linear_to_pct(node->volume_linear);
                    has_channel_vols = true;
                }
            }
        } else if (prop->key == SPA_PROP_volume) {
            float v = 0.0f;
            if (spa_pod_get_float(&prop->value, &v) == 0) {
                fallback_vol = v;
                has_fallback_vol = true;
            }
        } else if (prop->key == SPA_PROP_mute) {
            bool m = false;
            if (spa_pod_get_bool(&prop->value, &m) == 0) {
                node->muted = m;
            }
        }
    }

    if (!has_channel_vols && has_fallback_vol) {
        node->volume_linear = fallback_vol;
        node->volume_pct = audio_linear_to_pct(fallback_vol);
    }
    schedule_audio_emit(node->app);
}

static const struct pw_node_events g_audio_node_events = {
    PW_VERSION_NODE_EVENTS,
    .info = on_audio_node_info,
    .param = on_audio_node_param,
};

static void on_audio_node_proxy_removed(void *data) {
    AudioNode *node = (AudioNode *)data;
    if (node->proxy) pw_proxy_destroy(node->proxy);
}

static void on_audio_node_proxy_destroy(void *data) {
    AudioNode *node = (AudioNode *)data;
    App *app = node->app;
    spa_hook_remove(&node->node_listener);
    spa_hook_remove(&node->proxy_listener);
    node->proxy = NULL;

    AudioNode **pp = &app->audio_nodes;
    while (*pp) {
        if (*pp == node) {
            *pp = node->next;
            break;
        }
        pp = &(*pp)->next;
    }
    free(node->name);
    free(node->description);
    free(node->app_name);
    free(node->app_id);
    free(node->icon_name);
    free(node->media_name);
    free(node->form_factor);
    free(node->target_object);
    free(node);
    schedule_audio_emit(app);
}

static const struct pw_proxy_events g_audio_node_proxy_events = {
    PW_VERSION_PROXY_EVENTS,
    .removed = on_audio_node_proxy_removed,
    .destroy = on_audio_node_proxy_destroy,
};

static const AudioNode *audio_stream_endpoint(const App *app, const AudioNode *n) {
    bool recorder = (n->kind == AUDIO_KIND_RECORDER);
    for (const AudioLink *l = app->audio_links; l; l = l->next) {
        uint32_t peer = recorder ? (l->input_node_id == n->id ? l->output_node_id : 0)
                                 : (l->output_node_id == n->id ? l->input_node_id : 0);
        if (!peer) continue;
        const AudioNode *p = find_audio_node(app, peer);
        if (p && (p->kind == AUDIO_KIND_SINK || p->kind == AUDIO_KIND_SOURCE)) return p;
    }
    if (n->target_object && n->target_object[0]) {
        const AudioNode *p = find_audio_node_by_target(app, n->target_object);
        if (p && (p->kind == AUDIO_KIND_SINK || p->kind == AUDIO_KIND_SOURCE)) return p;
    }
    return NULL;
}

static void emit_audio_node_group(FILE *out, const App *app, AudioNodeKind kind, bool is_stream) {
    fputc('[', out);
    bool first = true;
    for (const AudioNode *n = app->audio_nodes; n; n = n->next) {
        if (n->kind != kind) continue;
        if (kind == AUDIO_KIND_RECORDER) {
            if (n->name && strcmp(n->name, "sauce-audio-mic-meter") == 0) continue;
            if (n->app_name && strcmp(n->app_name, "shell-audio") == 0 &&
                (!n->media_name || strcmp(n->media_name, "Peak detect") == 0)) {
                continue;
            }
        }
        if (!first) fputc(',', out);
        first = false;
        fprintf(out, "{\"id\":%u,\"name\":", n->id);
        print_json_str(out, n->name);
        fputs(",\"description\":", out);
        print_json_str(out, n->description);
        fprintf(out, ",\"volume\":%d,\"muted\":%s,\"channels\":%u,\"corked\":%s",
                n->volume_pct,
                n->muted ? "true" : "false",
                n->channels,
                n->corked ? "true" : "false");
        if (is_stream) {
            fputs(",\"appName\":", out);
            print_json_str(out, n->app_name);
            fputs(",\"appId\":", out);
            print_json_str(out, n->app_id);
            fputs(",\"iconName\":", out);
            print_json_str(out, n->icon_name);
            fputs(",\"mediaName\":", out);
            print_json_str(out, n->media_name);
            fprintf(out, ",\"audible\":%s", !n->corked ? "true" : "false");
            const AudioNode *ep = audio_stream_endpoint(app, n);
            if (ep) fprintf(out, ",\"endpointId\":%u", ep->id);
            if (kind == AUDIO_KIND_RECORDER) {
                bool mon = n->capture_sink || (ep && ep->kind == AUDIO_KIND_SINK);
                fprintf(out, ",\"isMonitor\":%s", mon ? "true" : "false");
            }
            if (n->pid > 0) {
                fprintf(out, ",\"pid\":%u", n->pid);
            }
        } else {
            fprintf(out, ",\"cardIndex\":%u", n->card_id);
            fputs(",\"formFactor\":", out);
            print_json_str(out, n->form_factor);
        }
        fputc('}', out);
    }
    fputc(']', out);
}

static void emit_audio_cards_array(FILE *out, const App *app);

static void emit_audio_snapshot(App *app) {
    if (!app) return;
    fputs("{\"event\":\"audio-snapshot\",\"connected\":", stdout);
    fputs(app->core ? "true" : "false", stdout);
    fputs(",\"defaultSink\":", stdout);
    print_json_str(stdout, app->audio_default_sink);
    fputs(",\"defaultSource\":", stdout);
    print_json_str(stdout, app->audio_default_source);
    fputs(",\"sinks\":", stdout);
    emit_audio_node_group(stdout, app, AUDIO_KIND_SINK, false);
    fputs(",\"sources\":", stdout);
    emit_audio_node_group(stdout, app, AUDIO_KIND_SOURCE, false);
    fputs(",\"streams\":", stdout);
    emit_audio_node_group(stdout, app, AUDIO_KIND_STREAM, true);
    fputs(",\"recorders\":", stdout);
    emit_audio_node_group(stdout, app, AUDIO_KIND_RECORDER, true);
    fputs(",\"cards\":", stdout);
    emit_audio_cards_array(stdout, app);
    fputs("}\n", stdout);
    fflush(stdout);
}

static void on_audio_emit_timer(void *data, uint64_t expirations) {
    (void)expirations;
    App *app = (App *)data;
    if (!app) return;
    app->audio_emit_pending = false;
    if (app->quitting || !app->audio_subscribed) return;
    emit_audio_snapshot(app);
}

static void schedule_audio_emit(App *app) {
    if (!app || app->quitting || !app->audio_subscribed || !app->audio_emit_timer) return;
    app->audio_emit_pending = true;
    arm_timer_ms(app, app->audio_emit_timer, AUDIO_DEBOUNCE_MS);
}

static void audio_set_volume(App *app, const char *args) {
    if (!app || !args) return;
    while (*args == ' ' || *args == '\t') args++;
    const char *sp = args;
    while (*sp && *sp != ' ' && *sp != '\t') sp++;
    if (sp == args || !*sp) return;

    char target[256];
    size_t tlen = (size_t)(sp - args);
    if (tlen >= sizeof(target)) return;
    memcpy(target, args, tlen);
    target[tlen] = '\0';

    while (*sp == ' ' || *sp == '\t') sp++;
    if (!*sp) return;

    errno = 0;
    char *end = NULL;
    double pct = strtod(sp, &end);
    if (errno == ERANGE || end == sp) return;
    if (pct < 0.0) pct = 0.0;
    if (pct > 150.0) pct = 150.0;

    AudioNode *node = find_audio_node_by_target(app, target);
    if (!node || !node->proxy) return;

    uint32_t n_ch = node->channels > 0 ? node->channels : 2;
    if (n_ch > MAX_AUDIO_CHANNELS) n_ch = MAX_AUDIO_CHANNELS;
    float linear = audio_pct_to_linear(pct);
    float vols[MAX_AUDIO_CHANNELS];
    for (uint32_t i = 0; i < n_ch; i++) vols[i] = linear;

    uint8_t buf[1024];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    struct spa_pod_frame f;
    spa_pod_builder_push_object(&b, &f, SPA_TYPE_OBJECT_Props, SPA_PARAM_Props);
    spa_pod_builder_prop(&b, SPA_PROP_channelVolumes, 0);
    spa_pod_builder_array(&b, sizeof(float), SPA_TYPE_Float, n_ch, vols);
    struct spa_pod *param = spa_pod_builder_pop(&b, &f);
    if (!param) return;

    pw_node_set_param((struct pw_node *)node->proxy, SPA_PARAM_Props, 0, param);
    node->volume_linear = linear;
    node->volume_pct = (int)(pct + 0.5);
}

static void audio_set_mute(App *app, const char *args) {
    if (!app || !args) return;
    while (*args == ' ' || *args == '\t') args++;
    const char *sp = args;
    while (*sp && *sp != ' ' && *sp != '\t') sp++;
    if (sp == args || !*sp) return;

    char target[256];
    size_t tlen = (size_t)(sp - args);
    if (tlen >= sizeof(target)) return;
    memcpy(target, args, tlen);
    target[tlen] = '\0';

    while (*sp == ' ' || *sp == '\t') sp++;
    if (!*sp) return;

    AudioNode *node = find_audio_node_by_target(app, target);
    if (!node || !node->proxy) return;

    bool next_muted = node->muted;
    if (strcmp(sp, "1") == 0 || str_eq_ci(sp, "true")) {
        next_muted = true;
    } else if (strcmp(sp, "0") == 0 || str_eq_ci(sp, "false")) {
        next_muted = false;
    } else if (str_eq_ci(sp, "toggle")) {
        next_muted = !node->muted;
    } else {
        return;
    }

    uint8_t buf[256];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    struct spa_pod *param = spa_pod_builder_add_object(
        &b, SPA_TYPE_OBJECT_Props, SPA_PARAM_Props,
        SPA_PROP_mute, SPA_POD_Bool(next_muted));
    if (!param) return;

    pw_node_set_param((struct pw_node *)node->proxy, SPA_PARAM_Props, 0, param);
    node->muted = next_muted;
}

/* ---------- Phase B Audio Devices, Cards, Routing & Metadata Control ---------- */

static const char *spa_avail_str(uint32_t avail) {
    switch (avail) {
        case SPA_PARAM_AVAILABILITY_yes: return "yes";
        case SPA_PARAM_AVAILABILITY_no:  return "no";
        default:                         return "unknown";
    }
}

static const char *spa_dir_str(uint32_t dir) {
    switch (dir) {
        case SPA_DIRECTION_INPUT:  return "input";
        case SPA_DIRECTION_OUTPUT: return "output";
        default:                   return "unknown";
    }
}

static bool json_escape_buf(char *dst, size_t cap, const char *src) {
    if (!dst || cap == 0 || !src) return false;
    size_t pos = 0;
    for (const unsigned char *p = (const unsigned char *)src; *p; p++) {
        const char *esc = NULL;
        char ubuf[7];
        switch (*p) {
            case '"':  esc = "\\\""; break;
            case '\\': esc = "\\\\"; break;
            case '\b': esc = "\\b";  break;
            case '\f': esc = "\\f";  break;
            case '\n': esc = "\\n";  break;
            case '\r': esc = "\\r";  break;
            case '\t': esc = "\\t";  break;
            default:
                if (*p < 0x20) {
                    snprintf(ubuf, sizeof(ubuf), "\\u%04x", *p);
                    esc = ubuf;
                }
                break;
        }
        if (esc) {
            size_t elen = strlen(esc);
            if (pos + elen >= cap) return false;
            memcpy(dst + pos, esc, elen);
            pos += elen;
        } else {
            if (pos + 1 >= cap) return false;
            dst[pos++] = (char)*p;
        }
    }
    dst[pos] = '\0';
    return true;
}

static bool split_two_args(const char *args, char *a, size_t a_cap, char *b, size_t b_cap) {
    if (!args || !a || !b || a_cap == 0 || b_cap == 0) return false;
    while (*args == ' ' || *args == '\t') args++;
    const char *sp = args;
    while (*sp && *sp != ' ' && *sp != '\t') sp++;
    if (sp == args || !*sp) return false;
    size_t alen = (size_t)(sp - args);
    if (alen >= a_cap) return false;
    memcpy(a, args, alen);
    a[alen] = '\0';

    while (*sp == ' ' || *sp == '\t') sp++;
    if (!*sp) return false;
    size_t blen = strlen(sp);
    while (blen > 0 && (sp[blen - 1] == ' ' || sp[blen - 1] == '\t' || sp[blen - 1] == '\r')) {
        blen--;
    }
    if (blen == 0 || blen >= b_cap) return false;
    memcpy(b, sp, blen);
    b[blen] = '\0';
    return true;
}

static bool parse_i32(const char *s, int32_t *out) {
    if (!s || !s[0]) return false;
    errno = 0;
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if (errno == ERANGE || end == s || *end != '\0' || v < INT32_MIN || v > INT32_MAX) return false;
    *out = (int32_t)v;
    return true;
}

static void free_audio_profiles(AudioProfile *list) {
    while (list) {
        AudioProfile *next = list->next;
        free(list->name);
        free(list->description);
        free(list);
        list = next;
    }
}

static void free_audio_routes(AudioRoute *list) {
    while (list) {
        AudioRoute *next = list->next;
        free(list->name);
        free(list->description);
        free(list);
        list = next;
    }
}

static void free_audio_active_routes(AudioActiveRoute *list) {
    while (list) {
        AudioActiveRoute *next = list->next;
        free(list);
        list = next;
    }
}

static void sync_device_active_routes(AudioDevice *dev) {
    for (AudioRoute *r = dev->routes; r; r = r->next) {
        bool act = false;
        for (AudioActiveRoute *ar = dev->active_routes; ar; ar = ar->next) {
            if (ar->index == r->index && ar->device == r->device) {
                act = true;
                break;
            }
        }
        r->active = act;
    }
}

static AudioDevice *find_audio_device(const App *app, uint32_t id) {
    for (AudioDevice *d = app->audio_devices; d; d = d->next) {
        if (d->id == id) return d;
    }
    return NULL;
}

static AudioDevice *find_audio_device_by_target(const App *app, const char *target) {
    if (!target || !target[0]) return NULL;
    uint32_t id = 0;
    if (parse_u32(target, &id)) {
        AudioDevice *by_id = find_audio_device(app, id);
        if (by_id) return by_id;
    }
    for (AudioDevice *d = app->audio_devices; d; d = d->next) {
        if (d->name && strcmp(d->name, target) == 0) return d;
    }
    return NULL;
}

static void update_audio_device_props(AudioDevice *dev, const struct spa_dict *props) {
    if (!props) return;
    const char *v = spa_dict_lookup(props, PW_KEY_DEVICE_NAME);
    if (v) replace_str(&dev->name, v);
    v = spa_dict_lookup(props, PW_KEY_DEVICE_DESCRIPTION);
    if (v) replace_str(&dev->description, v);
    v = spa_dict_lookup(props, PW_KEY_DEVICE_API);
    if (v) replace_str(&dev->api, v);
}

static void on_audio_device_info(void *data, const struct pw_device_info *info) {
    AudioDevice *dev = (AudioDevice *)data;
    if (!info) return;
    if ((info->change_mask & PW_DEVICE_CHANGE_MASK_PROPS) && info->props) {
        update_audio_device_props(dev, info->props);
        schedule_audio_emit(dev->app);
    }
}

static void on_audio_device_param(void *data, int seq, uint32_t id,
                                  uint32_t index, uint32_t next,
                                  const struct spa_pod *param) {
    (void)index;
    (void)next;
    AudioDevice *dev = (AudioDevice *)data;
    if (!param || !spa_pod_is_object(param)) return;
    const struct spa_pod_object *obj = (const struct spa_pod_object *)param;
    const struct spa_pod_prop *prop;

    if (id == SPA_PARAM_Profile) {
        int32_t prof_idx = -1;
        const char *prof_name = NULL;
        SPA_POD_OBJECT_FOREACH(obj, prop) {
            if (prop->key == SPA_PARAM_PROFILE_index) {
                (void)spa_pod_get_int(&prop->value, &prof_idx);
            } else if (prop->key == SPA_PARAM_PROFILE_name) {
                (void)spa_pod_get_string(&prop->value, &prof_name);
            }
        }
        if (prof_idx >= 0) {
            dev->active_profile_index = prof_idx;
            dev->has_active_profile = true;
            replace_str(&dev->active_profile_name, prof_name);
            schedule_audio_emit(dev->app);
        }
        return;
    }

    if (id == SPA_PARAM_EnumProfile) {
        if (!dev->has_enum_profile_seq || dev->enum_profile_seq != seq) {
            free_audio_profiles(dev->profiles);
            dev->profiles = NULL;
            dev->enum_profile_seq = seq;
            dev->has_enum_profile_seq = true;
        }
        int32_t prof_idx = -1;
        const char *prof_name = NULL;
        const char *prof_desc = NULL;
        uint32_t avail = SPA_PARAM_AVAILABILITY_unknown;
        SPA_POD_OBJECT_FOREACH(obj, prop) {
            if (prop->key == SPA_PARAM_PROFILE_index) {
                (void)spa_pod_get_int(&prop->value, &prof_idx);
            } else if (prop->key == SPA_PARAM_PROFILE_name) {
                (void)spa_pod_get_string(&prop->value, &prof_name);
            } else if (prop->key == SPA_PARAM_PROFILE_description) {
                (void)spa_pod_get_string(&prop->value, &prof_desc);
            } else if (prop->key == SPA_PARAM_PROFILE_available) {
                (void)spa_pod_get_id(&prop->value, &avail);
            }
        }
        if (prof_idx < 0) return;
        AudioProfile *p = NULL;
        for (AudioProfile *cur = dev->profiles; cur; cur = cur->next) {
            if (cur->index == prof_idx) {
                p = cur;
                break;
            }
        }
        if (!p) {
            p = (AudioProfile *)calloc(1, sizeof(AudioProfile));
            if (!p) return;
            p->index = prof_idx;
            AudioProfile **pp = &dev->profiles;
            while (*pp) pp = &(*pp)->next;
            *pp = p;
        }
        replace_str(&p->name, prof_name);
        replace_str(&p->description, prof_desc);
        p->available = avail;
        schedule_audio_emit(dev->app);
        return;
    }

    if (id == SPA_PARAM_EnumRoute) {
        if (!dev->has_enum_route_seq || dev->enum_route_seq != seq) {
            free_audio_routes(dev->routes);
            dev->routes = NULL;
            dev->enum_route_seq = seq;
            dev->has_enum_route_seq = true;
        }
        int32_t r_idx = -1;
        int32_t r_dev = 0;
        uint32_t r_dir = SPA_DIRECTION_OUTPUT;
        uint32_t r_avail = SPA_PARAM_AVAILABILITY_unknown;
        const char *r_name = NULL;
        const char *r_desc = NULL;
        SPA_POD_OBJECT_FOREACH(obj, prop) {
            if (prop->key == SPA_PARAM_ROUTE_index) {
                (void)spa_pod_get_int(&prop->value, &r_idx);
            } else if (prop->key == SPA_PARAM_ROUTE_device) {
                (void)spa_pod_get_int(&prop->value, &r_dev);
            } else if (prop->key == SPA_PARAM_ROUTE_direction) {
                (void)spa_pod_get_id(&prop->value, &r_dir);
            } else if (prop->key == SPA_PARAM_ROUTE_available) {
                (void)spa_pod_get_id(&prop->value, &r_avail);
            } else if (prop->key == SPA_PARAM_ROUTE_name) {
                (void)spa_pod_get_string(&prop->value, &r_name);
            } else if (prop->key == SPA_PARAM_ROUTE_description) {
                (void)spa_pod_get_string(&prop->value, &r_desc);
            }
        }
        if (r_idx < 0) return;
        AudioRoute *r = NULL;
        for (AudioRoute *cur = dev->routes; cur; cur = cur->next) {
            if (cur->index == r_idx && cur->device == r_dev) {
                r = cur;
                break;
            }
        }
        if (!r) {
            r = (AudioRoute *)calloc(1, sizeof(AudioRoute));
            if (!r) return;
            r->index = r_idx;
            r->device = r_dev;
            AudioRoute **pp = &dev->routes;
            while (*pp) pp = &(*pp)->next;
            *pp = r;
        }
        r->direction = r_dir;
        r->available = r_avail;
        replace_str(&r->name, r_name);
        replace_str(&r->description, r_desc);
        sync_device_active_routes(dev);
        schedule_audio_emit(dev->app);
        return;
    }

    if (id == SPA_PARAM_Route) {
        if (!dev->has_active_route_seq || dev->active_route_seq != seq) {
            free_audio_active_routes(dev->active_routes);
            dev->active_routes = NULL;
            dev->active_route_seq = seq;
            dev->has_active_route_seq = true;
        }
        int32_t r_idx = -1;
        int32_t r_dev = 0;
        SPA_POD_OBJECT_FOREACH(obj, prop) {
            if (prop->key == SPA_PARAM_ROUTE_index) {
                (void)spa_pod_get_int(&prop->value, &r_idx);
            } else if (prop->key == SPA_PARAM_ROUTE_device) {
                (void)spa_pod_get_int(&prop->value, &r_dev);
            }
        }
        if (r_idx < 0) return;
        bool exists = false;
        for (AudioActiveRoute *ar = dev->active_routes; ar; ar = ar->next) {
            if (ar->index == r_idx && ar->device == r_dev) {
                exists = true;
                break;
            }
        }
        if (!exists) {
            AudioActiveRoute *ar = (AudioActiveRoute *)calloc(1, sizeof(AudioActiveRoute));
            if (ar) {
                ar->index = r_idx;
                ar->device = r_dev;
                ar->next = dev->active_routes;
                dev->active_routes = ar;
            }
        }
        sync_device_active_routes(dev);
        schedule_audio_emit(dev->app);
    }
}

static const struct pw_device_events g_audio_device_events = {
    PW_VERSION_DEVICE_EVENTS,
    .info = on_audio_device_info,
    .param = on_audio_device_param,
};

static void on_audio_device_proxy_removed(void *data) {
    AudioDevice *dev = (AudioDevice *)data;
    if (dev->proxy) pw_proxy_destroy(dev->proxy);
}

static void on_audio_device_proxy_destroy(void *data) {
    AudioDevice *dev = (AudioDevice *)data;
    App *app = dev->app;
    spa_hook_remove(&dev->device_listener);
    spa_hook_remove(&dev->proxy_listener);
    dev->proxy = NULL;

    AudioDevice **pp = &app->audio_devices;
    while (*pp) {
        if (*pp == dev) {
            *pp = dev->next;
            break;
        }
        pp = &(*pp)->next;
    }
    free(dev->name);
    free(dev->description);
    free(dev->api);
    free(dev->active_profile_name);
    free_audio_profiles(dev->profiles);
    free_audio_routes(dev->routes);
    free_audio_active_routes(dev->active_routes);
    free(dev);
    schedule_audio_emit(app);
}

static const struct pw_proxy_events g_audio_device_proxy_events = {
    PW_VERSION_PROXY_EVENTS,
    .removed = on_audio_device_proxy_removed,
    .destroy = on_audio_device_proxy_destroy,
};

static void emit_audio_cards_array(FILE *out, const App *app) {
    fputc('[', out);
    bool first_dev = true;
    for (const AudioDevice *d = app->audio_devices; d; d = d->next) {
        if (!first_dev) fputc(',', out);
        first_dev = false;
        bool is_bt = (d->api && strcmp(d->api, "bluez5") == 0);
        fprintf(out, "{\"id\":%u,\"name\":", d->id);
        print_json_str(out, d->name);
        fputs(",\"description\":", out);
        print_json_str(out, d->description);
        fputs(",\"api\":", out);
        print_json_str(out, d->api);
        fprintf(out, ",\"isBluetooth\":%s,\"activeProfileIndex\":%d,\"activeProfileName\":",
                is_bt ? "true" : "false",
                d->has_active_profile ? d->active_profile_index : -1);
        print_json_str(out, d->active_profile_name);

        fputs(",\"profiles\":[", out);
        bool first_p = true;
        for (const AudioProfile *p = d->profiles; p; p = p->next) {
            if (!first_p) fputc(',', out);
            first_p = false;
            fprintf(out, "{\"index\":%d,\"name\":", p->index);
            print_json_str(out, p->name);
            fputs(",\"description\":", out);
            print_json_str(out, p->description);
            fputs(",\"available\":", out);
            print_json_str(out, spa_avail_str(p->available));
            fputc('}', out);
        }
        fputs("],\"routes\":[", out);
        bool first_r = true;
        for (const AudioRoute *r = d->routes; r; r = r->next) {
            if (!first_r) fputc(',', out);
            first_r = false;
            fprintf(out, "{\"index\":%d,\"name\":", r->index);
            print_json_str(out, r->name);
            fputs(",\"description\":", out);
            print_json_str(out, r->description);
            fputs(",\"direction\":", out);
            print_json_str(out, spa_dir_str(r->direction));
            fprintf(out, ",\"device\":%d,\"available\":", r->device);
            print_json_str(out, spa_avail_str(r->available));
            fprintf(out, ",\"active\":%s}", r->active ? "true" : "false");
        }
        fputs("]}", out);
    }
    fputc(']', out);
}

static void emit_audio_cards(App *app) {
    if (!app) return;
    fputs("{\"event\":\"audio-cards\",\"cards\":", stdout);
    emit_audio_cards_array(stdout, app);
    fputs("}\n", stdout);
    fflush(stdout);
}

static void audio_set_default_node(App *app, const char *args,
                                   AudioNodeKind kind, const char *meta_key) {
    if (!app || !app->audio_meta_proxy || !args) return;
    while (*args == ' ' || *args == '\t') args++;
    if (!*args) return;

    char target[256];
    size_t len = strlen(args);
    while (len > 0 && (args[len - 1] == ' ' || args[len - 1] == '\t' || args[len - 1] == '\r')) {
        len--;
    }
    if (len == 0 || len >= sizeof(target)) return;
    memcpy(target, args, len);
    target[len] = '\0';

    const char *node_name = target;
    AudioNode *node = find_audio_node_by_target(app, target);
    if (node) {
        if (node->kind != kind) return;
        if (node->name && node->name[0]) node_name = node->name;
    }

    char escaped[512];
    if (!json_escape_buf(escaped, sizeof(escaped), node_name)) return;
    char json_val[540];
    int n = snprintf(json_val, sizeof(json_val), "{\"name\":\"%s\"}", escaped);
    if (n <= 0 || (size_t)n >= sizeof(json_val)) return;

    pw_metadata_set_property((struct pw_metadata *)app->audio_meta_proxy,
                             PW_ID_CORE, meta_key, "Spa:String:JSON", json_val);
}

static void audio_move_node(App *app, const char *args,
                            AudioNodeKind stream_kind, AudioNodeKind dest_kind) {
    if (!app || !app->audio_meta_proxy || !args) return;
    char stream_arg[256];
    char dest_arg[256];
    if (!split_two_args(args, stream_arg, sizeof(stream_arg), dest_arg, sizeof(dest_arg))) {
        return;
    }

    AudioNode *stream = find_audio_node_by_target(app, stream_arg);
    if (!stream || stream->kind != stream_kind) return;

    AudioNode *dest = find_audio_node_by_target(app, dest_arg);
    if (dest && dest->kind != dest_kind) return;

    const char *dest_val = (dest && dest->name && dest->name[0]) ? dest->name : dest_arg;
    char escaped[512];
    if (!json_escape_buf(escaped, sizeof(escaped), dest_val)) return;
    char json_val[520];
    int n = snprintf(json_val, sizeof(json_val), "\"%s\"", escaped);
    if (n <= 0 || (size_t)n >= sizeof(json_val)) return;

    pw_metadata_set_property((struct pw_metadata *)app->audio_meta_proxy,
                             stream->id, "target.object", "Spa:String:JSON", json_val);
}

static void audio_set_card_profile(App *app, const char *args) {
    if (!app || !args) return;
    char dev_arg[256];
    char prof_arg[256];
    if (!split_two_args(args, dev_arg, sizeof(dev_arg), prof_arg, sizeof(prof_arg))) {
        return;
    }

    AudioDevice *dev = find_audio_device_by_target(app, dev_arg);
    if (!dev || !dev->proxy) return;

    int32_t prof_idx = -1;
    if (!parse_i32(prof_arg, &prof_idx) || prof_idx < 0) {
        for (const AudioProfile *p = dev->profiles; p; p = p->next) {
            if (p->name && strcmp(p->name, prof_arg) == 0) {
                prof_idx = p->index;
                break;
            }
        }
    }
    if (prof_idx < 0) return;

    uint8_t buf[256];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    struct spa_pod *param = spa_pod_builder_add_object(
        &b, SPA_TYPE_OBJECT_ParamProfile, SPA_PARAM_Profile,
        SPA_PARAM_PROFILE_index, SPA_POD_Int(prof_idx),
        SPA_PARAM_PROFILE_save, SPA_POD_Bool(true));
    if (!param) return;

    pw_device_set_param((struct pw_device *)dev->proxy, SPA_PARAM_Profile, 0, param);
}

static void audio_set_port(App *app, const char *args) {
    if (!app || !args) return;
    char dev_arg[256];
    char route_arg[256];
    if (!split_two_args(args, dev_arg, sizeof(dev_arg), route_arg, sizeof(route_arg))) {
        return;
    }

    AudioDevice *dev = find_audio_device_by_target(app, dev_arg);
    if (!dev || !dev->proxy) return;

    const AudioRoute *route = NULL;
    int32_t r_idx = -1;
    if (parse_i32(route_arg, &r_idx) && r_idx >= 0) {
        for (const AudioRoute *r = dev->routes; r; r = r->next) {
            if (r->index == r_idx) {
                route = r;
                break;
            }
        }
    }
    if (!route) {
        for (const AudioRoute *r = dev->routes; r; r = r->next) {
            if (r->name && strcmp(r->name, route_arg) == 0) {
                route = r;
                break;
            }
        }
    }
    if (!route) return;

    uint8_t buf[256];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    struct spa_pod *param = spa_pod_builder_add_object(
        &b, SPA_TYPE_OBJECT_ParamRoute, SPA_PARAM_Route,
        SPA_PARAM_ROUTE_index, SPA_POD_Int(route->index),
        SPA_PARAM_ROUTE_device, SPA_POD_Int(route->device),
        SPA_PARAM_ROUTE_save, SPA_POD_Bool(true));
    if (!param) return;

    pw_device_set_param((struct pw_device *)dev->proxy, SPA_PARAM_Route, 0, param);
}

/* ---------- Phase C: Mic Level Meter & Filter-Chain Toggles ---------- */

#define MIC_METER_MIN_INTERVAL_MS 50LL

static int64_t now_monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000LL);
}

static double audio_sqrt(double x) {
    if (x <= 0.0) return 0.0;
    double g = x > 1.0 ? x : 1.0;
    for (int i = 0; i < 24; i++) {
        double next = 0.5 * (g + x / g);
        double diff = next - g;
        if (diff < 0.0) diff = -diff;
        g = next;
        if (diff <= 1e-9 * g) break;
    }
    return g;
}

/* libm-free log2 approximation (accurate to ~0.01, ample for a level meter). */
static float audio_log2f(float x) {
    if (!(x > 0.0f)) return -100.0f;
    uint32_t bits;
    memcpy(&bits, &x, sizeof(bits));
    int e = (int)((bits >> 23) & 0xffu) - 127;
    bits = (bits & 0x007fffffu) | 0x3f800000u;
    float m;
    memcpy(&m, &bits, sizeof(m));
    return (float)e + (-0.34484843f * m + 2.02466578f) * m - 0.67487759f;
}

static void on_mic_meter_param_changed(void *userdata, uint32_t id, const struct spa_pod *param) {
    App *app = (App *)userdata;
    if (!app || !param || id != SPA_PARAM_Format) return;
    struct spa_audio_info info;
    memset(&info, 0, sizeof(info));
    if (spa_format_parse(param, &info.media_type, &info.media_subtype) < 0) return;
    if (info.media_type != SPA_MEDIA_TYPE_audio || info.media_subtype != SPA_MEDIA_SUBTYPE_raw) return;
    if (spa_format_audio_raw_parse(param, &info.info.raw) < 0) return;
    app->mic_meter_format = info.info.raw.format;
}

static void on_mic_meter_process(void *userdata) {
    App *app = (App *)userdata;
    if (!app || !app->mic_meter_stream) return;

    struct pw_buffer *b = pw_stream_dequeue_buffer(app->mic_meter_stream);
    if (!b) return;

    double sum_sq = 0.0;
    size_t valid_count = 0;
    struct spa_buffer *buf = b->buffer;
    if (buf && buf->n_datas > 0) {
        struct spa_data *d = &buf->datas[0];
        if (d->data != NULL && d->chunk != NULL && d->maxsize > 0 &&
            d->chunk->size > 0 && d->chunk->offset < d->maxsize) {
            uint32_t offset = d->chunk->offset;
            uint32_t size = d->chunk->size;
            uint32_t avail = d->maxsize - offset;
            if (size > avail) size = avail;
            const uint8_t *bytes = (const uint8_t *)d->data + offset;
            if (app->mic_meter_format == SPA_AUDIO_FORMAT_S16) {
                size_t count = size / sizeof(int16_t);
                for (size_t i = 0; i < count; i++) {
                    int16_t s = 0;
                    memcpy(&s, bytes + i * sizeof(int16_t), sizeof(int16_t));
                    double v = (double)s / 32768.0;
                    sum_sq += v * v;
                    valid_count++;
                }
            } else {
                size_t count = size / sizeof(float);
                for (size_t i = 0; i < count; i++) {
                    float v = 0.0f;
                    memcpy(&v, bytes + i * sizeof(float), sizeof(float));
                    if (!(v == v) || (v - v) != 0.0f) continue;
                    if (v > 1.5f || v < -1.5f) continue;
                    if (v > 1.0f) v = 1.0f;
                    if (v < -1.0f) v = -1.0f;
                    sum_sq += (double)v * (double)v;
                    valid_count++;
                }
            }
        }
    }
    pw_stream_queue_buffer(app->mic_meter_stream, b);

    app->mic_meter_sum_sq += sum_sq;
    app->mic_meter_count += valid_count;

    /* Integrate RMS over a whole emit window (not per quantum) so 20 Hz sampling does not alias
     * the per-buffer ripple of speech, then map to a perceptual dB scale (-60..0 dBFS). */
    int64_t now_ms = now_monotonic_ms();
    if (app->mic_meter_last_emit_ms == 0 && app->mic_meter_window_start_ms == 0) {
        app->mic_meter_window_start_ms = now_ms;
    }
    if (now_ms - app->mic_meter_window_start_ms < MIC_METER_MIN_INTERVAL_MS) return;
    app->mic_meter_window_start_ms = now_ms;

    float rms = app->mic_meter_count > 0
                    ? (float)audio_sqrt(app->mic_meter_sum_sq / (double)app->mic_meter_count)
                    : 0.0f;
    app->mic_meter_sum_sq = 0.0;
    app->mic_meter_count = 0;
    if (!(rms == rms) || (rms - rms) != 0.0f || rms < 0.0f) rms = 0.0f;
    if (rms > 1.0f) rms = 1.0f;

    float level = 0.0f;
    if (rms > 0.001f) {
        level = (6.0206f * audio_log2f(rms) + 60.0f) / 60.0f;
        if (level < 0.0f) level = 0.0f;
        if (level > 1.0f) level = 1.0f;
    }
    float alpha = level > app->mic_meter_ema ? 0.7f : 0.3f;
    app->mic_meter_ema += (level - app->mic_meter_ema) * alpha;
    if (app->mic_meter_ema < 0.01f) app->mic_meter_ema = 0.0f;

    int pct = (int)(app->mic_meter_ema * 100.0f + 0.5f);
    if (pct < 0) pct = 0;
    if (pct > 100) pct = 100;

    if (pct != app->mic_meter_last_pct) {
        app->mic_meter_last_pct = pct;
        app->mic_meter_last_emit_ms = now_ms;
        fprintf(stdout, "{\"event\":\"audio-mic-level\",\"level\":%.2f}\n", (double)pct / 100.0);
        fflush(stdout);
    }
}

static const struct pw_stream_events g_mic_meter_events = {
    PW_VERSION_STREAM_EVENTS,
    .param_changed = on_mic_meter_param_changed,
    .process = on_mic_meter_process,
};

static void audio_stop_mic_meter(App *app) {
    if (!app) return;
    if (app->mic_meter_stream) {
        spa_hook_remove(&app->mic_meter_listener);
        pw_stream_destroy(app->mic_meter_stream);
        app->mic_meter_stream = NULL;
    }
    app->mic_meter_last_pct = -1;
    app->mic_meter_last_emit_ms = 0;
    app->mic_meter_ema = 0.0f;
    app->mic_meter_sum_sq = 0.0;
    app->mic_meter_count = 0;
    app->mic_meter_window_start_ms = 0;
}

static void audio_start_mic_meter(App *app, const char *target) {
    if (!app || !app->core) return;
    audio_stop_mic_meter(app);

    while (target && (*target == ' ' || *target == '\t')) target++;
    if (target && target[0] == '\0') target = NULL;

    struct pw_properties *props = pw_properties_new(
        PW_KEY_MEDIA_TYPE, "Audio",
        PW_KEY_MEDIA_CATEGORY, "Capture",
        PW_KEY_MEDIA_ROLE, "DSP",
        PW_KEY_NODE_NAME, "sauce-audio-mic-meter",
        NULL);
    if (!props) return;
    if (target) {
        pw_properties_set(props, PW_KEY_TARGET_OBJECT, target);
    }

    struct pw_stream *stream = pw_stream_new(app->core, "sauce-audio-mic-meter", props);
    if (!stream) return;

    app->mic_meter_stream = stream;
    app->mic_meter_last_pct = -1;
    app->mic_meter_last_emit_ms = 0;
    pw_stream_add_listener(stream, &app->mic_meter_listener, &g_mic_meter_events, app);

    uint8_t pod_buf[256];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(pod_buf, sizeof(pod_buf));
    struct spa_audio_info_raw info = SPA_AUDIO_INFO_RAW_INIT(
        .format = SPA_AUDIO_FORMAT_F32,
        .channels = 1,
        .rate = 48000);
    const struct spa_pod *params[1];
    params[0] = spa_format_audio_raw_build(&b, SPA_PARAM_EnumFormat, &info);

    if (!params[0] ||
        pw_stream_connect(stream,
                          PW_DIRECTION_INPUT,
                          PW_ID_ANY,
                          PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS,
                          params, 1) < 0) {
        audio_stop_mic_meter(app);
    }
}

static void emit_audio_filter_state(App *app) {
    if (!app) return;
    fprintf(stdout,
            "{\"event\":\"audio-filter-state\",\"mono\":%s,\"rnnoise\":%s}\n",
            app->mono_module ? "true" : "false",
            app->rnnoise_module ? "true" : "false");
    fflush(stdout);
}

static void audio_set_mono(App *app, const char *arg) {
    if (!app || !app->context || !arg) return;
    while (*arg == ' ' || *arg == '\t') arg++;
    bool enable = (strcmp(arg, "1") == 0);
    bool disable = (strcmp(arg, "0") == 0);
    if (!enable && !disable) return;

    bool was_enabled = (app->mono_module != NULL);
    if (enable && !app->mono_module) {
        static const char *const mono_args =
            "{ "
            "node.description = \"Sauce Mono Output\" "
            "media.name = \"Sauce Mono Output\" "
            "filter.graph = { "
            "  nodes = [ { type = builtin name = copy label = copy } ] "
            "} "
            "audio.channels = 1 "
            "audio.position = [ MONO ] "
            "capture.props = { "
            "  node.name = \"effect_input.sauce_mono\" "
            "  media.class = Audio/Sink "
            "  audio.channels = 1 "
            "  audio.position = [ MONO ] "
            "} "
            "playback.props = { "
            "  node.name = \"effect_output.sauce_mono\" "
            "  node.passive = true "
            "  audio.channels = 1 "
            "  audio.position = [ MONO ] "
            "} "
            "}";
        app->mono_module = pw_context_load_module(
            app->context, "libpipewire-module-filter-chain", mono_args, NULL);
    } else if (disable && app->mono_module) {
        pw_impl_module_destroy(app->mono_module);
        app->mono_module = NULL;
    }

    bool is_enabled = (app->mono_module != NULL);
    if (is_enabled != was_enabled || (enable && !is_enabled)) {
        emit_audio_filter_state(app);
    }
}

static void audio_set_rnnoise(App *app, const char *arg) {
    if (!app || !app->context || !arg) return;
    while (*arg == ' ' || *arg == '\t') arg++;

    char flag[16] = {0};
    char plugin_path[PATH_MAX] = {0};
    bool has_path = split_two_args(arg, flag, sizeof(flag), plugin_path, sizeof(plugin_path));
    if (!has_path) {
        size_t flen = strlen(arg);
        if (flen == 0 || flen >= sizeof(flag)) return;
        memcpy(flag, arg, flen + 1);
    }

    bool enable = (strcmp(flag, "1") == 0);
    bool disable = (strcmp(flag, "0") == 0);
    if (!enable && !disable) return;

    bool was_enabled = (app->rnnoise_module != NULL);
    if (enable && !app->rnnoise_module) {
        const char *raw_path = has_path ? plugin_path : "librnnoise_ladspa.so";
        char esc_path[PATH_MAX * 2];
        if (!json_escape_buf(esc_path, sizeof(esc_path), raw_path)) {
            emit_audio_filter_state(app);
            return;
        }
        char rnnoise_args[PATH_MAX * 2 + 512];
        int n = snprintf(
            rnnoise_args, sizeof(rnnoise_args),
            "{ "
            "node.description = \"Sauce Noise Canceling Source\" "
            "media.name = \"Sauce Noise Canceling Source\" "
            "filter.graph = { "
            "  nodes = [ { "
            "    type = ladspa "
            "    name = rnnoise "
            "    plugin = \"%s\" "
            "    label = noise_suppressor_mono "
            "    control = { \"VAD Threshold (%%)\" = 50.0 } "
            "  } ] "
            "} "
            "capture.props = { "
            "  node.name = \"effect_input.sauce_rnnoise\" "
            "  node.passive = true "
            "  audio.rate = 48000 "
            "} "
            "playback.props = { "
            "  node.name = \"effect_output.sauce_rnnoise\" "
            "  media.class = Audio/Source "
            "  audio.rate = 48000 "
            "} "
            "}",
            esc_path);
        if (n > 0 && (size_t)n < sizeof(rnnoise_args)) {
            app->rnnoise_module = pw_context_load_module(
                app->context, "libpipewire-module-filter-chain", rnnoise_args, NULL);
        }
    } else if (disable && app->rnnoise_module) {
        pw_impl_module_destroy(app->rnnoise_module);
        app->rnnoise_module = NULL;
    }

    bool is_enabled = (app->rnnoise_module != NULL);
    if (is_enabled != was_enabled || (enable && !is_enabled)) {
        emit_audio_filter_state(app);
    }
}

/* ---------- Registry & Core Events ---------- */

static void on_registry_global(void *data, uint32_t id, uint32_t permissions,
                               const char *type, uint32_t version,
                               const struct spa_dict *props) {
    (void)permissions;
    App *app = (App *)data;
    if (!type || !props) return;

    if (strcmp(type, PW_TYPE_INTERFACE_Metadata) == 0) {
        const char *mname = spa_dict_lookup(props, "metadata.name");
        if (mname && strcmp(mname, "default") == 0 && !app->audio_meta_proxy) {
            uint32_t bind_ver = version < PW_VERSION_METADATA ? version : PW_VERSION_METADATA;
            struct pw_proxy *proxy = (struct pw_proxy *)pw_registry_bind(
                app->registry, id, type, bind_ver, 0);
            if (!proxy) return;
            app->audio_meta_proxy = proxy;
            app->audio_meta_id = id;
            pw_proxy_add_object_listener(proxy, &app->audio_meta_listener,
                                         &g_audio_metadata_events, app);
            pw_proxy_add_listener(proxy, &app->audio_meta_proxy_listener,
                                  &g_audio_meta_proxy_events, app);
        }
        return;
    }

    if (strcmp(type, PW_TYPE_INTERFACE_Device) == 0) {
        const char *mclass = spa_dict_lookup(props, PW_KEY_MEDIA_CLASS);
        const char *api = spa_dict_lookup(props, PW_KEY_DEVICE_API);
        bool is_audio_class = mclass && strncmp(mclass, "Audio/", 6) == 0;
        bool is_video_api = api && (strcmp(api, "v4l2") == 0 || strcmp(api, "libcamera") == 0);
        if (!is_audio_class && is_video_api) return;
        if (find_audio_device(app, id) != NULL) return;
        uint32_t bind_ver = version < PW_VERSION_DEVICE ? version : PW_VERSION_DEVICE;
        struct pw_proxy *proxy = (struct pw_proxy *)pw_registry_bind(
            app->registry, id, type, bind_ver, 0);
        if (!proxy) return;

        AudioDevice *dev = (AudioDevice *)calloc(1, sizeof(AudioDevice));
        if (!dev) {
            pw_proxy_destroy(proxy);
            return;
        }
        dev->app = app;
        dev->id = id;
        dev->proxy = proxy;
        dev->active_profile_index = -1;
        update_audio_device_props(dev, props);

        dev->next = app->audio_devices;
        app->audio_devices = dev;

        pw_proxy_add_object_listener(proxy, &dev->device_listener,
                                     &g_audio_device_events, dev);
        pw_proxy_add_listener(proxy, &dev->proxy_listener,
                              &g_audio_device_proxy_events, dev);

        uint32_t param_ids[] = {
            SPA_PARAM_Profile,
            SPA_PARAM_EnumProfile,
            SPA_PARAM_Route,
            SPA_PARAM_EnumRoute,
        };
        pw_device_subscribe_params((struct pw_device *)proxy, param_ids, 4);
        schedule_audio_emit(app);
        return;
    }

    if (strcmp(type, PW_TYPE_INTERFACE_Node) == 0) {
        AudioNodeKind audio_kind;
        if (classify_audio_node(props, &audio_kind)) {
            if (find_audio_node(app, id) != NULL) return;
            uint32_t bind_ver = version < PW_VERSION_NODE ? version : PW_VERSION_NODE;
            struct pw_proxy *proxy = (struct pw_proxy *)pw_registry_bind(
                app->registry, id, type, bind_ver, 0);
            if (!proxy) return;

            AudioNode *anode = (AudioNode *)calloc(1, sizeof(AudioNode));
            if (!anode) {
                pw_proxy_destroy(proxy);
                return;
            }
            anode->app = app;
            anode->id = id;
            anode->kind = audio_kind;
            anode->proxy = proxy;
            update_audio_node_props(anode, props);

            anode->next = app->audio_nodes;
            app->audio_nodes = anode;

            pw_proxy_add_object_listener(proxy, &anode->node_listener,
                                         &g_audio_node_events, anode);
            pw_proxy_add_listener(proxy, &anode->proxy_listener,
                                  &g_audio_node_proxy_events, anode);

            uint32_t param_ids[] = { SPA_PARAM_Props };
            pw_node_subscribe_params((struct pw_node *)proxy, param_ids, 1);
            schedule_audio_emit(app);
            return;
        }

        VideoNodeKind kind;
        if (!classify_video_node(props, &kind)) return;
        if (find_node(app, id) != NULL) return;

        uint32_t bind_ver = version < PW_VERSION_NODE ? version : PW_VERSION_NODE;
        struct pw_proxy *proxy = (struct pw_proxy *)pw_registry_bind(
            app->registry, id, type, bind_ver, 0);
        if (!proxy) return;

        VideoNode *node = (VideoNode *)calloc(1, sizeof(VideoNode));
        if (!node) {
            pw_proxy_destroy(proxy);
            return;
        }
        node->app = app;
        node->id = id;
        node->kind = kind;
        node->state = PW_NODE_STATE_SUSPENDED;
        node->proxy = proxy;
        update_node_props(node, props);

        node->next = app->nodes;
        app->nodes = node;

        pw_proxy_add_object_listener(proxy, &node->node_listener, &g_node_events, node);
        pw_proxy_add_listener(proxy, &node->proxy_listener, &g_node_proxy_events, node);

        /* Enforce active camera/screen pause or kill-guard if links arrived before this node */
        if (app->camera_blocked || app->camera_kill_guard || app->screen_blocked) {
            VideoLink *l = app->links;
            while (l) {
                VideoLink *next = l->next;
                if (l->output_node_id == id || l->input_node_id == id) {
                    (void)enforce_block_on_link(app, l);
                }
                l = next;
            }
        }
        return;
    }

    if (strcmp(type, PW_TYPE_INTERFACE_Link) == 0) {
        const char *out_s = spa_dict_lookup(props, PW_KEY_LINK_OUTPUT_NODE);
        const char *in_s = spa_dict_lookup(props, PW_KEY_LINK_INPUT_NODE);
        const char *out_port_s = spa_dict_lookup(props, PW_KEY_LINK_OUTPUT_PORT);
        const char *in_port_s = spa_dict_lookup(props, PW_KEY_LINK_INPUT_PORT);
        uint32_t out_id = 0, in_id = 0, out_port = 0, in_port = 0;
        if (!parse_u32(out_s, &out_id) || !parse_u32(in_s, &in_id)) return;
        (void)parse_u32(out_port_s, &out_port);
        (void)parse_u32(in_port_s, &in_port);
        if (out_id && in_id && !find_audio_link(app, id)) {
            AudioLink *al = (AudioLink *)calloc(1, sizeof(AudioLink));
            if (al) {
                al->id = id;
                al->output_node_id = out_id;
                al->input_node_id = in_id;
                al->next = app->audio_links;
                app->audio_links = al;
                schedule_audio_emit(app);
            }
        }
        /* Ignore links unrelated to tracked video nodes (0% audio churn) */
        if (!find_node(app, out_id) && !find_node(app, in_id)) return;
        if (find_link(app, id) != NULL) return;

        uint32_t bind_ver = version < PW_VERSION_LINK ? version : PW_VERSION_LINK;
        struct pw_proxy *proxy = (struct pw_proxy *)pw_registry_bind(
            app->registry, id, type, bind_ver, 0);
        if (!proxy) return;

        VideoLink *link = (VideoLink *)calloc(1, sizeof(VideoLink));
        if (!link) {
            pw_proxy_destroy(proxy);
            return;
        }
        link->app = app;
        link->id = id;
        link->output_node_id = out_id;
        link->output_port_id = out_port;
        link->input_node_id = in_id;
        link->input_port_id = in_port;
        link->state = PW_LINK_STATE_INIT;
        link->proxy = proxy;

        link->next = app->links;
        app->links = link;

        pw_proxy_add_object_listener(proxy, &link->link_listener, &g_link_events, link);
        pw_proxy_add_listener(proxy, &link->proxy_listener, &g_link_proxy_events, link);

        if (enforce_block_on_link(app, link)) {
            schedule_emit(app);
        }
    }
}

static void on_registry_global_remove(void *data, uint32_t id) {
    App *app = (App *)data;
    for (AudioLink **pp = &app->audio_links; *pp; pp = &(*pp)->next) {
        if ((*pp)->id == id) {
            AudioLink *dead = *pp;
            *pp = dead->next;
            free(dead);
            schedule_audio_emit(app);
            break;
        }
    }
    if (app->audio_meta_proxy && app->audio_meta_id == id) {
        pw_proxy_destroy(app->audio_meta_proxy);
        return;
    }
    AudioDevice *ad = find_audio_device(app, id);
    if (ad && ad->proxy) {
        pw_proxy_destroy(ad->proxy);
        return;
    }
    AudioNode *an = find_audio_node(app, id);
    if (an && an->proxy) {
        pw_proxy_destroy(an->proxy);
        return;
    }
    VideoNode *n = find_node(app, id);
    if (n && n->proxy) {
        pw_proxy_destroy(n->proxy);
        return;
    }
    VideoLink *l = find_link(app, id);
    if (l && l->proxy) {
        pw_proxy_destroy(l->proxy);
    }
}

static const struct pw_registry_events g_registry_events = {
    PW_VERSION_REGISTRY_EVENTS,
    .global = on_registry_global,
    .global_remove = on_registry_global_remove,
};

static void on_core_done(void *data, uint32_t id, int seq) {
    App *app = (App *)data;
    if (id == PW_ID_CORE && seq == app->initial_sync_seq && !app->synced) {
        app->synced = true;
        emit_privacy_snapshot(app, true);
    }
}

static void on_core_error(void *data, uint32_t id, int seq, int res, const char *message) {
    (void)seq;
    (void)res;
    (void)message;
    App *app = (App *)data;
    if (id == PW_ID_CORE) {
        /* PipeWire daemon disconnected/restarted — exit cleanly so supervisor reconnects */
        app->exit_code = 1;
        app->quitting = true;
        pw_main_loop_quit(app->loop);
    }
}

static const struct pw_core_events g_core_events = {
    PW_VERSION_CORE_EVENTS,
    .done = on_core_done,
    .error = on_core_error,
};

/* ---------- Stdin & Signals ---------- */

static void on_signal(void *data, int signal_number) {
    (void)signal_number;
    App *app = (App *)data;
    app->quitting = true;
    pw_main_loop_quit(app->loop);
}

static void kill_camera_shares(App *app) {
    if (!app) return;
    app->camera_blocked = false;
    app->camera_kill_guard = true;

    /* 1. Terminate active PipeWire camera links AND their consumer Stream/Input/Video nodes */
    if (app->registry) {
        VideoLink *l = app->links;
        while (l) {
            VideoLink *next = l->next;
            VideoNode *out_n = find_node(app, l->output_node_id);
            VideoNode *in_n = find_node(app, l->input_node_id);
            if (out_n && out_n->kind == NODE_KIND_CAMERA) {
                uint32_t link_id = l->id;
                uint32_t consumer_id = (in_n && in_n->kind == NODE_KIND_CONSUMER) ? in_n->id : 0;
                pw_registry_destroy(app->registry, link_id);
                if (consumer_id != 0) {
                    pw_registry_destroy(app->registry, consumer_id);
                }
            }
            l = next;
        }
    }

    /* 2. Terminate any previously paused PipeWire camera consumers and clear saved links */
    BlockedLink **pp = &app->blocked_links;
    while (*pp) {
        BlockedLink *bl = *pp;
        if (bl->source_kind == NODE_KIND_CAMERA) {
            *pp = bl->next;
            if (app->registry && find_node(app, bl->input_node_id)) {
                pw_registry_destroy(app->registry, bl->input_node_id);
            }
            free_blocked_link(bl);
        } else {
            pp = &bl->next;
        }
    }

    /* 3. Terminate safe isolated Chromium/Electron V4L2 video capture utility subprocesses
     *    and immediately claim the V4L2 capture queue lock for 3s so browser auto-respawn
     *    hits -EBUSY and cleanly ends the tab's MediaStreamTrack instead of restarting capture. */
    terminate_safe_v4l2_helpers(app);
    start_v4l2_lock_capture(app);
    arm_timer_ms(app, app->kill_guard_timer, KILL_GUARD_MS);

    scan_v4l2_proc_holders(app);
    emit_privacy_snapshot(app, true);
}

static void handle_stdin_line(App *app, char *line) {
    size_t len = strlen(line);
    while (len > 0 && (line[len - 1] == '\r' || line[len - 1] == ' ' || line[len - 1] == '\t')) {
        line[--len] = '\0';
    }
    while (*line == ' ' || *line == '\t') line++;
    if (strcmp(line, "quit") == 0) {
        app->quitting = true;
        pw_main_loop_quit(app->loop);
    } else if (strcmp(line, "refresh") == 0) {
        scan_v4l2_proc_holders(app);
        emit_privacy_snapshot(app, true);
    } else if (strcmp(line, "block-camera") == 0) {
        set_kind_blocked(app, NODE_KIND_CAMERA, true);
    } else if (strcmp(line, "unblock-camera") == 0) {
        set_kind_blocked(app, NODE_KIND_CAMERA, false);
    } else if (strcmp(line, "kill-camera") == 0) {
        kill_camera_shares(app);
    } else if (strcmp(line, "block-screen") == 0) {
        set_kind_blocked(app, NODE_KIND_SCREEN, true);
    } else if (strcmp(line, "unblock-screen") == 0) {
        set_kind_blocked(app, NODE_KIND_SCREEN, false);
    } else if (strcmp(line, "audio-refresh") == 0) {
        emit_audio_snapshot(app);
    } else if (strcmp(line, "audio-subscribe") == 0) {
        app->audio_subscribed = true;
        app->audio_emit_pending = false;
        arm_timer_ms(app, app->audio_emit_timer, 0);
        emit_audio_snapshot(app);
    } else if (strcmp(line, "audio-unsubscribe") == 0) {
        app->audio_subscribed = false;
        app->audio_emit_pending = false;
        arm_timer_ms(app, app->audio_emit_timer, 0);
    } else if (strcmp(line, "audio-list-cards") == 0) {
        emit_audio_cards(app);
    } else if (strncmp(line, "audio-set-volume ", 17) == 0) {
        audio_set_volume(app, line + 17);
    } else if (strncmp(line, "audio-set-mute ", 15) == 0) {
        audio_set_mute(app, line + 15);
    } else if (strncmp(line, "audio-set-default-sink ", 23) == 0) {
        audio_set_default_node(app, line + 23, AUDIO_KIND_SINK, "default.configured.audio.sink");
    } else if (strncmp(line, "audio-set-default-source ", 25) == 0) {
        audio_set_default_node(app, line + 25, AUDIO_KIND_SOURCE, "default.configured.audio.source");
    } else if (strncmp(line, "audio-move-stream ", 18) == 0) {
        audio_move_node(app, line + 18, AUDIO_KIND_STREAM, AUDIO_KIND_SINK);
    } else if (strncmp(line, "audio-move-recorder ", 20) == 0) {
        audio_move_node(app, line + 20, AUDIO_KIND_RECORDER, AUDIO_KIND_SOURCE);
    } else if (strncmp(line, "audio-set-card-profile ", 23) == 0) {
        audio_set_card_profile(app, line + 23);
    } else if (strncmp(line, "audio-set-port ", 15) == 0) {
        audio_set_port(app, line + 15);
    } else if (strcmp(line, "audio-start-mic-meter") == 0) {
        audio_start_mic_meter(app, NULL);
    } else if (strncmp(line, "audio-start-mic-meter ", 22) == 0) {
        audio_start_mic_meter(app, line + 22);
    } else if (strcmp(line, "audio-stop-mic-meter") == 0) {
        audio_stop_mic_meter(app);
    } else if (strncmp(line, "audio-set-mono ", 15) == 0) {
        audio_set_mono(app, line + 15);
    } else if (strncmp(line, "audio-set-rnnoise ", 18) == 0) {
        audio_set_rnnoise(app, line + 18);
    }
}

static void on_inotify_io(void *data, int fd, uint32_t mask) {
    App *app = (App *)data;
    if (mask & (SPA_IO_HUP | SPA_IO_ERR)) return;

    char buf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
    bool need_scan = false;

    for (;;) {
        ssize_t len = read(fd, buf, sizeof(buf));
        if (len < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (len == 0) break;

        const char *ptr = buf;
        while (ptr < buf + len) {
            const struct inotify_event *ev = (const struct inotify_event *)ptr;
            if (ev->wd == app->dev_wd) {
                if ((ev->mask & IN_CREATE) && ev->len > 0 && is_video_dev_name(ev->name)) {
                    char dev_path[320];
                    snprintf(dev_path, sizeof(dev_path), "/dev/%s", ev->name);
                    (void)inotify_add_watch(app->inotify_fd, dev_path,
                                            IN_OPEN | IN_CLOSE | IN_ATTRIB | IN_DELETE_SELF);
                    if (app->camera_blocked || app->camera_kill_guard) {
                        app->v4l2_needs_lock = true;
                    }
                    need_scan = true;
                }
            } else if (ev->mask & (IN_OPEN | IN_CLOSE | IN_DELETE_SELF)) {
                need_scan = true;
            }
            ptr += sizeof(struct inotify_event) + ev->len;
        }
    }

    if (need_scan) {
        /* Grab V4L2 queue lock the instant a terminated capture helper closes /dev/video* */
        if ((app->camera_blocked || app->camera_kill_guard) && app->v4l2_needs_lock) {
            if (!acquire_v4l2_locks(app)) {
                app->v4l2_retry_remaining = 0;
                arm_timer_ms(app, app->v4l2_retry_timer, 0);
            }
        }
        schedule_v4l2_scan(app);
    }
}

static void on_stdin_io(void *data, int fd, uint32_t mask) {
    App *app = (App *)data;
    if (mask & (SPA_IO_HUP | SPA_IO_ERR)) {
        app->quitting = true;
        pw_main_loop_quit(app->loop);
        return;
    }
    char chunk[256];
    for (;;) {
        ssize_t n = read(fd, chunk, sizeof(chunk));
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            app->quitting = true;
            pw_main_loop_quit(app->loop);
            return;
        }
        if (n == 0) {
            app->quitting = true;
            pw_main_loop_quit(app->loop);
            return;
        }
        for (ssize_t i = 0; i < n; i++) {
            char c = chunk[i];
            if (c == '\n') {
                app->stdin_buf[app->stdin_len] = '\0';
                handle_stdin_line(app, app->stdin_buf);
                app->stdin_len = 0;
                if (app->quitting) return;
            } else if (app->stdin_len + 1 < sizeof(app->stdin_buf)) {
                app->stdin_buf[app->stdin_len++] = c;
            }
        }
    }
}

int main(int argc, char *argv[]) {
    pid_t initial_ppid = getppid();
    (void)prctl(PR_SET_PDEATHSIG, SIGTERM);
    if (getppid() != initial_ppid) {
        return 0;
    }
    signal(SIGPIPE, SIG_IGN);

    pw_init(&argc, &argv);

    App app;
    memset(&app, 0, sizeof(app));
    app.inotify_fd = -1;
    app.dev_wd = -1;
    app.mic_meter_last_pct = -1;

    app.loop = pw_main_loop_new(NULL);
    if (!app.loop) {
        pw_deinit();
        return 1;
    }
    app.pwloop = pw_main_loop_get_loop(app.loop);

    app.sigterm_src = pw_loop_add_signal(app.pwloop, SIGTERM, on_signal, &app);
    app.sigint_src = pw_loop_add_signal(app.pwloop, SIGINT, on_signal, &app);
    app.debounce_timer = pw_loop_add_timer(app.pwloop, on_debounce_timer, &app);
    app.audio_emit_timer = pw_loop_add_timer(app.pwloop, on_audio_emit_timer, &app);
    app.v4l2_scan_timer = pw_loop_add_timer(app.pwloop, on_v4l2_scan_timer, &app);
    app.v4l2_retry_timer = pw_loop_add_timer(app.pwloop, on_v4l2_retry_timer, &app);
    app.kill_guard_timer = pw_loop_add_timer(app.pwloop, on_kill_guard_timer, &app);

    app.inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (app.inotify_fd >= 0) {
        app.dev_wd = inotify_add_watch(app.inotify_fd, "/dev", IN_CREATE);
        watch_v4l2_dev_nodes(&app);
        scan_v4l2_proc_holders(&app);
        app.inotify_src = pw_loop_add_io(app.pwloop, app.inotify_fd,
                                         SPA_IO_IN | SPA_IO_HUP | SPA_IO_ERR,
                                         false, on_inotify_io, &app);
    }

    struct stat sb;
    if (fstat(STDIN_FILENO, &sb) == 0 &&
        (S_ISFIFO(sb.st_mode) || S_ISSOCK(sb.st_mode) || isatty(STDIN_FILENO))) {
        int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
        if (fl >= 0) (void)fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK);
        app.stdin_src = pw_loop_add_io(app.pwloop, STDIN_FILENO,
                                       SPA_IO_IN | SPA_IO_HUP | SPA_IO_ERR,
                                       false, on_stdin_io, &app);
    }

    app.context = pw_context_new(app.pwloop, NULL, 0);
    if (!app.context) {
        app.exit_code = 1;
        goto cleanup;
    }

    struct pw_properties *conn_props = pw_properties_new(
        PW_KEY_APP_NAME, "pw-privacy",
        PW_KEY_APP_ID, "org.shell.pw-privacy",
        NULL);
    app.core = pw_context_connect(app.context, conn_props, 0);
    if (!app.core) {
        app.exit_code = 1;
        goto cleanup;
    }

    pw_core_add_listener(app.core, &app.core_listener, &g_core_events, &app);
    app.registry = pw_core_get_registry(app.core, PW_VERSION_REGISTRY, 0);
    if (!app.registry) {
        app.exit_code = 1;
        goto cleanup;
    }
    pw_registry_add_listener(app.registry, &app.registry_listener, &g_registry_events, &app);

    /* Ensure all initial registry globals + node/link info arrive before initial emit */
    app.initial_sync_seq = pw_core_sync(app.core, PW_ID_CORE, 0);

    pw_main_loop_run(app.loop);

cleanup:
    app.quitting = true;
    audio_stop_mic_meter(&app);
    if (app.mono_module) {
        pw_impl_module_destroy(app.mono_module);
        app.mono_module = NULL;
    }
    if (app.rnnoise_module) {
        pw_impl_module_destroy(app.rnnoise_module);
        app.rnnoise_module = NULL;
    }
    while (app.links) {
        VideoLink *l = app.links;
        if (l->proxy) {
            pw_proxy_destroy(l->proxy);
        } else {
            app.links = l->next;
            free(l);
        }
    }
    while (app.nodes) {
        VideoNode *n = app.nodes;
        if (n->proxy) {
            pw_proxy_destroy(n->proxy);
        } else {
            app.nodes = n->next;
            free(n->app_name);
            free(n->app_id);
            free(n->icon_name);
            free(n);
        }
    }
    while (app.audio_devices) {
        AudioDevice *ad = app.audio_devices;
        if (ad->proxy) {
            pw_proxy_destroy(ad->proxy);
        } else {
            app.audio_devices = ad->next;
            free(ad->name);
            free(ad->description);
            free(ad->api);
            free(ad->active_profile_name);
            free_audio_profiles(ad->profiles);
            free_audio_routes(ad->routes);
            free_audio_active_routes(ad->active_routes);
            free(ad);
        }
    }
    while (app.audio_nodes) {
        AudioNode *an = app.audio_nodes;
        if (an->proxy) {
            pw_proxy_destroy(an->proxy);
        } else {
            app.audio_nodes = an->next;
            free(an->name);
            free(an->description);
            free(an->app_name);
            free(an->app_id);
            free(an->icon_name);
            free(an->media_name);
            free(an);
        }
    }
    if (app.audio_meta_proxy) {
        pw_proxy_destroy(app.audio_meta_proxy);
    }
    free(app.audio_default_sink);
    free(app.audio_default_source);
    if (app.registry) {
        spa_hook_remove(&app.registry_listener);
        pw_proxy_destroy((struct pw_proxy *)app.registry);
    }
    if (app.core) {
        spa_hook_remove(&app.core_listener);
        pw_core_disconnect(app.core);
    }
    if (app.context) pw_context_destroy(app.context);
    if (app.inotify_src) pw_loop_destroy_source(app.pwloop, app.inotify_src);
    if (app.inotify_fd >= 0) close(app.inotify_fd);
    release_v4l2_locks(&app);
    free_all_blocked_links(&app);
    free_v4l2_holders(&app);
    if (app.stdin_src) pw_loop_destroy_source(app.pwloop, app.stdin_src);
    if (app.debounce_timer) pw_loop_destroy_source(app.pwloop, app.debounce_timer);
    if (app.audio_emit_timer) pw_loop_destroy_source(app.pwloop, app.audio_emit_timer);
    if (app.v4l2_scan_timer) pw_loop_destroy_source(app.pwloop, app.v4l2_scan_timer);
    if (app.v4l2_retry_timer) pw_loop_destroy_source(app.pwloop, app.v4l2_retry_timer);
    if (app.kill_guard_timer) pw_loop_destroy_source(app.pwloop, app.kill_guard_timer);
    if (app.sigterm_src) pw_loop_destroy_source(app.pwloop, app.sigterm_src);
    if (app.sigint_src) pw_loop_destroy_source(app.pwloop, app.sigint_src);
    free(app.last_json);
    pw_main_loop_destroy(app.loop);
    pw_deinit();
    return app.exit_code;
}
