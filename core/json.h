#ifndef SHELL_CORE_JSON_H
#define SHELL_CORE_JSON_H

#include "common.h"

#include <stdbool.h>
#include <stdio.h>

const char *skip_ws(const char *p);
const char *skip_json_string(const char *p);
const char *skip_json_value(const char *p, int depth);

char *json_dup_string(const char *s, const char *e);
void print_json_string_unescaped(const char *s, const char *e, FILE *out);
bool sb_append_json_str(StrBuf *sb, const char *s);

bool json_object_get(const char *obj, const char *key, const char **out_s, const char **out_e);
bool json_object_get_str(const char *obj, const char *key, char **out);
bool json_object_get_bool(const char *obj, const char *key, bool fallback);
int json_object_get_int(const char *obj, const char *key, int fallback);

#endif /* SHELL_CORE_JSON_H */
