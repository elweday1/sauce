/*
 * shell-idle — Ultra-lightweight native Wayland `ext-idle-notify-v1` monitor.
 *
 * Connects directly to the Wayland compositor (Niri / Sway / Hyprland), registers
 * idle notification timers that automatically respect Wayland idle inhibitors
 * (`zwp_idle_inhibit_manager_v1`), blocks at 0.00% CPU in `wl_display_dispatch`,
 * and prints newline-delimited JSON events to stdout.
 *
 * Usage:
 *   shell-idle [--lock=300] [--dpms=420] [--suspend=0]
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <stdbool.h>
#include <wayland-client.h>
#include "ext-idle-notify-v1-client-protocol.h"

struct stage_ctx {
	const char *name;
	uint32_t timeout_sec;
	struct ext_idle_notification_v1 *notif;
};

struct app_state {
	struct wl_display *display;
	struct wl_registry *registry;
	struct wl_seat *seat;
	struct ext_idle_notifier_v1 *idle_notifier;
	struct stage_ctx stages[4];
	int stage_count;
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

static void registry_global(
	void *data,
	struct wl_registry *reg,
	uint32_t name,
	const char *interface,
	uint32_t version
) {
	struct app_state *st = (struct app_state *)data;
	if (strcmp(interface, wl_seat_interface.name) == 0 && !st->seat) {
		st->seat = wl_registry_bind(reg, name, &wl_seat_interface, 1);
	} else if (strcmp(interface, ext_idle_notifier_v1_interface.name) == 0 && !st->idle_notifier) {
		uint32_t v = version >= 2 ? 2 : 1;
		st->idle_notifier = wl_registry_bind(reg, name, &ext_idle_notifier_v1_interface, v);
	}
}

static void registry_global_remove(void *data, struct wl_registry *reg, uint32_t name) {
	(void)data;
	(void)reg;
	(void)name;
}

static const struct wl_registry_listener registry_listener = {
	.global = registry_global,
	.global_remove = registry_global_remove,
};

int main(int argc, char **argv) {
	struct app_state st;
	memset(&st, 0, sizeof(st));

	uint32_t dim_sec = 0;
	uint32_t lock_sec = 0;
	uint32_t dpms_sec = 0;
	uint32_t suspend_sec = 0;

	for (int i = 1; i < argc; i++) {
		if (strncmp(argv[i], "--dim=", 6) == 0) {
			dim_sec = (uint32_t)atoi(argv[i] + 6);
		} else if (strncmp(argv[i], "--lock=", 7) == 0) {
			lock_sec = (uint32_t)atoi(argv[i] + 7);
		} else if (strncmp(argv[i], "--dpms=", 7) == 0) {
			dpms_sec = (uint32_t)atoi(argv[i] + 7);
		} else if (strncmp(argv[i], "--suspend=", 10) == 0) {
			suspend_sec = (uint32_t)atoi(argv[i] + 10);
		}
	}

	st.display = wl_display_connect(NULL);
	if (!st.display) {
		fprintf(stderr, "shell-idle: failed to connect to Wayland display\n");
		return 1;
	}

	st.registry = wl_display_get_registry(st.display);
	wl_registry_add_listener(st.registry, &registry_listener, &st);
	wl_display_roundtrip(st.display);

	if (!st.seat || !st.idle_notifier) {
		fprintf(stderr, "shell-idle: compositor does not expose wl_seat + ext_idle_notifier_v1\n");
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
		ext_idle_notification_v1_add_listener(ctx->notif, &notif_listener, ctx);
	}

	if (st.stage_count == 0) {
		fprintf(stderr, "shell-idle: no positive timeouts configured\n");
		return 0;
	}

	wl_display_flush(st.display);
	emit_event("ready", "idle");

	while (wl_display_dispatch(st.display) != -1) {
		/* blocked at 0.00% CPU waiting for Wayland compositor idle events */
	}

	return 0;
}
