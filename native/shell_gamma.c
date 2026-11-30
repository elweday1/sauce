/**
 * Native zero-CPU Wayland Gamma Brightness & Color Temperature daemon (`shell-gamma`).
 *
 * Uses `zwlr_gamma_control_manager_v1` (supported natively by Niri, Hyprland, Sway, River)
 * to apply instantaneous, flicker-free screen brightness scaling AND Night Light Kelvin
 * warmth (2000K-6500K) across all connected outputs — even when kernel backlight PWM
 * (`amdgpu_bl1`) is stuck/frozen!
 *
 * Stdin protocol (line-oriented):
 *   set <brightness_0.05..1.0> <kelvin_1800..6500>
 *   quit
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#include <wayland-client.h>
#include "wlr-gamma-control-unstable-v1-client-protocol.h"

#define MAX_OUTPUTS 16

typedef struct {
    uint32_t name;
    struct wl_output *wl_output;
    struct zwlr_gamma_control_v1 *gamma_ctrl;
    uint32_t gamma_size;
    int active;
} OutputSlot;

static struct wl_display *g_display = NULL;
static struct zwlr_gamma_control_manager_v1 *g_gamma_mgr = NULL;
static OutputSlot g_outputs[MAX_OUTPUTS];
static double g_brightness = 1.0;
static double g_kelvin = 6500.0;

/** Tanner-Helland blackbody approximation returning normalized [0..1] RGB multipliers. */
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
    size_t table_bytes = (size_t)size * 3 * sizeof(uint16_t);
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

    double kr, kg, kb;
    kelvin_to_rgb(g_kelvin, &kr, &kg, &kb);
    double br = g_brightness;
    if (br < 0.05) br = 0.05;
    if (br > 1.0) br = 1.0;

    uint16_t *r_ramp = table;
    uint16_t *g_ramp = table + size;
    uint16_t *b_ramp = table + size * 2;

    double denom = size > 1 ? (double)(size - 1) : 1.0;
    for (uint32_t i = 0; i < size; i++) {
        double v = (double)i / denom;
        double rv = v * br * kr;
        double gv = v * br * kg;
        double bv = v * br * kb;
        if (rv > 1.0) rv = 1.0;
        if (gv > 1.0) gv = 1.0;
        if (bv > 1.0) bv = 1.0;
        r_ramp[i] = (uint16_t)llround(rv * 65535.0);
        g_ramp[i] = (uint16_t)llround(gv * 65535.0);
        b_ramp[i] = (uint16_t)llround(bv * 65535.0);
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
    if (g_display) {
        wl_display_flush(g_display);
    }
}

static void on_gamma_size(void *data, struct zwlr_gamma_control_v1 *ctrl, uint32_t size) {
    (void)ctrl;
    OutputSlot *slot = (OutputSlot *)data;
    slot->gamma_size = size;
    apply_output_gamma(slot);
    if (g_display) wl_display_flush(g_display);
}

static void on_gamma_failed(void *data, struct zwlr_gamma_control_v1 *ctrl) {
    OutputSlot *slot = (OutputSlot *)data;
    if (slot->gamma_ctrl == ctrl) {
        zwlr_gamma_control_v1_destroy(ctrl);
        slot->gamma_ctrl = NULL;
        slot->gamma_size = 0;
    }
}

static const struct zwlr_gamma_control_v1_listener g_gamma_listener = {
    .gamma_size = on_gamma_size,
    .failed = on_gamma_failed,
};

static void bind_gamma_for_slot(OutputSlot *slot) {
    if (!g_gamma_mgr || !slot->active || !slot->wl_output || slot->gamma_ctrl) return;
    slot->gamma_ctrl = zwlr_gamma_control_manager_v1_get_gamma_control(g_gamma_mgr, slot->wl_output);
    zwlr_gamma_control_v1_add_listener(slot->gamma_ctrl, &g_gamma_listener, slot);
}

static void on_registry_global(void *data, struct wl_registry *registry,
                               uint32_t name, const char *interface, uint32_t version) {
    (void)data;
    if (strcmp(interface, zwlr_gamma_control_manager_v1_interface.name) == 0) {
        g_gamma_mgr = (struct zwlr_gamma_control_manager_v1 *)wl_registry_bind(
            registry, name, &zwlr_gamma_control_manager_v1_interface, 1);
        for (int i = 0; i < MAX_OUTPUTS; i++) {
            bind_gamma_for_slot(&g_outputs[i]);
        }
    } else if (strcmp(interface, wl_output_interface.name) == 0) {
        for (int i = 0; i < MAX_OUTPUTS; i++) {
            if (!g_outputs[i].active) {
                uint32_t v = version < 4 ? version : 4;
                g_outputs[i].active = 1;
                g_outputs[i].name = name;
                g_outputs[i].wl_output = (struct wl_output *)wl_registry_bind(
                    registry, name, &wl_output_interface, v);
                g_outputs[i].gamma_ctrl = NULL;
                g_outputs[i].gamma_size = 0;
                bind_gamma_for_slot(&g_outputs[i]);
                break;
            }
        }
    }
}

static void on_registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
    (void)data;
    (void)registry;
    for (int i = 0; i < MAX_OUTPUTS; i++) {
        if (g_outputs[i].active && g_outputs[i].name == name) {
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

int main(int argc, char **argv) {
    if (argc >= 2) g_brightness = atof(argv[1]);
    if (argc >= 3) g_kelvin = atof(argv[2]);
    if (g_brightness < 0.05) g_brightness = 0.05;
    if (g_brightness > 1.0) g_brightness = 1.0;
    if (g_kelvin < 1800.0) g_kelvin = 1800.0;
    if (g_kelvin > 6500.0) g_kelvin = 6500.0;

    g_display = wl_display_connect(NULL);
    if (!g_display) {
        fprintf(stderr, "shell-gamma: failed to connect to Wayland display\n");
        return 1;
    }

    struct wl_registry *registry = wl_display_get_registry(g_display);
    wl_registry_add_listener(registry, &g_registry_listener, NULL);
    wl_display_roundtrip(g_display);
    wl_display_roundtrip(g_display);

    if (!g_gamma_mgr) {
        fprintf(stderr, "shell-gamma: compositor does not expose zwlr_gamma_control_manager_v1\n");
        wl_registry_destroy(registry);
        wl_display_disconnect(g_display);
        return 2;
    }

    int wl_fd = wl_display_get_fd(g_display);
    int flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (flags >= 0) fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);

    char buf[512];
    size_t buf_len = 0;
    int running = 1;

    while (running) {
        while (wl_display_prepare_read(g_display) != 0) {
            wl_display_dispatch_pending(g_display);
        }
        wl_display_flush(g_display);

        struct pollfd fds[2];
        fds[0].fd = wl_fd;
        fds[0].events = POLLIN;
        fds[1].fd = STDIN_FILENO;
        fds[1].events = POLLIN;

        int ret = poll(fds, 2, -1);
        if (ret < 0) {
            wl_display_cancel_read(g_display);
            if (errno == EINTR) continue;
            break;
        }

        if (fds[0].revents & POLLIN) {
            if (wl_display_read_events(g_display) < 0) break;
            if (wl_display_dispatch_pending(g_display) < 0) break;
        } else {
            wl_display_cancel_read(g_display);
        }

        if (fds[0].revents & (POLLERR | POLLHUP)) break;

        if (fds[1].revents & (POLLIN | POLLHUP)) {
            ssize_t n = read(STDIN_FILENO, buf + buf_len, sizeof(buf) - 1 - buf_len);
            if (n <= 0) {
                if (n == 0 || (errno != EAGAIN && errno != EWOULDBLOCK)) {
                    running = 0;
                }
            } else {
                buf_len += (size_t)n;
                buf[buf_len] = '\0';
                char *line = buf;
                char *nl;
                while ((nl = strchr(line, '\n')) != NULL) {
                    *nl = '\0';
                    double b = g_brightness;
                    double k = g_kelvin;
                    if (strncmp(line, "quit", 4) == 0) {
                        running = 0;
                        break;
                    }
                    if (sscanf(line, "set %lf %lf", &b, &k) >= 1) {
                        g_brightness = b < 0.05 ? 0.05 : (b > 1.0 ? 1.0 : b);
                        g_kelvin = k < 1800.0 ? 1800.0 : (k > 6500.0 ? 6500.0 : k);
                        apply_all_outputs();
                    }
                    line = nl + 1;
                }
                size_t rem = strlen(line);
                memmove(buf, line, rem);
                buf_len = rem;
            }
        }
    }

    for (int i = 0; i < MAX_OUTPUTS; i++) {
        if (g_outputs[i].gamma_ctrl) zwlr_gamma_control_v1_destroy(g_outputs[i].gamma_ctrl);
        if (g_outputs[i].wl_output) wl_output_destroy(g_outputs[i].wl_output);
    }
    zwlr_gamma_control_manager_v1_destroy(g_gamma_mgr);
    wl_registry_destroy(registry);
    wl_display_disconnect(g_display);
    return 0;
}
