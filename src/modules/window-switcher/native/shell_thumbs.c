/*
 * shell-thumbs — Silent, Zero-Clipboard Live Wayland Window Thumbnail Helper.
 *
 * Uses standard Wayland staging protocols:
 * - ext-foreign-toplevel-list-v1
 * - ext-image-capture-source-v1 (ext_foreign_toplevel_image_capture_source_manager_v1)
 * - ext-image-copy-capture-v1
 *
 * Architecture & Hardening:
 * - Zero idle CPU: blocks in poll() on Wayland display fd + stdin waiting for commands.
 * - Zero extra runtime deps: pure C11 + libwayland-client; outputs downscaled binary
 *   PPM (P6) files that GTK4 Gdk.Texture.new_from_filename() loads natively.
 * - Secure storage: $XDG_RUNTIME_DIR/shell/thumbs (0700), atomic mkstemp + fchmod(0600)
 *   + rename() to <sanitized-id>.ppm, automatic unlink() when toplevels close.
 * - prctl(PR_SET_PDEATHSIG, SIGTERM) + parent PID check prevents orphan processes.
 *
 * Input (stdin, line-delimited):
 *   capture-all
 *   capture <identifier>
 *   capture-app <app_id>
 *   list
 *   quit
 *
 * Output (stdout, NDJSON):
 *   {"type":"ready","count":N}
 *   {"type":"unsupported"}
 *   {"type":"thumb","id":"...","appId":"...","title":"...","path":"...","width":W,"height":H}
 *   {"type":"toplevel","id":"...","appId":"...","title":"..."}
 *   {"type":"closed","id":"..."}
 *   {"type":"done"}
 */

#define _GNU_SOURCE
#include <ctype.h>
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
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <wayland-client.h>
#include "ext-foreign-toplevel-list-v1-client-protocol.h"
#include "ext-image-capture-source-v1-client-protocol.h"
#include "ext-image-copy-capture-v1-client-protocol.h"

#define MAX_THUMB_W 640u
#define MAX_THUMB_H 420u
#define MAX_SRC_DIM 16384u
#define MAX_STDIN_LINE 4096u
#define CAPTURE_TIMEOUT_MS 350

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
	(void)sig;
	g_stop = 1;
}

static int64_t monotonic_ms(void) {
	struct timespec ts;
	if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
	return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

static char *xstrdup(const char *s) {
	if (!s) return NULL;
	size_t n = strlen(s) + 1;
	char *p = malloc(n);
	if (p) memcpy(p, s, n);
	return p;
}

static void json_write_escaped(FILE *out, const char *s) {
	fputc('"', out);
	if (s) {
		for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
			unsigned char c = *p;
			switch (c) {
			case '"':  fputs("\\\"", out); break;
			case '\\': fputs("\\\\", out); break;
			case '\b': fputs("\\b", out); break;
			case '\f': fputs("\\f", out); break;
			case '\n': fputs("\\n", out); break;
			case '\r': fputs("\\r", out); break;
			case '\t': fputs("\\t", out); break;
			default:
				if (c < 0x20) {
					fprintf(out, "\\u%04x", c);
				} else {
					fputc((int)c, out);
				}
				break;
			}
		}
	}
	fputc('"', out);
}

static void sanitize_id(const char *src, char *dst, size_t dst_cap, const void *fallback_ptr) {
	size_t w = 0;
	if (src) {
		for (size_t i = 0; src[i] && w + 1 < dst_cap && w < 96; i++) {
			unsigned char c = (unsigned char)src[i];
			if (isalnum(c) || c == '_' || c == '-' || c == '.') {
				/* Avoid leading dot or ".." */
				if (c == '.' && (w == 0 || dst[w - 1] == '.')) continue;
				dst[w++] = (char)c;
			} else {
				dst[w++] = '_';
			}
		}
	}
	if (w == 0) {
		snprintf(dst, dst_cap, "win_%lx", (unsigned long)(uintptr_t)fallback_ptr);
	} else {
		dst[w] = '\0';
	}
}

static bool ensure_secure_dir(const char *path) {
	struct stat st;
	if (lstat(path, &st) == 0) {
		if (!S_ISDIR(st.st_mode)) return false;
		if (st.st_uid != geteuid()) return false;
		chmod(path, 0700);
		return true;
	}
	if (mkdir(path, 0700) != 0 && errno != EEXIST) {
		return false;
	}
	if (lstat(path, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != geteuid()) {
		return false;
	}
	chmod(path, 0700);
	return true;
}

static bool init_thumbs_dir(char *out_dir, size_t cap) {
	const char *runtime = getenv("XDG_RUNTIME_DIR");
	if (!runtime || runtime[0] != '/') return false;

	char base[PATH_MAX];
	int n = snprintf(base, sizeof(base), "%s/shell", runtime);
	if (n <= 0 || (size_t)n >= sizeof(base)) return false;
	if (!ensure_secure_dir(base)) return false;

	n = snprintf(out_dir, cap, "%s/thumbs", base);
	if (n <= 0 || (size_t)n >= cap) return false;
	if (!ensure_secure_dir(out_dir)) return false;
	return true;
}

typedef struct ToplevelNode {
	struct ext_foreign_toplevel_handle_v1 *handle;
	char *identifier;
	char *app_id;
	char *title;
	char *pending_identifier;
	char *pending_app_id;
	char *pending_title;
	char *thumb_path;
	bool closed;
	struct ToplevelNode *next;
} ToplevelNode;

typedef struct AppState {
	struct wl_display *display;
	struct wl_registry *registry;
	struct wl_shm *shm;
	struct ext_foreign_toplevel_list_v1 *toplevel_list;
	struct ext_foreign_toplevel_image_capture_source_manager_v1 *source_mgr;
	struct ext_image_copy_capture_manager_v1 *capture_mgr;
	ToplevelNode *toplevels;
	char thumbs_dir[PATH_MAX];
	bool list_finished;
	char stream_app[256];
	char stream_id[128];
	uint64_t last_stream_ms;
} AppState;

/* ==================== FOREIGN TOPLEVEL HANDLERS ==================== */

static void on_tl_closed(void *data, struct ext_foreign_toplevel_handle_v1 *handle) {
	(void)handle;
	ToplevelNode *node = (ToplevelNode *)data;
	if (!node) return;
	node->closed = true;
	if (node->thumb_path) {
		unlink(node->thumb_path);
		free(node->thumb_path);
		node->thumb_path = NULL;
	}
	if (node->identifier) {
		fputs("{\"type\":\"closed\",\"id\":", stdout);
		json_write_escaped(stdout, node->identifier);
		fputs("}\n", stdout);
		fflush(stdout);
	}
}

static void on_tl_done(void *data, struct ext_foreign_toplevel_handle_v1 *handle) {
	(void)handle;
	ToplevelNode *node = (ToplevelNode *)data;
	if (!node || node->closed) return;
	if (node->pending_identifier) {
		free(node->identifier);
		node->identifier = node->pending_identifier;
		node->pending_identifier = NULL;
	}
	if (node->pending_app_id) {
		free(node->app_id);
		node->app_id = node->pending_app_id;
		node->pending_app_id = NULL;
	}
	if (node->pending_title) {
		free(node->title);
		node->title = node->pending_title;
		node->pending_title = NULL;
	}
}

static void on_tl_title(void *data, struct ext_foreign_toplevel_handle_v1 *handle, const char *title) {
	(void)handle;
	ToplevelNode *node = (ToplevelNode *)data;
	if (!node) return;
	free(node->pending_title);
	node->pending_title = xstrdup(title ? title : "");
}

static void on_tl_app_id(void *data, struct ext_foreign_toplevel_handle_v1 *handle, const char *app_id) {
	(void)handle;
	ToplevelNode *node = (ToplevelNode *)data;
	if (!node) return;
	free(node->pending_app_id);
	node->pending_app_id = xstrdup(app_id ? app_id : "");
}

static void on_tl_identifier(void *data, struct ext_foreign_toplevel_handle_v1 *handle, const char *id) {
	(void)handle;
	ToplevelNode *node = (ToplevelNode *)data;
	if (!node) return;
	free(node->pending_identifier);
	node->pending_identifier = xstrdup(id ? id : "");
}

static const struct ext_foreign_toplevel_handle_v1_listener g_tl_handle_listener = {
	.closed = on_tl_closed,
	.done = on_tl_done,
	.title = on_tl_title,
	.app_id = on_tl_app_id,
	.identifier = on_tl_identifier,
};

static void on_list_toplevel(void *data, struct ext_foreign_toplevel_list_v1 *list,
                             struct ext_foreign_toplevel_handle_v1 *handle) {
	(void)list;
	AppState *app = (AppState *)data;
	ToplevelNode *node = calloc(1, sizeof(*node));
	if (!node) {
		ext_foreign_toplevel_handle_v1_destroy(handle);
		return;
	}
	node->handle = handle;
	node->next = app->toplevels;
	app->toplevels = node;
	ext_foreign_toplevel_handle_v1_add_listener(handle, &g_tl_handle_listener, node);
}

static void on_list_finished(void *data, struct ext_foreign_toplevel_list_v1 *list) {
	(void)list;
	AppState *app = (AppState *)data;
	app->list_finished = true;
}

static const struct ext_foreign_toplevel_list_v1_listener g_tl_list_listener = {
	.toplevel = on_list_toplevel,
	.finished = on_list_finished,
};

static void prune_closed_toplevels(AppState *app) {
	ToplevelNode **pp = &app->toplevels;
	while (*pp) {
		ToplevelNode *cur = *pp;
		if (cur->closed) {
			*pp = cur->next;
			if (cur->handle) ext_foreign_toplevel_handle_v1_destroy(cur->handle);
			if (cur->thumb_path) {
				unlink(cur->thumb_path);
				free(cur->thumb_path);
			}
			free(cur->identifier);
			free(cur->app_id);
			free(cur->title);
			free(cur->pending_identifier);
			free(cur->pending_app_id);
			free(cur->pending_title);
			free(cur);
		} else {
			pp = &cur->next;
		}
	}
}

/* ==================== REGISTRY ==================== */

static void on_registry_global(void *data, struct wl_registry *registry, uint32_t name,
                               const char *interface, uint32_t version) {
	(void)version;
	AppState *app = (AppState *)data;
	if (strcmp(interface, wl_shm_interface.name) == 0 && !app->shm) {
		app->shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
	} else if (strcmp(interface, ext_foreign_toplevel_list_v1_interface.name) == 0 && !app->toplevel_list) {
		app->toplevel_list = wl_registry_bind(registry, name, &ext_foreign_toplevel_list_v1_interface, 1);
		ext_foreign_toplevel_list_v1_add_listener(app->toplevel_list, &g_tl_list_listener, app);
	} else if (strcmp(interface, ext_foreign_toplevel_image_capture_source_manager_v1_interface.name) == 0 &&
	           !app->source_mgr) {
		app->source_mgr = wl_registry_bind(
			registry, name, &ext_foreign_toplevel_image_capture_source_manager_v1_interface, 1);
	} else if (strcmp(interface, ext_image_copy_capture_manager_v1_interface.name) == 0 &&
	           !app->capture_mgr) {
		app->capture_mgr = wl_registry_bind(
			registry, name, &ext_image_copy_capture_manager_v1_interface, 1);
	}
}

static void on_registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
	(void)data;
	(void)registry;
	(void)name;
}

static const struct wl_registry_listener g_registry_listener = {
	.global = on_registry_global,
	.global_remove = on_registry_global_remove,
};

/* ==================== IMAGE COPY CAPTURE ==================== */

typedef struct CaptureCtx {
	uint32_t width;
	uint32_t height;
	uint32_t shm_format;
	int shm_prio;
	bool constraints_done;
	bool stopped;
	bool frame_ready;
	bool frame_failed;
	uint32_t transform;
} CaptureCtx;

static int shm_format_priority(uint32_t fmt) {
	switch (fmt) {
	/* Prefer alpha-bearing formats first so CSD transparent margins/shadows can be cropped cleanly */
	case WL_SHM_FORMAT_ARGB8888: return 4;
	case WL_SHM_FORMAT_ABGR8888: return 3;
	case WL_SHM_FORMAT_XRGB8888: return 2;
	case WL_SHM_FORMAT_XBGR8888: return 1;
	default: return 0;
	}
}

static void on_session_buffer_size(void *data, struct ext_image_copy_capture_session_v1 *s,
                                   uint32_t width, uint32_t height) {
	(void)s;
	CaptureCtx *c = (CaptureCtx *)data;
	c->width = width;
	c->height = height;
}

static void on_session_shm_format(void *data, struct ext_image_copy_capture_session_v1 *s,
                                  uint32_t format) {
	(void)s;
	CaptureCtx *c = (CaptureCtx *)data;
	int prio = shm_format_priority(format);
	if (prio > c->shm_prio) {
		c->shm_prio = prio;
		c->shm_format = format;
	}
}

static void on_session_dmabuf_device(void *data, struct ext_image_copy_capture_session_v1 *s,
                                     struct wl_array *device) {
	(void)data;
	(void)s;
	(void)device;
}

static void on_session_dmabuf_format(void *data, struct ext_image_copy_capture_session_v1 *s,
                                     uint32_t format, struct wl_array *modifiers) {
	(void)data;
	(void)s;
	(void)format;
	(void)modifiers;
}

static void on_session_done(void *data, struct ext_image_copy_capture_session_v1 *s) {
	(void)s;
	CaptureCtx *c = (CaptureCtx *)data;
	c->constraints_done = true;
}

static void on_session_stopped(void *data, struct ext_image_copy_capture_session_v1 *s) {
	(void)s;
	CaptureCtx *c = (CaptureCtx *)data;
	c->stopped = true;
}

static const struct ext_image_copy_capture_session_v1_listener g_session_listener = {
	.buffer_size = on_session_buffer_size,
	.shm_format = on_session_shm_format,
	.dmabuf_device = on_session_dmabuf_device,
	.dmabuf_format = on_session_dmabuf_format,
	.done = on_session_done,
	.stopped = on_session_stopped,
};

static void on_frame_transform(void *data, struct ext_image_copy_capture_frame_v1 *f,
                               uint32_t transform) {
	(void)f;
	CaptureCtx *c = (CaptureCtx *)data;
	c->transform = transform;
}

static void on_frame_damage(void *data, struct ext_image_copy_capture_frame_v1 *f,
                            int32_t x, int32_t y, int32_t w, int32_t h) {
	(void)data;
	(void)f;
	(void)x;
	(void)y;
	(void)w;
	(void)h;
}

static void on_frame_presentation_time(void *data, struct ext_image_copy_capture_frame_v1 *f,
                                       uint32_t tv_sec_hi, uint32_t tv_sec_lo, uint32_t tv_nsec) {
	(void)data;
	(void)f;
	(void)tv_sec_hi;
	(void)tv_sec_lo;
	(void)tv_nsec;
}

static void on_frame_ready(void *data, struct ext_image_copy_capture_frame_v1 *f) {
	(void)f;
	CaptureCtx *c = (CaptureCtx *)data;
	c->frame_ready = true;
}

static void on_frame_failed(void *data, struct ext_image_copy_capture_frame_v1 *f, uint32_t reason) {
	(void)f;
	(void)reason;
	CaptureCtx *c = (CaptureCtx *)data;
	c->frame_failed = true;
}

static const struct ext_image_copy_capture_frame_v1_listener g_frame_listener = {
	.transform = on_frame_transform,
	.damage = on_frame_damage,
	.presentation_time = on_frame_presentation_time,
	.ready = on_frame_ready,
	.failed = on_frame_failed,
};

static bool wait_wayland_until(struct wl_display *display, const bool *done1, const bool *done2,
                               const bool *done3, const bool *done4, int timeout_ms) {
	int wl_fd = wl_display_get_fd(display);
	int64_t deadline = monotonic_ms() + timeout_ms;

	while (!g_stop) {
		if ((done1 && *done1) || (done2 && *done2) || (done3 && *done3) || (done4 && *done4)) {
			return true;
		}
		while (wl_display_prepare_read(display) != 0) {
			if (wl_display_dispatch_pending(display) < 0) return false;
			if ((done1 && *done1) || (done2 && *done2) || (done3 && *done3) || (done4 && *done4)) {
				return true;
			}
		}
		if (wl_display_flush(display) < 0 && errno != EAGAIN) {
			wl_display_cancel_read(display);
			return false;
		}

		int64_t rem = deadline - monotonic_ms();
		if (rem <= 0) {
			wl_display_cancel_read(display);
			return false;
		}

		struct pollfd pfd = { .fd = wl_fd, .events = POLLIN };
		int ret = poll(&pfd, 1, (int)rem);
		if (ret > 0) {
			if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) {
				wl_display_cancel_read(display);
				return false;
			}
			if (pfd.revents & POLLIN) {
				if (wl_display_read_events(display) < 0) return false;
				if (wl_display_dispatch_pending(display) < 0) return false;
			} else {
				wl_display_cancel_read(display);
			}
		} else {
			wl_display_cancel_read(display);
			if (ret == 0 || errno != EINTR) return false;
		}
	}
	return false;
}

static bool write_all_fd(int fd, const uint8_t *buf, size_t len) {
	size_t off = 0;
	while (off < len) {
		ssize_t n = write(fd, buf + off, len - off);
		if (n < 0) {
			if (errno == EINTR) continue;
			return false;
		}
		off += (size_t)n;
	}
	return true;
}

/* Sample logical upright pixel (x, y) in [0..lw) x [0..lh) under any Wayland output transform. */
static inline const uint8_t *sample_src_px(const uint8_t *src, uint32_t sw, uint32_t sh,
                                           uint32_t x, uint32_t y, uint32_t transform) {
	uint32_t rx = x;
	uint32_t ry = y;
	switch (transform) {
		case WL_OUTPUT_TRANSFORM_90:
			rx = sw - 1u - y;
			ry = x;
			break;
		case WL_OUTPUT_TRANSFORM_180:
			rx = sw - 1u - x;
			ry = sh - 1u - y;
			break;
		case WL_OUTPUT_TRANSFORM_270:
			rx = y;
			ry = sh - 1u - x;
			break;
		case WL_OUTPUT_TRANSFORM_FLIPPED:
			rx = sw - 1u - x;
			ry = y;
			break;
		case WL_OUTPUT_TRANSFORM_FLIPPED_90:
			rx = sw - 1u - y;
			ry = sh - 1u - x;
			break;
		case WL_OUTPUT_TRANSFORM_FLIPPED_180:
			rx = x;
			ry = sh - 1u - y;
			break;
		case WL_OUTPUT_TRANSFORM_FLIPPED_270:
			rx = y;
			ry = x;
			break;
		default:
			break;
	}
	return src + ((size_t)ry * (size_t)sw + (size_t)rx) * 4u;
}

static bool row_is_transparent_margin(const uint8_t *src, uint32_t sw, uint32_t sh,
                                      uint32_t lw, uint32_t y, uint32_t transform) {
	uint32_t x0 = lw / 6u;
	uint32_t x1 = lw - x0;
	if (x1 <= x0) {
		x0 = 0;
		x1 = lw;
	}
	uint32_t step = (x1 - x0 > 64u) ? ((x1 - x0) / 64u) : 1u;
	uint32_t total = 0, solid = 0;
	for (uint32_t x = x0; x < x1; x += step) {
		const uint8_t *px = sample_src_px(src, sw, sh, x, y, transform);
		if (px[3] >= 48u) solid++;
		total++;
	}
	return total > 0 && solid * 4u < total;
}

static bool col_is_transparent_margin(const uint8_t *src, uint32_t sw, uint32_t sh,
                                      uint32_t x, uint32_t y0, uint32_t y1,
                                      uint32_t transform) {
	uint32_t span = y1 - y0;
	uint32_t sy0 = y0 + span / 6u;
	uint32_t sy1 = y1 - span / 6u;
	if (sy1 <= sy0) {
		sy0 = y0;
		sy1 = y1;
	}
	uint32_t step = (sy1 - sy0 > 64u) ? ((sy1 - sy0) / 64u) : 1u;
	uint32_t total = 0, solid = 0;
	for (uint32_t y = sy0; y < sy1; y += step) {
		const uint8_t *px = sample_src_px(src, sw, sh, x, y, transform);
		if (px[3] >= 48u) solid++;
		total++;
	}
	return total > 0 && solid * 4u < total;
}

static bool row_is_pure_black(const uint8_t *src, uint32_t sw, uint32_t sh,
                              uint32_t y, uint32_t x0, uint32_t x1,
                              uint32_t transform) {
	uint32_t span = x1 - x0;
	uint32_t sx0 = x0 + span / 10u;
	uint32_t sx1 = x1 - span / 10u;
	if (sx1 <= sx0) {
		sx0 = x0;
		sx1 = x1;
	}
	uint32_t step = (sx1 - sx0 > 96u) ? ((sx1 - sx0) / 96u) : 1u;
	for (uint32_t x = sx0; x < sx1; x += step) {
		const uint8_t *px = sample_src_px(src, sw, sh, x, y, transform);
		if (px[0] > 2u || px[1] > 2u || px[2] > 2u) return false;
	}
	return true;
}

static bool col_is_pure_black(const uint8_t *src, uint32_t sw, uint32_t sh,
                              uint32_t x, uint32_t y0, uint32_t y1,
                              uint32_t transform) {
	uint32_t span = y1 - y0;
	uint32_t sy0 = y0 + span / 10u;
	uint32_t sy1 = y1 - span / 10u;
	if (sy1 <= sy0) {
		sy0 = y0;
		sy1 = y1;
	}
	uint32_t step = (sy1 - sy0 > 96u) ? ((sy1 - sy0) / 96u) : 1u;
	for (uint32_t y = sy0; y < sy1; y += step) {
		const uint8_t *px = sample_src_px(src, sw, sh, x, y, transform);
		if (px[0] > 2u || px[1] > 2u || px[2] > 2u) return false;
	}
	return true;
}

static bool write_downscaled_ppm(const uint8_t *src, uint32_t sw, uint32_t sh, uint32_t shm_fmt,
                                 uint32_t transform, const char *final_path,
                                 uint32_t *out_dw, uint32_t *out_dh) {
	if (!src || sw == 0 || sh == 0) return false;

	bool rotated = (transform == WL_OUTPUT_TRANSFORM_90 ||
	                transform == WL_OUTPUT_TRANSFORM_270 ||
	                transform == WL_OUTPUT_TRANSFORM_FLIPPED_90 ||
	                transform == WL_OUTPUT_TRANSFORM_FLIPPED_270);
	uint32_t lw = rotated ? sh : sw;
	uint32_t lh = rotated ? sw : sh;
	bool is_bgr = (shm_fmt == WL_SHM_FORMAT_XBGR8888 || shm_fmt == WL_SHM_FORMAT_ABGR8888);
	bool has_alpha = (shm_fmt == WL_SHM_FORMAT_ARGB8888 || shm_fmt == WL_SHM_FORMAT_ABGR8888);

	/* 1. Auto-crop transparent CSD shadow/resize margins at full native resolution */
	uint32_t cx0 = 0, cy0 = 0, cx1 = lw, cy1 = lh;
	if (has_alpha && lw > 64u && lh > 64u) {
		uint32_t max_y_trim = lh / 8u;
		uint32_t max_x_trim = lw / 8u;
		while (cy0 < max_y_trim && row_is_transparent_margin(src, sw, sh, lw, cy0, transform)) {
			cy0++;
		}
		while (cy1 > lh - max_y_trim && cy1 > cy0 + 32u &&
		       row_is_transparent_margin(src, sw, sh, lw, cy1 - 1u, transform)) {
			cy1--;
		}
		while (cx0 < max_x_trim && col_is_transparent_margin(src, sw, sh, cx0, cy0, cy1, transform)) {
			cx0++;
		}
		while (cx1 > lw - max_x_trim && cx1 > cx0 + 32u &&
		       col_is_transparent_margin(src, sw, sh, cx1 - 1u, cy0, cy1, transform)) {
			cx1--;
		}
	}

	/* 2. Strip uniform pure-black outer border frames (e.g. flattened Electron/Chromium CSD margins)
	 *    ONLY when all 4 edges carry a uniform pure-black frame so real dark content is untouched. */
	if (cx1 > cx0 + 64u && cy1 > cy0 + 64u) {
		uint32_t cw0 = cx1 - cx0;
		uint32_t ch0 = cy1 - cy0;
		uint32_t max_bt = (ch0 / 12u < 48u) ? (ch0 / 12u) : 48u;
		uint32_t max_bl = (cw0 / 12u < 48u) ? (cw0 / 12u) : 48u;
		uint32_t t = 0, b = 0, l = 0, r = 0;
		while (t < max_bt && row_is_pure_black(src, sw, sh, cy0 + t, cx0, cx1, transform)) t++;
		while (b < max_bt && row_is_pure_black(src, sw, sh, cy1 - 1u - b, cx0, cx1, transform)) b++;
		while (l < max_bl && col_is_pure_black(src, sw, sh, cx0 + l, cy0, cy1, transform)) l++;
		while (r < max_bl && col_is_pure_black(src, sw, sh, cx1 - 1u - r, cy0, cy1, transform)) r++;
		if (t > 0 && b > 0 && l > 0 && r > 0 &&
		    cx0 + l + 32u < cx1 - r && cy0 + t + 32u < cy1 - b) {
			/* Inset 1 extra px to eliminate half-blended dark anti-aliased border fringe */
			if (cx0 + l + 34u < cx1 - r) { l++; r++; }
			if (cy0 + t + 34u < cy1 - b) { t++; b++; }
			cx0 += l;
			cx1 -= r;
			cy0 += t;
			cy1 -= b;
		}
	}

	uint32_t cw = cx1 - cx0;
	uint32_t ch = cy1 - cy0;
	if (cw == 0 || ch == 0) {
		cx0 = 0; cy0 = 0; cw = lw; ch = lh;
	}

	uint32_t dw = cw;
	uint32_t dh = ch;
	if (dw > MAX_THUMB_W) {
		dh = (uint32_t)(((uint64_t)dh * MAX_THUMB_W + dw / 2) / dw);
		dw = MAX_THUMB_W;
	}
	if (dh > MAX_THUMB_H) {
		dw = (uint32_t)(((uint64_t)dw * MAX_THUMB_H + dh / 2) / dh);
		dh = MAX_THUMB_H;
	}
	if (dw == 0) dw = 1;
	if (dh == 0) dh = 1;

	size_t rgb_len = (size_t)dw * (size_t)dh * 3u;
	uint8_t *rgb = malloc(rgb_len);
	if (!rgb) return false;

	/* 3. Full-coverage area-averaged box filter (zero pixel skipping, alpha-unpremultiplied so
	 *    rounded window corners never bleed black into the thumbnail edges). */
	for (uint32_t dy = 0; dy < dh; dy++) {
		uint32_t y0 = cy0 + (uint32_t)(((uint64_t)dy * ch) / dh);
		uint32_t y1 = cy0 + (uint32_t)(((uint64_t)(dy + 1) * ch) / dh);
		if (y1 <= y0) y1 = y0 + 1;
		if (y1 > cy1) y1 = cy1;

		for (uint32_t dx = 0; dx < dw; dx++) {
			uint32_t x0 = cx0 + (uint32_t)(((uint64_t)dx * cw) / dw);
			uint32_t x1 = cx0 + (uint32_t)(((uint64_t)(dx + 1) * cw) / dw);
			if (x1 <= x0) x1 = x0 + 1;
			if (x1 > cx1) x1 = cx1;

			uint64_t r_sum = 0, g_sum = 0, b_sum = 0, a_sum = 0, cnt = 0;
			for (uint32_t sy = y0; sy < y1; sy++) {
				for (uint32_t sx = x0; sx < x1; sx++) {
					const uint8_t *px = sample_src_px(src, sw, sh, sx, sy, transform);
					if (has_alpha) {
						uint32_t a = px[3];
						if (a == 0u) continue;
						a_sum += a;
					}
					if (is_bgr) {
						/* Little-endian XBGR8888 / ABGR8888: bytes are R, G, B, X/A */
						r_sum += px[0];
						g_sum += px[1];
						b_sum += px[2];
					} else {
						/* Little-endian XRGB8888 / ARGB8888: bytes are B, G, R, X/A */
						b_sum += px[0];
						g_sum += px[1];
						r_sum += px[2];
					}
					cnt++;
				}
			}

			size_t off = ((size_t)dy * (size_t)dw + (size_t)dx) * 3u;
			if (has_alpha && a_sum > 0) {
				uint64_t r_out = (r_sum * 255u + a_sum / 2u) / a_sum;
				uint64_t g_out = (g_sum * 255u + a_sum / 2u) / a_sum;
				uint64_t b_out = (b_sum * 255u + a_sum / 2u) / a_sum;
				rgb[off + 0] = (uint8_t)(r_out > 255u ? 255u : r_out);
				rgb[off + 1] = (uint8_t)(g_out > 255u ? 255u : g_out);
				rgb[off + 2] = (uint8_t)(b_out > 255u ? 255u : b_out);
			} else if (!has_alpha && cnt > 0) {
				rgb[off + 0] = (uint8_t)((r_sum + cnt / 2u) / cnt);
				rgb[off + 1] = (uint8_t)((g_sum + cnt / 2u) / cnt);
				rgb[off + 2] = (uint8_t)((b_sum + cnt / 2u) / cnt);
			} else {
				rgb[off + 0] = rgb[off + 1] = rgb[off + 2] = 0;
			}
		}
	}

	char tmp_path[PATH_MAX];
	int tn = snprintf(tmp_path, sizeof(tmp_path), "%s.tmp.XXXXXX", final_path);
	if (tn <= 0 || (size_t)tn >= sizeof(tmp_path)) {
		free(rgb);
		return false;
	}

	int fd = mkstemp(tmp_path);
	if (fd < 0) {
		free(rgb);
		return false;
	}
	fchmod(fd, 0600);

	char hdr[64];
	int hlen = snprintf(hdr, sizeof(hdr), "P6\n%u %u\n255\n", dw, dh);
	bool ok = hlen > 0 &&
	          write_all_fd(fd, (const uint8_t *)hdr, (size_t)hlen) &&
	          write_all_fd(fd, rgb, rgb_len);
	close(fd);
	free(rgb);

	if (!ok || rename(tmp_path, final_path) != 0) {
		unlink(tmp_path);
		return false;
	}

	*out_dw = dw;
	*out_dh = dh;
	return true;
}

static bool capture_toplevel(AppState *app, ToplevelNode *tl) {
	if (!tl || tl->closed || !tl->handle) return false;
	if (!app->shm || !app->source_mgr || !app->capture_mgr) return false;

	struct ext_image_capture_source_v1 *source = NULL;
	struct ext_image_copy_capture_session_v1 *session = NULL;
	struct ext_image_copy_capture_frame_v1 *frame = NULL;
	struct wl_shm_pool *pool = NULL;
	struct wl_buffer *buffer = NULL;
	int mem_fd = -1;
	void *mapped = MAP_FAILED;
	size_t map_size = 0;
	bool ok = false;

	CaptureCtx ctx;
	memset(&ctx, 0, sizeof(ctx));

	source = ext_foreign_toplevel_image_capture_source_manager_v1_create_source(
		app->source_mgr, tl->handle);
	if (!source) goto cleanup;

	/* options = 0: do not paint cursor */
	session = ext_image_copy_capture_manager_v1_create_session(app->capture_mgr, source, 0);
	if (!session) goto cleanup;
	ext_image_copy_capture_session_v1_add_listener(session, &g_session_listener, &ctx);

	if (!wait_wayland_until(app->display, &ctx.constraints_done, &ctx.stopped, &tl->closed, NULL,
	                        CAPTURE_TIMEOUT_MS)) {
		goto cleanup;
	}
	if (ctx.stopped || tl->closed || !ctx.constraints_done) goto cleanup;
	if (ctx.width == 0 || ctx.height == 0 || ctx.width > MAX_SRC_DIM || ctx.height > MAX_SRC_DIM) {
		goto cleanup;
	}
	if (ctx.shm_prio == 0) goto cleanup;

	uint32_t stride = ctx.width * 4u;
	map_size = (size_t)stride * (size_t)ctx.height;
	if (map_size == 0 || map_size > (size_t)MAX_SRC_DIM * (size_t)MAX_SRC_DIM * 4u) {
		goto cleanup;
	}

	mem_fd = memfd_create("shell-thumbs", MFD_CLOEXEC);
	if (mem_fd < 0) goto cleanup;
	if (ftruncate(mem_fd, (off_t)map_size) != 0) goto cleanup;

	mapped = mmap(NULL, map_size, PROT_READ | PROT_WRITE, MAP_SHARED, mem_fd, 0);
	if (mapped == MAP_FAILED) goto cleanup;

	pool = wl_shm_create_pool(app->shm, mem_fd, (int32_t)map_size);
	if (!pool) goto cleanup;
	buffer = wl_shm_pool_create_buffer(
		pool, 0, (int32_t)ctx.width, (int32_t)ctx.height, (int32_t)stride, ctx.shm_format);
	if (!buffer) goto cleanup;

	frame = ext_image_copy_capture_session_v1_create_frame(session);
	if (!frame) goto cleanup;
	ext_image_copy_capture_frame_v1_add_listener(frame, &g_frame_listener, &ctx);
	ext_image_copy_capture_frame_v1_attach_buffer(frame, buffer);
	ext_image_copy_capture_frame_v1_damage_buffer(frame, 0, 0, (int32_t)ctx.width, (int32_t)ctx.height);
	ext_image_copy_capture_frame_v1_capture(frame);

	if (!wait_wayland_until(app->display, &ctx.frame_ready, &ctx.frame_failed, &ctx.stopped,
	                        &tl->closed, CAPTURE_TIMEOUT_MS)) {
		goto cleanup;
	}
	if (!ctx.frame_ready || ctx.frame_failed || ctx.stopped || tl->closed) goto cleanup;

	char safe_id[128];
	sanitize_id(tl->identifier, safe_id, sizeof(safe_id), tl);
	char out_path[PATH_MAX];
	int pn = snprintf(out_path, sizeof(out_path), "%s/%s.ppm", app->thumbs_dir, safe_id);
	if (pn <= 0 || (size_t)pn >= sizeof(out_path)) goto cleanup;

	uint32_t dw = 0, dh = 0;
	if (write_downscaled_ppm((const uint8_t *)mapped, ctx.width, ctx.height, ctx.shm_format,
	                         ctx.transform, out_path, &dw, &dh)) {
		free(tl->thumb_path);
		tl->thumb_path = xstrdup(out_path);

		fputs("{\"type\":\"thumb\",\"id\":", stdout);
		json_write_escaped(stdout, tl->identifier ? tl->identifier : safe_id);
		fputs(",\"appId\":", stdout);
		json_write_escaped(stdout, tl->app_id ? tl->app_id : "");
		fputs(",\"title\":", stdout);
		json_write_escaped(stdout, tl->title ? tl->title : "");
		fputs(",\"path\":", stdout);
		json_write_escaped(stdout, out_path);
		fprintf(stdout, ",\"width\":%u,\"height\":%u}\n", dw, dh);
		fflush(stdout);
		ok = true;
	}

cleanup:
	if (frame) ext_image_copy_capture_frame_v1_destroy(frame);
	if (session) ext_image_copy_capture_session_v1_destroy(session);
	if (source) ext_image_capture_source_v1_destroy(source);
	if (buffer) wl_buffer_destroy(buffer);
	if (pool) wl_shm_pool_destroy(pool);
	if (mapped != MAP_FAILED) munmap(mapped, map_size);
	if (mem_fd >= 0) close(mem_fd);
	wl_display_flush(app->display);
	return ok;
}

/* ==================== COMMAND HANDLING ==================== */

static bool streq_ci(const char *a, const char *b) {
	if (!a || !b) return false;
	while (*a && *b) {
		if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
		a++;
		b++;
	}
	return *a == '\0' && *b == '\0';
}

static void handle_command(AppState *app, const char *line) {
	/* Flush any pending toplevel changes first */
	wl_display_dispatch_pending(app->display);

	if (strcmp(line, "quit") == 0) {
		g_stop = 1;
		return;
	}

	if (strcmp(line, "list") == 0) {
		for (ToplevelNode *tl = app->toplevels; tl; tl = tl->next) {
			if (tl->closed) continue;
			fputs("{\"type\":\"toplevel\",\"id\":", stdout);
			json_write_escaped(stdout, tl->identifier ? tl->identifier : "");
			fputs(",\"appId\":", stdout);
			json_write_escaped(stdout, tl->app_id ? tl->app_id : "");
			fputs(",\"title\":", stdout);
			json_write_escaped(stdout, tl->title ? tl->title : "");
			fputs("}\n", stdout);
		}
		fputs("{\"type\":\"done\"}\n", stdout);
		fflush(stdout);
		prune_closed_toplevels(app);
		return;
	}

	if (strcmp(line, "capture-all") == 0) {
		for (ToplevelNode *tl = app->toplevels; tl && !g_stop; tl = tl->next) {
			if (!tl->closed) capture_toplevel(app, tl);
		}
		fputs("{\"type\":\"done\"}\n", stdout);
		fflush(stdout);
		prune_closed_toplevels(app);
		return;
	}

	if (strncmp(line, "capture ", 8) == 0) {
		const char *target_id = line + 8;
		while (*target_id == ' ') target_id++;
		if (*target_id) {
			for (ToplevelNode *tl = app->toplevels; tl && !g_stop; tl = tl->next) {
				if (!tl->closed && tl->identifier && strcmp(tl->identifier, target_id) == 0) {
					capture_toplevel(app, tl);
					break;
				}
			}
		}
		fputs("{\"type\":\"done\"}\n", stdout);
		fflush(stdout);
		prune_closed_toplevels(app);
		return;
	}

	if (strncmp(line, "capture-app ", 12) == 0) {
		const char *target_app = line + 12;
		while (*target_app == ' ') target_app++;
		if (*target_app) {
			for (ToplevelNode *tl = app->toplevels; tl && !g_stop; tl = tl->next) {
				if (!tl->closed && tl->app_id && streq_ci(tl->app_id, target_app)) {
					capture_toplevel(app, tl);
				}
			}
		}
		fputs("{\"type\":\"done\"}\n", stdout);
		fflush(stdout);
		prune_closed_toplevels(app);
		return;
	}

	if (strcmp(line, "stream-stop") == 0) {
		app->stream_app[0] = '\0';
		app->stream_id[0] = '\0';
		app->last_stream_ms = 0;
		return;
	}

	if (strncmp(line, "stream-app ", 11) == 0) {
		const char *target_app = line + 11;
		while (*target_app == ' ') target_app++;
		app->stream_id[0] = '\0';
		if (*target_app) {
			snprintf(app->stream_app, sizeof(app->stream_app), "%s", target_app);
			app->last_stream_ms = 0;
		} else {
			app->stream_app[0] = '\0';
		}
		return;
	}

	if (strncmp(line, "stream ", 7) == 0) {
		const char *target_id = line + 7;
		while (*target_id == ' ') target_id++;
		app->stream_app[0] = '\0';
		if (*target_id) {
			snprintf(app->stream_id, sizeof(app->stream_id), "%s", target_id);
			app->last_stream_ms = 0;
		} else {
			app->stream_id[0] = '\0';
		}
		return;
	}
}

static void pump_stream_if_due(AppState *app) {
	if (!app->stream_app[0] && !app->stream_id[0]) return;
	uint64_t now = monotonic_ms();
	if (app->last_stream_ms != 0 && now - app->last_stream_ms < 66) return;
	app->last_stream_ms = now;
	int captured = 0;
	for (ToplevelNode *tl = app->toplevels; tl && !g_stop; tl = tl->next) {
		if (tl->closed) continue;
		if (app->stream_id[0]) {
			if (tl->identifier && strcmp(tl->identifier, app->stream_id) == 0) {
				capture_toplevel(app, tl);
				captured++;
				break;
			}
		} else if (app->stream_app[0]) {
			if (tl->app_id && streq_ci(tl->app_id, app->stream_app)) {
				capture_toplevel(app, tl);
				captured++;
				if (captured >= 4) break;
			}
		}
	}
	if (captured > 0) fflush(stdout);
	prune_closed_toplevels(app);
}

int main(void) {
	pid_t parent_pid = getppid();
	prctl(PR_SET_PDEATHSIG, SIGTERM);
	if (getppid() != parent_pid) return 0;

	signal(SIGPIPE, SIG_IGN);
	signal(SIGTERM, on_signal);
	signal(SIGINT, on_signal);

	AppState app;
	memset(&app, 0, sizeof(app));

	if (!init_thumbs_dir(app.thumbs_dir, sizeof(app.thumbs_dir))) {
		fputs("{\"type\":\"unsupported\",\"reason\":\"runtime-dir\"}\n", stdout);
		fflush(stdout);
		return 0;
	}

	app.display = wl_display_connect(NULL);
	if (!app.display) {
		fputs("{\"type\":\"unsupported\",\"reason\":\"wayland-connect\"}\n", stdout);
		fflush(stdout);
		return 0;
	}

	app.registry = wl_display_get_registry(app.display);
	wl_registry_add_listener(app.registry, &g_registry_listener, &app);
	wl_display_roundtrip(app.display);
	/* Second roundtrip populates initial toplevel handles & their properties */
	wl_display_roundtrip(app.display);

	if (!app.shm || !app.toplevel_list || !app.source_mgr || !app.capture_mgr || app.list_finished) {
		fputs("{\"type\":\"unsupported\",\"reason\":\"protocols\"}\n", stdout);
		fflush(stdout);
		goto shutdown;
	}

	size_t tl_count = 0;
	for (ToplevelNode *tl = app.toplevels; tl; tl = tl->next) {
		if (!tl->closed) tl_count++;
	}
	fprintf(stdout, "{\"type\":\"ready\",\"count\":%zu}\n", tl_count);
	fflush(stdout);

	int flags = fcntl(STDIN_FILENO, F_GETFL, 0);
	if (flags >= 0) fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);

	char inbuf[MAX_STDIN_LINE];
	size_t inlen = 0;
	int wl_fd = wl_display_get_fd(app.display);

	while (!g_stop) {
		while (wl_display_prepare_read(app.display) != 0) {
			if (wl_display_dispatch_pending(app.display) < 0) {
				g_stop = 1;
				break;
			}
		}
		if (g_stop) break;

		if (wl_display_flush(app.display) < 0 && errno != EAGAIN) {
			wl_display_cancel_read(app.display);
			break;
		}

		struct pollfd pfds[2];
		pfds[0].fd = wl_fd;
		pfds[0].events = POLLIN;
		pfds[0].revents = 0;
		pfds[1].fd = STDIN_FILENO;
		pfds[1].events = POLLIN;
		pfds[1].revents = 0;

		bool streaming = (app.stream_app[0] != '\0' || app.stream_id[0] != '\0');
		int poll_timeout = -1;
		if (streaming) {
			uint64_t now = monotonic_ms();
			uint64_t elapsed = app.last_stream_ms ? (now - app.last_stream_ms) : 66;
			poll_timeout = elapsed >= 66 ? 0 : (int)(66 - elapsed);
		}
		int ret = poll(pfds, 2, poll_timeout);
		if (ret < 0) {
			wl_display_cancel_read(app.display);
			if (errno == EINTR) continue;
			break;
		}

		if (pfds[0].revents & (POLLERR | POLLHUP)) {
			wl_display_cancel_read(app.display);
			break;
		}
		if (pfds[0].revents & POLLIN) {
			if (wl_display_read_events(app.display) < 0) break;
			if (wl_display_dispatch_pending(app.display) < 0) break;
			prune_closed_toplevels(&app);
		} else {
			wl_display_cancel_read(app.display);
		}

		if (pfds[1].revents & (POLLIN | POLLHUP)) {
			for (;;) {
				if (inlen >= sizeof(inbuf) - 1) {
					inlen = 0;
				}
				ssize_t n = read(STDIN_FILENO, inbuf + inlen, sizeof(inbuf) - 1 - inlen);
				if (n < 0) {
					if (errno == EAGAIN || errno == EWOULDBLOCK) break;
					if (errno == EINTR) continue;
					g_stop = 1;
					break;
				}
				if (n == 0) {
					/* Process any final partial line before exiting on EOF */
					if (inlen > 0) {
						inbuf[inlen] = '\0';
						while (inlen > 0 && (inbuf[inlen - 1] == '\r' || inbuf[inlen - 1] == '\n')) {
							inbuf[--inlen] = '\0';
						}
						if (inlen > 0) handle_command(&app, inbuf);
					}
					g_stop = 1;
					break;
				}
				inlen += (size_t)n;
				inbuf[inlen] = '\0';

				char *start = inbuf;
				char *nl;
				while ((nl = strchr(start, '\n')) != NULL) {
					*nl = '\0';
					size_t l = (size_t)(nl - start);
					if (l > 0 && start[l - 1] == '\r') start[l - 1] = '\0';
					if (start[0] != '\0') handle_command(&app, start);
					start = nl + 1;
					if (g_stop) break;
				}
				size_t rem = (size_t)(inbuf + inlen - start);
				if (rem > 0 && start != inbuf) memmove(inbuf, start, rem);
				inlen = rem;
				if (g_stop) break;
			}
		} else if (pfds[1].revents & POLLERR) {
			break;
		}

		if (!g_stop && (app.stream_app[0] != '\0' || app.stream_id[0] != '\0')) {
			pump_stream_if_due(&app);
		}
	}

shutdown:
	for (ToplevelNode *tl = app.toplevels; tl; tl = tl->next) {
		tl->closed = true;
	}
	prune_closed_toplevels(&app);
	if (app.capture_mgr) ext_image_copy_capture_manager_v1_destroy(app.capture_mgr);
	if (app.source_mgr) ext_foreign_toplevel_image_capture_source_manager_v1_destroy(app.source_mgr);
	if (app.toplevel_list) ext_foreign_toplevel_list_v1_destroy(app.toplevel_list);
	if (app.shm) wl_shm_destroy(app.shm);
	if (app.registry) wl_registry_destroy(app.registry);
	if (app.display) wl_display_disconnect(app.display);
	return 0;
}
