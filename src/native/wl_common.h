#pragma once

#include <fcntl.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

/** Set O_NONBLOCK on fd. Returns 0 on success, -1 on fcntl failure. */
static inline int wl_set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) {
        return -1;
    }
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

/** Write a JSON-escaped, double-quoted string to out (NULL prints ""). */
static inline void wl_json_print_str(FILE *out, const char *s) {
    fputc('"', out);
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
            switch (*p) {
                case '"':  fputs("\\\"", out); break;
                case '\\': fputs("\\\\", out); break;
                case '\b': fputs("\\b", out); break;
                case '\f': fputs("\\f", out); break;
                case '\n': fputs("\\n", out); break;
                case '\r': fputs("\\r", out); break;
                case '\t': fputs("\\t", out); break;
                default:
                    if (*p < 0x20) {
                        fprintf(out, "\\u%04x", *p);
                    } else {
                        fputc((int)*p, out);
                    }
                    break;
            }
        }
    }
    fputc('"', out);
}

/** Emit a two-field JSON object line (`{"k1":"v1","k2":"v2"}\n`) and flush. */
static inline void wl_emit_json_pair(FILE *out,
                                     const char *k1, const char *v1,
                                     const char *k2, const char *v2) {
    fputc('{', out);
    wl_json_print_str(out, k1);
    fputc(':', out);
    wl_json_print_str(out, v1);
    fputc(',', out);
    wl_json_print_str(out, k2);
    fputc(':', out);
    wl_json_print_str(out, v2 ? v2 : "");
    fputs("}\n", out);
    fflush(out);
}
