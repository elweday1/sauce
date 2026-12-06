/*
 * shell-idle — Hardened native Wayland `ext-idle-notify-v1` monitor.
 *
 * Connects directly to the Wayland compositor (Niri / Sway / Hyprland / River),
 * registers idle notification timers that automatically respect Wayland idle
 * inhibitors (`zwp_idle_inhibit_manager_v1`), blocks at 0.00% CPU in `poll()`,
 * and emits newline-delimited JSON events to stdout.
 *
 * Hardening:
 * - `prctl(PR_SET_PDEATHSIG, SIGTERM)` + parent-PID race guard so it can never orphan.
 * - `poll()` monitors BOTH `wl_display_get_fd()` AND `STDIN_FILENO` (clean exit on
 *   `POLLHUP`/`POLLERR`/EOF without busy-spinning if stdin is `/dev/null`).
 * - Safe `strtoul` timeout parsing with `UINT32_MAX / 1000u` overflow checking.
 * - Proper `registry_global_remove` handling and non-zero exit code `1` on Wayland errors.
 *
 * Usage:
 *   shell-idle [--dim=240] [--lock=300] [--dpms=420] [--suspend=0]
 */

#define _GNU_SOURCE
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
#include <sys/prctl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <wayland-client.h>
#include "ext-idle-notify-v1-client-protocol.h"

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

struct stage_ctx {
    const char *name;
    uint32_t timeout_sec;
    struct ext_idle_notification_v1 *notif;
};

struct app_state {
    struct wl_display *display;
    struct wl_registry *registry;
    struct wl_seat *seat;
    uint32_t seat_name;
    struct ext_idle_notifier_v1 *idle_notifier;
    uint32_t idle_notifier_name;
    struct stage_ctx stages[4];
    int stage_count;
    bool wl_fatal;
};

static void emit_event(const char *ev, const char *stage) {
    printf("{\"event\":\"%s\",\"stage\":\"%s\"}\n", ev, stage);
    fflush(stdout);
}

static void on_idled(void *data, struct ext_idle_notification_v1 *notif) {
    (void)notif;
    struct stage_ctx *ctx = (struct stage_ctx *)data;
    emit_event("idle", ctx->name);
}

static void on_resumed(void *data, struct ext_idle_notification_v1 *notif) {
    (void)notif;
    struct stage_ctx *ctx = (struct stage_ctx *)data;
    emit_event("resumed", ctx->name);
}

static const struct ext_idle_notification_v1_listener notif_listener = {
    .idled = on_idled,
    .resumed = on_resumed,
};

static void destroy_notifications(struct app_state *st) {
    for (int i = 0; i < st->stage_count; i++) {
        if (st->stages[i].notif) {
            ext_idle_notification_v1_destroy(st->stages[i].notif);
            st->stages[i].notif = NULL;
        }
    }
}

static void registry_global(
    void *data,
    struct wl_registry *reg,
    uint32_t name,
    const char *interface,
    uint32_t version
) {
    struct app_state *st = (struct app_state *)data;
    if (strcmp(interface, wl_seat_interface.name) == 0 && !st->seat) {
        st->seat = (struct wl_seat *)wl_registry_bind(reg, name, &wl_seat_interface, 1);
        st->seat_name = name;
    } else if (strcmp(interface, ext_idle_notifier_v1_interface.name) == 0 && !st->idle_notifier) {
        uint32_t max_v = (uint32_t)ext_idle_notifier_v1_interface.version;
        uint32_t v = version < max_v ? version : max_v;
        if (v < 1) v = 1;
        st->idle_notifier = (struct ext_idle_notifier_v1 *)wl_registry_bind(
            reg, name, &ext_idle_notifier_v1_interface, v);
        st->idle_notifier_name = name;
    }
}

static void registry_global_remove(void *data, struct wl_registry *reg, uint32_t name) {
    (void)reg;
    struct app_state *st = (struct app_state *)data;
    if (st->seat && name == st->seat_name) {
        destroy_notifications(st);
        wl_seat_destroy(st->seat);
        st->seat = NULL;
        st->seat_name = 0;
        st->wl_fatal = true;
        g_stop = 1;
    } else if (st->idle_notifier && name == st->idle_notifier_name) {
        destroy_notifications(st);
        ext_idle_notifier_v1_destroy(st->idle_notifier);
        st->idle_notifier = NULL;
        st->idle_notifier_name = 0;
        st->wl_fatal = true;
        g_stop = 1;
    }
}

static const struct wl_registry_listener registry_listener = {
    .global = registry_global,
    .global_remove = registry_global_remove,
};

static int parse_timeout_sec(const char *s, uint32_t *out) {
    if (!s || !*s || s[0] < '0' || s[0] > '9') {
        return -1;
    }
    errno = 0;
    char *end = NULL;
    unsigned long val = strtoul(s, &end, 10);
    if (errno == ERANGE || end == s || *end != '\0') {
        return -1;
    }
    if (val > (unsigned long)(UINT32_MAX / 1000u)) {
        return -1;
    }
    *out = (uint32_t)val;
    return 0;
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

    struct sigaction sa_pipe;
    memset(&sa_pipe, 0, sizeof(sa_pipe));
    sa_pipe.sa_handler = SIG_IGN;
    sigemptyset(&sa_pipe.sa_mask);
    sigaction(SIGPIPE, &sa_pipe, NULL);

    struct app_state st;
    memset(&st, 0, sizeof(st));

    uint32_t dim_sec = 0;
    uint32_t lock_sec = 0;
    uint32_t dpms_sec = 0;
    uint32_t suspend_sec = 0;

    for (int i = 1; i < argc; i++) {
        if (strncmp(argv[i], "--dim=", 6) == 0) {
            if (parse_timeout_sec(argv[i] + 6, &dim_sec) != 0) {
                fprintf(stderr, "shell-idle: invalid --dim timeout: %s\n", argv[i] + 6);
                return 2;
            }
        } else if (strncmp(argv[i], "--lock=", 7) == 0) {
            if (parse_timeout_sec(argv[i] + 7, &lock_sec) != 0) {
                fprintf(stderr, "shell-idle: invalid --lock timeout: %s\n", argv[i] + 7);
                return 2;
            }
        } else if (strncmp(argv[i], "--dpms=", 7) == 0) {
            if (parse_timeout_sec(argv[i] + 7, &dpms_sec) != 0) {
                fprintf(stderr, "shell-idle: invalid --dpms timeout: %s\n", argv[i] + 7);
                return 2;
            }
        } else if (strncmp(argv[i], "--suspend=", 10) == 0) {
            if (parse_timeout_sec(argv[i] + 10, &suspend_sec) != 0) {
                fprintf(stderr, "shell-idle: invalid --suspend timeout: %s\n", argv[i] + 10);
                return 2;
            }
        } else {
            fprintf(stderr, "shell-idle: unknown argument: %s\n", argv[i]);
            return 2;
        }
    }

    st.display = wl_display_connect(NULL);
    if (!st.display) {
        fprintf(stderr, "shell-idle: failed to connect to Wayland display\n");
        return 1;
    }

    st.registry = wl_display_get_registry(st.display);
    if (!st.registry) {
        fprintf(stderr, "shell-idle: failed to get Wayland registry\n");
        wl_display_disconnect(st.display);
        return 1;
    }
    wl_registry_add_listener(st.registry, &registry_listener, &st);
    if (wl_display_roundtrip(st.display) < 0) {
        fprintf(stderr, "shell-idle: Wayland roundtrip failed\n");
        wl_registry_destroy(st.registry);
        wl_display_disconnect(st.display);
        return 1;
    }

    if (!st.seat || !st.idle_notifier) {
        fprintf(stderr, "shell-idle: compositor does not expose wl_seat + ext_idle_notifier_v1\n");
        if (st.idle_notifier) ext_idle_notifier_v1_destroy(st.idle_notifier);
        if (st.seat) wl_seat_destroy(st.seat);
        wl_registry_destroy(st.registry);
        wl_display_disconnect(st.display);
        return 2;
    }

    struct { const char *name; uint32_t sec; } defs[4] = {
        { "dim", dim_sec },
        { "lock", lock_sec },
        { "dpms", dpms_sec },
        { "suspend", suspend_sec },
    };

    for (int i = 0; i < 4; i++) {
        if (defs[i].sec == 0) continue;
        struct stage_ctx *ctx = &st.stages[st.stage_count++];
        ctx->name = defs[i].name;
        ctx->timeout_sec = defs[i].sec;
        ctx->notif = ext_idle_notifier_v1_get_idle_notification(
            st.idle_notifier,
            defs[i].sec * 1000u,
            st.seat
        );
        if (!ctx->notif) {
            fprintf(stderr, "shell-idle: failed to create idle notification for %s\n", defs[i].name);
            destroy_notifications(&st);
            ext_idle_notifier_v1_destroy(st.idle_notifier);
            wl_seat_destroy(st.seat);
            wl_registry_destroy(st.registry);
            wl_display_disconnect(st.display);
            return 1;
        }
        ext_idle_notification_v1_add_listener(ctx->notif, &notif_listener, ctx);
    }

    if (st.stage_count == 0) {
        fprintf(stderr, "shell-idle: no positive timeouts configured\n");
        ext_idle_notifier_v1_destroy(st.idle_notifier);
        wl_seat_destroy(st.seat);
        wl_registry_destroy(st.registry);
        wl_display_disconnect(st.display);
        return 0;
    }

    /* Detect if stdin is a pipe/socket so we can drain/watch EOF without spinning on /dev/null */
    struct stat stdin_sb;
    bool stdin_is_stream = (fstat(STDIN_FILENO, &stdin_sb) == 0 &&
                            (S_ISFIFO(stdin_sb.st_mode) || S_ISSOCK(stdin_sb.st_mode)));
    if (stdin_is_stream) {
        int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
        if (fl >= 0) (void)fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK);
    }

    int wl_fd = wl_display_get_fd(st.display);
    bool flush_pending = false;
    int exit_code = 0;

    if (wl_display_flush(st.display) < 0) {
        if (errno == EAGAIN) {
            flush_pending = true;
        } else {
            st.wl_fatal = true;
            g_stop = 1;
        }
    }

    if (!g_stop) {
        emit_event("ready", "idle");
    }

    while (!g_stop) {
        bool read_prepared = false;
        while (!g_stop) {
            if (wl_display_prepare_read(st.display) == 0) {
                read_prepared = true;
                break;
            }
            if (wl_display_dispatch_pending(st.display) < 0) {
                st.wl_fatal = true;
                g_stop = 1;
                break;
            }
        }
        if (g_stop) {
            if (read_prepared) {
                wl_display_cancel_read(st.display);
            }
            break;
        }

        if (wl_display_flush(st.display) < 0) {
            if (errno == EAGAIN) {
                flush_pending = true;
            } else if (errno != EPIPE) {
                wl_display_cancel_read(st.display);
                st.wl_fatal = true;
                break;
            }
        } else {
            flush_pending = false;
        }

        struct pollfd fds[2];
        fds[0].fd = wl_fd;
        fds[0].events = (short)(POLLIN | (flush_pending ? POLLOUT : 0));
        fds[0].revents = 0;
        fds[1].fd = STDIN_FILENO;
        /* For pipes/sockets watch POLLIN+HUP/ERR; for /dev/null events=0 still catches HUP/ERR without spinning */
        fds[1].events = stdin_is_stream ? POLLIN : 0;
        fds[1].revents = 0;

        int ret = poll(fds, 2, -1);
        if (ret < 0) {
            wl_display_cancel_read(st.display);
            if (errno == EINTR) continue;
            st.wl_fatal = true;
            break;
        }

        if (fds[0].revents & POLLIN) {
            if (wl_display_read_events(st.display) < 0) {
                st.wl_fatal = true;
                break;
            }
            if (wl_display_dispatch_pending(st.display) < 0) {
                st.wl_fatal = true;
                break;
            }
        } else {
            wl_display_cancel_read(st.display);
        }

        if (fds[0].revents & POLLOUT) {
            if (wl_display_flush(st.display) < 0) {
                if (errno != EAGAIN) {
                    st.wl_fatal = true;
                    break;
                }
            } else {
                flush_pending = false;
            }
        }

        if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) {
            st.wl_fatal = true;
            break;
        }

        if (fds[1].revents & (POLLHUP | POLLERR | POLLNVAL)) {
            /* Parent closed stdin or died -> clean exit */
            break;
        }

        if (stdin_is_stream && (fds[1].revents & POLLIN)) {
            char discard[256];
            ssize_t n = read(STDIN_FILENO, discard, sizeof(discard));
            if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
                break;
            }
        }
    }

    if (st.wl_fatal || wl_display_get_error(st.display) != 0) {
        exit_code = 1;
    }

    destroy_notifications(&st);
    if (st.idle_notifier) ext_idle_notifier_v1_destroy(st.idle_notifier);
    if (st.seat) wl_seat_destroy(st.seat);
    if (st.registry) wl_registry_destroy(st.registry);
    wl_display_disconnect(st.display);
    return exit_code;
}
