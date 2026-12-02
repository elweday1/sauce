#include "manifest.h"
#include "common.h"
#include "json.h"

#include <dirent.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void free_manifest_entry(ManifestEntry *e) {
    if (!e) return;
    free(e->name);
    free(e->bundle);
    memset(e, 0, sizeof(*e));
}

void free_manifest_setup(ManifestSetup *s) {
    if (!s) return;
    free(s->id);
    free(s->script);
    free(s->description);
    memset(s, 0, sizeof(*s));
}

bool find_manifest_entry(const char *manifest_json, const char *name, ManifestEntry *out) {
    memset(out, 0, sizeof(*out));
    if (!manifest_json || !name) return false;

    const char *arr_s = NULL, *arr_e = NULL;
    if (!json_object_get(manifest_json, "entries", &arr_s, &arr_e) || *arr_s != '[') return false;

    const char *p = skip_ws(arr_s + 1);
    while (p < arr_e && *p != ']') {
        const char *obj_s = p;
        const char *obj_e = skip_json_value(obj_s, 0);
        if (!obj_e) break;

        char *ename = NULL;
        if (json_object_get_str(obj_s, "name", &ename)) {
            if (strcmp(ename, name) == 0) {
                out->name = ename;
                json_object_get_str(obj_s, "bundle", &out->bundle);
                out->blur_radius = json_object_get_int(obj_s, "blurRadius", 13);
                const char *dummy_e = NULL;
                json_object_get(obj_s, "args", &out->args_arr_s, &dummy_e);
                json_object_get(obj_s, "env", &out->env_obj_s, &dummy_e);
                json_object_get(obj_s, "demoEnv", &out->demo_env_obj_s, &dummy_e);
                if (!out->bundle) {
                    free_manifest_entry(out);
                    return false;
                }
                return true;
            }
            free(ename);
        }
        p = skip_ws(obj_e);
        if (*p == ',') p = skip_ws(p + 1);
    }
    return false;
}

static bool find_user_setup(const char *id, ManifestSetup *out) {
    char cfg_dir[PATH_MAX];
    get_user_config_dir(cfg_dir, sizeof(cfg_dir));
    char mod_root[PATH_MAX];
    if (!join_path3(mod_root, sizeof(mod_root), cfg_dir, "modules", id)) return false;

    char user_manifest[PATH_MAX];
    if (join_path(user_manifest, sizeof(user_manifest), mod_root, "manifest.json")) {
        char *um_json = read_file_capped(user_manifest, MAX_MANIFEST_BYTES);
        if (um_json) {
            const char *build_s = NULL, *build_e = NULL;
            const char *setup_s = NULL, *setup_e = NULL;
            if (json_object_get(um_json, "build", &build_s, &build_e) &&
                build_s && *build_s == '{' &&
                json_object_get(build_s, "setup", &setup_s, &setup_e) &&
                setup_s && *setup_s == '{') {
                char *rel = NULL;
                if (json_object_get_str(setup_s, "script", &rel)) {
                    char full[PATH_MAX];
                    bool ok_rel = rel[0] != '\0' &&
                                  is_safe_rel_path(rel) &&
                                  join_path(full, sizeof(full), mod_root, rel);
                    free(rel);
                    if (ok_rel && file_exists(full)) {
                        out->id = strdup(id);
                        out->script = strdup(full);
                        out->needs_root = json_object_get_bool(setup_s, "needsRoot", false);
                        json_object_get_str(setup_s, "description", &out->description);
                        free(um_json);
                        if (!out->id || !out->script) {
                            free_manifest_setup(out);
                            return false;
                        }
                        return true;
                    }
                }
            }
            free(um_json);
        }
    }

    char user_setup[PATH_MAX];
    if (join_path(user_setup, sizeof(user_setup), mod_root, "setup.sh") && file_exists(user_setup)) {
        out->id = strdup(id);
        out->script = strdup(user_setup);
        char *hdr = read_file_capped(user_setup, 4096);
        out->needs_root = hdr && strstr(hdr, "needs-root=true") != NULL;
        free(hdr);
        if (!out->id || !out->script) {
            free_manifest_setup(out);
            return false;
        }
        return true;
    }

    return false;
}

bool find_manifest_setup(const char *manifest_json, const char *root, const char *id, ManifestSetup *out) {
    memset(out, 0, sizeof(*out));
    if (!is_valid_id(id)) return false;

    /* 1. User override takes strict precedence: ~/.config/shell/modules/<id>/ */
    if (find_user_setup(id, out)) return true;

    /* 2. Compiled dist/manifest.json setups */
    if (!manifest_json || !root) return false;
    const char *arr_s = NULL, *arr_e = NULL;
    if (!json_object_get(manifest_json, "setups", &arr_s, &arr_e) || *arr_s != '[') return false;

    const char *p = skip_ws(arr_s + 1);
    while (p < arr_e && *p != ']') {
        const char *obj_s = p;
        const char *obj_e = skip_json_value(obj_s, 0);
        if (!obj_e) break;

        char *sid = NULL;
        if (json_object_get_str(obj_s, "id", &sid)) {
            if (strcmp(sid, id) == 0) {
                char *rel_script = NULL;
                if (json_object_get_str(obj_s, "script", &rel_script)) {
                    char full[PATH_MAX];
                    bool ok_p = (rel_script[0] == '/')
                        ? (strlen(rel_script) < sizeof(full) && (strcpy(full, rel_script), true))
                        : (is_safe_rel_path(rel_script) && join_path(full, sizeof(full), root, rel_script));
                    free(rel_script);
                    if (ok_p && file_exists(full)) {
                        out->id = sid;
                        out->script = strdup(full);
                        out->needs_root = json_object_get_bool(obj_s, "needsRoot", false);
                        json_object_get_str(obj_s, "description", &out->description);
                        if (!out->script) {
                            free_manifest_setup(out);
                            return false;
                        }
                        return true;
                    }
                }
            }
            free(sid);
        }
        p = skip_ws(obj_e);
        if (*p == ',') p = skip_ws(p + 1);
    }
    return false;
}

void list_available_setups(const char *manifest_json, const char *root) {
    (void)root;
    printf("Usage: shell module setup <module-id> [action] [args...]\n\n");
    printf("Modules with setup hooks:\n");
    bool any = false;

    char cfg_dir[PATH_MAX];
    get_user_config_dir(cfg_dir, sizeof(cfg_dir));
    char user_mods[PATH_MAX];
    if (join_path(user_mods, sizeof(user_mods), cfg_dir, "modules")) {
        DIR *dir = opendir(user_mods);
        if (dir) {
            struct dirent *de;
            while ((de = readdir(dir)) != NULL) {
                if (!is_valid_id(de->d_name)) continue;
                ManifestSetup us;
                memset(&us, 0, sizeof(us));
                if (find_user_setup(de->d_name, &us)) {
                    printf("  %-16s %s%s (user)\n",
                           de->d_name,
                           us.description ? us.description : us.script,
                           us.needs_root ? " [sudo]" : "");
                    free_manifest_setup(&us);
                    any = true;
                }
            }
            closedir(dir);
        }
    }

    if (manifest_json) {
        const char *arr_s = NULL, *arr_e = NULL;
        if (json_object_get(manifest_json, "setups", &arr_s, &arr_e) && *arr_s == '[') {
            const char *p = skip_ws(arr_s + 1);
            while (p < arr_e && *p != ']') {
                const char *obj_s = p;
                const char *obj_e = skip_json_value(obj_s, 0);
                if (!obj_e) break;
                char *sid = NULL, *desc = NULL;
                bool needs_root = json_object_get_bool(obj_s, "needsRoot", false);
                if (json_object_get_str(obj_s, "id", &sid)) {
                    json_object_get_str(obj_s, "description", &desc);
                    printf("  %-16s %s%s\n",
                           sid,
                           desc ? desc : "Module setup hook",
                           needs_root ? " [sudo]" : "");
                    any = true;
                }
                free(sid);
                free(desc);
                p = skip_ws(obj_e);
                if (*p == ',') p = skip_ws(p + 1);
            }
        }
    }

    if (!any) {
        printf("  (none installed)\n");
    }
}

void print_manifest_entries(const char *manifest_json) {
    if (!manifest_json) return;
    const char *arr_s = NULL, *arr_e = NULL;
    if (!json_object_get(manifest_json, "entries", &arr_s, &arr_e) || *arr_s != '[') return;

    const char *p = skip_ws(arr_s + 1);
    bool first = true;
    while (p < arr_e && *p != ']') {
        const char *obj_s = p;
        const char *obj_e = skip_json_value(obj_s, 0);
        if (!obj_e) break;
        char *ename = NULL;
        if (json_object_get_str(obj_s, "name", &ename)) {
            if (first) {
                printf("    Discovered entries: %s", ename);
                first = false;
            } else {
                printf(", %s", ename);
            }
            free(ename);
        }
        p = skip_ws(obj_e);
        if (*p == ',') p = skip_ws(p + 1);
    }
    if (!first) {
        printf("\n");
    }
}
