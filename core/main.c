/*
 * Native C11 Core Entrypoint, Runtime Launcher, Manifest Loader & IPC Client for `sauce`.
 *
 * - Launches the desktop suite and any manifest-declared isolated `<entry>` dynamically
 *   via `dist/manifest.json` with zero hardcoded module names.
 * - Fast Unix domain socket IPC client with bounded JSON parsing, timeouts, TTY pretty
 *   reports, structured `--json` errors, and NDJSON event streaming (`subscribe`).
 * - LLM-friendly discovery (`find`, `describe`, `schema --compact`, `help --json`,
 *   `help <command|target>`, per-command `--help`, and typo suggestions).
 * - Pure-C `sauce init` first-run preset scaffolder and `sauce --version`.
 * - Unified `sauce check` (live IPC, offline GJS fallback, and dev toolchain delegation).
 * - Zero-Node `sauce module setup` runner with ID validation and `sudo`/`pkexec` elevation.
 * - Systemd user service controls (`service`, `restart`, `logs`) and dev tools delegation.
 */

#include "common.h"
#include "ipc.h"
#include "json.h"
#include "launch.h"
#include "manifest.h"
#include "setup.h"

#include <ctype.h>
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

typedef struct {
    const char *name;
    const char *category;
    const char *usage;
    const char *summary;
    const char *flags;
    const char *examples;
} CliCmdSpec;

static const CliCmdSpec CLI_COMMANDS[] = {
    {
        "find",
        "explore",
        "sauce find [query...] [--limit <n> | --all] [--json]",
        "Search live IPC actions, settings, modules, and events (no query prints full system map).",
        "--limit <n>, --all, --json, --raw, --timeout <ms>, --socket <path>",
        "sauce find\n  sauce find volume\n  sauce find dock height --json"
    },
    {
        "search",
        "explore",
        "sauce search [query...] [--limit <n> | --all] [--json]",
        "Alias for `sauce find`.",
        "--limit <n>, --all, --json, --raw, --timeout <ms>, --socket <path>",
        "sauce search theme"
    },
    {
        "describe",
        "explore",
        "sauce describe [target | target.method] [method] [--json]",
        "Show IPC target methods, parameter signatures, destructive flags, and descriptions.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce describe\n  sauce describe audio\n  sauce describe audio.volume --json"
    },
    {
        "list",
        "explore",
        "sauce list [target] [method] [--json]",
        "List active IPC targets (aligned text by default; JSON with --json) or describe one target.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce list\n  sauce list audio\n  sauce list --json"
    },
    {
        "schema",
        "explore",
        "sauce schema [filter...] [--compact | --json | --gbnf] [--targets | --settings]",
        "Export the live unified IPC action & settings schema (JSON default, compact text, or GBNF).",
        "--compact, --text, --json, --gbnf, --targets, --settings, --raw",
        "sauce schema --compact\n  sauce schema audio --compact\n  sauce schema --settings --json"
    },
    {
        "help",
        "explore",
        "sauce help [--json] [command | target | target.method]",
        "Show top-level help, command help, or live IPC target documentation.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce help\n  sauce help --json\n  sauce help call\n  sauce help audio"
    },
    {
        "call",
        "ipc",
        "sauce call <target> <method> [args...] | sauce call <target.method> [args...]",
        "Invoke a live module IPC method (`sauce call <target>` prints target methods).",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce call audio status\n  sauce call audio.status\n  sauce call audio volume 60"
    },
    {
        "get",
        "settings",
        "sauce get [module.key | module] [--json]",
        "Inspect settings, live values, types, ranges, and defaults. Unknown dotted keys return suggestions.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce get\n  sauce get audio\n  sauce get audio.stepPercent --json"
    },
    {
        "set",
        "settings",
        "sauce set <module.key> <value> [--force] [--json]",
        "Validate, hot-apply, and persist a setting (rejects unknown keys unless --force is passed).",
        "--force, -f, --json, --raw, --timeout <ms>, --socket <path>",
        "sauce set bar.floating false\n  sauce set audio.stepPercent 10"
    },
    {
        "reset",
        "settings",
        "sauce reset <module.key> [--json]",
        "Reset a setting back to its schema default value.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce reset bar.floating"
    },
    {
        "ask",
        "settings",
        "sauce ask <query...> [--apply] [--json]",
        "Semantic natural-language settings search and optional schema-validated mutation.",
        "--apply, --json, --raw, --timeout <ms>, --socket <path>",
        "sauce ask \"stop the bar from floating\"\n  sauce ask \"make touch targets bigger\" --apply"
    },
    {
        "do",
        "ipc",
        "sauce do <query...> [--dry-run] [--yes] [--json]",
        "Execute one or more natural-language commands across active IPC targets and settings.",
        "--dry-run, --yes, --json, --raw, --timeout <ms>, --socket <path>",
        "sauce do \"dark mode and mute\"\n  sauce do \"clear notifications\" --dry-run"
    },
    {
        "undo",
        "settings",
        "sauce undo [--json]",
        "Revert the most recent batch or setting mutation from the host undo stack.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce undo"
    },
    {
        "status",
        "ipc",
        "sauce status [--json]",
        "Show live runtime status (concise summary by default; full JSON with --json).",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce status\n  sauce status --json"
    },
    {
        "ping",
        "ipc",
        "sauce ping [--json]",
        "Ping the running shell daemon.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce ping"
    },
    {
        "settings",
        "settings",
        "sauce settings [page[#anchor] | open|get|set|reset|keys|list|search|find] [args...]",
        "Open Settings GUI or invoke settings subcommands.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce settings\n  sauce settings bar\n  sauce settings search floating"
    },
    {
        "subscribe",
        "ipc",
        "sauce subscribe [topic...]",
        "Stream live NDJSON host events for one or more topics (defaults to '*').",
        "--socket <path>",
        "sauce subscribe\n  sauce subscribe host:started"
    },
    {
        "events",
        "ipc",
        "sauce events <emit|request|list|watch> [topic] [json]",
        "Emit, request, list, or watch external and declared bus event topics.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce events list\n  sauce events list --json\n  sauce events emit user:ping '{\"n\":1}'"
    },
    {
        "ipc",
        "ipc",
        "sauce ipc <call|list|status|ping|subscribe> [args...]",
        "Raw IPC subcommand dispatcher.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce ipc ping\n  sauce ipc call audio status"
    },
    {
        "check",
        "diagnostics",
        "sauce check [--json] | sauce check --all [--live] | sauce check --only <list> [path...]",
        "Run live daemon/system diagnostics, or dev lint/typecheck/test gates from a source checkout.",
        "--json, --all, --code, --live, --fix, --only <list>",
        "sauce check\n  sauce check --json\n  sauce check --only ts,svelte"
    },
    {
        "doctor",
        "diagnostics",
        "sauce doctor [--json]",
        "Alias for `sauce check` system, daemon, config, and module health diagnostics.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce doctor\n  sauce doctor --json"
    },
    {
        "module",
        "modules",
        "sauce module <list|enable|disable|reload|new|add|remove|doctor|setup|install|uninstall|build|check> [args...]",
        "Inspect, toggle, reload, scaffold, install, or check shell modules.",
        "--json, --raw, --timeout <ms>, --socket <path>",
        "sauce module list\n  sauce module reload dock\n  sauce module list --json"
    },
    {
        "service",
        "service",
        "sauce service <start|stop|restart|status|logs> [args...]",
        "Control the systemd user unit `sauce.service` or view its journal logs.",
        "(forwards extra args to systemctl/journalctl)",
        "sauce service status\n  sauce service restart\n  sauce service logs -n 40"
    },
    {
        "restart",
        "service",
        "sauce restart",
        "Shortcut for `systemctl --user restart sauce.service`.",
        "",
        "sauce restart"
    },
    {
        "logs",
        "service",
        "sauce logs [journalctl-args...]",
        "Shortcut for `journalctl --user -u sauce.service` (defaults to `-n 80 --no-pager`).",
        "(forwards args to journalctl)",
        "sauce logs\n  sauce logs -f"
    },
    {
        "init",
        "setup",
        "sauce init [--preset desktop|minimal-bar|notifications-only|lock-only] [--force]",
        "Write a starter settings.json into the user config directory.",
        "--preset <name>, --force, -f",
        "sauce init --preset desktop"
    },
    {
        "completions",
        "setup",
        "sauce completions <bash|zsh|fish>",
        "Print a live shell tab-completion script.",
        "",
        "eval \"$(sauce completions bash)\"\n  sauce completions fish | source"
    },
    {
        "run",
        "runtime",
        "sauce run [entry] [demo] [flags...]",
        "Start the desktop suite (default) or a manifest-declared isolated entry.",
        "(forwards extra flags to GJS bundle)",
        "sauce run\n  sauce run lock demo"
    },
    {
        "build",
        "dev",
        "sauce build [--dev] [--force] [--only-js|--only-native] [--from-config [path]]",
        "Build JS/Svelte bundles and native C helpers (source checkout only).",
        "--dev, --force, --only-js, --only-native, --from-config [path]",
        "sauce build\n  sauce build --only-native"
    },
    {
        "install",
        "dev",
        "sauce install [--no-build]",
        "Install sauce into the user prefix (source checkout only).",
        "--no-build",
        "sauce install"
    },
    {
        "uninstall",
        "dev",
        "sauce uninstall",
        "Uninstall sauce from the user prefix (source checkout only).",
        "",
        "sauce uninstall"
    },
    {
        "version",
        "explore",
        "sauce version [--json] | sauce --version | -V",
        "Print the sauce version.",
        "--json",
        "sauce --version"
    }
};

static const size_t CLI_COMMAND_COUNT = sizeof(CLI_COMMANDS) / sizeof(CLI_COMMANDS[0]);

static bool is_help_flag(const char *s) {
    return s && (strcmp(s, "-h") == 0 || strcmp(s, "--help") == 0);
}

static bool has_help_flag(int argc, char **argv) {
    for (int i = 0; i < argc; i++) {
        if (strcmp(argv[i], "--") == 0) break;
        if (is_help_flag(argv[i])) return true;
    }
    return false;
}

static const CliCmdSpec *find_cmd_spec(const char *name) {
    if (!name || !*name) return NULL;
    for (size_t i = 0; i < CLI_COMMAND_COUNT; i++) {
        if (strcmp(CLI_COMMANDS[i].name, name) == 0) return &CLI_COMMANDS[i];
    }
    return NULL;
}

static void print_cli_error(const IpcOpts *opts, const char *code, const char *msg, const char *hint) {
    if (opts && opts->force_json) {
        StrBuf eb;
        if (sb_init(&eb, 256)) {
            bool ok = sb_append(&eb, "{\"ok\":false,\"code\":") &&
                      sb_append_json_str(&eb, code ? code : "ERROR") &&
                      sb_append(&eb, ",\"error\":") &&
                      sb_append_json_str(&eb, msg ? msg : "Error");
            if (ok && hint && *hint) {
                ok = sb_append(&eb, ",\"hint\":") && sb_append_json_str(&eb, hint);
            }
            if (ok && sb_append(&eb, "}\n")) {
                fwrite(eb.data, 1, eb.len, stderr);
                sb_free(&eb);
                return;
            }
            sb_free(&eb);
        }
    }
    fprintf(stderr, "[sauce] %s\n", msg ? msg : "Error");
    if (hint && *hint) {
        fprintf(stderr, "Hint: %s\n", hint);
    }
}

static int levenshtein_ci(const char *a, const char *b) {
    size_t al = strlen(a);
    size_t bl = strlen(b);
    if (al == 0) return (int)bl;
    if (bl == 0) return (int)al;
    if (al > 64) al = 64;
    if (bl > 64) bl = 64;
    int prev[65];
    int curr[65];
    for (size_t j = 0; j <= bl; j++) prev[j] = (int)j;
    for (size_t i = 1; i <= al; i++) {
        curr[0] = (int)i;
        int ca = tolower((unsigned char)a[i - 1]);
        for (size_t j = 1; j <= bl; j++) {
            int cb = tolower((unsigned char)b[j - 1]);
            int cost = (ca == cb) ? 0 : 1;
            int del = prev[j] + 1;
            int ins = curr[j - 1] + 1;
            int sub = prev[j - 1] + cost;
            int best = del < ins ? del : ins;
            if (sub < best) best = sub;
            curr[j] = best;
        }
        for (size_t j = 0; j <= bl; j++) prev[j] = curr[j];
    }
    return prev[bl];
}

static int suggest_cli_commands(const char *needle, const char **out, int max_out) {
    size_t nlen = strlen(needle);
    if (nlen == 0 || max_out <= 0) return 0;
    int max_dist = (int)(nlen / 3);
    if (max_dist < 2) max_dist = 2;

    int scores[64];
    const char *names[64];
    int count = 0;
    for (size_t i = 0; i < CLI_COMMAND_COUNT && count < 64; i++) {
        const char *cand = CLI_COMMANDS[i].name;
        int dist = levenshtein_ci(needle, cand);
        bool is_prefix = (strncmp(cand, needle, nlen) == 0);
        if (is_prefix || dist <= max_dist) {
            names[count] = cand;
            scores[count] = is_prefix ? dist - 10 : dist;
            count++;
        }
    }
    /* Simple selection sort */
    for (int i = 0; i < count; i++) {
        int best = i;
        for (int j = i + 1; j < count; j++) {
            if (scores[j] < scores[best] ||
                (scores[j] == scores[best] && strcmp(names[j], names[best]) < 0)) {
                best = j;
            }
        }
        if (best != i) {
            int ts = scores[i]; scores[i] = scores[best]; scores[best] = ts;
            const char *tn = names[i]; names[i] = names[best]; names[best] = tn;
        }
    }
    int emitted = count < max_out ? count : max_out;
    for (int i = 0; i < emitted; i++) out[i] = names[i];
    return emitted;
}

static void print_cmd_help(const CliCmdSpec *spec, bool as_json) {
    if (!spec) return;
    if (as_json) {
        StrBuf sb;
        if (sb_init(&sb, 512) &&
            sb_append(&sb, "{\"name\":") && sb_append_json_str(&sb, spec->name) &&
            sb_append(&sb, ",\"category\":") && sb_append_json_str(&sb, spec->category) &&
            sb_append(&sb, ",\"usage\":") && sb_append_json_str(&sb, spec->usage) &&
            sb_append(&sb, ",\"summary\":") && sb_append_json_str(&sb, spec->summary) &&
            sb_append(&sb, ",\"flags\":") && sb_append_json_str(&sb, spec->flags) &&
            sb_append(&sb, ",\"examples\":") && sb_append_json_str(&sb, spec->examples) &&
            sb_append(&sb, "}\n")) {
            fwrite(sb.data, 1, sb.len, stdout);
            sb_free(&sb);
            return;
        }
        if (sb.data) sb_free(&sb);
    }
    printf("Usage: %s\n\n%s\n", spec->usage, spec->summary);
    if (spec->flags && *spec->flags) {
        printf("\nFlags:\n  %s\n", spec->flags);
    }
    if (spec->examples && *spec->examples) {
        printf("\nExamples:\n  %s\n", spec->examples);
    }
}

static void print_help_json(const char *manifest_json) {
    StrBuf sb;
    if (!sb_init(&sb, 4096)) return;
    bool ok = sb_append(&sb, "{\"name\":\"sauce\",\"version\":") &&
              sb_append_json_str(&sb, SAUCE_VERSION) &&
              sb_append(&sb, ",\"globalFlags\":[\"--json\",\"--raw\",\"--timeout <ms>\",\"--socket <path>\",\"--help\",\"--version\"]") &&
              sb_append(&sb, ",\"commands\":[");
    for (size_t i = 0; i < CLI_COMMAND_COUNT && ok; i++) {
        const CliCmdSpec *c = &CLI_COMMANDS[i];
        if (i > 0) ok = sb_push(&sb, ',');
        ok = ok &&
             sb_append(&sb, "{\"name\":") && sb_append_json_str(&sb, c->name) &&
             sb_append(&sb, ",\"category\":") && sb_append_json_str(&sb, c->category) &&
             sb_append(&sb, ",\"usage\":") && sb_append_json_str(&sb, c->usage) &&
             sb_append(&sb, ",\"summary\":") && sb_append_json_str(&sb, c->summary) &&
             sb_append(&sb, ",\"flags\":") && sb_append_json_str(&sb, c->flags) &&
             sb_push(&sb, '}');
    }
    ok = ok && sb_append(&sb, "],\"entries\":[");
    if (ok && manifest_json) {
        const char *arr_s = NULL, *arr_e = NULL;
        if (json_object_get(manifest_json, "entries", &arr_s, &arr_e) && *arr_s == '[') {
            const char *p = skip_ws(arr_s + 1);
            bool first = true;
            while (p < arr_e && *p != ']' && ok) {
                const char *obj_s = p;
                const char *obj_e = skip_json_value(obj_s, 0);
                if (!obj_e) break;
                char *ename = NULL;
                if (json_object_get_str(obj_s, "name", &ename)) {
                    if (!first) ok = sb_push(&sb, ',');
                    first = false;
                    ok = ok && sb_append_json_str(&sb, ename);
                    free(ename);
                }
                p = skip_ws(obj_e);
                if (*p == ',') p = skip_ws(p + 1);
            }
        }
    }
    ok = ok && sb_append(&sb, "]}\n");
    if (ok) {
        fwrite(sb.data, 1, sb.len, stdout);
    }
    sb_free(&sb);
}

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
        if (is_help_flag(argv[i])) {
            print_cmd_help(find_cmd_spec("init"), false);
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
           "Explore Live System (start here):\n"
           "  sauce find [query...] [--limit <n>|--all]  Overview (no query) or search actions/settings/modules/events\n"
           "  sauce describe [target] [method] [--json]  Show IPC target methods, parameter signatures & descriptions\n"
           "  sauce schema [filter] [--compact|--json|--gbnf]  Export live unified action & settings schema\n"
           "  sauce help [--json] [command | target]     Full CLI JSON catalog, command help, or target docs\n"
           "\nRuntime:\n"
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
           "  sauce get [module.key | module] [--json]   Inspect settings, types, ranges, and live values\n"
           "  sauce set <module.key> <value> [--force]   Validate, hot-apply, and persist a setting\n"
           "  sauce reset <module.key> [--json]          Reset a setting back to its default value\n"
           "  sauce ask <query...> [--apply] [--json]    Semantic natural-language settings search & mutation\n"
           "  sauce list [target] [method] [--json]      List active IPC targets (or describe one target)\n"
           "  sauce completions <bash|zsh|fish>          Print live tab-completion script for your shell\n"
           "\nIPC Control:\n"
           "  sauce call <target> <method> [args...]     Invoke IPC method (also accepts `target.method`)\n"
           "  sauce settings [subcmd | page[#anchor]]    Open Settings GUI or run <get|set|reset|keys|list|search|find>\n"
           "  sauce status [--json]                      Show live runtime status\n"
           "  sauce ping                                 Ping the running daemon\n"
           "  sauce subscribe [topic...]                 Stream live NDJSON host events\n"
           "  sauce events <emit|request|list|watch>     Emit, request, list, or stream external bus events\n"
           "  sauce ipc <call|list|status|ping|subscribe> Raw IPC subcommand dispatcher\n"
           "  Global flags (before or after command): --json  --raw  --timeout <ms>  --socket <path>  --help\n"
           "\nHealth, Lint & Verification (unified checker):\n"
           "  sauce check | doctor [--json]              System, daemon, config & module binary health\n"
           "  sauce check --all [--live]                 Full gate: system + TS + Svelte 5 + CSS + GJS/Security + tests\n"
           "  sauce check --only <list> [path...]        Run subset: system,ts,svelte,eslint,css,shell,test\n"
           "  sauce module check <path-or-id>            Run scoped health & lint checks on one module\n"
           "\nModules:\n"
           "  sauce module list [--json]                 List active/dormant/failed modules & capabilities\n"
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

static bool check_needs_dev_tools(int argc, char **argv, bool ignore_help) {
    for (int i = 0; i < argc; i++) {
        const char *a = argv[i];
        if ((strcmp(a, "--socket") == 0 || strcmp(a, "--timeout") == 0) && i + 1 < argc) {
            i++;
            continue;
        }
        if (ignore_help && is_help_flag(a)) continue;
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
    if (argc < 1 || has_help_flag(argc, argv)) {
        print_cmd_help(find_cmd_spec("ipc"), opts->force_json);
        return argc < 1 ? 2 : 0;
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
    print_cli_error(opts, "USAGE", "Usage: sauce ipc <call|list|status|ping|subscribe> [args...]", NULL);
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

static void print_module_sub_help(const char *sub, bool as_json) {
    if (as_json || !sub || !*sub) {
        print_cmd_help(find_cmd_spec("module"), as_json);
        return;
    }
    if (strcmp(sub, "list") == 0) {
        printf("Usage: sauce module list [--json]\n\nList active, dormant, and failed modules with provided capabilities.\n");
    } else if (strcmp(sub, "enable") == 0 || strcmp(sub, "disable") == 0 || strcmp(sub, "reload") == 0) {
        printf("Usage: sauce module %s <module-id> [--json]\n\nMutate running modules live via IPC.\n", sub);
    } else if (strcmp(sub, "setup") == 0) {
        printf("Usage: sauce module setup [id|list] [action] [args...]\n\nRun a module's self-contained setup hook.\n");
    } else if (strcmp(sub, "install") == 0 || strcmp(sub, "uninstall") == 0) {
        printf("Usage: sauce module %s <module-id%s> [args...]\n",
               sub, strcmp(sub, "install") == 0 ? "|path|url" : "");
    } else {
        print_cmd_help(find_cmd_spec("module"), false);
    }
}

static int handle_module_command(const char *manifest_json,
                                 const char *root,
                                 const char *exe_path,
                                 IpcOpts *opts,
                                 int argc,
                                 char **argv) {
    if (argc < 2 || is_help_flag(argv[1])) {
        print_cmd_help(find_cmd_spec("module"), opts->force_json);
        return 0;
    }
    const char *sub = argv[1];
    if (has_help_flag(argc - 2, argv + 2)) {
        print_module_sub_help(sub, opts->force_json);
        return 0;
    }
    char *pos[MAX_ARGS_CAP];

    if (strcmp(sub, "list") == 0) {
        parse_ipc_flags(argc - 2, argv + 2, opts, pos, MAX_ARGS_CAP);
        bool want_text = !opts->force_json && !opts->raw_envelope;
        static char fmt_text[] = "text";
        static char fmt_json[] = "json";
        char *margs[1] = { want_text ? fmt_text : fmt_json };
        return ipc_call_target(opts, "host", "modules", 1, margs, PRETTY_NONE, NULL);
    }
    if (strcmp(sub, "enable") == 0 || strcmp(sub, "disable") == 0 || strcmp(sub, "reload") == 0) {
        int npos = parse_ipc_flags(argc - 2, argv + 2, opts, pos, MAX_ARGS_CAP);
        if (npos < 1) {
            char msg[128];
            snprintf(msg, sizeof(msg), "Usage: sauce module %s <module-id>", sub);
            print_cli_error(opts, "USAGE", msg, "Run 'sauce module list' to inspect module IDs.");
            return 2;
        }
        return ipc_call_target(opts, "host", sub, npos, pos, PRETTY_NONE, NULL);
    }
    if (strcmp(sub, "setup") == 0) {
        return run_module_setup(manifest_json, root, exe_path, argc - 2, argv + 2);
    }
    if (strcmp(sub, "install") == 0 || strcmp(sub, "uninstall") == 0) {
        if (argc < 3) {
            char msg[128];
            snprintf(msg, sizeof(msg), "Usage: sauce module %s <module-id|path|url> [args...]", sub);
            print_cli_error(opts, "USAGE", msg, NULL);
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
    {
        char msg[160];
        snprintf(msg, sizeof(msg), "Unknown module subcommand: \"%s\".", sub);
        print_cli_error(opts, "UNKNOWN_SUBCOMMAND", msg, "Run 'sauce module --help' for valid subcommands.");
    }
    return 2;
}

static int handle_service_command(int argc, char **argv) {
    if (argc < 1 || has_help_flag(argc, argv)) {
        print_cmd_help(find_cmd_spec("service"), false);
        return argc < 1 ? 2 : 0;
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

static int print_completions_script(const char *shell_name) {
    if (!shell_name || is_help_flag(shell_name)) {
        print_cmd_help(find_cmd_spec("completions"), false);
        return 0;
    }

    if (strcmp(shell_name, "bash") == 0) {
        static const char *const bash_lines[] = {
            "_sauce_complete() {",
            "    local cur cmd sub",
            "    COMPREPLY=()",
            "    cur=\"${COMP_WORDS[COMP_CWORD]}\"",
            "    local cmds=\"help version init run find search ping status list describe call get set reset ask do undo schema settings subscribe events ipc check doctor module service restart logs build install uninstall completions\"",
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
            "    cmds=(help version init run find search ping status list describe call get set reset ask do undo schema settings subscribe events ipc check doctor module service restart logs build install uninstall completions)",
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
            "complete -c sauce -n 'not __fish_seen_subcommand_from help version init run find search ping status list describe call get set reset ask do undo schema settings subscribe events ipc check doctor module service restart logs build install uninstall completions' -a 'help version init run find search ping status list describe call get set reset ask do undo schema settings subscribe events ipc check doctor module service restart logs build install uninstall completions'",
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

static bool join_words_into_buf(StrBuf *buf, char **words, int count) {
    if (!sb_init(buf, 128)) return false;
    for (int i = 0; i < count; i++) {
        if (i > 0 && !sb_push(buf, ' ')) {
            sb_free(buf);
            return false;
        }
        if (!sb_append(buf, words[i])) {
            sb_free(buf);
            return false;
        }
    }
    return true;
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

    IpcOpts ipc_opts = { .socket_override = NULL, .timeout_ms = 4000, .force_json = false, .raw_envelope = false };
    int cmd_idx = 1;
    while (cmd_idx < argc) {
        const char *a = argv[cmd_idx];
        if (strcmp(a, "--json") == 0) {
            ipc_opts.force_json = true;
            cmd_idx++;
        } else if (strcmp(a, "--raw") == 0) {
            ipc_opts.raw_envelope = true;
            cmd_idx++;
        } else if (strcmp(a, "--timeout") == 0 && cmd_idx + 1 < argc) {
            ipc_opts.timeout_ms = atoi(argv[cmd_idx + 1]);
            cmd_idx += 2;
        } else if (strncmp(a, "--timeout=", 10) == 0) {
            ipc_opts.timeout_ms = atoi(a + 10);
            cmd_idx++;
        } else if (strcmp(a, "--socket") == 0 && cmd_idx + 1 < argc) {
            ipc_opts.socket_override = argv[cmd_idx + 1];
            cmd_idx += 2;
        } else if (strncmp(a, "--socket=", 9) == 0) {
            ipc_opts.socket_override = a + 9;
            cmd_idx++;
        } else {
            break;
        }
    }

    int rc = 2;
    if (cmd_idx >= argc || argv[cmd_idx][0] == '-') {
        if (cmd_idx < argc && is_help_flag(argv[cmd_idx])) {
            if (ipc_opts.force_json) print_help_json(manifest_json);
            else print_help(manifest_json);
            rc = 0;
        } else if (cmd_idx < argc && (strcmp(argv[cmd_idx], "-V") == 0 || strcmp(argv[cmd_idx], "--version") == 0)) {
            if (ipc_opts.force_json) {
                printf("{\"name\":\"sauce\",\"version\":\"%s\"}\n", SAUCE_VERSION);
            } else {
                printf("sauce %s\n", SAUCE_VERSION);
            }
            rc = 0;
        } else {
            rc = launch_gjs_bundle(root, "dist/shell.js", 13, NULL, NULL, NULL, argc - 1, argv + 1);
        }
        free(manifest_json);
        return rc;
    }

    const char *cmd = argv[cmd_idx];
    int sub_argc = argc - cmd_idx - 1;
    char **sub_argv = argv + cmd_idx + 1;
    char *pos[MAX_ARGS_CAP];

    static char fmt_text[] = "text";
    static char fmt_json[] = "json";
    static char empty_str[] = "";

    if (strcmp(cmd, "help") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos == 0 || is_help_flag(pos[0])) {
            if (ipc_opts.force_json) print_help_json(manifest_json);
            else print_help(manifest_json);
            rc = 0;
        } else {
            const CliCmdSpec *spec = find_cmd_spec(pos[0]);
            if (spec) {
                print_cmd_help(spec, ipc_opts.force_json);
                rc = 0;
            } else {
                bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
                char *dargs[3] = {
                    pos[0],
                    npos >= 2 ? pos[1] : empty_str,
                    want_text ? fmt_text : fmt_json
                };
                rc = ipc_call_target(&ipc_opts, "host", "describe", 3, dargs, PRETTY_NONE, NULL);
            }
        }
    } else if (strcmp(cmd, "version") == 0) {
        parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(sub_argc, sub_argv)) {
            print_cmd_help(find_cmd_spec("version"), ipc_opts.force_json);
            rc = 0;
        } else if (ipc_opts.force_json) {
            printf("{\"name\":\"sauce\",\"version\":\"%s\"}\n", SAUCE_VERSION);
            rc = 0;
        } else {
            printf("sauce %s\n", SAUCE_VERSION);
            rc = 0;
        }
    } else if (strcmp(cmd, "init") == 0) {
        rc = handle_init_command(root, sub_argc, sub_argv);
    } else if (strcmp(cmd, "run") == 0) {
        if (has_help_flag(sub_argc, sub_argv)) {
            print_cmd_help(find_cmd_spec("run"), ipc_opts.force_json);
            rc = 0;
        } else {
            ManifestEntry entry;
            if (sub_argc >= 1 && sub_argv[0][0] != '-' && find_manifest_entry(manifest_json, sub_argv[0], &entry)) {
                rc = launch_gjs_bundle(root, entry.bundle, entry.blur_radius,
                                       entry.args_arr_s, entry.env_obj_s, entry.demo_env_obj_s,
                                       sub_argc - 1, sub_argv + 1);
                free_manifest_entry(&entry);
            } else {
                rc = launch_gjs_bundle(root, "dist/shell.js", 13, NULL, NULL, NULL, sub_argc, sub_argv);
            }
        }
    } else if (strcmp(cmd, "ping") == 0) {
        parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(sub_argc, sub_argv)) {
            print_cmd_help(find_cmd_spec("ping"), ipc_opts.force_json);
            rc = 0;
        } else {
            rc = ipc_call_target(&ipc_opts, "shell", "ping", 0, NULL, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "status") == 0) {
        parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(sub_argc, sub_argv)) {
            print_cmd_help(find_cmd_spec("status"), ipc_opts.force_json);
            rc = 0;
        } else {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *sargs[1] = { want_text ? fmt_text : fmt_json };
            rc = ipc_call_target(&ipc_opts, "host", "status", 1, sargs, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "find") == 0 || strcmp(cmd, "search") == 0) {
        char *raw_pos[MAX_ARGS_CAP];
        int nraw = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, raw_pos, MAX_ARGS_CAP);
        if (has_help_flag(nraw, raw_pos)) {
            print_cmd_help(find_cmd_spec(cmd), ipc_opts.force_json);
            rc = 0;
        } else {
            char limit_buf[32] = "10";
            char *qwords[MAX_ARGS_CAP];
            int nq = 0;
            for (int i = 0; i < nraw; i++) {
                if (strcmp(raw_pos[i], "--all") == 0) {
                    snprintf(limit_buf, sizeof(limit_buf), "0");
                } else if (strcmp(raw_pos[i], "--limit") == 0 && i + 1 < nraw) {
                    snprintf(limit_buf, sizeof(limit_buf), "%s", raw_pos[++i]);
                } else if (strncmp(raw_pos[i], "--limit=", 8) == 0) {
                    snprintf(limit_buf, sizeof(limit_buf), "%s", raw_pos[i] + 8);
                } else if (nq < MAX_ARGS_CAP) {
                    qwords[nq++] = raw_pos[i];
                }
            }
            StrBuf qbuf;
            if (!join_words_into_buf(&qbuf, qwords, nq)) {
                rc = 1;
            } else {
                bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
                char *fargs[3] = {
                    qbuf.data,
                    want_text ? fmt_text : fmt_json,
                    limit_buf
                };
                rc = ipc_call_target(&ipc_opts, "host", "find", 3, fargs, PRETTY_NONE, NULL);
                sb_free(&qbuf);
            }
        }
    } else if (strcmp(cmd, "list") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("list"), ipc_opts.force_json);
            rc = 0;
        } else if (npos == 0) {
            rc = ipc_call_target(&ipc_opts, "__list__", "", 0, NULL, PRETTY_LIST, NULL);
        } else {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *dargs[3] = {
                pos[0],
                npos >= 2 ? pos[1] : empty_str,
                want_text ? fmt_text : fmt_json
            };
            rc = ipc_call_target(&ipc_opts, "host", "describe", 3, dargs, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "describe") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("describe"), ipc_opts.force_json);
            rc = 0;
        } else {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *dargs[3] = {
                npos >= 1 ? pos[0] : empty_str,
                npos >= 2 ? pos[1] : empty_str,
                want_text ? fmt_text : fmt_json
            };
            rc = ipc_call_target(&ipc_opts, "host", "describe", 3, dargs, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "get") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("get"), ipc_opts.force_json);
            rc = 0;
        } else {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            if (want_text) {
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
        char *raw_pos[MAX_ARGS_CAP];
        int nraw = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, raw_pos, MAX_ARGS_CAP);
        if (has_help_flag(nraw, raw_pos)) {
            print_cmd_help(find_cmd_spec("set"), ipc_opts.force_json);
            rc = 0;
        } else {
            bool force = false;
            char *spos[MAX_ARGS_CAP];
            int ns = 0;
            for (int i = 0; i < nraw; i++) {
                if (strcmp(raw_pos[i], "--force") == 0 || strcmp(raw_pos[i], "-f") == 0) {
                    force = true;
                } else if (ns < MAX_ARGS_CAP) {
                    spos[ns++] = raw_pos[i];
                }
            }
            if (ns < 2) {
                print_cli_error(
                    &ipc_opts,
                    "USAGE",
                    "Usage: sauce set <module.key> <value> [--force]  (or sauce set <module> <key> <value> [--force])",
                    "Run 'sauce get' to discover available setting keys and valid ranges.");
                rc = 2;
            } else if (force) {
                static char str_true[] = "true";
                if (ns == 2 && strchr(spos[0], '.') != NULL) {
                    char *sargs[4] = { spos[0], spos[1], empty_str, str_true };
                    rc = ipc_call_target(&ipc_opts, "settings", "set", 4, sargs, PRETTY_NONE, NULL);
                } else if (ns >= 3) {
                    char *sargs[4] = { spos[0], spos[1], spos[2], str_true };
                    rc = ipc_call_target(&ipc_opts, "settings", "set", 4, sargs, PRETTY_NONE, NULL);
                } else {
                    print_cli_error(
                        &ipc_opts,
                        "USAGE",
                        "Usage: sauce set <module.key> <value> [--force]  (or sauce set <module> <key> <value> [--force])",
                        NULL);
                    rc = 2;
                }
            } else {
                rc = ipc_call_target(&ipc_opts, "settings", "set", ns, spos, PRETTY_NONE, NULL);
            }
        }
    } else if (strcmp(cmd, "reset") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("reset"), ipc_opts.force_json);
            rc = 0;
        } else if (npos < 1) {
            print_cli_error(&ipc_opts, "USAGE", "Usage: sauce reset <module.key>  (or sauce reset <module> <key>)", NULL);
            rc = 2;
        } else {
            rc = ipc_call_target(&ipc_opts, "settings", "reset", npos, pos, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "ask") == 0) {
        ipc_opts.timeout_ms = 15000;
        char *raw_pos[MAX_ARGS_CAP];
        int nraw = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, raw_pos, MAX_ARGS_CAP);
        bool apply = false;
        int nq = 0;
        char *qwords[MAX_ARGS_CAP];
        bool want_help = has_help_flag(nraw, raw_pos);
        for (int i = 0; i < nraw; i++) {
            if (strcmp(raw_pos[i], "--apply") == 0) {
                apply = true;
            } else {
                qwords[nq++] = raw_pos[i];
            }
        }
        if (want_help || nq == 0) {
            print_cmd_help(find_cmd_spec("ask"), ipc_opts.force_json);
            rc = want_help ? 0 : 2;
        } else {
            StrBuf qbuf;
            if (!join_words_into_buf(&qbuf, qwords, nq)) {
                rc = 1;
            } else {
                static char str_true[] = "true";
                static char str_false[] = "false";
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
    } else if (strcmp(cmd, "do") == 0) {
        ipc_opts.timeout_ms = 15000;
        char *raw_pos[MAX_ARGS_CAP];
        int nraw = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, raw_pos, MAX_ARGS_CAP);
        bool dry_run = false;
        bool force = false;
        int nq = 0;
        char *qwords[MAX_ARGS_CAP];
        bool want_help = has_help_flag(nraw, raw_pos);
        for (int i = 0; i < nraw; i++) {
            if (strcmp(raw_pos[i], "--dry-run") == 0) {
                dry_run = true;
            } else if (strcmp(raw_pos[i], "--yes") == 0) {
                force = true;
            } else {
                qwords[nq++] = raw_pos[i];
            }
        }
        if (want_help || nq == 0) {
            print_cmd_help(find_cmd_spec("do"), ipc_opts.force_json);
            rc = want_help ? 0 : 2;
        } else {
            StrBuf qbuf;
            if (!join_words_into_buf(&qbuf, qwords, nq)) {
                rc = 1;
            } else {
                static char str_true[] = "true";
                static char str_false[] = "false";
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
    } else if (strcmp(cmd, "undo") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("undo"), ipc_opts.force_json);
            rc = 0;
        } else {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *uargs[1] = { want_text ? fmt_text : fmt_json };
            rc = ipc_call_target(&ipc_opts, "host", "undo", 1, uargs, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "schema") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("schema"), ipc_opts.force_json);
            rc = 0;
        } else {
            static char fmt_gbnf[] = "gbnf";
            static char fmt_compact[] = "compact";
            static char sec_targets[] = "targets";
            static char sec_settings[] = "settings";
            char *fmt = fmt_json;
            char *section = empty_str;
            char *fwords[MAX_ARGS_CAP];
            int nf = 0;
            for (int i = 0; i < npos; i++) {
                if (strcmp(pos[i], "--gbnf") == 0) fmt = fmt_gbnf;
                else if (strcmp(pos[i], "--compact") == 0 || strcmp(pos[i], "--text") == 0) fmt = fmt_compact;
                else if (strcmp(pos[i], "--targets") == 0) section = sec_targets;
                else if (strcmp(pos[i], "--settings") == 0) section = sec_settings;
                else if (nf < MAX_ARGS_CAP) fwords[nf++] = pos[i];
            }
            if (ipc_opts.force_json) fmt = fmt_json;
            StrBuf fbuf;
            if (!join_words_into_buf(&fbuf, fwords, nf)) {
                rc = 1;
            } else {
                char *sargs[3] = { fmt, fbuf.data, section };
                rc = ipc_call_target(&ipc_opts, "host", "schema", 3, sargs, PRETTY_NONE, NULL);
                sb_free(&fbuf);
            }
        }
    } else if (strcmp(cmd, "settings") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("settings"), ipc_opts.force_json);
            rc = 0;
        } else if (npos >= 1 && (strcmp(pos[0], "get") == 0 || strcmp(pos[0], "keys") == 0)) {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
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
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos) || npos == 0) {
            print_cmd_help(find_cmd_spec("call"), ipc_opts.force_json);
            rc = has_help_flag(npos, pos) ? 0 : 2;
        } else if (npos >= 1 && strchr(pos[0], '.') != NULL) {
            const char *dot = strchr(pos[0], '.');
            if (dot != pos[0] && dot[1] != '\0') {
                size_t tlen = (size_t)(dot - pos[0]);
                char tbuf[128];
                if (tlen < sizeof(tbuf)) {
                    memcpy(tbuf, pos[0], tlen);
                    tbuf[tlen] = '\0';
                    rc = ipc_call_target(&ipc_opts, tbuf, dot + 1, npos - 1, pos + 1, PRETTY_NONE, NULL);
                } else {
                    rc = ipc_call_target(&ipc_opts, pos[0], "", npos - 1, pos + 1, PRETTY_NONE, NULL);
                }
            } else {
                rc = ipc_call_target(&ipc_opts, pos[0], "", npos - 1, pos + 1, PRETTY_NONE, NULL);
            }
        } else if (npos == 1) {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *dargs[3] = { pos[0], empty_str, want_text ? fmt_text : fmt_json };
            (void)ipc_call_target(&ipc_opts, "host", "describe", 3, dargs, PRETTY_NONE, NULL);
            rc = 2;
        } else {
            rc = ipc_call_target(&ipc_opts, pos[0], pos[1], npos - 2, pos + 2, PRETTY_NONE, NULL);
        }
    } else if (strcmp(cmd, "__complete") == 0) {
        ipc_opts.timeout_ms = 500;
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (npos >= 1 &&
            (ipc_opts.socket_override || getenv("SHELL_IPC_SOCK") || getenv("XDG_RUNTIME_DIR"))) {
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
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("completions"), ipc_opts.force_json);
            rc = 0;
        } else {
            rc = print_completions_script(npos >= 1 ? pos[0] : NULL);
        }
    } else if (strcmp(cmd, "subscribe") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos)) {
            print_cmd_help(find_cmd_spec("subscribe"), ipc_opts.force_json);
            rc = 0;
        } else {
            rc = ipc_subscribe_topics(&ipc_opts, npos, pos);
        }
    } else if (strcmp(cmd, "events") == 0) {
        int npos = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
        if (has_help_flag(npos, pos) || npos < 1) {
            print_cmd_help(find_cmd_spec("events"), ipc_opts.force_json);
            rc = has_help_flag(npos, pos) ? 0 : 2;
        } else if (strcmp(pos[0], "watch") == 0) {
            rc = ipc_subscribe_topics(&ipc_opts, npos - 1, pos + 1);
        } else if (strcmp(pos[0], "list") == 0) {
            bool want_text = !ipc_opts.force_json && !ipc_opts.raw_envelope;
            char *eargs[1] = { want_text ? fmt_text : fmt_json };
            rc = ipc_call_target(&ipc_opts, "events", "list", 1, eargs, PRETTY_NONE, NULL);
        } else if (strcmp(pos[0], "emit") == 0) {
            if (npos < 2) {
                print_cli_error(&ipc_opts, "USAGE", "Usage: sauce events emit <topic> [json]", NULL);
                rc = 2;
            } else {
                rc = ipc_call_target(&ipc_opts, "events", "emit", npos - 1, pos + 1, PRETTY_NONE, NULL);
            }
        } else if (strcmp(pos[0], "request") == 0) {
            if (npos < 2) {
                print_cli_error(&ipc_opts, "USAGE", "Usage: sauce events request [--timeout ms] <topic> [json]", NULL);
                rc = 2;
            } else {
                if (ipc_opts.timeout_ms == 4000) ipc_opts.timeout_ms = 60000;
                rc = ipc_call_target(&ipc_opts, "events", "request", npos - 1, pos + 1, PRETTY_NONE, NULL);
            }
        } else {
            char msg[160];
            snprintf(msg, sizeof(msg), "Unknown events subcommand: \"%s\". Try: emit, request, list, watch.", pos[0]);
            print_cli_error(&ipc_opts, "UNKNOWN_SUBCOMMAND", msg, "Run 'sauce events --help' for usage.");
            rc = 2;
        }
    } else if (strcmp(cmd, "ipc") == 0) {
        rc = handle_ipc_subcommand(&ipc_opts, sub_argc, sub_argv);
    } else if (strcmp(cmd, "check") == 0 || strcmp(cmd, "doctor") == 0) {
        if (has_help_flag(sub_argc, sub_argv) && !check_needs_dev_tools(sub_argc, sub_argv, true)) {
            print_cmd_help(find_cmd_spec(cmd), ipc_opts.force_json);
            rc = 0;
        } else if (strcmp(cmd, "check") == 0 && check_needs_dev_tools(sub_argc, sub_argv, false)) {
            rc = exec_dev_tools(root, argc - cmd_idx, argv + cmd_idx);
        } else {
            ipc_opts.timeout_ms = 10000;
            parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, pos, MAX_ARGS_CAP);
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
        rc = handle_module_command(manifest_json, root, exe_path, &ipc_opts, argc - cmd_idx, argv + cmd_idx);
    } else if (strcmp(cmd, "service") == 0) {
        free(manifest_json);
        return handle_service_command(sub_argc, sub_argv);
    } else if (strcmp(cmd, "restart") == 0) {
        if (has_help_flag(sub_argc, sub_argv)) {
            print_cmd_help(find_cmd_spec("restart"), ipc_opts.force_json);
            free(manifest_json);
            return 0;
        }
        free(manifest_json);
        execlp("systemctl", "systemctl", "--user", "restart", "sauce.service", (char *)NULL);
        fprintf(stderr, "[sauce] Failed to exec systemctl: %s\n", strerror(errno));
        return 127;
    } else if (strcmp(cmd, "logs") == 0) {
        if (has_help_flag(sub_argc, sub_argv)) {
            print_cmd_help(find_cmd_spec("logs"), ipc_opts.force_json);
            free(manifest_json);
            return 0;
        }
        free(manifest_json);
        return exec_journalctl_logs(sub_argc, sub_argv);
    } else if (strcmp(cmd, "build") == 0 || strcmp(cmd, "install") == 0 || strcmp(cmd, "uninstall") == 0) {
        if (has_help_flag(sub_argc, sub_argv)) {
            print_cmd_help(find_cmd_spec(cmd), ipc_opts.force_json);
            free(manifest_json);
            return 0;
        }
        free(manifest_json);
        return exec_dev_tools(root, argc - cmd_idx, argv + cmd_idx);
    } else {
        /* Dynamic lookup: does `cmd` match any manifest-declared `<entry>`? */
        ManifestEntry dyn_entry;
        if (find_manifest_entry(manifest_json, cmd, &dyn_entry)) {
            if (sub_argc >= 1 && (strcmp(sub_argv[0], "install") == 0 || strcmp(sub_argv[0], "uninstall") == 0)) {
                ManifestSetup ms;
                if (find_manifest_setup(manifest_json, root, cmd, &ms)) {
                    free_manifest_setup(&ms);
                    free_manifest_entry(&dyn_entry);
                    char *sargs[MAX_ARGS_CAP];
                    int sn = 0;
                    sargs[sn++] = (char *)cmd;
                    for (int i = 0; i < sub_argc && sn < MAX_ARGS_CAP; i++) sargs[sn++] = sub_argv[i];
                    rc = run_module_setup(manifest_json, root, exe_path, sn, sargs);
                    free(manifest_json);
                    return rc;
                }
            }
            rc = launch_gjs_bundle(root, dyn_entry.bundle, dyn_entry.blur_radius,
                                   dyn_entry.args_arr_s, dyn_entry.env_obj_s, dyn_entry.demo_env_obj_s,
                                   sub_argc, sub_argv);
            free_manifest_entry(&dyn_entry);
        } else if (cmd[0] != '.' && strchr(cmd, '.') != NULL && strchr(cmd, '.')[1] != '\0') {
            /* Bare `domain.action [args…]` shorthand — identical to `sauce call domain.action [args…]`.
             * Only reached when no built-in or manifest-declared entry matched, so it never shadows one. */
            char *dpos[MAX_ARGS_CAP];
            int dn = parse_ipc_flags(sub_argc, sub_argv, &ipc_opts, dpos, MAX_ARGS_CAP);
            const char *ddot = strchr(cmd, '.');
            size_t dtlen = (size_t)(ddot - cmd);
            char dtbuf[128];
            if (dtlen < sizeof(dtbuf)) {
                memcpy(dtbuf, cmd, dtlen);
                dtbuf[dtlen] = '\0';
                rc = ipc_call_target(&ipc_opts, dtbuf, ddot + 1, dn, dpos, PRETTY_NONE, NULL);
            } else {
                rc = 2;
            }
        } else {
            const char *sug[3];
            int nsug = suggest_cli_commands(cmd, sug, 3);
            char msg[256];
            char hint[256];
            if (nsug == 1) {
                snprintf(msg, sizeof(msg), "Unknown command: \"%s\". Did you mean: %s?", cmd, sug[0]);
            } else if (nsug == 2) {
                snprintf(msg, sizeof(msg), "Unknown command: \"%s\". Did you mean: %s, %s?", cmd, sug[0], sug[1]);
            } else if (nsug >= 3) {
                snprintf(msg, sizeof(msg), "Unknown command: \"%s\". Did you mean: %s, %s, %s?", cmd, sug[0], sug[1], sug[2]);
            } else {
                snprintf(msg, sizeof(msg), "Unknown command: \"%s\".", cmd);
            }
            snprintf(hint, sizeof(hint), "Try 'sauce find %s' or 'sauce help' (add --json for machine catalog).", cmd);
            print_cli_error(&ipc_opts, "UNKNOWN_COMMAND", msg, hint);
            rc = 2;
        }
    }

    free(manifest_json);
    return rc;
}
