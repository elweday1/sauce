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
    char env_root[PATH_MAX + 32];
    char env_mdir[PATH_MAX + 32];
    char env_cdir[PATH_MAX + 32];
    char env_sexec[1024];

    if (setup.needs_root && geteuid() != 0) {
        struct passwd *pw = getpwuid(getuid());
        const char *real_user = (pw && pw->pw_name) ? pw->pw_name : "";
        const char *session_exec = getenv("SHELL_SESSION_EXEC");
        unsetenv("SHELL_BIN");

        if (isatty(STDIN_FILENO)) {
            exec_args[n++] = "sudo";
            exec_args[n++] = "--preserve-env=SHELL_ROOT,SHELL_MODULE_DIR,SHELL_CONFIG_DIR,SHELL_SESSION_EXEC";
            exec_args[n++] = "--";
            exec_args[n++] = "bash";
            exec_args[n++] = setup.script;
        } else {
            snprintf(env_user, sizeof(env_user), "SUDO_USER=%s", real_user);
            snprintf(env_root, sizeof(env_root), "SHELL_ROOT=%s", root);
            snprintf(env_mdir, sizeof(env_mdir), "SHELL_MODULE_DIR=%s", mod_dir);
            snprintf(env_cdir, sizeof(env_cdir), "SHELL_CONFIG_DIR=%s", cfg_dir);

            exec_args[n++] = "pkexec";
            exec_args[n++] = "env";
            if (*real_user) exec_args[n++] = env_user;
            exec_args[n++] = env_root;
            exec_args[n++] = env_mdir;
            exec_args[n++] = env_cdir;
            if (session_exec && *session_exec) {
                snprintf(env_sexec, sizeof(env_sexec), "SHELL_SESSION_EXEC=%s", session_exec);
                exec_args[n++] = env_sexec;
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
