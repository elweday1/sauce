#include "json.h"

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* ---------- JSON String Encoder ---------- */

bool sb_append_json_str(StrBuf *sb, const char *s) {
    if (!sb_push(sb, '"')) return false;
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        unsigned char c = *p;
        if (c == '"') {
            if (!sb_append(sb, "\\\"")) return false;
        } else if (c == '\\') {
            if (!sb_append(sb, "\\\\")) return false;
        } else if (c == '\b') {
            if (!sb_append(sb, "\\b")) return false;
        } else if (c == '\f') {
            if (!sb_append(sb, "\\f")) return false;
        } else if (c == '\n') {
            if (!sb_append(sb, "\\n")) return false;
        } else if (c == '\r') {
            if (!sb_append(sb, "\\r")) return false;
        } else if (c == '\t') {
            if (!sb_append(sb, "\\t")) return false;
        } else if (c < 0x20) {
            char esc[8];
            snprintf(esc, sizeof(esc), "\\u%04x", (unsigned int)c);
            if (!sb_append(sb, esc)) return false;
        } else {
            if (!sb_push(sb, (char)c)) return false;
        }
    }
    return sb_push(sb, '"');
}

/* ---------- Bounded RFC 8259 Recursive-Descent Scanner ---------- */

const char *skip_ws(const char *p) {
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    return p;
}

const char *skip_json_string(const char *p) {
    if (*p != '"') return NULL;
    p++;
    while (*p) {
        if (*p == '\\') {
            p++;
            if (!*p) return NULL;
            p++;
            continue;
        }
        if (*p == '"') return p + 1;
        if ((unsigned char)*p < 0x20) return NULL;
        p++;
    }
    return NULL;
}

static const char *skip_json_array(const char *p, int depth) {
    if (*p != '[' || depth > MAX_JSON_DEPTH) return NULL;
    p = skip_ws(p + 1);
    if (*p == ']') return p + 1;
    for (;;) {
        p = skip_json_value(p, depth + 1);
        if (!p) return NULL;
        p = skip_ws(p);
        if (*p == ']') return p + 1;
        if (*p != ',') return NULL;
        p = skip_ws(p + 1);
    }
}

static const char *skip_json_object(const char *p, int depth) {
    if (*p != '{' || depth > MAX_JSON_DEPTH) return NULL;
    p = skip_ws(p + 1);
    if (*p == '}') return p + 1;
    for (;;) {
        p = skip_json_string(p);
        if (!p) return NULL;
        p = skip_ws(p);
        if (*p != ':') return NULL;
        p = skip_ws(p + 1);
        p = skip_json_value(p, depth + 1);
        if (!p) return NULL;
        p = skip_ws(p);
        if (*p == '}') return p + 1;
        if (*p != ',') return NULL;
        p = skip_ws(p + 1);
    }
}

const char *skip_json_value(const char *p, int depth) {
    if (!p || depth > MAX_JSON_DEPTH) return NULL;
    p = skip_ws(p);
    if (*p == '"') return skip_json_string(p);
    if (*p == '{') return skip_json_object(p, depth);
    if (*p == '[') return skip_json_array(p, depth);
    if (strncmp(p, "true", 4) == 0) return p + 4;
    if (strncmp(p, "false", 5) == 0) return p + 5;
    if (strncmp(p, "null", 4) == 0) return p + 4;
    if (*p == '-' || (*p >= '0' && *p <= '9')) {
        if (*p == '-') p++;
        if (!(*p >= '0' && *p <= '9')) return NULL;
        while (*p >= '0' && *p <= '9') p++;
        if (*p == '.') {
            p++;
            if (!(*p >= '0' && *p <= '9')) return NULL;
            while (*p >= '0' && *p <= '9') p++;
        }
        if (*p == 'e' || *p == 'E') {
            p++;
            if (*p == '+' || *p == '-') p++;
            if (!(*p >= '0' && *p <= '9')) return NULL;
            while (*p >= '0' && *p <= '9') p++;
        }
        return p;
    }
    return NULL;
}

/* ---------- JSON Unescaping & Extraction ---------- */

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
    return -1;
}

static bool parse_hex4(const char *p, uint32_t *out) {
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        int h = hex_val(p[i]);
        if (h < 0) return false;
        v = (v << 4) | (uint32_t)h;
    }
    *out = v;
    return true;
}

static bool emit_utf8(StrBuf *out, uint32_t cp) {
    if (cp <= 0x7Fu) {
        return sb_push(out, (char)cp);
    }
    if (cp <= 0x7FFu) {
        return sb_push(out, (char)(0xC0u | (cp >> 6))) &&
               sb_push(out, (char)(0x80u | (cp & 0x3Fu)));
    }
    if (cp <= 0xFFFFu) {
        return sb_push(out, (char)(0xE0u | (cp >> 12))) &&
               sb_push(out, (char)(0x80u | ((cp >> 6) & 0x3Fu))) &&
               sb_push(out, (char)(0x80u | (cp & 0x3Fu)));
    }
    if (cp <= 0x10FFFFu) {
        return sb_push(out, (char)(0xF0u | (cp >> 18))) &&
               sb_push(out, (char)(0x80u | ((cp >> 12) & 0x3Fu))) &&
               sb_push(out, (char)(0x80u | ((cp >> 6) & 0x3Fu))) &&
               sb_push(out, (char)(0x80u | (cp & 0x3Fu)));
    }
    return true;
}

static bool json_unescape_string(const char *s, const char *e, StrBuf *out) {
    if (!s || !e || e - s < 2 || *s != '"' || *(e - 1) != '"') return false;
    const char *p = s + 1;
    const char *end = e - 1;
    while (p < end) {
        if (*p == '\\' && p + 1 < end) {
            p++;
            char esc = *p;
            bool ok = true;
            switch (esc) {
                case '"':  ok = sb_push(out, '"');  p++; break;
                case '\\': ok = sb_push(out, '\\'); p++; break;
                case '/':  ok = sb_push(out, '/');  p++; break;
                case 'b':  ok = sb_push(out, '\b'); p++; break;
                case 'f':  ok = sb_push(out, '\f'); p++; break;
                case 'n':  ok = sb_push(out, '\n'); p++; break;
                case 'r':  ok = sb_push(out, '\r'); p++; break;
                case 't':  ok = sb_push(out, '\t'); p++; break;
                case 'u': {
                    uint32_t hi = 0;
                    if (p + 4 < end && parse_hex4(p + 1, &hi)) {
                        p += 5;
                        if (hi >= 0xD800u && hi <= 0xDBFFu &&
                            p + 5 < end && p[0] == '\\' && p[1] == 'u') {
                            uint32_t lo = 0;
                            if (parse_hex4(p + 2, &lo) && lo >= 0xDC00u && lo <= 0xDFFFu) {
                                uint32_t cp = 0x10000u + (((hi - 0xD800u) << 10) | (lo - 0xDC00u));
                                ok = emit_utf8(out, cp);
                                p += 6;
                                break;
                            }
                        }
                        ok = emit_utf8(out, hi);
                    } else {
                        ok = sb_push(out, 'u');
                        p++;
                    }
                    break;
                }
                default:
                    ok = sb_push(out, esc);
                    p++;
                    break;
            }
            if (!ok) return false;
        } else {
            if (!sb_push(out, *p)) return false;
            p++;
        }
    }
    return true;
}

char *json_dup_string(const char *s, const char *e) {
    if (!s || !e || e < s) return NULL;
    StrBuf sb;
    if (!sb_init(&sb, (size_t)(e - s) + 1)) return NULL;
    if (!json_unescape_string(s, e, &sb)) {
        sb_free(&sb);
        return NULL;
    }
    return sb.data;
}

void print_json_string_unescaped(const char *s, const char *e, FILE *out) {
    if (!s || !e || e < s) return;
    StrBuf sb;
    if (!sb_init(&sb, (size_t)(e - s) + 2)) return;
    if (json_unescape_string(s, e, &sb)) {
        fwrite(sb.data, 1, sb.len, out);
        fputc('\n', out);
    }
    sb_free(&sb);
}

static bool json_key_equals(const char *ks, const char *ke, const char *want) {
    StrBuf sb;
    if (!sb_init(&sb, (size_t)(ke - ks) + 1)) return false;
    bool ok = json_unescape_string(ks, ke, &sb) && strcmp(sb.data, want) == 0;
    sb_free(&sb);
    return ok;
}

bool json_object_get(const char *obj, const char *key, const char **out_s, const char **out_e) {
    if (!obj || !key) return false;
    const char *p = skip_ws(obj);
    if (*p != '{') return false;
    p = skip_ws(p + 1);
    if (*p == '}') return false;
    for (;;) {
        const char *ks = p;
        const char *ke = skip_json_string(ks);
        if (!ke) return false;
        p = skip_ws(ke);
        if (*p != ':') return false;
        const char *vs = skip_ws(p + 1);
        const char *ve = skip_json_value(vs, 0);
        if (!ve) return false;
        if (json_key_equals(ks, ke, key)) {
            *out_s = vs;
            *out_e = ve;
            return true;
        }
        p = skip_ws(ve);
        if (*p == '}') return false;
        if (*p != ',') return false;
        p = skip_ws(p + 1);
    }
}

bool json_object_get_str(const char *obj, const char *key, char **out) {
    const char *s = NULL, *e = NULL;
    if (!json_object_get(obj, key, &s, &e) || *s != '"') return false;
    *out = json_dup_string(s, e);
    return *out != NULL;
}

bool json_object_get_bool(const char *obj, const char *key, bool fallback) {
    const char *s = NULL, *e = NULL;
    if (!json_object_get(obj, key, &s, &e)) return fallback;
    if (e - s == 4 && memcmp(s, "true", 4) == 0) return true;
    if (e - s == 5 && memcmp(s, "false", 5) == 0) return false;
    return fallback;
}

int json_object_get_int(const char *obj, const char *key, int fallback) {
    const char *s = NULL, *e = NULL;
    if (!json_object_get(obj, key, &s, &e)) return fallback;
    char *end = NULL;
    long v = strtol(s, &end, 10);
    if (end == s || end > e) return fallback;
    return (int)v;
}
