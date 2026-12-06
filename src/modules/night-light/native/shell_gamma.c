/**
 * Native zero-CPU Wayland Gamma Brightness & Color Temperature daemon (`shell-gamma`).
 *
 * Uses `zwlr_gamma_control_manager_v1` (supported natively by Niri, Hyprland, Sway, River)
 * to apply instantaneous, flicker-free perceptual sRGB/gamma-aware screen brightness scaling
 * AND Night Light Kelvin warmth (1800K-6500K) globally or per-output.
 *
 * Hardening & features:
 * - `prctl(PR_SET_PDEATHSIG, SIGTERM)` + parent-PID race guard.
 * - Perceptual sRGB EOTF/OETF LUT computation preserving exact black point and shadow detail.
 * - Automatic exponential-backoff recovery AND explicit `rebind` command after `failed`
 *   events (VT switch, DPMS cycle, HDR mode toggle).
 * - Proper `wl_display_flush` `EAGAIN` handling via `POLLOUT` in the `poll()` loop.
 * - Dynamically sized stdin line buffer (no 511-byte silent-exit bug).
 *
 * Stdin protocol (line-oriented):
 *   set <kelvin_1800..6500> <brightness_0.05..1.0>
 *     (also accepts legacy `set <brightness> <kelvin>` via disjoint range detection)
 *   output <name> <kelvin> <brightness>
 *   output <name> reset
 *   reset
 *   rebind [name]
 *   quit
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>

#include <wayland-client.h>
#include "wlr-gamma-control-unstable-v1-client-protocol.h"

#define MAX_OUTPUTS           32
#define MAX_STDIN_LINE_BYTES  65536
#define MAX_AUTO_RETRIES      6

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

typedef struct {
    uint32_t global_id;
    char output_name[128];
    struct wl_output *wl_output;
    struct zwlr_gamma_control_v1 *gamma_ctrl;
    uint32_t gamma_size;
    int active;
    int failed;
    int retry_count;
    int64_t next_retry_ms;
    int has_override;
    double override_kelvin;
    double override_brightness;
} OutputSlot;

static struct wl_display *g_display = NULL;
static struct zwlr_gamma_control_manager_v1 *g_gamma_mgr = NULL;
static uint32_t g_gamma_mgr_id = 0;
static OutputSlot g_outputs[MAX_OUTPUTS];
static double g_brightness = 1.0;
static double g_kelvin = 6500.0;
static bool g_flush_pending = false;
static bool g_wl_fatal = false;

static int64_t now_monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static void print_json_escaped(FILE *out, const char *s) {
    fputc('"', out);
    if (s) {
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
    }
    fputc('"', out);
}

static void emit_output_event(const char *ev, const char *output_name) {
    fputs("{\"event\":", stdout);
    print_json_escaped(stdout, ev);
    fputs(",\"output\":", stdout);
    print_json_escaped(stdout, output_name ? output_name : "");
    fputs("}\n", stdout);
    fflush(stdout);
}

static void flush_display_nonblock(void) {
    if (!g_display) return;
    if (wl_display_flush(g_display) < 0) {
        if (errno == EAGAIN) {
            g_flush_pending = true;
        } else if (errno != EPIPE) {
            g_wl_fatal = true;
            g_stop = 1;
        }
    } else {
        g_flush_pending = false;
    }
}

static double clamp_brightness(double br) {
    if (!isfinite(br)) return 1.0;
    if (br < 0.05) return 0.05;
    if (br > 1.0) return 1.0;
    return br;
}

static double clamp_kelvin(double k) {
    if (!isfinite(k)) return 6500.0;
    if (k < 1800.0) return 1800.0;
    if (k > 6500.0) return 6500.0;
    return k;
}

/** Parse (a, b) handling both `<kelvin> <brightness>` and legacy `<brightness> <kelvin>`. */
static void assign_kelvin_brightness_pair(int count, double a, double b,
                                          double *kelvin_io, double *bright_io) {
    if (count == 1) {
        if (a >= 500.0) {
            *kelvin_io = clamp_kelvin(a);
        } else {
            *bright_io = clamp_brightness(a);
        }
    } else if (count >= 2) {
        if (a >= 500.0 && b <= 10.0) {
            *kelvin_io = clamp_kelvin(a);
            *bright_io = clamp_brightness(b);
        } else if (a <= 10.0 && b >= 500.0) {
            *bright_io = clamp_brightness(a);
            *kelvin_io = clamp_kelvin(b);
        } else {
            /* Default to documented `<kelvin> <brightness>` order */
            *kelvin_io = clamp_kelvin(a);
            *bright_io = clamp_brightness(b);
        }
    }
}

/** sRGB EOTF (encoded [0..1] -> linear light [0..1]) */
static double srgb_to_linear(double v) {
    if (v <= 0.0) return 0.0;
    if (v >= 1.0) return 1.0;
    if (v <= 0.04045) return v / 12.92;
    return pow((v + 0.055) / 1.055, 2.4);
}

/** sRGB OETF (linear light [0..1] -> encoded [0..1]) */
static double linear_to_srgb(double l) {
    if (l <= 0.0) return 0.0;
    if (l >= 1.0) return 1.0;
    if (l <= 0.0031308) return 12.92 * l;
    return 1.055 * pow(l, 1.0 / 2.4) - 0.055;
}

/** Tanner-Helland blackbody approximation returning normalized sRGB [0..1] multipliers. */
static void kelvin_to_rgb(double kelvin, double *r_out, double *g_out, double *b_out) {
    if (kelvin >= 6500.0) {
        *r_out = 1.0;
        *g_out = 1.0;
        *b_out = 1.0;
        return;
    }
    if (kelvin < 1800.0) kelvin = 1800.0;
    double temp = kelvin / 100.0;
    double r, g, b;

    if (temp <= 66.0) {
        r = 255.0;
        g = 99.4708025861 * log(temp) - 161.1195681661;
        if (temp <= 19.0) {
            b = 0.0;
        } else {
            b = 138.5177312231 * log(temp - 10.0) - 305.0447927307;
        }
    } else {
        r = 329.698727446 * pow(temp - 60.0, -0.1332047592);
        g = 288.1221695283 * pow(temp - 60.0, -0.0755148492);
        b = 255.0;
    }

    if (r < 0.0) r = 0.0; else if (r > 255.0) r = 255.0;
    if (g < 0.0) g = 0.0; else if (g > 255.0) g = 255.0;
    if (b < 0.0) b = 0.0; else if (b > 255.0) b = 255.0;

    *r_out = r / 255.0;
    *g_out = g / 255.0;
    *b_out = b / 255.0;
}

static int apply_output_gamma(OutputSlot *slot) {
    if (!slot || !slot->active || !slot->gamma_ctrl || slot->gamma_size == 0) {
        return 0;
    }

    uint32_t size = slot->gamma_size;
    if (size > 65536u) return -1;

    size_t table_bytes = (size_t)size * 3u * sizeof(uint16_t);
    int fd = memfd_create("shell-gamma-lut", MFD_CLOEXEC);
    if (fd < 0) return -1;

    if (ftruncate(fd, (off_t)table_bytes) < 0) {
        close(fd);
        return -1;
    }

    uint16_t *table = (uint16_t *)mmap(NULL, table_bytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (table == MAP_FAILED) {
        close(fd);
        return -1;
    }

    double kelvin = slot->has_override ? slot->override_kelvin : g_kelvin;
    double br = clamp_brightness(slot->has_override ? slot->override_brightness : g_brightness);

    double kr_srgb, kg_srgb, kb_srgb;
    kelvin_to_rgb(kelvin, &kr_srgb, &kg_srgb, &kb_srgb);

    /* Convert color-temperature white point to linear light so chromaticity stays constant across shadows */
    double kr_lin = srgb_to_linear(kr_srgb);
    double kg_lin = srgb_to_linear(kg_srgb);
    double kb_lin = srgb_to_linear(kb_srgb);

    uint16_t *r_ramp = table;
    uint16_t *g_ramp = table + size;
    uint16_t *b_ramp = table + size * 2u;

    double denom = size > 1 ? (double)(size - 1) : 1.0;
    for (uint32_t i = 0; i < size; i++) {
        if (i == 0) {
            /* Preserve exact hardware black point */
            r_ramp[0] = 0;
            g_ramp[0] = 0;
            b_ramp[0] = 0;
            continue;
        }
        double v = (double)i / denom;
        double lin = srgb_to_linear(v);

        /* Perceptual sRGB-aware curve: scale luminance & color temp in linear light, re-encode to sRGB */
        double rv = linear_to_srgb(lin * br * kr_lin);
        double gv = linear_to_srgb(lin * br * kg_lin);
        double bv = linear_to_srgb(lin * br * kb_lin);

        long long rq = llround(rv * 65535.0);
        long long gq = llround(gv * 65535.0);
        long long bq = llround(bv * 65535.0);
        if (rq < 0) rq = 0; else if (rq > 65535) rq = 65535;
        if (gq < 0) gq = 0; else if (gq > 65535) gq = 65535;
        if (bq < 0) bq = 0; else if (bq > 65535) bq = 65535;

        r_ramp[i] = (uint16_t)rq;
        g_ramp[i] = (uint16_t)gq;
        b_ramp[i] = (uint16_t)bq;
    }

    munmap(table, table_bytes);
    zwlr_gamma_control_v1_set_gamma(slot->gamma_ctrl, fd);
    close(fd);
    return 0;
}

static void apply_all_outputs(void) {
    for (int i = 0; i < MAX_OUTPUTS; i++) {
        if (g_outputs[i].active && g_outputs[i].gamma_size > 0) {
            apply_output_gamma(&g_outputs[i]);
        }
    }
    flush_display_nonblock();
}

static void on_gamma_size(void *data, struct zwlr_gamma_control_v1 *ctrl, uint32_t size) {
    (void)ctrl;
    OutputSlot *slot = (OutputSlot *)data;
    slot->gamma_size = size;
    slot->failed = 0;
    slot->retry_count = 0;
    slot->next_retry_ms = 0;
    apply_output_gamma(slot);
    flush_display_nonblock();
    emit_output_event("ready", slot->output_name);
}

static void on_gamma_failed(void *data, struct zwlr_gamma_control_v1 *ctrl) {
    OutputSlot *slot = (OutputSlot *)data;
    if (slot->gamma_ctrl == ctrl) {
        zwlr_gamma_control_v1_destroy(ctrl);
        slot->gamma_ctrl = NULL;
        slot->gamma_size = 0;
    }
    slot->failed = 1;
    emit_output_event("failed", slot->output_name);

    /* Schedule automatic exponential-backoff rebind so Night Light recovers after VT/DPMS/HDR */
    if (slot->retry_count < MAX_AUTO_RETRIES) {
        int shift = slot->retry_count > 4 ? 4 : slot->retry_count;
        int64_t delay_ms = 1000LL << shift; /* 1s, 2s, 4s, 8s, 16s, 16s */
        slot->retry_count++;
        slot->next_retry_ms = now_monotonic_ms() + delay_ms;
    } else {
        slot->next_retry_ms = 0;
    }
}

static const struct zwlr_gamma_control_v1_listener g_gamma_listener = {
    .gamma_size = on_gamma_size,
    .failed = on_gamma_failed,
};

static void bind_gamma_for_slot(OutputSlot *slot) {
    if (!g_gamma_mgr || !slot->active || !slot->wl_output || slot->gamma_ctrl) return;
    slot->gamma_ctrl = zwlr_gamma_control_manager_v1_get_gamma_control(g_gamma_mgr, slot->wl_output);
    if (!slot->gamma_ctrl) return;
    zwlr_gamma_control_v1_add_listener(slot->gamma_ctrl, &g_gamma_listener, slot);
}

static void on_output_geometry(void *data, struct wl_output *wl_output,
                               int32_t x, int32_t y, int32_t phys_w, int32_t phys_h,
                               int32_t subpixel, const char *make, const char *model,
                               int32_t transform) {
    (void)data; (void)wl_output; (void)x; (void)y; (void)phys_w; (void)phys_h;
    (void)subpixel; (void)make; (void)model; (void)transform;
}

static void on_output_mode(void *data, struct wl_output *wl_output,
                           uint32_t flags, int32_t width, int32_t height, int32_t refresh) {
    (void)data; (void)wl_output; (void)flags; (void)width; (void)height; (void)refresh;
}

static void on_output_done(void *data, struct wl_output *wl_output) {
    (void)data; (void)wl_output;
}

static void on_output_scale(void *data, struct wl_output *wl_output, int32_t factor) {
    (void)data; (void)wl_output; (void)factor;
}

static void on_output_name(void *data, struct wl_output *wl_output, const char *name) {
    (void)wl_output;
    OutputSlot *slot = (OutputSlot *)data;
    if (name && name[0]) {
        snprintf(slot->output_name, sizeof(slot->output_name), "%s", name);
    }
}

static void on_output_description(void *data, struct wl_output *wl_output, const char *desc) {
    (void)data; (void)wl_output; (void)desc;
}

static const struct wl_output_listener g_output_listener = {
    .geometry = on_output_geometry,
    .mode = on_output_mode,
    .done = on_output_done,
    .scale = on_output_scale,
    .name = on_output_name,
    .description = on_output_description,
};

static void on_registry_global(void *data, struct wl_registry *registry,
                               uint32_t name, const char *interface, uint32_t version) {
    (void)data;
    if (strcmp(interface, zwlr_gamma_control_manager_v1_interface.name) == 0 && !g_gamma_mgr) {
        g_gamma_mgr = (struct zwlr_gamma_control_manager_v1 *)wl_registry_bind(
            registry, name, &zwlr_gamma_control_manager_v1_interface, 1);
        g_gamma_mgr_id = name;
        for (int i = 0; i < MAX_OUTPUTS; i++) {
            bind_gamma_for_slot(&g_outputs[i]);
        }
    } else if (strcmp(interface, wl_output_interface.name) == 0) {
        for (int i = 0; i < MAX_OUTPUTS; i++) {
            if (!g_outputs[i].active) {
                uint32_t v = version < 4 ? version : 4;
                memset(&g_outputs[i], 0, sizeof(OutputSlot));
                g_outputs[i].active = 1;
                g_outputs[i].global_id = name;
                snprintf(g_outputs[i].output_name, sizeof(g_outputs[i].output_name),
                         "output-%u", name);
                g_outputs[i].wl_output = (struct wl_output *)wl_registry_bind(
                    registry, name, &wl_output_interface, v);
                if (!g_outputs[i].wl_output) {
                    memset(&g_outputs[i], 0, sizeof(OutputSlot));
                    break;
                }
                wl_output_add_listener(g_outputs[i].wl_output, &g_output_listener, &g_outputs[i]);
                bind_gamma_for_slot(&g_outputs[i]);
                break;
            }
        }
    }
}

static void on_registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data;
    (void)registry;
    if (g_gamma_mgr && name == g_gamma_mgr_id) {
        /* Clean up all child gamma control proxies BEFORE destroying parent manager */
        for (int i = 0; i < MAX_OUTPUTS; i++) {
            if (g_outputs[i].gamma_ctrl) {
                zwlr_gamma_control_v1_destroy(g_outputs[i].gamma_ctrl);
                g_outputs[i].gamma_ctrl = NULL;
                g_outputs[i].gamma_size = 0;
            }
            if (g_outputs[i].active) {
                g_outputs[i].failed = 1;
                g_outputs[i].next_retry_ms = 0;
            }
        }
        zwlr_gamma_control_manager_v1_destroy(g_gamma_mgr);
        g_gamma_mgr = NULL;
        g_gamma_mgr_id = 0;
        return;
    }
    for (int i = 0; i < MAX_OUTPUTS; i++) {
        if (g_outputs[i].active && g_outputs[i].global_id == name) {
            if (g_outputs[i].output_name[0]) {
                emit_output_event("removed", g_outputs[i].output_name);
            }
            if (g_outputs[i].gamma_ctrl) {
                zwlr_gamma_control_v1_destroy(g_outputs[i].gamma_ctrl);
            }
            if (g_outputs[i].wl_output) {
                wl_output_destroy(g_outputs[i].wl_output);
            }
            memset(&g_outputs[i], 0, sizeof(OutputSlot));
            break;
        }
    }
}

static const struct wl_registry_listener g_registry_listener = {
    .global = on_registry_global,
    .global_remove = on_registry_global_remove,
};

static OutputSlot *find_output_by_name(const char *target) {
    if (!target || !target[0]) return NULL;
    for (int i = 0; i < MAX_OUTPUTS; i++) {
        if (!g_outputs[i].active) continue;
        if (strcmp(g_outputs[i].output_name, target) == 0) {
            return &g_outputs[i];
        }
        char id_str[32];
        snprintf(id_str, sizeof(id_str), "%u", g_outputs[i].global_id);
        if (strcmp(id_str, target) == 0) {
            return &g_outputs[i];
        }
    }
    return NULL;
}

static void rebind_slot(OutputSlot *slot) {
    if (!slot || !slot->active) return;
    if (slot->gamma_ctrl) {
        zwlr_gamma_control_v1_destroy(slot->gamma_ctrl);
        slot->gamma_ctrl = NULL;
        slot->gamma_size = 0;
    }
    slot->failed = 0;
    slot->retry_count = 0;
    slot->next_retry_ms = 0;
    bind_gamma_for_slot(slot);
}

static void rebind_outputs(const char *target_name) {
    if (target_name && target_name[0]) {
        OutputSlot *slot = find_output_by_name(target_name);
        if (slot) {
            rebind_slot(slot);
            flush_display_nonblock();
        }
        return;
    }
    for (int i = 0; i < MAX_OUTPUTS; i++) {
        rebind_slot(&g_outputs[i]);
    }
    flush_display_nonblock();
}

static void handle_stdin_line(char *line) {
    /* Trim trailing CR/spaces */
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

    if (strcmp(line, "reset") == 0) {
        g_kelvin = 6500.0;
        g_brightness = 1.0;
        for (int i = 0; i < MAX_OUTPUTS; i++) {
            g_outputs[i].has_override = 0;
        }
        apply_all_outputs();
        return;
    }

    if (strcmp(line, "rebind") == 0) {
        rebind_outputs(NULL);
        return;
    }
    if (strncmp(line, "rebind ", 7) == 0) {
        const char *name = line + 7;
        while (*name == ' ' || *name == '\t') name++;
        rebind_outputs(*name ? name : NULL);
        return;
    }

    if (strncmp(line, "set ", 4) == 0) {
        double a = 0.0, b = 0.0;
        int n = sscanf(line + 4, "%lf %lf", &a, &b);
        if (n >= 1) {
            assign_kelvin_brightness_pair(n, a, b, &g_kelvin, &g_brightness);
            apply_all_outputs();
        }
        return;
    }

    if (strncmp(line, "output ", 7) == 0) {
        char out_name[128] = {0};
        char arg1[64] = {0};
        double a = 0.0, b = 0.0;
        if (sscanf(line + 7, "%127s %63s", out_name, arg1) == 2 && strcmp(arg1, "reset") == 0) {
            OutputSlot *slot = find_output_by_name(out_name);
            if (slot) {
                slot->has_override = 0;
                apply_output_gamma(slot);
                flush_display_nonblock();
            }
            return;
        }
        int n = sscanf(line + 7, "%127s %lf %lf", out_name, &a, &b);
        if (n >= 2) {
            OutputSlot *slot = find_output_by_name(out_name);
            if (slot) {
                if (!slot->has_override) {
                    slot->override_kelvin = g_kelvin;
                    slot->override_brightness = g_brightness;
                }
                assign_kelvin_brightness_pair(n - 1, a, b,
                                              &slot->override_kelvin,
                                              &slot->override_brightness);
                slot->has_override = 1;
                apply_output_gamma(slot);
                flush_display_nonblock();
            }
        }
        return;
    }
}

static int compute_retry_timeout_ms(void) {
    int64_t now = now_monotonic_ms();
    int64_t nearest = -1;
    for (int i = 0; i < MAX_OUTPUTS; i++) {
        if (g_outputs[i].active && g_outputs[i].failed && g_outputs[i].next_retry_ms > 0) {
            int64_t rem = g_outputs[i].next_retry_ms - now;
            if (rem < 0) rem = 0;
            if (nearest < 0 || rem < nearest) nearest = rem;
        }
    }
    if (nearest < 0) return -1;
    if (nearest > INT32_MAX) return INT32_MAX;
    return (int)nearest;
}

static void process_due_retries(void) {
    int64_t now = now_monotonic_ms();
    bool any = false;
    for (int i = 0; i < MAX_OUTPUTS; i++) {
        OutputSlot *slot = &g_outputs[i];
        if (slot->active && slot->failed && slot->next_retry_ms > 0 && now >= slot->next_retry_ms) {
            slot->next_retry_ms = 0;
            bind_gamma_for_slot(slot);
            any = true;
        }
    }
    if (any) {
        flush_display_nonblock();
    }
}

int main(int argc, char **argv) {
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

    if (argc == 2) {
        assign_kelvin_brightness_pair(1, strtod(argv[1], NULL), 0.0, &g_kelvin, &g_brightness);
    } else if (argc >= 3) {
        assign_kelvin_brightness_pair(2, strtod(argv[1], NULL), strtod(argv[2], NULL),
                                      &g_kelvin, &g_brightness);
    }

    g_display = wl_display_connect(NULL);
    if (!g_display) {
        fprintf(stderr, "shell-gamma: failed to connect to Wayland display\n");
        return 1;
    }

    struct wl_registry *registry = wl_display_get_registry(g_display);
    wl_registry_add_listener(registry, &g_registry_listener, NULL);
    if (wl_display_roundtrip(g_display) < 0 || wl_display_roundtrip(g_display) < 0) {
        fprintf(stderr, "shell-gamma: Wayland roundtrip failed\n");
        wl_registry_destroy(registry);
        wl_display_disconnect(g_display);
        return 1;
    }

    if (!g_gamma_mgr) {
        fprintf(stderr, "shell-gamma: compositor does not expose zwlr_gamma_control_manager_v1\n");
        wl_registry_destroy(registry);
        wl_display_disconnect(g_display);
        return 2;
    }

    int wl_fd = wl_display_get_fd(g_display);
    int flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (flags >= 0) (void)fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);

    size_t buf_cap = 1024;
    size_t buf_len = 0;
    bool discard_until_nl = false;
    char *buf = (char *)malloc(buf_cap);
    if (!buf) {
        wl_registry_destroy(registry);
        wl_display_disconnect(g_display);
        return 1;
    }

    while (!g_stop) {
        process_due_retries();

        bool read_prepared = false;
        while (!g_stop) {
            if (wl_display_prepare_read(g_display) == 0) {
                read_prepared = true;
                break;
            }
            if (wl_display_dispatch_pending(g_display) < 0) {
                g_wl_fatal = true;
                g_stop = 1;
                break;
            }
        }
        if (g_stop) {
            if (read_prepared) {
                wl_display_cancel_read(g_display);
            }
            break;
        }

        flush_display_nonblock();
        if (g_stop) {
            wl_display_cancel_read(g_display);
            break;
        }

        struct pollfd fds[2];
        fds[0].fd = wl_fd;
        fds[0].events = (short)(POLLIN | (g_flush_pending ? POLLOUT : 0));
        fds[0].revents = 0;
        fds[1].fd = STDIN_FILENO;
        fds[1].events = POLLIN;
        fds[1].revents = 0;

        int timeout_ms = compute_retry_timeout_ms();
        int ret = poll(fds, 2, timeout_ms);
        if (ret < 0) {
            wl_display_cancel_read(g_display);
            if (errno == EINTR) continue;
            g_wl_fatal = true;
            break;
        }

        if (fds[0].revents & POLLIN) {
            if (wl_display_read_events(g_display) < 0) {
                g_wl_fatal = true;
                break;
            }
            if (wl_display_dispatch_pending(g_display) < 0) {
                g_wl_fatal = true;
                break;
            }
        } else {
            wl_display_cancel_read(g_display);
        }

        if (fds[0].revents & POLLOUT) {
            flush_display_nonblock();
        }

        if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) {
            g_wl_fatal = true;
            break;
        }

        if (fds[1].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) {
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
                    if (buf_len > 0 && !discard_until_nl) {
                        buf[buf_len] = '\0';
                        handle_stdin_line(buf);
                        buf_len = 0;
                    }
                    g_stop = 1;
                    break;
                }

                for (ssize_t i = 0; i < n; i++) {
                    char c = chunk[i];
                    if (c == '\n') {
                        if (!discard_until_nl) {
                            buf[buf_len] = '\0';
                            handle_stdin_line(buf);
                        }
                        buf_len = 0;
                        discard_until_nl = false;
                        if (g_stop) break;
                        continue;
                    }
                    if (discard_until_nl) continue;

                    if (buf_len + 1 >= buf_cap) {
                        if (buf_cap >= MAX_STDIN_LINE_BYTES) {
                            /* Overlong line: discard until next newline instead of exiting */
                            buf_len = 0;
                            discard_until_nl = true;
                            continue;
                        }
                        size_t next_cap = buf_cap * 2;
                        if (next_cap > MAX_STDIN_LINE_BYTES) next_cap = MAX_STDIN_LINE_BYTES;
                        char *next_buf = (char *)realloc(buf, next_cap);
                        if (!next_buf) {
                            buf_len = 0;
                            discard_until_nl = true;
                            continue;
                        }
                        buf = next_buf;
                        buf_cap = next_cap;
                    }
                    buf[buf_len++] = c;
                }
                if (g_stop) break;
            }
        }
    }

    int exit_code = (g_wl_fatal || wl_display_get_error(g_display) != 0) ? 1 : 0;

    free(buf);
    for (int i = 0; i < MAX_OUTPUTS; i++) {
        if (g_outputs[i].gamma_ctrl) zwlr_gamma_control_v1_destroy(g_outputs[i].gamma_ctrl);
        if (g_outputs[i].wl_output) wl_output_destroy(g_outputs[i].wl_output);
    }
    if (g_gamma_mgr) zwlr_gamma_control_manager_v1_destroy(g_gamma_mgr);
    wl_registry_destroy(registry);
    wl_display_disconnect(g_display);
    return exit_code;
}
