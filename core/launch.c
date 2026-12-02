#include "launch.h"
#include "common.h"
#include "json.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void apply_json_env_object(const char *obj_s) {
    if (!obj_s || *obj_s != '{') return;
    const char *p = skip_ws(obj_s + 1);
    while (*p && *p != '}') {
        const char *ks = p;
        const char *ke = skip_json_string(ks);
        if (!ke) break;
        p = skip_ws(ke);
        if (*p != ':') break;
        const char *vs = skip_ws(p + 1);
        const char *ve = skip_json_value(vs, 0);
        if (!ve) break;

        if (*vs == '"') {
            char *k = json_dup_string(ks, ke);
            char *v = json_dup_string(vs, ve);
            if (k && v) setenv(k, v, 1);
            free(k);
            free(v);
        }
        p = skip_ws(ve);
        if (*p == ',') p = skip_ws(p + 1);
    }
}

bool find_layer_shell_lib(char *out, size_t cap) {
    static const char *const candidates[] = {
        "/usr/lib64/libgtk4-layer-shell.so",
        "/usr/lib/libgtk4-layer-shell.so",
        "/usr/lib/x86_64-linux-gnu/libgtk4-layer-shell.so",
        "/usr/lib/aarch64-linux-gnu/libgtk4-layer-shell.so"
    };
    for (size_t i = 0; i < sizeof(candidates) / sizeof(candidates[0]); i++) {
        if (access(candidates[i], R_OK) == 0) {
            snprintf(out, cap, "%s", candidates[i]);
            return true;
        }
    }

    FILE *fp = popen("ldconfig -p 2>/dev/null", "r");
    if (!fp) return false;
    char line[512];
    bool found = false;
    while (fgets(line, sizeof(line), fp)) {
        if (strstr(line, "libgtk4-layer-shell.so")) {
            char *arrow = strstr(line, "=> ");
            if (arrow) {
                char *p = arrow + 3;
                char *nl = strpbrk(p, "\r\n");
                if (nl) *nl = '\0';
                if (access(p, R_OK) == 0) {
                    snprintf(out, cap, "%s", p);
                    found = true;
                    break;
                }
            }
        }
    }
    pclose(fp);
    return found;
}

static void write_runtime_fontconfig(const char *root) {
    char fonts_dir[PATH_MAX];
    if (!join_path(fonts_dir, sizeof(fonts_dir), root, "assets/fonts")) return;
    if (!dir_exists(fonts_dir) || getenv("FONTCONFIG_FILE")) return;

    /* Private 0700 runtime dir in XDG_RUNTIME_DIR only (never /tmp fallback) */
    const char *rt_base = getenv("XDG_RUNTIME_DIR");
    if (!rt_base || !*rt_base) return;

    char rt_dir[PATH_MAX];
    if (!join_path(rt_dir, sizeof(rt_dir), rt_base, "shell")) return;
    (void)mkdir(rt_dir, 0700);
    (void)chmod(rt_dir, 0700);

    long pid = (long)getpid();

    /* Prune stale fonts-<pid>.conf(.tmp) left behind by dead shell processes */
    DIR *dir = opendir(rt_dir);
    if (dir) {
        struct dirent *ent;
        while ((ent = readdir(dir)) != NULL) {
            const char *name = ent->d_name;
            if (strncmp(name, "fonts-", 6) != 0) continue;
            char *end = NULL;
            errno = 0;
            long other_pid = strtol(name + 6, &end, 10);
            if (errno != 0 || end == name + 6 || other_pid <= 0 || other_pid == pid) continue;
            if (strcmp(end, ".conf") != 0 && strcmp(end, ".conf.tmp") != 0) continue;
            if (kill((pid_t)other_pid, 0) < 0 && errno == ESRCH) {
                char stale_path[PATH_MAX];
                if (join_path(stale_path, sizeof(stale_path), rt_dir, name)) {
                    (void)unlink(stale_path);
                }
            }
        }
        closedir(dir);
    }

    char fname[64], tmp_name[80];
    snprintf(fname, sizeof(fname), "fonts-%ld.conf", pid);
    snprintf(tmp_name, sizeof(tmp_name), "fonts-%ld.conf.tmp", pid);

    char conf_path[PATH_MAX], tmp_path[PATH_MAX];
    if (!join_path(conf_path, sizeof(conf_path), rt_dir, fname) ||
        !join_path(tmp_path, sizeof(tmp_path), rt_dir, tmp_name)) {
        return;
    }

    (void)unlink(tmp_path);
    int fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (fd < 0) return;
    (void)fchmod(fd, 0600);

    int written = dprintf(fd,
                          "<?xml version=\"1.0\"?>\n"
                          "<!DOCTYPE fontconfig SYSTEM \"urn:fontconfig:fonts.dtd\">\n"
                          "<fontconfig>\n"
                          "  <include ignore_missing=\"yes\">/etc/fonts/fonts.conf</include>\n"
                          "  <dir>%s</dir>\n"
                          "</fontconfig>\n",
                          fonts_dir);
    bool closed_ok = (close(fd) == 0);
    if (written > 0 && closed_ok && rename(tmp_path, conf_path) == 0) {
        setenv("FONTCONFIG_FILE", conf_path, 1);
    } else {
        (void)unlink(tmp_path);
    }
}

void setup_runtime_env(const char *root, int default_blur_radius) {
    StrBuf preload;
    if (sb_init(&preload, 256)) {
        char layer_lib[PATH_MAX];
        if (find_layer_shell_lib(layer_lib, sizeof(layer_lib))) {
            sb_append(&preload, layer_lib);
        }

        char blur_lib[PATH_MAX];
        if (join_path(blur_lib, sizeof(blur_lib), root, "dist/native/libwayland_blur.so") &&
            access(blur_lib, R_OK) == 0) {
            if (preload.len > 0) sb_push(&preload, ':');
            sb_append(&preload, blur_lib);
            if (!getenv("SVELTE_GJS_BLUR_RADIUS")) {
                char rbuf[16];
                snprintf(rbuf, sizeof(rbuf), "%d", default_blur_radius);
                setenv("SVELTE_GJS_BLUR_RADIUS", rbuf, 0);
            }
            setenv("SVELTE_GJS_POPOVER_BLUR_RADIUS", "24", 0);
        }

        if (preload.len > 0) {
            const char *existing = getenv("LD_PRELOAD");
            if (existing && *existing) {
                sb_push(&preload, ':');
                sb_append(&preload, existing);
            }
            setenv("LD_PRELOAD", preload.data, 1);
        }
        sb_free(&preload);
    }

    setenv("SVELTE_GJS_LAYER_SHELL_PRELOADED", "1", 1);
    setenv("MALLOC_ARENA_MAX", "2", 0);
    write_runtime_fontconfig(root);
}

int launch_gjs_bundle(const char *root,
                      const char *rel_bundle,
                      int blur_radius,
                      const char *args_arr_s,
                      const char *env_obj_s,
                      const char *demo_env_obj_s,
                      int extra_argc,
                      char **extra_argv) {
    char bundle_path[PATH_MAX];
    if (rel_bundle[0] == '/') {
        snprintf(bundle_path, sizeof(bundle_path), "%s", rel_bundle);
    } else {
        if (!is_safe_rel_path(rel_bundle) ||
            !join_path(bundle_path, sizeof(bundle_path), root, rel_bundle)) {
            fprintf(stderr, "[shell] Invalid bundle path: %s\n", rel_bundle);
            return 1;
        }
    }
    if (!file_exists(bundle_path)) {
        if (!join_path(bundle_path, sizeof(bundle_path), root, "dist/shell.js")) {
            fprintf(stderr, "[shell] Built bundle path exceeds limit.\n");
            return 1;
        }
    }
    if (!file_exists(bundle_path)) {
        fprintf(stderr, "[shell] Built bundle missing (%s) — run 'shell build' first.\n", bundle_path);
        return 1;
    }

    setup_runtime_env(root, blur_radius > 0 ? blur_radius : 13);
    apply_json_env_object(env_obj_s);

    int arg_idx = 0;
    if (extra_argc > 0 && strcmp(extra_argv[0], "demo") == 0 &&
        demo_env_obj_s && *demo_env_obj_s == '{') {
        apply_json_env_object(demo_env_obj_s);
        arg_idx = 1;
    }

    char *argv_exec[MAX_ARGS_CAP];
    char *owned[64];
    int n_owned = 0;
    int n = 0;

    argv_exec[n++] = "gjs";
    argv_exec[n++] = "-m";
    argv_exec[n++] = bundle_path;

    if (args_arr_s && *args_arr_s == '[') {
        const char *p = skip_ws(args_arr_s + 1);
        while (*p && *p != ']' && n < MAX_ARGS_CAP - 1 && n_owned < 64) {
            const char *vs = p;
            const char *ve = skip_json_value(vs, 0);
            if (!ve) break;
            if (*vs == '"') {
                char *s = json_dup_string(vs, ve);
                if (s) {
                    owned[n_owned++] = s;
                    argv_exec[n++] = s;
                }
            }
            p = skip_ws(ve);
            if (*p == ',') p = skip_ws(p + 1);
        }
    }

    for (int i = arg_idx; i < extra_argc && n < MAX_ARGS_CAP - 1; i++) {
        argv_exec[n++] = extra_argv[i];
    }
    argv_exec[n] = NULL;

    execvp("gjs", argv_exec);
    fprintf(stderr, "[shell] Failed to exec gjs: %s\n", strerror(errno));
    for (int i = 0; i < n_owned; i++) free(owned[i]);
    return 127;
}
