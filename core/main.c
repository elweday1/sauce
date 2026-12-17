/*
 * Native C11 Core Entrypoint, Runtime Launcher, Manifest Loader & IPC Client for `sauce`.
 *
 * - Launches the desktop suite and any manifest-declared isolated `<entry>` dynamically
 *   via `dist/manifest.json` with zero hardcoded module names.
 * - Fast Unix domain socket IPC client with bounded JSON parsing, timeouts, TTY pretty
 *   reports, and NDJSON event streaming (`subscribe`).
 * - Pure-C `sauce init` first-run preset scaffolder and `sauce --version`.
 * - Unified `sauce check` (live IPC, offline GJS fallback, and dev toolchain delegation).
 * - Zero-Node `sauce module setup` runner with ID validation and `sudo`/`pkexec` elevation.
 * - Systemd user service controls (`service`, `restart`, `logs`) and dev tools delegation.
 */

#include "common.h"
#include "ipc.h"
#include "launch.h"
#include "manifest.h"
#include "setup.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef SAUCE_VERSION
#define SAUCE_VERSION "0.3.0"
#endif

static int exec_dev_tools(const char *root, int argc, char **argv) {
    char cli_path[PATH_MAX] = "";
    if (!join_path(cli_path, sizeof(cli_path), root, "tools/cli.mjs") ||
        !file_exists(cli_path)) {
        fprintf(stderr,
                "[sauce] Dev tooling (%s) is not installed in this packaged runtime.\n"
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
    fprintf(stderr, "[sauce] Failed to exec node for dev tooling: %s\n", strerror(errno));
    return 127;
}

static int exec_journalctl_logs(int argc, char **argv) {
    char *jargs[MAX_ARGS_CAP];
    int n = 0;
    jargs[n++] = "journalctl";
    jargs[n++] = "--user";
    jargs[n++] = "-u";
    jargs[n++] = "sauce.service";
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
    fprintf(stderr, "[sauce] Failed to exec journalctl: %s\n", strerror(errno));
    return 127;
}

static bool mkdir_p_mode(const char *dir, mode_t mode) {
    if (!dir || !*dir || strlen(dir) >= PATH_MAX) return false;
    char tmp[PATH_MAX];
    snprintf(tmp, sizeof(tmp), "%s", dir);
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return false;
            *p = '/';
        }
    }
    if (mkdir(tmp, mode) != 0 && errno != EEXIST) return false;
    return true;
}

static int handle_init_command(const char *root, int argc, char **argv) {
    const char *preset = "desktop";
    bool force = false;

    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "-h") == 0 || strcmp(argv[i], "--help") == 0) {
            printf("Usage: sauce init [--preset desktop|minimal-bar|notifications-only|lock-only] [--force]\n\n"
                   "Writes a starter settings.json into your user config directory.\n");
            return 0;
        }
        if (strcmp(argv[i], "--force") == 0 || strcmp(argv[i], "-f") == 0) {
            force = true;
        } else if (strcmp(argv[i], "--preset") == 0 && i + 1 < argc) {
            preset = argv[++i];
        } else if (strncmp(argv[i], "--preset=", 9) == 0) {
            preset = argv[i] + 9;
        } else {
            fprintf(stderr, "[sauce] Unknown init option: \"%s\"\n", argv[i]);
            return 2;
        }
    }

    if (!is_valid_id(preset)) {
        fprintf(stderr, "[sauce] Invalid preset name: \"%s\"\n", preset);
        return 2;
    }

    char rel_preset[128];
    snprintf(rel_preset, sizeof(rel_preset), "presets/%s.json", preset);

    char src_path[PATH_MAX] = "";
    const char *search_bases[] = {
        root,
        "/usr/share/sauce",
        "/usr/local/share/sauce"
    };
    bool found = false;
    for (size_t i = 0; i < sizeof(search_bases) / sizeof(search_bases[0]); i++) {
        if (join_path(src_path, sizeof(src_path), search_bases[i], rel_preset) &&
            file_exists(src_path)) {
            found = true;
            break;
        }
    }
    if (!found) {
        fprintf(stderr, "[sauce] Preset \"%s\" not found (expected desktop, minimal-bar, notifications-only, or lock-only).\n",
                preset);
        return 1;
    }

    char *content = read_file_capped(src_path, MAX_MANIFEST_BYTES);
    if (!content) {
        fprintf(stderr, "[sauce] Failed to read preset file: %s\n", src_path);
        return 1;
    }

    char cfg_dir[PATH_MAX];
    get_user_config_dir(cfg_dir, sizeof(cfg_dir));
    if (!mkdir_p_mode(cfg_dir, 0700)) {
        fprintf(stderr, "[sauce] Failed to create config directory: %s (%s)\n", cfg_dir, strerror(errno));
        free(content);
        return 1;
    }

    char dst_path[PATH_MAX];
    char tmp_path[PATH_MAX];
    if (!join_path(dst_path, sizeof(dst_path), cfg_dir, "settings.json") ||
        !join_path(tmp_path, sizeof(tmp_path), cfg_dir, ".settings.json.init.tmp")) {
        fprintf(stderr, "[sauce] Config path exceeds PATH_MAX\n");
        free(content);
        return 1;
    }

    if (file_exists(dst_path) && !force) {
        fprintf(stderr, "[sauce] Config already exists: %s (pass --force to overwrite)\n", dst_path);
        free(content);
        return 1;
    }

    (void)unlink(tmp_path);
    int fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (fd < 0) {
        fprintf(stderr, "[sauce] Failed creating temp config %s: %s\n", tmp_path, strerror(errno));
        free(content);
        return 1;
    }
    (void)fchmod(fd, 0600);

    size_t len = strlen(content);
    size_t off = 0;
    bool write_ok = true;
    while (off < len) {
        ssize_t w = write(fd, content + off, len - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            write_ok = false;
            break;
        }
        off += (size_t)w;
    }
    bool close_ok = (close(fd) == 0);
    free(content);

    if (!write_ok || !close_ok || rename(tmp_path, dst_path) != 0) {
        (void)unlink(tmp_path);
        fprintf(stderr, "[sauce] Failed writing %s: %s\n", dst_path, strerror(errno));
        return 1;
    }

    printf("[sauce] Initialized %s from preset \"%s\"\n", dst_path, preset);
    printf("        Start with: sauce  (or systemctl --user enable --now sauce.service)\n");
    return 0;
}

static void print_help(const char *manifest_json) {
    printf("sauce %s — Modular Desktop Suite for Wayland\n\n"
           "Runtime:\n"
           "  sauce [run] [flags...]                     Start the desktop suite (default)\n"
           "  sauce <entry> [demo] [flags...]            Start any manifest-declared isolated entry\n",
           SAUCE_VERSION);
    print_manifest_entries(manifest_json);

    printf("\nSetup & Diagnostics:\n"
           "  sauce init [--preset <name>] [--force]     Write starter settings.json (desktop|minimal-bar|notifications-only|lock-only)\n"
           "  sauce --version | -V                       Print version\n"
           "\nSettings, Commands & Discovery (native C client, ~1 ms):\n"
           "  sauce do <query...> [--dry-run] [--yes]    Execute natural-language commands across everything\n"
           "  sauce undo [--json]                        Revert the most recent batch or setting mutation\n"
           "  sauce schema [--gbnf | --json]             Export live unified action & settings schema\n"
           "  sauce get [module.key | module] [--json]   Inspect settings, types, ranges, and live values\n"
           "  sauce set <module.key> <value> [--json]    Validate, hot-apply, and persist a setting\n"
           "  sauce reset <module.key> [--json]          Reset a setting back to its default value\n"
           "  sauce ask <query...> [--apply] [--json]    Semantic natural-language settings search & mutation\n"
           "  sauce describe [target] [method] [--json]  Show IPC target methods, parameter signatures & descriptions\n"
           "  sauce list [target] [method] [--json]      List active IPC targets (or describe one target)\n"
           "  sauce completions <bash|zsh|fish>          Print live tab-completion script for your shell\n"
           "\nIPC Control:\n"
           "  sauce call <target> <method> [args...]     Invoke a live module IPC method (`sauce call <target>` lists methods)\n"
           "  sauce settings [subcmd | page[#anchor]]    Open Settings GUI or run <get|set|reset|keys|list|search|find>\n"
           "  sauce status [--json]                      Show live runtime status\n"
           "  sauce ping                                 Ping the running daemon\n"
           "  sauce subscribe [topic...]                 Stream live NDJSON host events\n"
           "  sauce events <emit|request|list|watch>     Emit, request, list, or stream external bus events\n"
           "  sauce ipc <call|list|status|ping|subscribe> Raw IPC subcommand dispatcher\n"
           "  Flags: --timeout <ms>  --socket <path>  --json  --raw\n"
           "\nHealth, Lint & Verification (unified checker):\n"
           "  sauce check | doctor [--json]              System, daemon, config & module binary health\n"
           "  sauce check --all [--live]                 Full gate: system + TS + Svelte 5 + CSS + GJS/Security + tests\n"
           "  sauce check --only <list> [path...]        Run subset: system,ts,svelte,eslint,css,shell,test\n"
           "  sauce module check <path-or-id>            Run scoped health & lint checks on one module\n"
           "\nModules:\n"
           "  sauce module list                          List active modules & provided capabilities\n"
           "  sauce module enable|disable|reload <id>    Mutate running modules live via IPC\n"
           "  sauce module new <id> [--single-file]      Scaffold a zero-toolchain drop-in module\n"
           "  sauce module add <path|url> [--user]       Install a drop-in module from path or git URL\n"
           "  sauce module remove <id> [--all]           Uninstall a userspace drop-in module\n"
           "  sauce module doctor [id] [--json]          Check manifests, entrypoints, GTK leaks & cache\n"
           "  sauce module setup [id] [action] [args...] Run a module's self-contained setup hook\n"
           "  sauce module install|uninstall <id>        Run a module's install/uninstall setup hook\n"
           "  sauce module build <path> [outfile]        Compile a user module (+ any native C helper)\n"
           "\nBuild & Service:\n"
           "  sauce build [--dev] [--force] [--only-js|--only-native] [--from-config [path]]\n"
           "  sauce install [--no-build] | sauce uninstall\n"
           "  sauce service <start|stop|restart|status|logs>   (shortcuts: `sauce restart`, `sauce logs`)\n");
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
        /* Non-flag path argument (e.g. `sauce check src/modules/<module-id>`) */
        if (a[0] != '-' && strcmp(a, "system") != 0) {
            return true;
        }
    }
    return false;
}

static int handle_ipc_subcommand(IpcOpts *opts, int argc, char **argv) {
    if (argc < 1) {
        fprintf(stderr, "Usage: sauce ipc <call|list|status|ping|subscribe> [args...]\n");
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
    fprintf(stderr, "Usage: sauce ipc <call|list|status|ping|subscribe> [args...]\n");
    return 2;
}

static bool looks_like_module_source(const char *arg) {
    if (!arg || !*arg) return false;
    if (arg[0] == '/' || arg[0] == '~' || arg[0] == '.') return true;
    if (strstr(arg, "://") != NULL) return true;
    if (strncmp(arg, "git@", 4) == 0) return true;
    size_t len = strlen(arg);
    if (len >= 4 && strcmp(arg + len - 4, ".git") == 0) return true;
    return strchr(arg, '/') != NULL;
}

static int handle_module_command(const char *manifest_json,
                                 const char *root,
                                 const char *exe_path,
                                 IpcOpts *opts,
                                 int argc,
                                 char **argv) {
    if (argc < 2 || strcmp(argv[1], "-h") == 0 || strcmp(argv[1], "--help") == 0) {
        printf("Usage: sauce module <list|enable|disable|reload|new|add|remove|doctor|setup|install|uninstall|init|build|check> [args...]\n");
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
            fprintf(stderr, "Usage: sauce module %s <module-id>\n", sub);
            return 2;
        }
        return ipc_call_target(opts, "host", sub, npos, pos, PRETTY_NONE, NULL);
    }
    if (strcmp(sub, "setup") == 0) {
        return run_module_setup(manifest_json, root, exe_path, argc - 2, argv + 2);
    }
    if (strcmp(sub, "install") == 0 || strcmp(sub, "uninstall") == 0) {
        if (argc < 3) {
            fprintf(stderr, "Usage: sauce module %s <module-id|path|url> [args...]\n", sub);
            return 2;
        }
        if (strcmp(sub, "install") == 0 && looks_like_module_source(argv[2])) {
            return exec_dev_tools(root, argc, argv);
        }
        char *sargs[MAX_ARGS_CAP];
        int sn = 0;
        sargs[sn++] = argv[2];
        sargs[sn++] = argv[1];
        for (int i = 3; i < argc && sn < MAX_ARGS_CAP; i++) sargs[sn++] = argv[i];
        return run_module_setup(manifest_json, root, exe_path, sn, sargs);
    }
    if (strcmp(sub, "new") == 0 ||
        strcmp(sub, "init") == 0 ||
        strcmp(sub, "add") == 0 ||
        strcmp(sub, "remove") == 0 ||
        strcmp(sub, "doctor") == 0 ||
        strcmp(sub, "build") == 0 ||
        strcmp(sub, "check") == 0) {
        return exec_dev_tools(root, argc, argv);
    }
    fprintf(stderr, "[sauce] Unknown module subcommand: \"%s\"\n", sub);
    return 2;
}

static int handle_service_command(int argc, char **argv) {
    if (argc < 1) {
        fprintf(stderr, "Usage: sauce service <start|stop|restart|status|logs> [args...]\n");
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
        sargs[n++] = "sauce.service";
        for (int i = 1; i < argc && n < MAX_ARGS_CAP - 1; i++) sargs[n++] = argv[i];
        sargs[n] = NULL;
        execvp("systemctl", sargs);
        fprintf(stderr, "[sauce] Failed to exec systemctl: %s\n", strerror(errno));
        return 127;
    }
    fprintf(stderr, "[sauce] Unknown service subcommand: \"%s\"\n", sub);
    return 2;
}

static bool is_help_flag(const char *s) {
    return s && (strcmp(s, "-h") == 0 || strcmp(s, "--help") == 0);
}

static int print_completions_script(const char *shell_name) {
    if (!shell_name || is_help_flag(shell_name)) {
        printf("Usage: sauce completions <bash|zsh|fish>\n\n"
               "Enable live tab-completion in your shell:\n"
               "  Bash: eval \"$(sauce completions bash)\"\n"
               "  Zsh:  eval \"$(sauce completions zsh)\"\n"
               "  Fish: sauce completions fish | source\n");
        return 0;
    }

    if (strcmp(shell_name, "bash") == 0) {
        static const char *const bash_lines[] = {
            "_sauce_complete() {",
            "    local cur cmd sub",
            "    COMPREPLY=()",
            "    cur=\"${COMP_WORDS[COMP_CWORD]}\"",
            "    local cmds=\"help version init run ping status list describe call get set reset ask do undo schema settings subscribe events ipc check doctor module service restart logs build install uninstall completions\"",
            "    if [ \"$COMP_CWORD\" -eq 1 ]; then",
            "        COMPREPLY=( $(compgen -W \"$cmds\" -- \"$cur\") )",
            "        return 0",
            "    fi",
            "    cmd=\"${COMP_WORDS[1]}\"",
            "    sub=\"${COMP_WORDS[2]:-}\"",
            "    case \"$cmd\" in",
            "        call|describe|list)",
            "            if [ \"$COMP_CWORD\" -eq 2 ]; then",
            "                COMPREPLY=( $(compgen -W \"$(sauce __complete targets \"$cur\" 2>/dev/null)\" -- \"$cur\") )",
            "            elif [ \"$COMP_CWORD\" -eq 3 ]; then",
            "                COMPREPLY=( $(compgen -W \"$(sauce __complete methods \"$cur\" \"$sub\" 2>/dev/null)\" -- \"$cur\") )",
            "            fi",
            "            ;;",
            "        get|set|reset)",
            "            if [ \"$COMP_CWORD\" -eq 2 ]; then",
            "                COMPREPLY=( $(compgen -W \"$(sauce __complete settings \"$cur\" 2>/dev/null)\" -- \"$cur\") )",
            "            fi",
            "            ;;",
            "        settings)",
            "            if [ \"$COMP_CWORD\" -eq 2 ]; then",
            "                local sw=\"open get set reset keys list search find $(sauce __complete pages \"$cur\" 2>/dev/null)\"",
            "                COMPREPLY=( $(compgen -W \"$sw\" -- \"$cur\") )",
            "            elif [ \"$COMP_CWORD\" -eq 3 ]; then",
            "                case \"$sub\" in",
            "                    get|set|reset|keys)",
            "                        COMPREPLY=( $(compgen -W \"$(sauce __complete settings \"$cur\" 2>/dev/null)\" -- \"$cur\") )",
            "                        ;;",
            "                    open)",
            "                        COMPREPLY=( $(compgen -W \"$(sauce __complete pages \"$cur\" 2>/dev/null)\" -- \"$cur\") )",
            "                        ;;",
            "                esac",
            "            fi",
            "            ;;",
            "        module)",
            "            if [ \"$COMP_CWORD\" -eq 2 ]; then",
            "                COMPREPLY=( $(compgen -W \"list enable disable reload new add remove doctor setup init build check\" -- \"$cur\") )",
            "            elif [ \"$COMP_CWORD\" -eq 3 ]; then",
            "                case \"$sub\" in",
            "                    enable|disable|reload|remove|doctor|setup)",
            "                        COMPREPLY=( $(compgen -W \"$(sauce __complete modules \"$cur\" 2>/dev/null)\" -- \"$cur\") )",
            "                        ;;",
            "                esac",
            "            fi",
            "            ;;",
            "        service)",
            "            [ \"$COMP_CWORD\" -eq 2 ] && COMPREPLY=( $(compgen -W \"start stop restart status logs\" -- \"$cur\") )",
            "            ;;",
            "        events)",
            "            [ \"$COMP_CWORD\" -eq 2 ] && COMPREPLY=( $(compgen -W \"emit request list watch\" -- \"$cur\") )",
            "            ;;",
            "        completions)",
            "            [ \"$COMP_CWORD\" -eq 2 ] && COMPREPLY=( $(compgen -W \"bash zsh fish\" -- \"$cur\") )",
            "            ;;",
            "    esac",
            "}",
            "complete -F _sauce_complete sauce",
            NULL
        };
        for (size_t i = 0; bash_lines[i]; i++) puts(bash_lines[i]);
        return 0;
    }

    if (strcmp(shell_name, "zsh") == 0) {
        static const char *const zsh_lines[] = {
            "#compdef sauce",
            "_sauce() {",
            "  local cur=\"${words[CURRENT]}\"",
            "  if (( CURRENT == 2 )); then",
            "    local -a cmds",
            "    cmds=(help version init run ping status list describe call get set reset ask do undo schema settings subscribe events ipc check doctor module service restart logs build install uninstall completions)",
            "    _describe -t commands 'sauce command' cmds",
            "    return",
            "  fi",
            "  local cmd=\"${words[2]}\"",
            "  local sub=\"${words[3]:-}\"",
            "  local -a items",
            "  case \"$cmd\" in",
            "    call|describe|list)",
            "      if (( CURRENT == 3 )); then",
            "        items=(\"${(@f)$(sauce __complete targets \"$cur\" 2>/dev/null)}\")",
            "        compadd -a items",
            "      elif (( CURRENT == 4 )); then",
            "        items=(\"${(@f)$(sauce __complete methods \"$cur\" \"$sub\" 2>/dev/null)}\")",
            "        compadd -a items",
            "      fi",
            "      ;;",
            "    get|set|reset)",
            "      if (( CURRENT == 3 )); then",
            "        items=(\"${(@f)$(sauce __complete settings \"$cur\" 2>/dev/null)}\")",
            "        compadd -a items",
            "      fi",
            "      ;;",
            "    settings)",
            "      if (( CURRENT == 3 )); then",
            "        items=(open get set reset keys list search find \"${(@f)$(sauce __complete pages \"$cur\" 2>/dev/null)}\")",
            "        compadd -a items",
            "      elif (( CURRENT == 4 )); then",
            "        case \"$sub\" in",
            "          get|set|reset|keys)",
            "            items=(\"${(@f)$(sauce __complete settings \"$cur\" 2>/dev/null)}\")",
            "            compadd -a items",
            "            ;;",
            "          open)",
            "            items=(\"${(@f)$(sauce __complete pages \"$cur\" 2>/dev/null)}\")",
            "            compadd -a items",
            "            ;;",
            "        esac",
            "      fi",
            "      ;;",
            "    module)",
            "      if (( CURRENT == 3 )); then",
            "        items=(list enable disable reload new add remove doctor setup init build check)",
            "        compadd -a items",
            "      elif (( CURRENT == 4 )); then",
            "        case \"$sub\" in",
            "          enable|disable|reload|remove|doctor|setup)",
            "            items=(\"${(@f)$(sauce __complete modules \"$cur\" 2>/dev/null)}\")",
            "            compadd -a items",
            "            ;;",
            "        esac",
            "      fi",
            "      ;;",
            "    service)",
            "      (( CURRENT == 3 )) && compadd start stop restart status logs",
            "      ;;",
            "    events)",
            "      (( CURRENT == 3 )) && compadd emit request list watch",
            "      ;;",
            "    completions)",
            "      (( CURRENT == 3 )) && compadd bash zsh fish",
            "      ;;",
            "  esac",
            "}",
            "compdef _sauce sauce",
            NULL
        };
        for (size_t i = 0; zsh_lines[i]; i++) puts(zsh_lines[i]);
        return 0;
    }

    if (strcmp(shell_name, "fish") == 0) {
        static const char *const fish_lines[] = {
            "complete -c sauce -f",
            "complete -c sauce -n 'not __fish_seen_subcommand_from help version init run ping status list describe call get set reset ask do undo schema settings subscribe events ipc check doctor module service restart logs build install uninstall completions' -a 'help version init run ping status list describe call get set reset ask do undo schema settings subscribe events ipc check doctor module service restart logs build install uninstall completions'",
            "complete -c sauce -n '__fish_seen_subcommand_from call describe list; and test (count (commandline -opc)) -eq 2' -a '(sauce __complete targets (commandline -ct) 2>/dev/null)'",
            "complete -c sauce -n '__fish_seen_subcommand_from call describe list; and test (count (commandline -opc)) -ge 3' -a '(sauce __complete methods (commandline -ct) (commandline -opc)[3] 2>/dev/null)'",
            "complete -c sauce -n '__fish_seen_subcommand_from get set reset; and test (count (commandline -opc)) -eq 2' -a '(sauce __complete settings (commandline -ct) 2>/dev/null)'",
            "complete -c sauce -n '__fish_seen_subcommand_from settings; and test (count (commandline -opc)) -eq 2' -a 'open get set reset keys list search find'",
            "complete -c sauce -n '__fish_seen_subcommand_from settings; and test (count (commandline -opc)) -eq 2' -a '(sauce __complete pages (commandline -ct) 2>/dev/null)'",
            "complete -c sauce -n '__fish_seen_subcommand_from settings; and test (count (commandline -opc)) -eq 3; and contains -- (commandline -opc)[3] get set reset keys' -a '(sauce __complete settings (commandline -ct) 2>/dev/null)'",
            "complete -c sauce -n '__fish_seen_subcommand_from settings; and test (count (commandline -opc)) -eq 3; and test (commandline -opc)[3] = open' -a '(sauce __complete pages (commandline -ct) 2>/dev/null)'",
            "complete -c sauce -n '__fish_seen_subcommand_from module; and test (count (commandline -opc)) -eq 2' -a 'list enable disable reload new add remove doctor setup init build check'",
            "complete -c sauce -n '__fish_seen_subcommand_from module; and test (count (commandline -opc)) -eq 3; and contains -- (commandline -opc)[3] enable disable reload remove doctor setup' -a '(sauce __complete modules (commandline -ct) 2>/dev/null)'",
            "complete -c sauce -n '__fish_seen_subcommand_from service; and test (count (commandline -opc)) -eq 2' -a 'start stop restart status logs'",
            "complete -c sauce -n '__fish_seen_subcommand_from events; and test (count (commandline -opc)) -eq 2' -a 'emit request list watch'",
            "complete -c sauce -n '__fish_seen_subcommand_from completions; and test (count (commandline -opc)) -eq 2' -a 'bash zsh fish'",
            NULL
        };
        for (size_t i = 0; fish_lines[i]; i++) puts(fish_lines[i]);
        return 0;
    }

    fprintf(stderr, "Usage: sauce completions <bash|zsh|fish>\nUnknown shell: \"%s\"\n", shell_name);
    return 2;
}

int main(int argc, char **argv) {
    char root[PATH_MAX];
    char exe_path[PATH_MAX];
    if (!resolve_shell_root(root, sizeof(root), exe_path, sizeof(exe_path))) {
        fprintf(stderr, "[sauce] Unable to resolve installation root from /proc/self/exe\n");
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
        } else if (argc >= 2 && (strcmp(argv[1], "-V") == 0 || strcmp(argv[1], "--version") == 0)) {
            printf("sauce %s\n", SAUCE_VERSION);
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
    } else if (strcmp(cmd, "version") == 0) {
        printf("sauce %s\n", SAUCE_VERSION);
        rc = 0;
    } else if (strcmp(cmd, "init") == 0) {
        rc = handle_init_command(root, argc - 2, argv + 2);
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
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 && is_help_flag(pos[0])) {
            printf("Usage: sauce list [target] [method] [--json]\n\n"
                   "Lists all active IPC targets, or describes a specific target's methods & parameters.\n");
            rc = 0;
        } else if (npos == 0) {
            rc = ipc_call_target(&ipc_opts, "__list__", "", 0, NULL, PRETTY_LIST, NULL);
        } else {
            static char fmt_text[] = "text";
            static char fmt_json[] = "json";
            static char empty_str[] = "";
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *dargs[3] = {
                pos[0],
                npos >= 2 ? pos[1] : empty_str,
                want_text ? fmt_text : fmt_json
            };
            rc = ipc_call_target(&ipc_opts, "host", "describe", 3, dargs, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "describe") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 && is_help_flag(pos[0])) {
            printf("Usage: sauce describe [target] [method] [--json]\n\n"
                   "Inspects active IPC targets, method parameter hints, and descriptions.\n");
            rc = 0;
        } else {
            static char fmt_text[] = "text";
            static char fmt_json[] = "json";
            static char empty_str[] = "";
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *dargs[3] = {
                npos >= 1 ? pos[0] : empty_str,
                npos >= 2 ? pos[1] : empty_str,
                want_text ? fmt_text : fmt_json
            };
            rc = ipc_call_target(&ipc_opts, "host", "describe", 3, dargs, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "get") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 && is_help_flag(pos[0])) {
            printf("Usage: sauce get [module.key | module] [--json]\n\n"
                   "Examples:\n"
                   "  sauce get                    List all settings and current values\n"
                   "  sauce get bar                List settings for the bar module\n"
                   "  sauce get bar.floating       Inspect bar.floating value, type & default\n");
            rc = 0;
        } else {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            if (want_text) {
                static char fmt_text[] = "text";
                static char empty_str[] = "";
                char *gargs[3] = {
                    npos >= 1 ? pos[0] : empty_str,
                    npos >= 2 ? pos[1] : empty_str,
                    fmt_text
                };
                rc = ipc_call_target(&ipc_opts, "settings", "get", 3, gargs, PRETTY_NONE, NULL);
            } else {
                rc = ipc_call_target(&ipc_opts, "settings", "get", npos, pos, PRETTY_NONE, NULL);
            }
        }
    } else if (strcmp(cmd, "set") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 && is_help_flag(pos[0])) {
            printf("Usage: sauce set <module.key> <value> [--json]\n"
                   "   or: sauce set <module> <key> <value> [--json]\n\n"
                   "Examples:\n"
                   "  sauce set bar.floating false\n"
                   "  sauce set bar.height 40\n"
                   "  sauce get bar                Discover available keys & allowed values\n");
            rc = 0;
        } else if (npos < 2) {
            fprintf(stderr,
                    "Usage: sauce set <module.key> <value>  (or sauce set <module> <key> <value>)\n"
                    "Run 'sauce get' to discover available setting keys and valid ranges.\n");
            rc = 2;
        } else {
            rc = ipc_call_target(&ipc_opts, "settings", "set", npos, pos, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "reset") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 && is_help_flag(pos[0])) {
            printf("Usage: sauce reset <module.key> [--json]\n"
                   "   or: sauce reset <module> <key> [--json]\n");
            rc = 0;
        } else if (npos < 1) {
            fprintf(stderr, "Usage: sauce reset <module.key>  (or sauce reset <module> <key>)\n");
            rc = 2;
        } else {
            rc = ipc_call_target(&ipc_opts, "settings", "reset", npos, pos, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "ask") == 0) {
        ipc_opts.timeout_ms = 15000;
        char *raw_pos[MAX_ARGS_CAP];
        int nraw = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, raw_pos, MAX_ARGS_CAP);
        bool apply = false;
        int nq = 0;
        char *qwords[MAX_ARGS_CAP];
        for (int i = 0; i < nraw; i++) {
            if (strcmp(raw_pos[i], "--apply") == 0) {
                apply = true;
            } else {
                qwords[nq++] = raw_pos[i];
            }
        }
        if (nq == 0 || (nq >= 1 && is_help_flag(qwords[0]))) {
            printf("Usage: sauce ask <natural language query...> [--apply] [--json]\n\n"
                   "Uses any active semantic embedder capability (or lexical fallback) to match\n"
                   "settings and optionally apply safe schema-validated changes.\n\n"
                   "Examples:\n"
                   "  sauce ask \"stop the bar from floating\"\n"
                   "  sauce ask \"make touch buttons bigger\" --apply\n");
            rc = (nq >= 1 && is_help_flag(qwords[0])) ? 0 : 2;
        } else {
            StrBuf qbuf;
            if (!sb_init(&qbuf, 128)) {
                rc = 1;
            } else {
                bool ok = true;
                for (int i = 0; i < nq && ok; i++) {
                    if (i > 0) ok = sb_push(&qbuf, ' ');
                    if (ok) ok = sb_append(&qbuf, qwords[i]);
                }
                if (!ok) {
                    sb_free(&qbuf);
                    rc = 1;
                } else {
                    static char str_true[] = "true";
                    static char str_false[] = "false";
                    static char fmt_text[] = "text";
                    static char fmt_json[] = "json";
                    bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
                    char *aargs[3] = {
                        qbuf.data,
                        apply ? str_true : str_false,
                        want_text ? fmt_text : fmt_json
                    };
                    rc = ipc_call_target(&ipc_opts, "settings", "ask", 3, aargs, PRETTY_NONE, NULL);
                    sb_free(&qbuf);
                }
            }
        }
    } else if (strcmp(cmd, "do") == 0) {
        ipc_opts.timeout_ms = 15000;
        char *raw_pos[MAX_ARGS_CAP];
        int nraw = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, raw_pos, MAX_ARGS_CAP);
        bool dry_run = false;
        bool force = false;
        int nq = 0;
        char *qwords[MAX_ARGS_CAP];
        for (int i = 0; i < nraw; i++) {
            if (strcmp(raw_pos[i], "--dry-run") == 0) {
                dry_run = true;
            } else if (strcmp(raw_pos[i], "--yes") == 0) {
                force = true;
            } else {
                qwords[nq++] = raw_pos[i];
            }
        }
        if (nq == 0 || (nq >= 1 && is_help_flag(qwords[0]))) {
            printf("Usage: sauce do <natural language command...> [--dry-run] [--yes] [--json]\n\n"
                   "Executes one or more desktop actions or setting mutations across all active\n"
                   "IPC targets and schemas using Tier-1 fast-path or optional Tier-2 NL planner.\n\n"
                   "Flags:\n"
                   "  --dry-run   Plan and validate steps without executing them\n"
                   "  --yes       Allow potentially destructive actions (lock/poweroff/delete/clear)\n"
                   "  --json      Print structured JSON plan + results\n\n"
                   "Examples:\n"
                   "  sauce do \"dark mode and mute and dnd on\"\n"
                   "  sauce do \"stop bar floating and set bar height 40\" --dry-run\n");
            rc = (nq >= 1 && is_help_flag(qwords[0])) ? 0 : 2;
        } else {
            StrBuf qbuf;
            if (!sb_init(&qbuf, 128)) {
                rc = 1;
            } else {
                bool ok = true;
                for (int i = 0; i < nq && ok; i++) {
                    if (i > 0) ok = sb_push(&qbuf, ' ');
                    if (ok) ok = sb_append(&qbuf, qwords[i]);
                }
                if (!ok) {
                    sb_free(&qbuf);
                    rc = 1;
                } else {
                    static char str_true[] = "true";
                    static char str_false[] = "false";
                    static char fmt_text[] = "text";
                    static char fmt_json[] = "json";
                    bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
                    char *dargs[4] = {
                        qbuf.data,
                        dry_run ? str_true : str_false,
                        force ? str_true : str_false,
                        want_text ? fmt_text : fmt_json
                    };
                    rc = ipc_call_target(&ipc_opts, "host", "do", 4, dargs, PRETTY_NONE, NULL);
                    sb_free(&qbuf);
                }
            }
        }
    } else if (strcmp(cmd, "undo") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 && is_help_flag(pos[0])) {
            printf("Usage: sauce undo [--json]\n\n"
                   "Reverts the most recent transactional batch or setting mutation.\n");
            rc = 0;
        } else {
            static char fmt_text[] = "text";
            static char fmt_json[] = "json";
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *uargs[1] = { want_text ? fmt_text : fmt_json };
            rc = ipc_call_target(&ipc_opts, "host", "undo", 1, uargs, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "schema") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        bool want_gbnf = false;
        bool want_help = false;
        for (int i = 0; i < npos; i++) {
            if (strcmp(pos[i], "--gbnf") == 0) want_gbnf = true;
            else if (is_help_flag(pos[i])) want_help = true;
        }
        if (want_help) {
            printf("Usage: sauce schema [--gbnf | --json]\n\n"
                   "Exports the live unified IPC action & settings schema.\n"
                   "  --gbnf   Emit a llama.cpp-compatible GBNF grammar constrained to live targets/keys\n"
                   "  --json   Emit structured JSON schema (default)\n");
            rc = 0;
        } else {
            static char fmt_gbnf[] = "gbnf";
            static char fmt_json[] = "json";
            char *sargs[1] = { want_gbnf ? fmt_gbnf : fmt_json };
            rc = ipc_call_target(&ipc_opts, "host", "schema", 1, sargs, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "settings") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 && is_help_flag(pos[0])) {
            printf("Usage: sauce settings [page[#anchor]]\n"
                   "   or: sauce settings <open|get|set|reset|keys|list|search|find> [args...] [--json]\n");
            rc = 0;
        } else if (npos >= 1 && (strcmp(pos[0], "get") == 0 || strcmp(pos[0], "keys") == 0)) {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            static char fmt_text[] = "text";
            static char empty_str[] = "";
            if (strcmp(pos[0], "keys") == 0) {
                if (want_text) {
                    char *kargs[2] = { npos >= 2 ? pos[1] : empty_str, fmt_text };
                    rc = ipc_call_target(&ipc_opts, "settings", "keys", 2, kargs, PRETTY_NONE, NULL);
                } else {
                    rc = ipc_call_target(&ipc_opts, "settings", "keys", npos - 1, pos + 1, PRETTY_NONE, NULL);
                }
            } else {
                if (want_text) {
                    char *gargs[3] = {
                        npos >= 2 ? pos[1] : empty_str,
                        npos >= 3 ? pos[2] : empty_str,
                        fmt_text
                    };
                    rc = ipc_call_target(&ipc_opts, "settings", "get", 3, gargs, PRETTY_NONE, NULL);
                } else {
                    rc = ipc_call_target(&ipc_opts, "settings", "get", npos - 1, pos + 1, PRETTY_NONE, NULL);
                }
            }
        } else if (npos >= 1 &&
                   (strcmp(pos[0], "set") == 0 ||
                    strcmp(pos[0], "reset") == 0 ||
                    strcmp(pos[0], "list") == 0 ||
                    strcmp(pos[0], "search") == 0 ||
                    strcmp(pos[0], "find") == 0 ||
                    strcmp(pos[0], "open") == 0)) {
            rc = ipc_call_target(&ipc_opts, "settings", pos[0], npos - 1, pos + 1, PRETTY_NONE, NULL);
        } else {
            rc = ipc_call_target(&ipc_opts, "settings", "open", npos, pos, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "call") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos == 0 || (npos >= 1 && is_help_flag(pos[0]))) {
            printf("Usage: sauce call [--timeout ms] [--socket path] [--json] <target> <method> [args...]\n\n"
                   "Run 'sauce list' for all targets, or 'sauce call <target>' to inspect a target's methods.\n");
            rc = (npos >= 1 && is_help_flag(pos[0])) ? 0 : 2;
        } else if (npos == 1) {
            static char fmt_text[] = "text";
            static char empty_str[] = "";
            char *dargs[3] = { pos[0], empty_str, fmt_text };
            (void)ipc_call_target(&ipc_opts, "host", "describe", 3, dargs, PRETTY_NONE, NULL);
            rc = 2;
        } else {
            rc = ipc_call_target(&ipc_opts, pos[0], pos[1], npos - 2, pos + 2, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "__complete") == 0) {
        ipc_opts.timeout_ms = 500;
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 &&
            (ipc_opts.socket_override || getenv("SHELL_IPC_SOCK") || getenv("XDG_RUNTIME_DIR"))) {
            static char empty_str[] = "";
            char *cargs[3] = {
                pos[0],
                npos >= 2 ? pos[1] : empty_str,
                npos >= 3 ? pos[2] : empty_str
            };
            bool connect_failed = false;
            (void)ipc_call_target(&ipc_opts, "host", "complete", 3, cargs, PRETTY_LINES, &connect_failed);
        }
        rc = 0;
    } else if (strcmp(cmd, "completions") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        rc = print_completions_script(npos >= 1 ? pos[0] : NULL);
    } else if (strcmp(cmd, "subscribe") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        rc = ipc_subscribe_topics(&ipc_opts, npos, pos);
    } else if (strcmp(cmd, "events") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos < 1) {
            fprintf(stderr, "Usage: sauce events <emit|request|list|watch> [topic] [json]\n");
            rc = 2;
        } else if (strcmp(pos[0], "watch") == 0) {
            rc = ipc_subscribe_topics(&ipc_opts, npos - 1, pos + 1);
        } else if (strcmp(pos[0], "list") == 0) {
            rc = ipc_call_target(&ipc_opts, "events", "list", 0, NULL, PRETTY_NONE, NULL);
        } else if (strcmp(pos[0], "emit") == 0) {
            if (npos < 2) {
                fprintf(stderr, "Usage: sauce events emit <topic> [json]\n");
                rc = 2;
            } else {
                rc = ipc_call_target(&ipc_opts, "events", "emit", npos - 1, pos + 1, PRETTY_NONE, NULL);
            }
        } else if (strcmp(pos[0], "request") == 0) {
            if (npos < 2) {
                fprintf(stderr, "Usage: sauce events request [--timeout ms] <topic> [json]\n");
                rc = 2;
            } else {
                if (ipc_opts.timeout_ms == 4000) ipc_opts.timeout_ms = 60000;
                rc = ipc_call_target(&ipc_opts, "events", "request", npos - 1, pos + 1, PRETTY_NONE, NULL);
            }
        } else {
            fprintf(stderr, "Unknown events subcommand: \"%s\". Try: emit, request, list, watch.\n", pos[0]);
            rc = 2;
        }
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
        execlp("systemctl", "systemctl", "--user", "restart", "sauce.service", (char *)NULL);
        fprintf(stderr, "[sauce] Failed to exec systemctl: %s\n", strerror(errno));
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
            fprintf(stderr, "[sauce] Unknown command: \"%s\". Run 'sauce help' for usage.\n", cmd);
            rc = 2;
        }
    }

    free(manifest_json);
    return rc;
}
