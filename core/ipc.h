#ifndef SHELL_CORE_IPC_H
#define SHELL_CORE_IPC_H

#include <stdbool.h>

typedef struct {
    const char *socket_override;
    int timeout_ms;
    bool force_json;
    bool raw_envelope;
} IpcOpts;

typedef enum {
    PRETTY_NONE = 0,
    PRETTY_LIST = 1,
    PRETTY_CHECK = 2,
    PRETTY_LINES = 3
} PrettyMode;

int parse_ipc_flags(int argc, char **argv, IpcOpts *opts, char **pos_out, int max_pos);
int ipc_call_target(const IpcOpts *opts,
                    const char *target,
                    const char *fn,
                    int arg_count,
                    char **arg_vals,
                    PrettyMode pretty_mode,
                    bool *out_connect_failed);
int ipc_subscribe_topics(const IpcOpts *opts, int topic_argc, char **topic_argv);

#endif /* SHELL_CORE_IPC_H */
