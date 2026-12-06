#include "setup.h"
#include "common.h"
#include "manifest.h"

#include <errno.h>
#include <limits.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern char **environ;

static int is_safe_shell_env_name(const char *entry, size_t *name_len_out) {
    if (!entry || strncmp(entry, "SHELL_", 6) != 0) return 0;
    const char *eq = strchr(entry, '=');
    if (!eq || eq == entry) return 0;
    size_t len = (size_t)(eq - entry);
    if (len == 9 && strncmp(entry, "SHELL_BIN", 9) == 0) return 0;
    for (size_t i = 0; i < len; i++) {
        char c = entry[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_')) return 0;
    }
    if (name_len_out) *name_len_out = len;
    return 1;
}

int run_module_setup(const char *manifest_json,
                     const char *root,
                     const char *exe_path,
                     int argc,
                     char **argv) {
    if (argc == 0 || strcmp(argv[0], "list") == 0 ||
        strcmp(argv[0], "-h") == 0 || strcmp(argv[0], "--help") == 0) {
        list_available_setups(manifest_json, root);
        return 0;
    }

    const char *mod_id = argv[0];
    if (!is_valid_id(mod_id)) {
        fprintf(stderr, "[shell] Invalid module ID: \"%s\"\n", mod_id);
        return 2;
    }

    ManifestSetup setup;
    if (!find_manifest_setup(manifest_json, root, mod_id, &setup)) {
        fprintf(stderr, "[shell] Module \"%s\" does not provide a setup hook.\n", mod_id);
        return 1;
    }

    char mod_dir[PATH_MAX];
    snprintf(mod_dir, sizeof(mod_dir), "%s", setup.script);
    char *sl = strrchr(mod_dir, '/');
    if (sl) *sl = '\0';

    char cfg_dir[PATH_MAX];
    get_user_config_dir(cfg_dir, sizeof(cfg_dir));

    setenv("SHELL_ROOT", root, 1);
    setenv("SHELL_BIN", exe_path, 1);
    setenv("SHELL_MODULE_DIR", mod_dir, 1);
    setenv("SHELL_CONFIG_DIR", cfg_dir, 1);

    char *exec_args[MAX_ARGS_CAP];
    int n = 0;

    char env_user[256];
    char preserve_arg[4096];

    if (setup.needs_root && geteuid() != 0) {
        struct passwd *pw = getpwuid(getuid());
        const char *real_user = (pw && pw->pw_name) ? pw->pw_name : "";
        unsetenv("SHELL_BIN");

        if (isatty(STDIN_FILENO)) {
            size_t pos = (size_t)snprintf(preserve_arg, sizeof(preserve_arg), "--preserve-env=");
            int count = 0;
            for (char **ep = environ; ep && *ep; ep++) {
                size_t nlen = 0;
                if (!is_safe_shell_env_name(*ep, &nlen)) continue;
                if (pos + nlen + 2 >= sizeof(preserve_arg)) break;
                if (count > 0) preserve_arg[pos++] = ',';
                memcpy(preserve_arg + pos, *ep, nlen);
                pos += nlen;
                preserve_arg[pos] = '\0';
                count++;
            }

            exec_args[n++] = "sudo";
            if (count > 0) exec_args[n++] = preserve_arg;
            exec_args[n++] = "--";
            exec_args[n++] = "bash";
            exec_args[n++] = setup.script;
        } else {
            snprintf(env_user, sizeof(env_user), "SUDO_USER=%s", real_user);

            exec_args[n++] = "pkexec";
            exec_args[n++] = "env";
            if (*real_user) exec_args[n++] = env_user;
            for (char **ep = environ; ep && *ep && n < MAX_ARGS_CAP - 4; ep++) {
                if (!is_safe_shell_env_name(*ep, NULL)) continue;
                exec_args[n++] = *ep;
            }
            exec_args[n++] = "bash";
            exec_args[n++] = setup.script;
        }
    } else {
        exec_args[n++] = "bash";
        exec_args[n++] = setup.script;
    }

    for (int i = 1; i < argc && n < MAX_ARGS_CAP - 1; i++) {
        exec_args[n++] = argv[i];
    }
    exec_args[n] = NULL;

    execvp(exec_args[0], exec_args);
    fprintf(stderr, "[shell] Failed running setup for \"%s\" (%s): %s\n",
            mod_id, exec_args[0], strerror(errno));
    free_manifest_setup(&setup);
    return 127;
}
