/*
 * Native C Core Entrypoint, Runtime Launcher, Manifest Loader & IPC Client for `shell`.
 *
 * - Launches the desktop shell and any manifest-declared isolated `<entry>` dynamically
 *   via `dist/manifest.json` with zero hardcoded module or provider names.
 * - Fast Unix domain socket IPC client with bounded JSON parsing, timeouts, TTY pretty
 *   reports, and NDJSON event streaming (`subscribe`).
 * - Unified `shell check` (live IPC, offline GJS fallback, and dev toolchain delegation).
 * - Zero-Node `shell module setup` runner with ID validation and `sudo`/`pkexec` elevation.
 * - Systemd user service controls (`service`, `restart`, `logs`) and dev tools delegation.
 */

#include "common.h"
#include "ipc.h"
#include "launch.h"
#include "manifest.h"
#include "setup.h"

#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int exec_dev_tools(const char *root, int argc, char **argv) {
    char cli_path[PATH_MAX] = "";
    if (!join_path(cli_path, sizeof(cli_path), root, "tools/cli.mjs") ||
        !file_exists(cli_path)) {
        fprintf(stderr,
                "[shell] Dev tooling (%s) is not installed in this packaged runtime.\n"
                "        Run build/lint/install commands from a source checkout.\n",
                cli_path);
        return 1;
    }

    char *exec_args[MAX_ARGS_CAP];
    int n = 0;
    exec_args[n++] = "node";
    exec_args[n++] = cli_path;
    for (int i = 0; i < argc && n < MAX_ARGS_CAP - 1; i++) {
        exec_args[n++] = argv[i];
    }
    exec_args[n] = NULL;

    execvp("node", exec_args);
    fprintf(stderr, "[shell] Failed to exec node for dev tooling: %s\n", strerror(errno));
    return 127;
}

static int exec_journalctl_logs(int argc, char **argv) {
    char *jargs[MAX_ARGS_CAP];
    int n = 0;
    jargs[n++] = "journalctl";
    jargs[n++] = "--user";
    jargs[n++] = "-u";
    jargs[n++] = "shell.service";
    if (argc == 0) {
        jargs[n++] = "-n";
        jargs[n++] = "80";
        jargs[n++] = "--no-pager";
    } else {
        for (int i = 0; i < argc && n < MAX_ARGS_CAP - 1; i++) {
            jargs[n++] = argv[i];
        }
    }
    jargs[n] = NULL;
    execvp("journalctl", jargs);
    fprintf(stderr, "[shell] Failed to exec journalctl: %s\n", strerror(errno));
    return 127;
}

static void print_help(const char *manifest_json) {
    printf("shell — Modular GTK 4 + Wayland Desktop Suite\n\n"
           "Runtime:\n"
           "  shell [run] [flags...]                     Start the desktop shell (default)\n"
           "  shell <entry> [demo] [flags...]            Start any manifest-declared isolated entry\n");
    print_manifest_entries(manifest_json);

    printf("\nIPC (native C client, ~1 ms):\n"
           "  shell call <target> <method> [args...]     Invoke a live module IPC method\n"
           "  shell settings [page[#anchor]]             Open the Android Material 3 Settings window\n"
           "  shell list [--json]                        List active IPC targets and methods\n"
           "  shell status [--json]                      Show live shell runtime status\n"
           "  shell ping                                 Ping the running shell daemon\n"
           "  shell subscribe [topic...]                 Stream live NDJSON host events\n"
           "  Flags: --timeout <ms>  --socket <path>  --json  --raw\n"
           "\nHealth, Lint & Verification (unified checker):\n"
           "  shell check [--json]                       System, daemon, config & module binary health\n"
           "  shell check --all [--live]                 Full gate: system + TS + Svelte 5 + CSS + GJS/Security + tests\n"
           "  shell check --only <list> [path...]        Run subset: system,ts,svelte,eslint,css,shell,test\n"
           "  shell module check <path-or-id>            Run scoped health & lint checks on one module\n"
           "\nModules:\n"
           "  shell module list                          List active modules & provided capabilities\n"
           "  shell module enable|disable|reload <id>    Mutate running modules live via IPC\n"
           "  shell module setup [id] [action] [args...] Run a module's self-contained setup hook\n"
           "  shell module init <id>                     Scaffold a new user module in ~/.config/shell/modules/<id>\n"
           "  shell module build <path> [outfile]        Compile a user module (+ any native C helper)\n"
           "\nBuild & Service:\n"
           "  shell build [--dev] [--force] [--only-js|--only-native] [--from-config [path]]\n"
           "  shell install [--no-build] | shell uninstall\n"
           "  shell service <start|stop|restart|status|logs>   (shortcuts: `shell restart`, `shell logs`)\n");
}

static bool check_needs_dev_tools(int argc, char **argv) {
    for (int i = 0; i < argc; i++) {
        const char *a = argv[i];
        if ((strcmp(a, "--socket") == 0 || strcmp(a, "--timeout") == 0) && i + 1 < argc) {
            i++;
            continue;
        }
        if (strcmp(a, "--all") == 0 ||
            strcmp(a, "--code") == 0 ||
            strcmp(a, "--live") == 0 ||
            strcmp(a, "--fix") == 0 ||
            strcmp(a, "--only") == 0 ||
            strncmp(a, "--only=", 7) == 0 ||
            strcmp(a, "-h") == 0 ||
            strcmp(a, "--help") == 0 ||
            strcmp(a, "code") == 0 ||
            strcmp(a, "all") == 0) {
            return true;
        }
        /* Non-flag path argument (e.g. `shell check src/modules/<module-id>`) */
        if (a[0] != '-' && strcmp(a, "system") != 0) {
            return true;
        }
    }
    return false;
}

static int handle_ipc_subcommand(IpcOpts *opts, int argc, char **argv) {
    if (argc < 1) {
        fprintf(stderr, "Usage: shell ipc <call|list|status|ping|subscribe> [args...]\n");
        return 2;
    }
    char *pos[MAX_ARGS_CAP];
    const char *sub_cmd = argv[0];
    int npos = parse_ipc_flags(argc - 1, argv + 1, opts, pos, MAX_ARGS_CAP);
    if (strcmp(sub_cmd, "ping") == 0)
        return ipc_call_target(opts, "shell", "ping", 0, NULL, PRETTY_NONE, NULL);
    if (strcmp(sub_cmd, "status") == 0)
        return ipc_call_target(opts, "host", "status", 0, NULL, PRETTY_NONE, NULL);
    if (strcmp(sub_cmd, "list") == 0)
        return ipc_call_target(opts, "__list__", "", 0, NULL, PRETTY_LIST, NULL);
    if (strcmp(sub_cmd, "subscribe") == 0)
        return ipc_subscribe_topics(opts, npos, pos);
    if (strcmp(sub_cmd, "call") == 0 && npos >= 2)
        return ipc_call_target(opts, pos[0], pos[1], npos - 2, pos + 2, PRETTY_NONE, NULL);
    if (npos >= 1)
        return ipc_call_target(opts, sub_cmd, pos[0], npos - 1, pos + 1, PRETTY_NONE, NULL);
    fprintf(stderr, "Usage: shell ipc <call|list|status|ping|subscribe> [args...]\n");
    return 2;
}

static int handle_module_command(const char *manifest_json,
                                 const char *root,
                                 const char *exe_path,
                                 IpcOpts *opts,
                                 int argc,
                                 char **argv) {
    if (argc < 2 || strcmp(argv[1], "-h") == 0 || strcmp(argv[1], "--help") == 0) {
        printf("Usage: shell module <list|enable|disable|reload|setup|init|build|check> [args...]\n");
        return 0;
    }
    const char *sub = argv[1];
    char *pos[MAX_ARGS_CAP];

    if (strcmp(sub, "list") == 0) {
        parse_ipc_flags(argc - 2, argv + 2, opts, pos, MAX_ARGS_CAP);
        return ipc_call_target(opts, "host", "modules", 0, NULL, PRETTY_NONE, NULL);
    }
    if (strcmp(sub, "enable") == 0 || strcmp(sub, "disable") == 0 || strcmp(sub, "reload") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, opts, pos, MAX_ARGS_CAP);
        if (npos < 1) {
            fprintf(stderr, "Usage: shell module %s <module-id>\n", sub);
            return 2;
        }
        return ipc_call_target(opts, "host", sub, npos, pos, PRETTY_NONE, NULL);
    }
    if (strcmp(sub, "setup") == 0) {
        return run_module_setup(manifest_json, root, exe_path, argc - 2, argv + 2);
    }
    if (strcmp(sub, "install") == 0 || strcmp(sub, "uninstall") == 0) {
        if (argc < 3) {
            fprintf(stderr, "Usage: shell module %s <module-id> [args...]\n", sub);
            return 2;
        }
        char *sargs[MAX_ARGS_CAP];
        int sn = 0;
        sargs[sn++] = argv[2];
        sargs[sn++] = argv[1];
        for (int i = 3; i < argc && sn < MAX_ARGS_CAP; i++) sargs[sn++] = argv[i];
        return run_module_setup(manifest_json, root, exe_path, sn, sargs);
    }
    if (strcmp(sub, "init") == 0 || strcmp(sub, "build") == 0 || strcmp(sub, "check") == 0) {
        return exec_dev_tools(root, argc, argv);
    }
    fprintf(stderr, "[shell] Unknown module subcommand: \"%s\"\n", sub);
    return 2;
}

static int handle_service_command(int argc, char **argv) {
    if (argc < 1) {
        fprintf(stderr, "Usage: shell service <start|stop|restart|status|logs> [args...]\n");
        return 2;
    }
    const char *sub = argv[0];
    if (strcmp(sub, "logs") == 0) {
        return exec_journalctl_logs(argc - 1, argv + 1);
    }
    if (strcmp(sub, "start") == 0 || strcmp(sub, "stop") == 0 ||
        strcmp(sub, "restart") == 0 || strcmp(sub, "status") == 0) {
        char *sargs[MAX_ARGS_CAP];
        int n = 0;
        sargs[n++] = "systemctl";
        sargs[n++] = "--user";
        sargs[n++] = (char *)sub;
        sargs[n++] = "shell.service";
        for (int i = 1; i < argc && n < MAX_ARGS_CAP - 1; i++) sargs[n++] = argv[i];
        sargs[n] = NULL;
        execvp("systemctl", sargs);
        fprintf(stderr, "[shell] Failed to exec systemctl: %s\n", strerror(errno));
        return 127;
    }
    fprintf(stderr, "[shell] Unknown service subcommand: \"%s\"\n", sub);
    return 2;
}

int main(int argc, char **argv) {
    char root[PATH_MAX];
    char exe_path[PATH_MAX];
    if (!resolve_shell_root(root, sizeof(root), exe_path, sizeof(exe_path))) {
        fprintf(stderr, "[shell] Unable to resolve installation root from /proc/self/exe\n");
        return 1;
    }

    char manifest_path[PATH_MAX];
    char *manifest_json = NULL;
    if (join_path(manifest_path, sizeof(manifest_path), root, "dist/manifest.json")) {
        manifest_json = read_file_capped(manifest_path, MAX_MANIFEST_BYTES);
    }

    int rc = 2;
    if (argc < 2 || argv[1][0] == '-') {
        if (argc >= 2 && (strcmp(argv[1], "-h") == 0 || strcmp(argv[1], "--help") == 0)) {
            print_help(manifest_json);
            rc = 0;
        } else {
            rc = launch_gjs_bundle(root, "dist/shell.js", 13, NULL, NULL, NULL, argc - 1, argv + 1);
        }
        free(manifest_json);
        return rc;
    }

    const char *cmd = argv[1];
    IpcOpts ipc_opts = { .socket_override = NULL, .timeout_ms = 4000, .force_json = false, .raw_envelope = false };
    char *pos[MAX_ARGS_CAP];

    if (strcmp(cmd, "help") == 0) {
        print_help(manifest_json);
        rc = 0;
    } else if (strcmp(cmd, "run") == 0) {
        ManifestEntry entry;
        if (argc >= 3 && argv[2][0] != '-' && find_manifest_entry(manifest_json, argv[2], &entry)) {
            rc = launch_gjs_bundle(root, entry.bundle, entry.blur_radius,
                                   entry.args_arr_s, entry.env_obj_s, entry.demo_env_obj_s,
                                   argc - 3, argv + 3);
            free_manifest_entry(&entry);
        } else {
            rc = launch_gjs_bundle(root, "dist/shell.js", 13, NULL, NULL, NULL, argc - 2, argv + 2);
        }
    } else if (strcmp(cmd, "ping") == 0) {
        parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        rc = ipc_call_target(&ipc_opts, "shell", "ping", 0, NULL, PRETTY_NONE, NULL);
    } else if (strcmp(cmd, "status") == 0) {
        parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        rc = ipc_call_target(&ipc_opts, "host", "status", 0, NULL, PRETTY_NONE, NULL);
    } else if (strcmp(cmd, "list") == 0) {
        parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        rc = ipc_call_target(&ipc_opts, "__list__", "", 0, NULL, PRETTY_LIST, NULL);
    } else if (strcmp(cmd, "settings") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        rc = ipc_call_target(&ipc_opts, "settings", "open", npos, pos, PRETTY_NONE, NULL);
    } else if (strcmp(cmd, "call") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos < 2) {
            fprintf(stderr, "Usage: shell call [--timeout ms] [--socket path] [--json] <target> <method> [args...]\n");
            rc = 2;
        } else {
            rc = ipc_call_target(&ipc_opts, pos[0], pos[1], npos - 2, pos + 2, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "subscribe") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        rc = ipc_subscribe_topics(&ipc_opts, npos, pos);
    } else if (strcmp(cmd, "ipc") == 0) {
        rc = handle_ipc_subcommand(&ipc_opts, argc - 2, argv + 2);
    } else if (strcmp(cmd, "check") == 0 || strcmp(cmd, "doctor") == 0) {
        if (strcmp(cmd, "check") == 0 && check_needs_dev_tools(argc - 2, argv + 2)) {
            rc = exec_dev_tools(root, argc - 1, argv + 1);
        } else {
            ipc_opts.timeout_ms = 10000;
            parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
            bool connect_failed = false;
            rc = ipc_call_target(&ipc_opts, "host", "check", 0, NULL, PRETTY_CHECK, &connect_failed);
            if (connect_failed) {
                char *offline_args[2];
                int on = 0;
                offline_args[on++] = "--check";
                if (ipc_opts.force_json) offline_args[on++] = "--json";
                rc = launch_gjs_bundle(root, "dist/shell.js", 13, NULL, NULL, NULL, on, offline_args);
            }
        }
    } else if (strcmp(cmd, "module") == 0) {
        rc = handle_module_command(manifest_json, root, exe_path, &ipc_opts, argc - 1, argv + 1);
    } else if (strcmp(cmd, "service") == 0) {
        free(manifest_json);
        return handle_service_command(argc - 2, argv + 2);
    } else if (strcmp(cmd, "restart") == 0) {
        free(manifest_json);
        execlp("systemctl", "systemctl", "--user", "restart", "shell.service", (char *)NULL);
        fprintf(stderr, "[shell] Failed to exec systemctl: %s\n", strerror(errno));
        return 127;
    } else if (strcmp(cmd, "logs") == 0) {
        free(manifest_json);
        return exec_journalctl_logs(argc - 2, argv + 2);
    } else if (strcmp(cmd, "build") == 0 || strcmp(cmd, "install") == 0 || strcmp(cmd, "uninstall") == 0) {
        free(manifest_json);
        return exec_dev_tools(root, argc - 1, argv + 1);
    } else {
        /* Dynamic lookup: does `cmd` match any manifest-declared `<entry>`? */
        ManifestEntry dyn_entry;
        if (find_manifest_entry(manifest_json, cmd, &dyn_entry)) {
            if (argc >= 3 && (strcmp(argv[2], "install") == 0 || strcmp(argv[2], "uninstall") == 0)) {
                ManifestSetup ms;
                if (find_manifest_setup(manifest_json, root, cmd, &ms)) {
                    free_manifest_setup(&ms);
                    free_manifest_entry(&dyn_entry);
                    char *sargs[MAX_ARGS_CAP];
                    int sn = 0;
                    sargs[sn++] = (char *)cmd;
                    for (int i = 2; i < argc && sn < MAX_ARGS_CAP; i++) sargs[sn++] = argv[i];
                    rc = run_module_setup(manifest_json, root, exe_path, sn, sargs);
                    free(manifest_json);
                    return rc;
                }
            }
            rc = launch_gjs_bundle(root, dyn_entry.bundle, dyn_entry.blur_radius,
                                   dyn_entry.args_arr_s, dyn_entry.env_obj_s, dyn_entry.demo_env_obj_s,
                                   argc - 2, argv + 2);
            free_manifest_entry(&dyn_entry);
        } else {
            fprintf(stderr, "[shell] Unknown command: \"%s\". Run 'shell help' for usage.\n", cmd);
            rc = 2;
        }
    }

    free(manifest_json);
    return rc;
}
