#ifndef SHELL_CORE_COMMON_H
#define SHELL_CORE_COMMON_H

#include <stdbool.h>
#include <stddef.h>

#define MAX_IPC_BUFFER_BYTES  (16u * 1024u * 1024u)
#define MAX_MANIFEST_BYTES    (2u * 1024u * 1024u)
#define MAX_JSON_DEPTH        32
#define MAX_ARGS_CAP          256

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} StrBuf;

bool sb_init(StrBuf *sb, size_t initial_cap);
void sb_free(StrBuf *sb);
bool sb_reserve(StrBuf *sb, size_t extra, size_t max_bytes);
bool sb_append_bytes(StrBuf *sb, const char *s, size_t n, size_t max_bytes);
bool sb_append(StrBuf *sb, const char *s);
bool sb_push(StrBuf *sb, char c);

bool join_path(char *out, size_t cap, const char *a, const char *b);
bool join_path3(char *out, size_t cap, const char *a, const char *b, const char *c);
bool is_safe_rel_path(const char *rel);
bool is_valid_id(const char *s);

bool file_exists(const char *path);
bool dir_exists(const char *path);
char *read_file_capped(const char *path, size_t max_bytes);
void get_user_config_dir(char *out, size_t cap);
bool resolve_shell_root(char *root_out, size_t root_cap, char *exe_out, size_t exe_cap);

#endif /* SHELL_CORE_COMMON_H */
