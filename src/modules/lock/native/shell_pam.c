/*
 * shell-pam — Hardened standalone interactive multi-step PAM authenticator using `dlopen("libpam.so.0")`.
 *
 * Security hardening:
 * - Disables core dumps & ptrace attachment immediately via `prctl(PR_SET_DUMPABLE, 0)`.
 * - Locks sensitive response buffer in RAM via `mlock()` and scrubs all sensitive buffers with
 *   `explicit_bzero()` (with volatile fallback) on every exit/error path.
 * - Line-delimited JSON conversation over stdin/stdout:
 *     -> Emits `{"type":"prompt","style":"secret"|"visible","text":...}`
 *     -> Emits `{"type":"info","text":...}` / `{"type":"error","text":...}`
 *     -> Reads one response line from stdin for each prompt (rejecting >1023 bytes, exit code 4)
 *     -> Emits final `{"type":"result","ok":bool,"code":int,"message":...}`
 * - Defaults PAM service to `shell` -> `system-auth` -> `common-auth` -> `login` unless
 *   explicitly overridden via `argv[2]`, avoiding `pam_fprintd` deadlocks with parallel
 *   fingerprint auth.
 * - Runs `pam_authenticate`, `pam_acct_mgmt`, and `pam_setcred(PAM_REINITIALIZE_CRED)`.
 *
 * Usage:
 *   shell-pam <username> [pam_service]
 *
 * Exit codes:
 *   0 — Authentication + account check succeeded
 *   1 — PAM authentication / account failure
 *   2 — Invalid arguments
 *   3 — libpam load / symbol resolution failure
 *   4 — Response exceeds maximum length (1023 bytes)
 *   5 — Stdin read error / EOF during prompt
 */

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <unistd.h>

/* Standard Linux-PAM ABI constants & structs */
#define PAM_SUCCESS            0
#define PAM_CONV_ERR           19
#define PAM_PROMPT_ECHO_OFF    1
#define PAM_PROMPT_ECHO_ON     2
#define PAM_ERROR_MSG          3
#define PAM_TEXT_INFO          4
#define PAM_REINITIALIZE_CRED  0x0008U

#define MAX_PASSWORD_LEN       1023

struct pam_message {
    int msg_style;
    const char *msg;
};

struct pam_response {
    char *resp;
    int resp_retcode;
};

struct pam_conv {
    int (*conv)(int num_msg, const struct pam_message **msg,
                struct pam_response **resp, void *appdata_ptr);
    void *appdata_ptr;
};

typedef void pam_handle_t;
typedef int (*pam_start_fn)(const char *, const char *, const struct pam_conv *, pam_handle_t **);
typedef int (*pam_authenticate_fn)(pam_handle_t *, int);
typedef int (*pam_acct_mgmt_fn)(pam_handle_t *, int);
typedef int (*pam_setcred_fn)(pam_handle_t *, int);
typedef const char *(*pam_strerror_fn)(pam_handle_t *, int);
typedef int (*pam_end_fn)(pam_handle_t *, int);

typedef struct {
    char *response_buf;
    size_t response_buf_size;
    int io_error_code;
    char message[512];
} PamConvCtx;

static void secure_zero(void *buf, size_t len) {
    if (!buf || len == 0) return;
#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 25))
    explicit_bzero(buf, len);
#else
    volatile unsigned char *p = (volatile unsigned char *)buf;
    while (len--) {
        *p++ = 0;
    }
#endif
}

static void append_pam_msg(PamConvCtx *ctx, const char *text) {
    if (!ctx || !text || !text[0]) return;
    size_t cur = strlen(ctx->message);
    if (cur >= sizeof(ctx->message) - 1) return;
    if (cur > 0 && cur + 2 < sizeof(ctx->message) - 1) {
        ctx->message[cur++] = ';';
        ctx->message[cur++] = ' ';
        ctx->message[cur] = '\0';
    }
    size_t avail = sizeof(ctx->message) - 1 - cur;
    size_t tlen = strlen(text);
    if (tlen > avail) tlen = avail;
    memcpy(ctx->message + cur, text, tlen);
    ctx->message[cur + tlen] = '\0';
}

static void print_json_escaped(FILE *out, const char *s) {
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

static void emit_json_prompt(const char *style, const char *text) {
    fputs("{\"type\":\"prompt\",\"style\":", stdout);
    print_json_escaped(stdout, style ? style : "secret");
    fputs(",\"text\":", stdout);
    print_json_escaped(stdout, text ? text : "");
    fputs("}\n", stdout);
    fflush(stdout);
}

static void emit_json_message(const char *type, const char *text) {
    fputs("{\"type\":", stdout);
    print_json_escaped(stdout, type ? type : "info");
    fputs(",\"text\":", stdout);
    print_json_escaped(stdout, text ? text : "");
    fputs("}\n", stdout);
    fflush(stdout);
}

static void emit_json_result(bool ok, int code, const char *message) {
    fprintf(stdout, "{\"type\":\"result\",\"ok\":%s,\"code\":%d,\"message\":",
            ok ? "true" : "false", code);
    print_json_escaped(stdout, message ? message : "");
    fputs("}\n", stdout);
    fflush(stdout);
}

static void free_replies_secure(struct pam_response *replies, int count) {
    if (!replies) return;
    for (int i = 0; i < count; i++) {
        if (replies[i].resp) {
            secure_zero(replies[i].resp, strlen(replies[i].resp));
            free(replies[i].resp);
            replies[i].resp = NULL;
        }
    }
    secure_zero(replies, (size_t)count * sizeof(struct pam_response));
    free(replies);
}

/*
 * Reads one newline- or NUL-terminated response line from stdin up to MAX_PASSWORD_LEN bytes.
 * Returns:
 *   0  on success
 *   4  if response exceeds MAX_PASSWORD_LEN bytes (never truncates)
 *   5  on read error or unexpected EOF before any delimiter/bytes
 */
static int read_response_line_stdin(char *out_buf, size_t buf_size) {
    if (!out_buf || buf_size <= MAX_PASSWORD_LEN) return 5;
    secure_zero(out_buf, buf_size);

    size_t total = 0;
    bool got_any = false;

    for (;;) {
        char ch = '\0';
        ssize_t n = read(STDIN_FILENO, &ch, 1);
        if (n < 0) {
            if (errno == EINTR) continue;
            secure_zero(&ch, sizeof(ch));
            return 5;
        }
        if (n == 0) {
            secure_zero(&ch, sizeof(ch));
            if (!got_any) return 5;
            break;
        }
        got_any = true;
        if (ch == '\0' || ch == '\n') {
            secure_zero(&ch, sizeof(ch));
            break;
        }
        if (ch == '\r') {
            secure_zero(&ch, sizeof(ch));
            continue;
        }
        if (total >= MAX_PASSWORD_LEN) {
            secure_zero(&ch, sizeof(ch));
            /* Drain until end of line so stream stays aligned before returning error 4 */
            for (;;) {
                char drain = '\0';
                ssize_t dn = read(STDIN_FILENO, &drain, 1);
                if (dn < 0 && errno == EINTR) continue;
                bool done = (dn <= 0 || drain == '\0' || drain == '\n');
                secure_zero(&drain, sizeof(drain));
                if (done) break;
            }
            return 4;
        }
        out_buf[total++] = ch;
        secure_zero(&ch, sizeof(ch));
    }

    out_buf[total] = '\0';
    return 0;
}

static int pam_conv_cb(int num_msg, const struct pam_message **msg,
                       struct pam_response **resp, void *appdata_ptr) {
    if (num_msg <= 0 || num_msg > 64 || !msg || !resp || !appdata_ptr) {
        return PAM_CONV_ERR;
    }

    PamConvCtx *ctx = (PamConvCtx *)appdata_ptr;
    struct pam_response *replies = calloc((size_t)num_msg, sizeof(struct pam_response));
    if (!replies) {
        return PAM_CONV_ERR;
    }

    for (int i = 0; i < num_msg; i++) {
        if (!msg[i]) {
            free_replies_secure(replies, i);
            return PAM_CONV_ERR;
        }

        switch (msg[i]->msg_style) {
            case PAM_PROMPT_ECHO_OFF:
            case PAM_PROMPT_ECHO_ON: {
                const char *style = (msg[i]->msg_style == PAM_PROMPT_ECHO_ON) ? "visible" : "secret";
                emit_json_prompt(style, msg[i]->msg ? msg[i]->msg : "");

                int rd_rc = read_response_line_stdin(ctx->response_buf, ctx->response_buf_size);
                if (rd_rc != 0) {
                    ctx->io_error_code = rd_rc;
                    if (rd_rc == 4) {
                        append_pam_msg(ctx, "Password exceeds maximum length (1023 bytes)");
                    } else if (ctx->message[0] == '\0') {
                        append_pam_msg(ctx, "Failed to read response from stdin");
                    }
                    secure_zero(ctx->response_buf, ctx->response_buf_size);
                    free_replies_secure(replies, i);
                    return PAM_CONV_ERR;
                }

                size_t len = strlen(ctx->response_buf);
                char *copy = malloc(len + 1);
                if (!copy) {
                    secure_zero(ctx->response_buf, ctx->response_buf_size);
                    free_replies_secure(replies, i);
                    return PAM_CONV_ERR;
                }
                memcpy(copy, ctx->response_buf, len + 1);
                secure_zero(ctx->response_buf, ctx->response_buf_size);
                replies[i].resp = copy;
                replies[i].resp_retcode = 0;
                break;
            }

            case PAM_ERROR_MSG:
                if (msg[i]->msg && msg[i]->msg[0]) {
                    append_pam_msg(ctx, msg[i]->msg);
                    emit_json_message("error", msg[i]->msg);
                }
                replies[i].resp = NULL;
                replies[i].resp_retcode = 0;
                break;

            case PAM_TEXT_INFO:
                if (msg[i]->msg && msg[i]->msg[0]) {
                    append_pam_msg(ctx, msg[i]->msg);
                    emit_json_message("info", msg[i]->msg);
                }
                replies[i].resp = NULL;
                replies[i].resp_retcode = 0;
                break;

            default:
                free_replies_secure(replies, i);
                return PAM_CONV_ERR;
        }
    }

    *resp = replies;
    return PAM_SUCCESS;
}

static const char *resolve_default_service(void) {
    if (access("/etc/pam.d/sauce", R_OK) == 0) return "sauce";
    if (access("/etc/pam.d/shell", R_OK) == 0) return "shell";
    if (access("/etc/pam.d/system-auth", R_OK) == 0) return "system-auth";
    if (access("/etc/pam.d/common-auth", R_OK) == 0) return "common-auth";
    return "login";
}

int main(int argc, char **argv) {
    /* Prevent core dumps and non-root ptrace memory inspection */
    (void)prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);

    if (argc < 2 || !argv[1] || !argv[1][0]) {
        emit_json_result(false, 2, "Usage: pam <username> [pam_service]");
        return 2;
    }

    const char *username = argv[1];
    const char *service = (argc >= 3 && argv[2] && argv[2][0])
        ? argv[2]
        : resolve_default_service();

    char response_buf[MAX_PASSWORD_LEN + 1];
    bool locked = (mlock(response_buf, sizeof(response_buf)) == 0);
    secure_zero(response_buf, sizeof(response_buf));

    int exit_code = 1;
    void *lib = dlopen("libpam.so.0", RTLD_NOW);
    if (!lib) {
        emit_json_result(false, 3, "Failed to load libpam.so.0");
        exit_code = 3;
        goto cleanup;
    }

    pam_start_fn fn_start = (pam_start_fn)dlsym(lib, "pam_start");
    pam_authenticate_fn fn_auth = (pam_authenticate_fn)dlsym(lib, "pam_authenticate");
    pam_acct_mgmt_fn fn_acct_mgmt = (pam_acct_mgmt_fn)dlsym(lib, "pam_acct_mgmt");
    pam_setcred_fn fn_setcred = (pam_setcred_fn)dlsym(lib, "pam_setcred");
    pam_strerror_fn fn_strerror = (pam_strerror_fn)dlsym(lib, "pam_strerror");
    pam_end_fn fn_end = (pam_end_fn)dlsym(lib, "pam_end");

    if (!fn_start || !fn_auth || !fn_acct_mgmt || !fn_setcred || !fn_end) {
        emit_json_result(false, 3, "Failed to resolve required libpam symbols");
        exit_code = 3;
        goto cleanup;
    }

    PamConvCtx ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.response_buf = response_buf;
    ctx.response_buf_size = sizeof(response_buf);

    struct pam_conv conv = {
        .conv = pam_conv_cb,
        .appdata_ptr = &ctx,
    };

    pam_handle_t *pamh = NULL;
    int ret = fn_start(service, username, &conv, &pamh);
    if (ret == PAM_SUCCESS && pamh) {
        ret = fn_auth(pamh, 0);
        if (ret == PAM_SUCCESS) {
            ret = fn_acct_mgmt(pamh, 0);
        }
        if (ret == PAM_SUCCESS) {
            (void)fn_setcred(pamh, (int)PAM_REINITIALIZE_CRED);
        }
        if (ret != PAM_SUCCESS && ctx.message[0] == '\0' && fn_strerror) {
            const char *err_str = fn_strerror(pamh, ret);
            if (err_str) append_pam_msg(&ctx, err_str);
        }
        fn_end(pamh, ret);
    } else if (ctx.message[0] == '\0') {
        append_pam_msg(&ctx, "pam_start failed");
    }

    if (ctx.io_error_code == 4) {
        emit_json_result(false, 4, "Password exceeds maximum length (1023 bytes)");
        exit_code = 4;
    } else if (ctx.io_error_code != 0) {
        emit_json_result(false, ctx.io_error_code, ctx.message[0] ? ctx.message : "Failed to read response from stdin");
        exit_code = ctx.io_error_code;
    } else if (ret == PAM_SUCCESS) {
        emit_json_result(true, 0, "");
        exit_code = 0;
    } else {
        emit_json_result(false, ret, ctx.message);
        exit_code = 1;
    }

    secure_zero(&ctx, sizeof(ctx));

cleanup:
    secure_zero(response_buf, sizeof(response_buf));
    if (locked) {
        (void)munlock(response_buf, sizeof(response_buf));
    }
    if (lib) {
        dlclose(lib);
    }
    return exit_code;
}
