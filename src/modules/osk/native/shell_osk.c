/*
 * shell_osk — Native Wayland `zwp_input_method_v2` + `zwp_virtual_keyboard_v1` Helper.
 *
 * Security & lifecycle invariants:
 * - Zero shell-out, zero network, `prctl(PR_SET_PDEATHSIG, SIGTERM)` parent guard.
 * - Non-blocking poll loop over `wl_display_get_fd` + `STDIN_FILENO` (0% idle CPU).
 * - Commits text via `zwp_input_method_v2` when an IME text-input is active, with
 *   transparent fallback to an embedded US-ASCII `zwp_virtual_keyboard_v1` keymap for
 *   terminals, browsers, XWayland apps, and Ctrl/Alt shortcut chords.
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/input-event-codes.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <time.h>
#include <unistd.h>

#include <wayland-client.h>
#include "input-method-unstable-v2-client-protocol.h"
#include "virtual-keyboard-unstable-v1-client-protocol.h"

#define MOD_SHIFT 1u
#define MOD_CTRL  4u
#define MOD_ALT   8u
#define MOD_SUPER 64u

#define MAX_LINE_BYTES 16384

static volatile sig_atomic_t g_stop = 0;

static void on_sig(int sig) {
    (void)sig;
    g_stop = 1;
}

static uint32_t now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint32_t)((uint64_t)ts.tv_sec * 1000ull + (uint64_t)ts.tv_nsec / 1000000ull);
}

static const char US_XKB_KEYMAP[] =
    "xkb_keymap {\n"
    "xkb_keycodes \"evdev\" {\n"
    "  minimum = 8; maximum = 255;\n"
    "  <ESC>  = 9;\n"
    "  <AE01> = 10; <AE02> = 11; <AE03> = 12; <AE04> = 13; <AE05> = 14;\n"
    "  <AE06> = 15; <AE07> = 16; <AE08> = 17; <AE09> = 18; <AE10> = 19;\n"
    "  <AE11> = 20; <AE12> = 21; <BKSP> = 22; <TAB>  = 23;\n"
    "  <AD01> = 24; <AD02> = 25; <AD03> = 26; <AD04> = 27; <AD05> = 28;\n"
    "  <AD06> = 29; <AD07> = 30; <AD08> = 31; <AD09> = 32; <AD10> = 33;\n"
    "  <AD11> = 34; <AD12> = 35; <RTRN> = 36; <LCTL> = 37;\n"
    "  <AC01> = 38; <AC02> = 39; <AC03> = 40; <AC04> = 41; <AC05> = 42;\n"
    "  <AC06> = 43; <AC07> = 44; <AC08> = 45; <AC09> = 46; <AC10> = 47;\n"
    "  <AC11> = 48; <TLDE> = 49; <LFSH> = 50; <BKSL> = 51;\n"
    "  <AB01> = 52; <AB02> = 53; <AB03> = 54; <AB04> = 55; <AB05> = 56;\n"
    "  <AB06> = 57; <AB07> = 58; <AB08> = 59; <AB09> = 60; <AB10> = 61;\n"
    "  <LALT> = 64; <SPCE> = 65; <CAPS> = 66;\n"
    "  <HOME> = 110; <UP> = 111; <PGUP> = 112; <LEFT> = 113;\n"
    "  <RGHT> = 114; <END> = 115; <DOWN> = 116; <PGDN> = 117;\n"
    "  <DELE> = 119; <LWIN> = 133;\n"
    "};\n"
    "xkb_types \"complete\" {\n"
    "  virtual_modifiers Alt,Super;\n"
    "  type \"ONE_LEVEL\" {\n"
    "    modifiers = none;\n"
    "    level_name[Level1] = \"Any\";\n"
    "  };\n"
    "  type \"TWO_LEVEL\" {\n"
    "    modifiers = Shift;\n"
    "    map[Shift] = Level2;\n"
    "    level_name[Level1] = \"Base\";\n"
    "    level_name[Level2] = \"Shift\";\n"
    "  };\n"
    "  type \"ALPHABETIC\" {\n"
    "    modifiers = Shift+Lock;\n"
    "    map[Shift] = Level2;\n"
    "    map[Lock] = Level2;\n"
    "    level_name[Level1] = \"Base\";\n"
    "    level_name[Level2] = \"Caps\";\n"
    "  };\n"
    "};\n"
    "xkb_compatibility \"complete\" {\n"
    "  interpret.repeat = False;\n"
    "  setMods.clearLocks = True;\n"
    "  interpret Shift_L+AnyOf(all) {\n"
    "    action = SetMods(modifiers=Shift, clearLocks);\n"
    "  };\n"
    "  interpret Caps_Lock+AnyOf(all) {\n"
    "    action = LockMods(modifiers=Lock);\n"
    "  };\n"
    "  interpret Control_L+AnyOf(all) {\n"
    "    action = SetMods(modifiers=Control, clearLocks);\n"
    "  };\n"
    "  interpret Alt_L+AnyOf(all) {\n"
    "    action = SetMods(modifiers=Mod1, clearLocks);\n"
    "  };\n"
    "  interpret Super_L+AnyOf(all) {\n"
    "    action = SetMods(modifiers=Mod4, clearLocks);\n"
    "  };\n"
    "  interpret Any+Any {\n"
    "    action = SetMods(modifiers=modMapMods);\n"
    "  };\n"
    "  interpret VoidSymbol { action = NoAction(); };\n"
    "};\n"
    "xkb_symbols \"us\" {\n"
    "  key <ESC>  { [ Escape ] };\n"
    "  key <AE01> { [ 1, exclam ] };\n"
    "  key <AE02> { [ 2, at ] };\n"
    "  key <AE03> { [ 3, numbersign ] };\n"
    "  key <AE04> { [ 4, dollar ] };\n"
    "  key <AE05> { [ 5, percent ] };\n"
    "  key <AE06> { [ 6, asciicircum ] };\n"
    "  key <AE07> { [ 7, ampersand ] };\n"
    "  key <AE08> { [ 8, asterisk ] };\n"
    "  key <AE09> { [ 9, parenleft ] };\n"
    "  key <AE10> { [ 0, parenright ] };\n"
    "  key <AE11> { [ minus, underscore ] };\n"
    "  key <AE12> { [ equal, plus ] };\n"
    "  key <BKSP> { [ BackSpace ] };\n"
    "  key <TAB>  { [ Tab, ISO_Left_Tab ] };\n"
    "  key <AD01> { [ q, Q ] }; key <AD02> { [ w, W ] }; key <AD03> { [ e, E ] };\n"
    "  key <AD04> { [ r, R ] }; key <AD05> { [ t, T ] }; key <AD06> { [ y, Y ] };\n"
    "  key <AD07> { [ u, U ] }; key <AD08> { [ i, I ] }; key <AD09> { [ o, O ] };\n"
    "  key <AD10> { [ p, P ] }; key <AD11> { [ bracketleft, braceleft ] };\n"
    "  key <AD12> { [ bracketright, braceright ] };\n"
    "  key <RTRN> { [ Return ] };\n"
    "  key <LCTL> { [ Control_L ] };\n"
    "  key <AC01> { [ a, A ] }; key <AC02> { [ s, S ] }; key <AC03> { [ d, D ] };\n"
    "  key <AC04> { [ f, F ] }; key <AC05> { [ g, G ] }; key <AC06> { [ h, H ] };\n"
    "  key <AC07> { [ j, J ] }; key <AC08> { [ k, K ] }; key <AC09> { [ l, L ] };\n"
    "  key <AC10> { [ semicolon, colon ] }; key <AC11> { [ apostrophe, quotedbl ] };\n"
    "  key <TLDE> { [ grave, asciitilde ] };\n"
    "  key <LFSH> { [ Shift_L ] };\n"
    "  key <BKSL> { [ backslash, bar ] };\n"
    "  key <AB01> { [ z, Z ] }; key <AB02> { [ x, X ] }; key <AB03> { [ c, C ] };\n"
    "  key <AB04> { [ v, V ] }; key <AB05> { [ b, B ] }; key <AB06> { [ n, N ] };\n"
    "  key <AB07> { [ m, M ] }; key <AB08> { [ comma, less ] };\n"
    "  key <AB09> { [ period, greater ] }; key <AB10> { [ slash, question ] };\n"
    "  key <LALT> { [ Alt_L ] };\n"
    "  key <SPCE> { [ space ] };\n"
    "  key <CAPS> { [ Caps_Lock ] };\n"
    "  key <HOME> { [ Home ] }; key <UP> { [ Up ] }; key <PGUP> { [ Prior ] };\n"
    "  key <LEFT> { [ Left ] }; key <RGHT> { [ Right ] }; key <END> { [ End ] };\n"
    "  key <DOWN> { [ Down ] }; key <PGDN> { [ Next ] }; key <DELE> { [ Delete ] };\n"
    "  key <LWIN> { [ Super_L ] };\n"
    "  modifier_map Shift   { <LFSH> };\n"
    "  modifier_map Lock    { <CAPS> };\n"
    "  modifier_map Control { <LCTL> };\n"
    "  modifier_map Mod1    { <LALT> };\n"
    "  modifier_map Mod4    { <LWIN> };\n"
    "};\n"
    "};\n";

typedef struct {
    struct wl_display *dpy;
    struct wl_registry *registry;
    struct wl_seat *seat;
    struct zwp_input_method_manager_v2 *im_mgr;
    struct zwp_virtual_keyboard_manager_v1 *vk_mgr;
    struct zwp_input_method_v2 *im;
    struct zwp_virtual_keyboard_v1 *vk;

    bool im_active;
    bool im_surrounding_seen;
    uint32_t im_serial;
    uint32_t im_purpose;
    uint32_t im_hint;

    bool pending_active;
    bool pending_state_changed;
    bool pending_surrounding_seen;
    bool pending_fresh;
    uint32_t pending_purpose;
    uint32_t pending_hint;
} OskState;

static void emit_json_ready(const OskState *st) {
    printf("{\"type\":\"ready\",\"inputMethod\":%s,\"virtualKeyboard\":%s}\n",
           st->im ? "true" : "false",
           st->vk ? "true" : "false");
    fflush(stdout);
}

static void emit_activate(const OskState *st, bool fresh) {
    printf("{\"type\":\"activate\",\"purpose\":%u,\"hint\":%u,\"fresh\":%s}\n",
           st->im_purpose,
           st->im_hint,
           fresh ? "true" : "false");
    fflush(stdout);
}

static void emit_deactivate(void) {
    printf("{\"type\":\"deactivate\"}\n");
    fflush(stdout);
}

/* ---------- zwp_input_method_v2 callbacks ---------- */

static void im_on_activate(void *data, struct zwp_input_method_v2 *im) {
    (void)im;
    OskState *st = (OskState *)data;
    st->pending_active = true;
    st->pending_state_changed = true;
    st->pending_surrounding_seen = false;
    st->pending_fresh = true;
    st->pending_purpose = 0;
    st->pending_hint = 0;
}

static void im_on_deactivate(void *data, struct zwp_input_method_v2 *im) {
    (void)im;
    OskState *st = (OskState *)data;
    st->pending_active = false;
    st->pending_state_changed = true;
    st->pending_surrounding_seen = false;
    st->pending_fresh = false;
}

static void im_on_surrounding_text(void *data, struct zwp_input_method_v2 *im,
                                   const char *text, uint32_t cursor, uint32_t anchor) {
    (void)im;
    (void)text;
    (void)cursor;
    (void)anchor;
    OskState *st = (OskState *)data;
    st->pending_surrounding_seen = true;
}

static void im_on_text_change_cause(void *data, struct zwp_input_method_v2 *im, uint32_t cause) {
    (void)data;
    (void)im;
    (void)cause;
}

static void im_on_content_type(void *data, struct zwp_input_method_v2 *im,
                               uint32_t hint, uint32_t purpose) {
    (void)im;
    OskState *st = (OskState *)data;
    st->pending_hint = hint;
    st->pending_purpose = purpose;
}

static void im_on_done(void *data, struct zwp_input_method_v2 *im) {
    (void)im;
    OskState *st = (OskState *)data;
    st->im_serial += 1;

    bool was_active = st->im_active;
    bool fresh = !was_active || st->pending_fresh;
    uint32_t prev_purpose = st->im_purpose;
    uint32_t prev_hint = st->im_hint;

    st->im_active = st->pending_active;
    st->im_surrounding_seen = st->pending_surrounding_seen;
    st->im_purpose = st->pending_purpose;
    st->im_hint = st->pending_hint;
    st->pending_state_changed = false;
    st->pending_fresh = false;

    if (st->im_active) {
        if (!was_active || fresh || prev_purpose != st->im_purpose || prev_hint != st->im_hint) {
            emit_activate(st, fresh);
        }
    } else if (was_active) {
        emit_deactivate();
    }
}

static void im_on_unavailable(void *data, struct zwp_input_method_v2 *im) {
    (void)im;
    OskState *st = (OskState *)data;
    bool was_active = st->im_active;
    st->im_active = false;
    st->im_surrounding_seen = false;
    if (st->im) {
        zwp_input_method_v2_destroy(st->im);
        st->im = NULL;
    }
    if (was_active) emit_deactivate();
    emit_json_ready(st);
}

static const struct zwp_input_method_v2_listener im_listener = {
    .activate = im_on_activate,
    .deactivate = im_on_deactivate,
    .surrounding_text = im_on_surrounding_text,
    .text_change_cause = im_on_text_change_cause,
    .content_type = im_on_content_type,
    .done = im_on_done,
    .unavailable = im_on_unavailable,
};

/* ---------- Virtual Keyboard Keymap & Key Injection ---------- */

static int create_keymap_fd(size_t size) {
    int fd = memfd_create("sauce-osk-keymap", MFD_CLOEXEC);
    if (fd >= 0) {
        if (ftruncate(fd, (off_t)size) == 0) return fd;
        close(fd);
    }
    char path[] = "/tmp/sauce-osk-keymap-XXXXXX";
    fd = mkstemp(path);
    if (fd >= 0) {
        unlink(path);
        if (ftruncate(fd, (off_t)size) == 0) return fd;
        close(fd);
    }
    return -1;
}

static bool setup_virtual_keyboard(OskState *st) {
    if (!st->vk_mgr || !st->seat) return false;
    st->vk = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(st->vk_mgr, st->seat);
    if (!st->vk) return false;

    size_t len = sizeof(US_XKB_KEYMAP);
    int fd = create_keymap_fd(len);
    if (fd < 0) return false;

    size_t written = 0;
    while (written < len) {
        ssize_t n = write(fd, US_XKB_KEYMAP + written, len - written);
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return false;
        }
        written += (size_t)n;
    }
    lseek(fd, 0, SEEK_SET);
    zwp_virtual_keyboard_v1_keymap(st->vk, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, fd, (uint32_t)len);
    close(fd);
    return true;
}

static void send_vk_key(OskState *st, uint32_t evdev_code, uint32_t mods) {
    if (!st->vk || evdev_code == 0) return;
    uint32_t t = now_ms();
    if (mods != 0) {
        zwp_virtual_keyboard_v1_modifiers(st->vk, mods, 0, 0, 0);
    }
    zwp_virtual_keyboard_v1_key(st->vk, t, evdev_code, WL_KEYBOARD_KEY_STATE_PRESSED);
    zwp_virtual_keyboard_v1_key(st->vk, t + 2, evdev_code, WL_KEYBOARD_KEY_STATE_RELEASED);
    if (mods != 0) {
        zwp_virtual_keyboard_v1_modifiers(st->vk, 0, 0, 0, 0);
    }
    wl_display_flush(st->dpy);
}

static bool ascii_to_evdev(unsigned char ch, uint32_t *out_code, uint32_t *out_shift) {
    static const uint32_t LETTER_CODES[26] = {
        KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I,
        KEY_J, KEY_K, KEY_L, KEY_M, KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R,
        KEY_S, KEY_T, KEY_U, KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z
    };
    *out_shift = 0;
    if (ch >= 'a' && ch <= 'z') { *out_code = LETTER_CODES[ch - 'a']; return true; }
    if (ch >= 'A' && ch <= 'Z') { *out_code = LETTER_CODES[ch - 'A']; *out_shift = MOD_SHIFT; return true; }
    if (ch >= '1' && ch <= '9') { *out_code = KEY_1 + (uint32_t)(ch - '1'); return true; }
    switch (ch) {
        case '0': *out_code = KEY_0; return true;
        case ' ': *out_code = KEY_SPACE; return true;
        case '\n': case '\r': *out_code = KEY_ENTER; return true;
        case '\t': *out_code = KEY_TAB; return true;
        case '-': *out_code = KEY_MINUS; return true;
        case '_': *out_code = KEY_MINUS; *out_shift = MOD_SHIFT; return true;
        case '=': *out_code = KEY_EQUAL; return true;
        case '+': *out_code = KEY_EQUAL; *out_shift = MOD_SHIFT; return true;
        case '[': *out_code = KEY_LEFTBRACE; return true;
        case '{': *out_code = KEY_LEFTBRACE; *out_shift = MOD_SHIFT; return true;
        case ']': *out_code = KEY_RIGHTBRACE; return true;
        case '}': *out_code = KEY_RIGHTBRACE; *out_shift = MOD_SHIFT; return true;
        case '\\': *out_code = KEY_BACKSLASH; return true;
        case '|': *out_code = KEY_BACKSLASH; *out_shift = MOD_SHIFT; return true;
        case ';': *out_code = KEY_SEMICOLON; return true;
        case ':': *out_code = KEY_SEMICOLON; *out_shift = MOD_SHIFT; return true;
        case '\'': *out_code = KEY_APOSTROPHE; return true;
        case '"': *out_code = KEY_APOSTROPHE; *out_shift = MOD_SHIFT; return true;
        case '`': *out_code = KEY_GRAVE; return true;
        case '~': *out_code = KEY_GRAVE; *out_shift = MOD_SHIFT; return true;
        case ',': *out_code = KEY_COMMA; return true;
        case '<': *out_code = KEY_COMMA; *out_shift = MOD_SHIFT; return true;
        case '.': *out_code = KEY_DOT; return true;
        case '>': *out_code = KEY_DOT; *out_shift = MOD_SHIFT; return true;
        case '/': *out_code = KEY_SLASH; return true;
        case '?': *out_code = KEY_SLASH; *out_shift = MOD_SHIFT; return true;
        case '!': *out_code = KEY_1; *out_shift = MOD_SHIFT; return true;
        case '@': *out_code = KEY_2; *out_shift = MOD_SHIFT; return true;
        case '#': *out_code = KEY_3; *out_shift = MOD_SHIFT; return true;
        case '$': *out_code = KEY_4; *out_shift = MOD_SHIFT; return true;
        case '%': *out_code = KEY_5; *out_shift = MOD_SHIFT; return true;
        case '^': *out_code = KEY_6; *out_shift = MOD_SHIFT; return true;
        case '&': *out_code = KEY_7; *out_shift = MOD_SHIFT; return true;
        case '*': *out_code = KEY_8; *out_shift = MOD_SHIFT; return true;
        case '(': *out_code = KEY_9; *out_shift = MOD_SHIFT; return true;
        case ')': *out_code = KEY_0; *out_shift = MOD_SHIFT; return true;
        default: return false;
    }
}

/* ---------- Wayland Registry ---------- */

static void on_global(void *data, struct wl_registry *reg, uint32_t name,
                      const char *iface, uint32_t version) {
    (void)version;
    OskState *st = (OskState *)data;
    if (strcmp(iface, wl_seat_interface.name) == 0 && !st->seat) {
        st->seat = (struct wl_seat *)wl_registry_bind(reg, name, &wl_seat_interface, 1);
    } else if (strcmp(iface, zwp_input_method_manager_v2_interface.name) == 0 && !st->im_mgr) {
        st->im_mgr = (struct zwp_input_method_manager_v2 *)wl_registry_bind(
            reg, name, &zwp_input_method_manager_v2_interface, 1);
    } else if (strcmp(iface, zwp_virtual_keyboard_manager_v1_interface.name) == 0 && !st->vk_mgr) {
        st->vk_mgr = (struct zwp_virtual_keyboard_manager_v1 *)wl_registry_bind(
            reg, name, &zwp_virtual_keyboard_manager_v1_interface, 1);
    }
}

static void on_global_remove(void *data, struct wl_registry *reg, uint32_t name) {
    (void)data;
    (void)reg;
    (void)name;
}

static const struct wl_registry_listener reg_listener = {
    .global = on_global,
    .global_remove = on_global_remove,
};

/* ---------- Minimal Safe JSON Field Helpers ---------- */

static bool json_extract_string(const char *json, const char *key, char *out, size_t cap) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    if (*p != ':') return false;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    if (*p != '"') return false;
    p++;

    size_t len = 0;
    while (*p && *p != '"') {
        if (*p == '\\' && p[1] != '\0') {
            p++;
            unsigned char esc = (unsigned char)*p;
            char ch = (char)esc;
            if (esc == 'n') ch = '\n';
            else if (esc == 'r') ch = '\r';
            else if (esc == 't') ch = '\t';
            else if (esc == '\\' || esc == '"' || esc == '/') ch = (char)esc;
            else if (esc == 'u') {
                unsigned int cp = 0;
                if (sscanf(p + 1, "%4x", &cp) == 1) {
                    p += 4;
                    if (cp < 0x80u) {
                        if (len + 1 < cap) out[len++] = (char)cp;
                    } else if (cp < 0x800u) {
                        if (len + 2 < cap) {
                            out[len++] = (char)(0xC0u | (cp >> 6));
                            out[len++] = (char)(0x80u | (cp & 0x3Fu));
                        }
                    } else {
                        if (len + 3 < cap) {
                            out[len++] = (char)(0xE0u | (cp >> 12));
                            out[len++] = (char)(0x80u | ((cp >> 6) & 0x3Fu));
                            out[len++] = (char)(0x80u | (cp & 0x3Fu));
                        }
                    }
                    p++;
                    continue;
                }
            }
            if (len + 1 < cap) out[len++] = ch;
            p++;
            continue;
        }
        if (len + 1 < cap) out[len++] = *p;
        p++;
    }
    if (*p != '"') return false;
    out[len] = '\0';
    return true;
}

static bool json_extract_uint(const char *json, const char *key, uint32_t *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return false;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t') p++;
    if (*p != ':') return false;
    p++;
    while (*p == ' ' || *p == '\t') p++;
    if (*p < '0' || *p > '9') return false;
    char *endp = NULL;
    unsigned long val = strtoul(p, &endp, 10);
    if (endp == p) return false;
    *out = (uint32_t)val;
    return true;
}

static void handle_command_line(OskState *st, const char *line) {
    if (!line || !*line) return;
    if (strcmp(line, "quit") == 0) {
        g_stop = 1;
        return;
    }
    char cmd[32] = "";
    if (!json_extract_string(line, "cmd", cmd, sizeof(cmd))) return;

    if (strcmp(cmd, "quit") == 0) {
        g_stop = 1;
        return;
    }
    if (strcmp(cmd, "preedit") == 0) {
        char text[4096] = "";
        (void)json_extract_string(line, "text", text, sizeof(text));
        if (st->im && st->im_active) {
            int32_t len = (int32_t)strlen(text);
            zwp_input_method_v2_set_preedit_string(st->im, text, len, len);
            zwp_input_method_v2_commit(st->im, st->im_serial);
            wl_display_flush(st->dpy);
        }
        return;
    }
    if (strcmp(cmd, "commit") == 0) {
        char text[4096] = "";
        if (!json_extract_string(line, "text", text, sizeof(text)) || !text[0]) return;
        uint32_t mods = 0;
        (void)json_extract_uint(line, "mods", &mods);

        if (st->im && st->im_active && mods == 0) {
            zwp_input_method_v2_set_preedit_string(st->im, "", 0, 0);
            zwp_input_method_v2_commit_string(st->im, text);
            zwp_input_method_v2_commit(st->im, st->im_serial);
            wl_display_flush(st->dpy);
            return;
        }
        for (size_t i = 0; text[i] != '\0'; i++) {
            uint32_t code = 0;
            uint32_t shift_mod = 0;
            if (ascii_to_evdev((unsigned char)text[i], &code, &shift_mod)) {
                send_vk_key(st, code, mods | shift_mod);
            }
        }
        return;
    }
    if (strcmp(cmd, "key") == 0) {
        uint32_t code = 0;
        uint32_t mods = 0;
        if (!json_extract_uint(line, "code", &code) || code == 0) return;
        (void)json_extract_uint(line, "mods", &mods);
        send_vk_key(st, code, mods);
        return;
    }
    if (strcmp(cmd, "delete_before") == 0) {
        uint32_t bytes = 1;
        (void)json_extract_uint(line, "bytes", &bytes);
        if (st->im && st->im_active && st->im_surrounding_seen && bytes > 0) {
            zwp_input_method_v2_delete_surrounding_text(st->im, bytes, 0);
            zwp_input_method_v2_commit(st->im, st->im_serial);
            wl_display_flush(st->dpy);
        } else {
            send_vk_key(st, KEY_BACKSPACE, 0);
        }
    }
}

int main(void) {
    pid_t ppid_before = getppid();
    prctl(PR_SET_PDEATHSIG, SIGTERM);
    if (getppid() != ppid_before) return 0;

    signal(SIGINT, on_sig);
    signal(SIGTERM, on_sig);
    signal(SIGPIPE, SIG_IGN);

    OskState st;
    memset(&st, 0, sizeof(st));

    st.dpy = wl_display_connect(NULL);
    if (!st.dpy) {
        fprintf(stderr, "[shell_osk] Failed to connect to Wayland display\n");
        return 1;
    }

    st.registry = wl_display_get_registry(st.dpy);
    wl_registry_add_listener(st.registry, &reg_listener, &st);
    wl_display_roundtrip(st.dpy);

    if (st.seat) {
        if (st.im_mgr) {
            st.im = zwp_input_method_manager_v2_get_input_method(st.im_mgr, st.seat);
            if (st.im) zwp_input_method_v2_add_listener(st.im, &im_listener, &st);
        }
        (void)setup_virtual_keyboard(&st);
        wl_display_roundtrip(st.dpy);
    }

    emit_json_ready(&st);

    int stdin_flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (stdin_flags >= 0) fcntl(STDIN_FILENO, F_SETFL, stdin_flags | O_NONBLOCK);

    char in_buf[MAX_LINE_BYTES];
    size_t in_len = 0;

    while (!g_stop) {
        while (wl_display_prepare_read(st.dpy) != 0) {
            if (wl_display_dispatch_pending(st.dpy) < 0) {
                g_stop = 1;
                break;
            }
        }
        if (g_stop) {
            wl_display_cancel_read(st.dpy);
            break;
        }
        if (wl_display_flush(st.dpy) < 0) {
            wl_display_cancel_read(st.dpy);
            break;
        }

        struct pollfd fds[2];
        fds[0].fd = wl_display_get_fd(st.dpy);
        fds[0].events = POLLIN;
        fds[0].revents = 0;
        fds[1].fd = STDIN_FILENO;
        fds[1].events = POLLIN;
        fds[1].revents = 0;

        int pr = poll(fds, 2, -1);
        if (pr < 0) {
            wl_display_cancel_read(st.dpy);
            if (errno == EINTR) continue;
            break;
        }

        if (fds[0].revents & POLLIN) {
            if (wl_display_read_events(st.dpy) < 0) break;
            if (wl_display_dispatch_pending(st.dpy) < 0) break;
        } else {
            wl_display_cancel_read(st.dpy);
            if (fds[0].revents & (POLLERR | POLLHUP)) break;
        }

        if (fds[1].revents & POLLIN) {
            for (;;) {
                char chunk[1024];
                ssize_t r = read(STDIN_FILENO, chunk, sizeof(chunk));
                if (r < 0) {
                    if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                    g_stop = 1;
                    break;
                }
                if (r == 0) {
                    g_stop = 1;
                    break;
                }
                for (ssize_t i = 0; i < r; i++) {
                    char c = chunk[i];
                    if (c == '\n') {
                        in_buf[in_len] = '\0';
                        handle_command_line(&st, in_buf);
                        in_len = 0;
                    } else if (c != '\r' && in_len + 1 < sizeof(in_buf)) {
                        in_buf[in_len++] = c;
                    }
                }
            }
        }
        if (fds[1].revents & (POLLHUP | POLLERR | POLLNVAL)) {
            if (in_len == 0) break;
        }
    }

    if (st.im) zwp_input_method_v2_destroy(st.im);
    if (st.vk) zwp_virtual_keyboard_v1_destroy(st.vk);
    if (st.im_mgr) zwp_input_method_manager_v2_destroy(st.im_mgr);
    if (st.vk_mgr) zwp_virtual_keyboard_manager_v1_destroy(st.vk_mgr);
    if (st.seat) wl_seat_destroy(st.seat);
    if (st.registry) wl_registry_destroy(st.registry);
    wl_display_disconnect(st.dpy);
    return 0;
}
