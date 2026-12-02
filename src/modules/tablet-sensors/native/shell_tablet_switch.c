/*
 * shell-tablet-switch — Zero-idle-CPU Linux evdev SW_TABLET_MODE hinge monitor.
 *
 * Scans `/dev/input/event*` for non-virtual (`bustype != BUS_VIRTUAL`) input devices
 * exposing `EV_SW` + `SW_TABLET_MODE`, reads the initial hinge state via `EVIOCGSW`,
 * emits `{"tablet":true|false}\n` immediately on stdout, and blocks at 0.00% idle CPU
 * in `poll()` until the hardware hinge switch changes or the parent process exits.
 *
 * Exit codes:
 * - 0: clean termination (`SIGTERM`/`SIGINT` or parent stdin EOF/HUP)
 * - 2: no readable non-virtual `SW_TABLET_MODE` evdev device available
 */

#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef SW_TABLET_MODE
#define SW_TABLET_MODE 0x01
#endif
#ifndef KEY_TOUCHPAD_TOGGLE
#define KEY_TOUCHPAD_TOGGLE 0x212
#endif
#ifndef KEY_TOUCHPAD_ON
#define KEY_TOUCHPAD_ON 0x213
#endif
#ifndef KEY_TOUCHPAD_OFF
#define KEY_TOUCHPAD_OFF 0x214
#endif
#ifndef BUS_VIRTUAL
#define BUS_VIRTUAL 0x06
#endif
#ifndef SYN_DROPPED
#define SYN_DROPPED 3
#endif

#define MAX_SW_DEVICES 32
#define BITS_PER_LONG (sizeof(unsigned long) * 8u)
#define NBITS(x) ((((unsigned int)(x)) / BITS_PER_LONG) + 1u)
#define TEST_BIT(bit, arr) ((((arr)[(bit) / BITS_PER_LONG]) >> ((bit) % BITS_PER_LONG)) & 1UL)

static volatile sig_atomic_t g_stop = 0;

static void on_signal(int sig) {
    (void)sig;
    g_stop = 1;
}

struct switch_dev {
    int fd;
    bool has_sw;
    bool has_tp_keys;
    bool active;
};

static bool emit_json(const char *json) {
    if (printf("%s\n", json) < 0) {
        return false;
    }
    if (fflush(stdout) != 0 || ferror(stdout)) {
        return false;
    }
    return true;
}

static bool emit_state(bool tablet) {
    return emit_json(tablet ? "{\"tablet\":true}" : "{\"tablet\":false}");
}

static bool is_event_filename(const char *name) {
    if (!name || strncmp(name, "event", 5) != 0 || name[5] == '\0') {
        return false;
    }
    for (const char *p = name + 5; *p != '\0'; p++) {
        if (!isdigit((unsigned char)*p)) {
            return false;
        }
    }
    return true;
}

static bool read_switch_state(int fd, bool *out_active) {
    unsigned long sw_state[NBITS(SW_MAX)];
    memset(sw_state, 0, sizeof(sw_state));
    if (ioctl(fd, EVIOCGSW(sizeof(sw_state)), sw_state) < 0) {
        return false;
    }
    *out_active = TEST_BIT(SW_TABLET_MODE, sw_state) != 0;
    return true;
}

static int open_input_device(const char *path, bool *out_has_sw, bool *out_has_tp_keys, bool *initial_active) {
    int fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) {
        return -1;
    }

    struct input_id id;
    memset(&id, 0, sizeof(id));
    if (ioctl(fd, EVIOCGID, &id) == 0 && id.bustype == BUS_VIRTUAL) {
        close(fd);
        return -1;
    }

    unsigned long ev_bits[NBITS(EV_MAX)];
    memset(ev_bits, 0, sizeof(ev_bits));
    if (ioctl(fd, EVIOCGBIT(0, sizeof(ev_bits)), ev_bits) < 0) {
        close(fd);
        return -1;
    }

    bool has_sw = false;
    bool active = false;
    if (TEST_BIT(EV_SW, ev_bits)) {
        unsigned long sw_bits[NBITS(SW_MAX)];
        memset(sw_bits, 0, sizeof(sw_bits));
        if (ioctl(fd, EVIOCGBIT(EV_SW, sizeof(sw_bits)), sw_bits) >= 0 &&
            TEST_BIT(SW_TABLET_MODE, sw_bits) &&
            read_switch_state(fd, &active)) {
            has_sw = true;
        }
    }

    bool has_tp_keys = false;
    if (TEST_BIT(EV_KEY, ev_bits)) {
        unsigned long key_bits[NBITS(KEY_MAX)];
        memset(key_bits, 0, sizeof(key_bits));
        if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(key_bits)), key_bits) >= 0) {
            if (TEST_BIT(KEY_TOUCHPAD_TOGGLE, key_bits) ||
                TEST_BIT(KEY_TOUCHPAD_ON, key_bits) ||
                TEST_BIT(KEY_TOUCHPAD_OFF, key_bits)) {
                has_tp_keys = true;
            }
        }
    }

    if (!has_sw && !has_tp_keys) {
        close(fd);
        return -1;
    }

    *out_has_sw = has_sw;
    *out_has_tp_keys = has_tp_keys;
    *initial_active = active;
    return fd;
}

static bool any_has_sw(const struct switch_dev *devs, size_t count) {
    for (size_t i = 0; i < count; i++) {
        if (devs[i].fd >= 0 && devs[i].has_sw) {
            return true;
        }
    }
    return false;
}

static bool any_has_tp_keys(const struct switch_dev *devs, size_t count) {
    for (size_t i = 0; i < count; i++) {
        if (devs[i].fd >= 0 && devs[i].has_tp_keys) {
            return true;
        }
    }
    return false;
}

static bool any_active(const struct switch_dev *devs, size_t count) {
    for (size_t i = 0; i < count; i++) {
        if (devs[i].fd >= 0 && devs[i].has_sw && devs[i].active) {
            return true;
        }
    }
    return false;
}

static void close_all(struct switch_dev *devs, size_t count) {
    for (size_t i = 0; i < count; i++) {
        if (devs[i].fd >= 0) {
            close(devs[i].fd);
            devs[i].fd = -1;
        }
    }
}

int main(void) {
    pid_t initial_ppid = getppid();
    (void)prctl(PR_SET_PDEATHSIG, SIGTERM);
    if (getppid() != initial_ppid) {
        return 0;
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_signal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);

    struct switch_dev devs[MAX_SW_DEVICES];
    size_t dev_count = 0;
    for (size_t i = 0; i < MAX_SW_DEVICES; i++) {
        devs[i].fd = -1;
        devs[i].has_sw = false;
        devs[i].has_tp_keys = false;
        devs[i].active = false;
    }

    DIR *dir = opendir("/dev/input");
    if (!dir) {
        return 2;
    }

    struct dirent *ent = NULL;
    while ((ent = readdir(dir)) != NULL && dev_count < MAX_SW_DEVICES) {
        if (!is_event_filename(ent->d_name)) {
            continue;
        }
        char dev_path[300];
        int written = snprintf(dev_path, sizeof(dev_path), "/dev/input/%s", ent->d_name);
        if (written < 0 || (size_t)written >= sizeof(dev_path)) {
            continue;
        }
        bool has_sw = false;
        bool has_tp_keys = false;
        bool active = false;
        int fd = open_input_device(dev_path, &has_sw, &has_tp_keys, &active);
        if (fd >= 0) {
            devs[dev_count].fd = fd;
            devs[dev_count].has_sw = has_sw;
            devs[dev_count].has_tp_keys = has_tp_keys;
            devs[dev_count].active = active;
            dev_count++;
        }
    }
    closedir(dir);

    if (dev_count == 0) {
        return 2;
    }

    /* Detect if stdin is a pipe/socket so we catch parent exit without spinning on /dev/null */
    struct stat stdin_sb;
    bool stdin_is_stream = (fstat(STDIN_FILENO, &stdin_sb) == 0 &&
                            (S_ISFIFO(stdin_sb.st_mode) || S_ISSOCK(stdin_sb.st_mode)));
    if (stdin_is_stream) {
        int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
        if (fl >= 0) {
            (void)fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK);
        }
    }

    bool have_sw = any_has_sw(devs, dev_count);
    bool last_emitted = have_sw ? any_active(devs, dev_count) : false;
    if (have_sw && !emit_state(last_emitted)) {
        close_all(devs, dev_count);
        return 0;
    }
    if (any_has_tp_keys(devs, dev_count) && !emit_json("{\"touchpadReady\":true}")) {
        close_all(devs, dev_count);
        return 0;
    }

    int exit_code = 0;
    while (!g_stop && dev_count > 0) {
        struct pollfd fds[MAX_SW_DEVICES + 1];
        for (size_t i = 0; i < dev_count; i++) {
            fds[i].fd = devs[i].fd;
            fds[i].events = POLLIN;
            fds[i].revents = 0;
        }
        fds[dev_count].fd = STDIN_FILENO;
        fds[dev_count].events = stdin_is_stream ? POLLIN : 0;
        fds[dev_count].revents = 0;

        int ret = poll(fds, (nfds_t)(dev_count + 1), -1);
        if (ret < 0) {
            if (errno == EINTR) {
                continue;
            }
            exit_code = 1;
            break;
        }

        if (fds[dev_count].revents & (POLLHUP | POLLERR | POLLNVAL)) {
            break;
        }
        if (stdin_is_stream && (fds[dev_count].revents & POLLIN)) {
            char discard[256];
            ssize_t n = read(STDIN_FILENO, discard, sizeof(discard));
            if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
                break;
            }
        }

        bool any_removed = false;
        for (size_t i = 0; i < dev_count; i++) {
            short re = fds[i].revents;
            if (re & POLLIN) {
                struct input_event evs[32];
                for (;;) {
                    ssize_t r = read(devs[i].fd, evs, sizeof(evs));
                    if (r < 0) {
                        if (errno == EAGAIN || errno == EWOULDBLOCK) {
                            break;
                        }
                        if (errno == EINTR) {
                            continue;
                        }
                        close(devs[i].fd);
                        devs[i].fd = -1;
                        any_removed = true;
                        break;
                    }
                    if (r == 0) {
                        close(devs[i].fd);
                        devs[i].fd = -1;
                        any_removed = true;
                        break;
                    }
                    size_t count = (size_t)r / sizeof(struct input_event);
                    for (size_t k = 0; k < count; k++) {
                        if (devs[i].has_sw && evs[k].type == EV_SW && evs[k].code == SW_TABLET_MODE) {
                            devs[i].active = (evs[k].value != 0);
                        } else if (devs[i].has_tp_keys && evs[k].type == EV_KEY && evs[k].value == 1) {
                            if (evs[k].code == KEY_TOUCHPAD_ON) {
                                if (!emit_json("{\"touchpad\":\"on\"}")) {
                                    g_stop = 1;
                                    break;
                                }
                            } else if (evs[k].code == KEY_TOUCHPAD_OFF) {
                                if (!emit_json("{\"touchpad\":\"off\"}")) {
                                    g_stop = 1;
                                    break;
                                }
                            } else if (evs[k].code == KEY_TOUCHPAD_TOGGLE) {
                                if (!emit_json("{\"touchpad\":\"toggle\"}")) {
                                    g_stop = 1;
                                    break;
                                }
                            }
                        } else if (devs[i].has_sw && evs[k].type == EV_SYN && evs[k].code == SYN_DROPPED) {
                            bool resynced = devs[i].active;
                            if (read_switch_state(devs[i].fd, &resynced)) {
                                devs[i].active = resynced;
                            }
                        }
                    }
                    if (g_stop) {
                        break;
                    }
                }
            }

            if (devs[i].fd >= 0 && (re & (POLLHUP | POLLERR | POLLNVAL))) {
                close(devs[i].fd);
                devs[i].fd = -1;
                any_removed = true;
            }
        }

        if (g_stop) {
            break;
        }

        if (any_removed) {
            size_t write_idx = 0;
            for (size_t i = 0; i < dev_count; i++) {
                if (devs[i].fd >= 0) {
                    devs[write_idx++] = devs[i];
                }
            }
            dev_count = write_idx;
            have_sw = any_has_sw(devs, dev_count);
            if (dev_count == 0) {
                exit_code = 2;
                break;
            }
        }

        if (have_sw) {
            bool next = any_active(devs, dev_count);
            if (next != last_emitted) {
                last_emitted = next;
                if (!emit_state(next)) {
                    break;
                }
            }
        }
    }

    close_all(devs, dev_count);
    return exit_code;
}
