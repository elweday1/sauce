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
#include <spa/utils/dict.h>
#include <spa/utils/hook.h>

#define DEBOUNCE_MS 30LL
#define MAX_V4L2_LOCKS 16
#define V4L2_RETRY_MS 25LL
#define V4L2_RETRY_MAX 40
#define KILL_GUARD_MS 3000LL

typedef enum {
    NODE_KIND_CAMERA = 1,
    NODE_KIND_SCREEN = 2,
    NODE_KIND_CONSUMER = 3,
} VideoNodeKind;

typedef struct App App;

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
    struct spa_source *v4l2_retry_timer;
    struct spa_source *kill_guard_timer;

    int inotify_fd;
    int dev_wd;

    VideoNode *nodes;
    VideoLink *links;
    BlockedLink *blocked_links;
    V4l2Holder *v4l2_holders;
    V4l2Lock v4l2_locks[MAX_V4L2_LOCKS];
    size_t v4l2_lock_count;
    char v4l2_skip_paths[MAX_V4L2_LOCKS][320];
    size_t v4l2_skip_count;
    int v4l2_retry_remaining;
    bool v4l2_needs_lock;

    bool camera_blocked;
    bool camera_kill_guard;
    bool screen_blocked;

    int initial_sync_seq;
    bool synced;
    bool quitting;
    int exit_code;

    char *last_json;
    char stdin_buf[256];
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
static void scan_v4l2_proc_holders(App *app);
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

/* ---------- Registry & Core Events ---------- */

static void on_registry_global(void *data, uint32_t id, uint32_t permissions,
                               const char *type, uint32_t version,
                               const struct spa_dict *props) {
    (void)permissions;
    App *app = (App *)data;
    if (!type || !props) return;

    if (strcmp(type, PW_TYPE_INTERFACE_Node) == 0) {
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
        scan_v4l2_proc_holders(app);
        schedule_emit(app);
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

    app.loop = pw_main_loop_new(NULL);
    if (!app.loop) {
        pw_deinit();
        return 1;
    }
    app.pwloop = pw_main_loop_get_loop(app.loop);

    app.sigterm_src = pw_loop_add_signal(app.pwloop, SIGTERM, on_signal, &app);
    app.sigint_src = pw_loop_add_signal(app.pwloop, SIGINT, on_signal, &app);
    app.debounce_timer = pw_loop_add_timer(app.pwloop, on_debounce_timer, &app);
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
    if (app.v4l2_retry_timer) pw_loop_destroy_source(app.pwloop, app.v4l2_retry_timer);
    if (app.kill_guard_timer) pw_loop_destroy_source(app.pwloop, app.kill_guard_timer);
    if (app.sigterm_src) pw_loop_destroy_source(app.pwloop, app.sigterm_src);
    if (app.sigint_src) pw_loop_destroy_source(app.pwloop, app.sigint_src);
    free(app.last_json);
    pw_main_loop_destroy(app.loop);
    pw_deinit();
    return app.exit_code;
}
