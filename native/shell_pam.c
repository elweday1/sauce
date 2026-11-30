/*
 * shell-pam — Tiny standalone PAM password verifier using `dlopen("libpam.so.0")`.
 *
 * Reads NUL- or newline-terminated password from stdin (NEVER from argv/env),
 * runs standard PAM `pam_start` + `pam_authenticate` + `pam_end` against the
 * system's PAM stack ("login" by default), securely scrubs the password buffer,
 * and exits 0 iff PAM_SUCCESS.
 *
 * Usage:
 *   printf '%s\0' "$pw" | shell-pam <username> [pam_service]
 */

#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Standard Linux-PAM ABI constants & structs */
#define PAM_SUCCESS 0
#define PAM_CONV_ERR 19
#define PAM_PROMPT_ECHO_OFF 1
#define PAM_PROMPT_ECHO_ON 2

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
typedef int (*pam_end_fn)(pam_handle_t *, int);

static int pam_conv_cb(int num_msg, const struct pam_message **msg,
                       struct pam_response **resp, void *appdata_ptr) {
	if (num_msg <= 0 || !msg || !resp) return PAM_CONV_ERR;
	struct pam_response *replies = calloc((size_t)num_msg, sizeof(struct pam_response));
	if (!replies) return PAM_CONV_ERR;

	const char *password = (const char *)appdata_ptr;
	for (int i = 0; i < num_msg; i++) {
		if (msg[i]->msg_style == PAM_PROMPT_ECHO_OFF ||
		    msg[i]->msg_style == PAM_PROMPT_ECHO_ON) {
			replies[i].resp = strdup(password ? password : "");
			if (!replies[i].resp) {
				for (int j = 0; j < i; j++) {
					if (replies[j].resp) {
						memset(replies[j].resp, 0, strlen(replies[j].resp));
						free(replies[j].resp);
					}
				}
				free(replies);
				return PAM_CONV_ERR;
			}
		}
	}
	*resp = replies;
	return PAM_SUCCESS;
}

static void scrub(char *buf, size_t len) {
	volatile char *p = (volatile char *)buf;
	while (len--) *p++ = 0;
}

int main(int argc, char **argv) {
	if (argc < 2 || !argv[1] || !argv[1][0]) return 2;
	const char *username = argv[1];
	const char *service = (argc >= 3 && argv[2] && argv[2][0]) ? argv[2] : "login";

	char password[1024];
	memset(password, 0, sizeof(password));
	size_t total = 0;
	while (total < sizeof(password) - 1) {
		ssize_t n = read(STDIN_FILENO, password + total, sizeof(password) - 1 - total);
		if (n <= 0) break;
		total += (size_t)n;
	}
	/* Trim at first NUL or trailing newline */
	for (size_t i = 0; i < total; i++) {
		if (password[i] == '\0' || password[i] == '\n' || password[i] == '\r') {
			password[i] = '\0';
			break;
		}
	}

	void *lib = dlopen("libpam.so.0", RTLD_NOW);
	if (!lib) {
		scrub(password, sizeof(password));
		return 3;
	}

	pam_start_fn fn_start = (pam_start_fn)dlsym(lib, "pam_start");
	pam_authenticate_fn fn_auth = (pam_authenticate_fn)dlsym(lib, "pam_authenticate");
	pam_end_fn fn_end = (pam_end_fn)dlsym(lib, "pam_end");
	if (!fn_start || !fn_auth || !fn_end) {
		dlclose(lib);
		scrub(password, sizeof(password));
		return 3;
	}

	struct pam_conv conv = { .conv = pam_conv_cb, .appdata_ptr = password };
	pam_handle_t *pamh = NULL;
	int ret = fn_start(service, username, &conv, &pamh);
	if (ret == PAM_SUCCESS && pamh) {
		ret = fn_auth(pamh, 0);
		fn_end(pamh, ret);
	}

	scrub(password, sizeof(password));
	dlclose(lib);
	return ret == PAM_SUCCESS ? 0 : 1;
}
