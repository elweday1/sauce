#ifndef SHELL_CORE_MANIFEST_H
#define SHELL_CORE_MANIFEST_H

#include <stdbool.h>

typedef struct {
    char *name;
    char *bundle;
    int blur_radius;
    const char *args_arr_s;
    const char *env_obj_s;
    const char *demo_env_obj_s;
} ManifestEntry;

typedef struct {
    char *id;
    char *script;
    char *description;
    bool needs_root;
} ManifestSetup;

void free_manifest_entry(ManifestEntry *e);
void free_manifest_setup(ManifestSetup *s);

bool find_manifest_entry(const char *manifest_json, const char *name, ManifestEntry *out);
bool find_manifest_setup(const char *manifest_json, const char *root, const char *id, ManifestSetup *out);
void list_available_setups(const char *manifest_json, const char *root);
void print_manifest_entries(const char *manifest_json);

#endif /* SHELL_CORE_MANIFEST_H */
