/*
 * shell-audio — Native zero-fork PipeWire / PulseAudio control & monitoring daemon.
 *
 * Talks directly to PipeWire's `pipewire-pulse` socket via `libpulse` (`pa_mainloop` +
 * `pa_context`) with zero subprocess spawning, 0.00% idle CPU, 30ms event coalescing,
 * automatic reconnect with exponential backoff, and non-blocking stdin commands.
 *
 * Output (stdout, newline-delimited JSON):
 *   {"event":"snapshot","connected":true,"defaultSink":"...","defaultSource":"...",
 *    "cards":[...],"sinks":[...],"sources":[...],"streams":[...],"recorders":[...]}
 *   {"event":"disconnected","connected":false}
 *
 * Input (stdin, line-delimited):
 *   set-sink-volume <name_or_index> <0..150>
 *   set-sink-mute <name_or_index> <0|1|toggle>
 *   set-sink-port <name_or_index> <port_name>
 *   set-default-sink <name_or_index>
 *   set-source-volume <name_or_index> <0..150>
 *   set-source-mute <name_or_index> <0|1|toggle>
 *   set-source-port <name_or_index> <port_name>
 *   set-default-source <name_or_index>
 *   set-stream-volume <index> <0..150>
 *   set-stream-mute <index> <0|1|toggle>
 *   move-stream <index> <sink_name_or_index>
 *   set-recorder-volume <index> <0..150>
 *   set-recorder-mute <index> <0|1|toggle>
 *   move-recorder <index> <source_name_or_index>
 *   set-card-profile <card_index_or_name> <profile_name>
 *   bt-list-codecs <card_name>
 *   bt-switch-codec <card_name> <codec_name>
 *   start-mic-meter [source_name]
 *   stop-mic-meter
 *   load-module <module_name> <args>
 *   unload-module <index>
 *   refresh
 *   quit
 */

#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#include <pulse/pulseaudio.h>

#define DEBOUNCE_MS                30ULL
#define RECONNECT_MIN_MS           500ULL
#define RECONNECT_MAX_MS           5000ULL
#define MAX_STDIN_LINE_BYTES       65536
#define MAX_STREAM_PROBES          12
#define STREAM_SILENCE_HOLD_MS     1200ULL
#define STREAM_PROBE_INIT_GRACE_MS 350ULL
#define STREAM_PROBE_WATCHDOG_MS   200ULL
#define STREAM_AUDIBLE_THRESHOLD   0.0005f

typedef struct {
    char *name;
    char *description;
    bool available;
} ProfileEntry;

typedef struct {
    char *name;
    char *description;
    bool available;
} PortEntry;

typedef struct {
    uint32_t index;
    char *name;
    char *description;
    char *bus;
    char *api;
    char *form_factor;
    char *icon_name;
    char *active_profile;
    ProfileEntry *profiles;
    size_t profile_count;
} CardEntry;

typedef struct {
    uint32_t index;
    uint32_t card;
    char *name;
    char *description;
    char *active_port;
    char *monitor_source_name;
    PortEntry *ports;
    size_t port_count;
    char *form_factor;
    char *icon_name;
    pa_cvolume cvolume;
    int volume;
    bool muted;
    bool is_default;
    bool is_bluetooth;
    uint8_t channels;
} DeviceEntry;

typedef struct {
    uint32_t index;
    uint32_t target_index; /* sink index for stream, source index for recorder */
    uint32_t pid;
    char *app_name;
    char *app_id;
    char *media_name;
    char *icon_name;
    pa_cvolume cvolume;
    int volume;
    bool muted;
    bool corked;
    bool is_monitor;
    uint8_t channels;
} StreamEntry;

typedef struct {
    char *default_sink;
    char *default_source;

    CardEntry *cards;
    size_t card_count;
    size_t card_cap;

    DeviceEntry *sinks;
    size_t sink_count;
    size_t sink_cap;

    DeviceEntry *sources;
    size_t source_count;
    size_t source_cap;

    uint32_t *monitor_source_ids;
    size_t monitor_source_count;
    size_t monitor_source_cap;

    StreamEntry *streams;
    size_t stream_count;
    size_t stream_cap;

    StreamEntry *recorders;
    size_t recorder_count;
    size_t recorder_cap;
} AudioSnapshot;

typedef struct App App;

typedef struct {
    bool in_use;
    bool failed;
    bool has_reported;
    bool audible;
    uint32_t stream_index;
    uint32_t sink_index;
    uint64_t started_ms;
    uint64_t last_sound_ms;
    pa_stream *stream;
    App *app;
} StreamProbe;

struct App {
    pa_mainloop *mainloop;
    pa_mainloop_api *api;
    pa_context *ctx;
    pa_io_event *stdin_io;
    pa_time_event *debounce_timer;
    pa_time_event *reconnect_timer;
    pa_time_event *probe_watchdog_timer;
    uint64_t reconnect_delay_ms;

    bool connected;
    bool quitting;
    bool stdin_is_stream;

    int pending_ops;
    bool refresh_needed_again;
    uint64_t refresh_gen;

    AudioSnapshot current;
    AudioSnapshot staging;

    char *stdin_buf;
    size_t stdin_len;
    size_t stdin_cap;
    bool stdin_discard_line;

    pa_stream *meter_stream;
    bool meter_active;
    char *meter_source;

    StreamProbe stream_probes[MAX_STREAM_PROBES];
};

/* ---------- Helpers ---------- */

static char *xstrdup(const char *s) {
    if (!s) return NULL;
    size_t len = strlen(s);
    char *out = (char *)malloc(len + 1);
    if (!out) return NULL;
    memcpy(out, s, len + 1);
    return out;
}

static const char *prop_str(pa_proplist *p, const char *key) {
    if (!p || !key) return NULL;
    const char *v = pa_proplist_gets(p, key);
    if (!v || !v[0]) return NULL;
    return v;
}

static bool str_eq_ci(const char *a, const char *b) {
    if (!a || !b) return false;
    while (*a && *b) {
        if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
        a++;
        b++;
    }
    return *a == '\0' && *b == '\0';
}

static bool has_suffix(const char *s, const char *suf) {
    if (!s || !suf) return false;
    size_t sl = strlen(s);
    size_t sufl = strlen(suf);
    if (sufl > sl) return false;
    return strcmp(s + sl - sufl, suf) == 0;
}

static bool has_prefix_ci(const char *s, const char *pre) {
    if (!s || !pre) return false;
    while (*pre) {
        if (!*s || tolower((unsigned char)*s) != tolower((unsigned char)*pre)) return false;
        s++;
        pre++;
    }
    return true;
}

static int cvolume_to_pct(const pa_cvolume *cv) {
    if (!cv || cv->channels == 0) return 0;
    /* Use pa_cvolume_max so reporting matches pa_cvolume_scale() balance preservation */
    pa_volume_t peak = pa_cvolume_max(cv);
    long long pct = llround(((double)peak * 100.0) / (double)PA_VOLUME_NORM);
    if (pct < 0) pct = 0;
    if (pct > 150) pct = 150;
    return (int)pct;
}

static pa_volume_t pct_to_volume(int pct) {
    if (pct < 0) pct = 0;
    if (pct > 150) pct = 150;
    double raw = ((double)pct / 100.0) * (double)PA_VOLUME_NORM;
    if (raw < 0.0) raw = 0.0;
    if (raw > (double)PA_VOLUME_MAX) raw = (double)PA_VOLUME_MAX;
    return (pa_volume_t)llround(raw);
}

static pa_cvolume build_scaled_cvolume(const pa_cvolume *existing, uint8_t fallback_channels, int pct) {
    pa_volume_t target = pct_to_volume(pct);
    pa_cvolume cv;
    if (existing && pa_cvolume_valid(existing) && existing->channels > 0) {
        cv = *existing;
        if (pa_cvolume_max(&cv) > 0) {
            pa_cvolume_scale(&cv, target);
            return cv;
        }
        pa_cvolume_set(&cv, cv.channels, target);
        return cv;
    }
    uint8_t ch = (fallback_channels > 0 && fallback_channels <= PA_CHANNELS_MAX) ? fallback_channels : 2;
    pa_cvolume_set(&cv, ch, target);
    return cv;
}

static bool parse_u32(const char *s, uint32_t *out) {
    if (!s || !*s || !isdigit((unsigned char)s[0])) return false;
    errno = 0;
    char *end = NULL;
    unsigned long v = strtoul(s, &end, 10);
    if (errno == ERANGE || end == s || *end != '\0' || v > UINT32_MAX) return false;
    *out = (uint32_t)v;
    return true;
}

static void print_json_str(FILE *out, const char *s) {
    if (!s) {
        fputs("null", out);
        return;
    }
    fputc('"', out);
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
    fputc('"', out);
}

/* ---------- Snapshot memory management ---------- */

static void free_card_entry(CardEntry *c) {
    free(c->name);
    free(c->description);
    free(c->bus);
    free(c->api);
    free(c->form_factor);
    free(c->icon_name);
    free(c->active_profile);
    for (size_t i = 0; i < c->profile_count; i++) {
        free(c->profiles[i].name);
        free(c->profiles[i].description);
    }
    free(c->profiles);
}

static void free_device_entry(DeviceEntry *d) {
    free(d->name);
    free(d->description);
    free(d->active_port);
    free(d->monitor_source_name);
    for (size_t i = 0; i < d->port_count; i++) {
        free(d->ports[i].name);
        free(d->ports[i].description);
    }
    free(d->ports);
    free(d->form_factor);
    free(d->icon_name);
}

static void free_stream_entry(StreamEntry *s) {
    free(s->app_name);
    free(s->app_id);
    free(s->media_name);
    free(s->icon_name);
}

static void snapshot_clear(AudioSnapshot *snap) {
    free(snap->default_sink);
    free(snap->default_source);

    for (size_t i = 0; i < snap->card_count; i++) free_card_entry(&snap->cards[i]);
    free(snap->cards);

    for (size_t i = 0; i < snap->sink_count; i++) free_device_entry(&snap->sinks[i]);
    free(snap->sinks);

    for (size_t i = 0; i < snap->source_count; i++) free_device_entry(&snap->sources[i]);
    free(snap->sources);

    free(snap->monitor_source_ids);

    for (size_t i = 0; i < snap->stream_count; i++) free_stream_entry(&snap->streams[i]);
    free(snap->streams);

    for (size_t i = 0; i < snap->recorder_count; i++) free_stream_entry(&snap->recorders[i]);
    free(snap->recorders);

    memset(snap, 0, sizeof(*snap));
}

static const CardEntry *find_card(const AudioSnapshot *snap, uint32_t card_idx) {
    if (card_idx == PA_INVALID_INDEX) return NULL;
    for (size_t i = 0; i < snap->card_count; i++) {
        if (snap->cards[i].index == card_idx) return &snap->cards[i];
    }
    return NULL;
}

static bool is_monitor_source_index(const AudioSnapshot *snap, uint32_t source_idx) {
    for (size_t i = 0; i < snap->monitor_source_count; i++) {
        if (snap->monitor_source_ids[i] == source_idx) return true;
    }
    return false;
}

static void add_monitor_source_id(AudioSnapshot *snap, uint32_t source_idx) {
    if (snap->monitor_source_count == snap->monitor_source_cap) {
        size_t nc = snap->monitor_source_cap ? snap->monitor_source_cap * 2 : 8;
        uint32_t *p = (uint32_t *)realloc(snap->monitor_source_ids, nc * sizeof(uint32_t));
        if (!p) return;
        snap->monitor_source_ids = p;
        snap->monitor_source_cap = nc;
    }
    snap->monitor_source_ids[snap->monitor_source_count++] = source_idx;
}

/* ---------- JSON Snapshot Emission ---------- */

static void emit_ports_json(const PortEntry *arr, size_t count) {
    fputc('[', stdout);
    for (size_t i = 0; i < count; i++) {
        const PortEntry *p = &arr[i];
        if (i > 0) fputc(',', stdout);
        fputs("{\"name\":", stdout);
        print_json_str(stdout, p->name ? p->name : "");
        fputs(",\"description\":", stdout);
        print_json_str(stdout, p->description ? p->description : "");
        fprintf(stdout, ",\"available\":%s}", p->available ? "true" : "false");
    }
    fputc(']', stdout);
}

static void emit_cards_json(const CardEntry *arr, size_t count) {
    fputc('[', stdout);
    for (size_t i = 0; i < count; i++) {
        const CardEntry *c = &arr[i];
        if (i > 0) fputc(',', stdout);
        bool is_bt = (c->bus && str_eq_ci(c->bus, "bluetooth")) ||
                     (c->api && str_eq_ci(c->api, "bluez5")) ||
                     (c->name && has_prefix_ci(c->name, "bluez_"));
        fprintf(stdout, "{\"index\":%u,\"name\":", c->index);
        print_json_str(stdout, c->name ? c->name : "");
        fputs(",\"description\":", stdout);
        print_json_str(stdout, c->description ? c->description : "");
        fputs(",\"activeProfile\":", stdout);
        print_json_str(stdout, c->active_profile);
        fprintf(stdout, ",\"isBluetooth\":%s,\"profiles\":[", is_bt ? "true" : "false");
        for (size_t k = 0; k < c->profile_count; k++) {
            const ProfileEntry *pr = &c->profiles[k];
            if (k > 0) fputc(',', stdout);
            fputs("{\"name\":", stdout);
            print_json_str(stdout, pr->name ? pr->name : "");
            fputs(",\"description\":", stdout);
            print_json_str(stdout, pr->description ? pr->description : "");
            fprintf(stdout, ",\"available\":%s}", pr->available ? "true" : "false");
        }
        fputs("]}", stdout);
    }
    fputc(']', stdout);
}

static void emit_devices_json(const DeviceEntry *arr, size_t count) {
    fputc('[', stdout);
    for (size_t i = 0; i < count; i++) {
        const DeviceEntry *d = &arr[i];
        if (i > 0) fputc(',', stdout);
        fprintf(stdout, "{\"id\":%u,\"index\":%u,\"card\":", d->index, d->index);
        if (d->card == PA_INVALID_INDEX) {
            fputs("null", stdout);
        } else {
            fprintf(stdout, "%u", d->card);
        }
        fputs(",\"name\":", stdout);
        print_json_str(stdout, d->name ? d->name : "");
        fputs(",\"description\":", stdout);
        print_json_str(stdout, d->description ? d->description : "");
        fprintf(stdout, ",\"volume\":%d,\"muted\":%s,\"activePort\":",
                d->volume, d->muted ? "true" : "false");
        print_json_str(stdout, d->active_port);
        fputs(",\"ports\":", stdout);
        emit_ports_json(d->ports, d->port_count);
        fprintf(stdout, ",\"isDefault\":%s,\"isBluetooth\":%s,\"formFactor\":",
                d->is_default ? "true" : "false",
                d->is_bluetooth ? "true" : "false");
        print_json_str(stdout, d->form_factor);
        fputs(",\"iconName\":", stdout);
        print_json_str(stdout, d->icon_name);
        fprintf(stdout, ",\"channels\":%u}", (unsigned)d->channels);
    }
    fputc(']', stdout);
}

static uint64_t monotonic_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000ULL);
}

static bool is_internal_source_output_index(const App *app, uint32_t idx) {
    if (!app || idx == PA_INVALID_INDEX) return false;
    if (app->meter_stream && pa_stream_get_index(app->meter_stream) == idx) {
        return true;
    }
    for (size_t k = 0; k < MAX_STREAM_PROBES; k++) {
        const StreamProbe *p = &app->stream_probes[k];
        if (p->in_use && p->stream && pa_stream_get_index(p->stream) == idx) {
            return true;
        }
    }
    return false;
}

static const StreamProbe *find_stream_probe(const App *app, uint32_t stream_index) {
    if (!app) return NULL;
    for (size_t k = 0; k < MAX_STREAM_PROBES; k++) {
        const StreamProbe *p = &app->stream_probes[k];
        if (p->in_use && !p->failed && p->stream_index == stream_index) {
            return p;
        }
    }
    return NULL;
}

static void emit_streams_json(const App *app, const StreamEntry *arr, size_t count, bool is_recorder) {
    fputc('[', stdout);
    for (size_t i = 0; i < count; i++) {
        const StreamEntry *s = &arr[i];
        if (i > 0) fputc(',', stdout);
        fprintf(stdout, "{\"id\":%u,\"index\":%u,\"appName\":", s->index, s->index);
        print_json_str(stdout, s->app_name ? s->app_name : "");
        fputs(",\"appId\":", stdout);
        print_json_str(stdout, s->app_id);
        fputs(",\"mediaName\":", stdout);
        print_json_str(stdout, s->media_name);
        fputs(",\"iconName\":", stdout);
        print_json_str(stdout, s->icon_name);
        if (s->pid > 0) {
            fprintf(stdout, ",\"pid\":%u", s->pid);
        }
        if (is_recorder) {
            fprintf(stdout, ",\"sourceIndex\":%u,\"volume\":%d,\"muted\":%s,\"corked\":%s,\"isMonitor\":%s}",
                    s->target_index,
                    s->volume,
                    s->muted ? "true" : "false",
                    s->corked ? "true" : "false",
                    s->is_monitor ? "true" : "false");
        } else {
            fprintf(stdout, ",\"sinkIndex\":%u,\"volume\":%d,\"muted\":%s,\"corked\":%s",
                    s->target_index,
                    s->volume,
                    s->muted ? "true" : "false",
                    s->corked ? "true" : "false");
            const StreamProbe *probe = find_stream_probe(app, s->index);
            if (probe && probe->has_reported) {
                fprintf(stdout, ",\"audible\":%s", probe->audible ? "true" : "false");
            }
            fputc('}', stdout);
        }
    }
    fputc(']', stdout);
}

static void sync_stream_probes(App *app);

static void finalize_and_emit_snapshot(App *app) {
    AudioSnapshot *s = &app->staging;

    /* Enrich sinks & sources with default flags and card metadata */
    for (size_t i = 0; i < s->sink_count; i++) {
        DeviceEntry *d = &s->sinks[i];
        d->is_default = (s->default_sink && d->name && strcmp(d->name, s->default_sink) == 0);
        const CardEntry *card = find_card(s, d->card);
        if (card) {
            if (!d->is_bluetooth &&
                ((card->bus && str_eq_ci(card->bus, "bluetooth")) ||
                 (card->api && str_eq_ci(card->api, "bluez5")))) {
                d->is_bluetooth = true;
            }
            if (!d->form_factor && card->form_factor) {
                d->form_factor = xstrdup(card->form_factor);
            }
            if (!d->icon_name && card->icon_name) {
                d->icon_name = xstrdup(card->icon_name);
            }
        }
    }

    for (size_t i = 0; i < s->source_count; i++) {
        DeviceEntry *d = &s->sources[i];
        d->is_default = (s->default_source && d->name && strcmp(d->name, s->default_source) == 0);
        const CardEntry *card = find_card(s, d->card);
        if (card) {
            if (!d->is_bluetooth &&
                ((card->bus && str_eq_ci(card->bus, "bluetooth")) ||
                 (card->api && str_eq_ci(card->api, "bluez5")))) {
                d->is_bluetooth = true;
            }
            if (!d->form_factor && card->form_factor) {
                d->form_factor = xstrdup(card->form_factor);
            }
            if (!d->icon_name && card->icon_name) {
                d->icon_name = xstrdup(card->icon_name);
            }
        }
    }

    /* Filter out recorders attached to sink monitor sources (not real microphones) */
    size_t keep = 0;
    for (size_t i = 0; i < s->recorder_count; i++) {
        bool mon = is_monitor_source_index(s, s->recorders[i].target_index);
        s->recorders[i].is_monitor = mon;
        if (mon) {
            free_stream_entry(&s->recorders[i]);
            continue;
        }
        if (keep != i) s->recorders[keep] = s->recorders[i];
        keep++;
    }
    s->recorder_count = keep;

    /* Swap staging -> current */
    snapshot_clear(&app->current);
    app->current = *s;
    memset(s, 0, sizeof(*s));

    sync_stream_probes(app);

    /* Emit full NDJSON snapshot */
    fputs("{\"event\":\"snapshot\",\"connected\":true,\"defaultSink\":", stdout);
    print_json_str(stdout, app->current.default_sink);
    fputs(",\"defaultSource\":", stdout);
    print_json_str(stdout, app->current.default_source);
    fputs(",\"cards\":", stdout);
    emit_cards_json(app->current.cards, app->current.card_count);
    fputs(",\"sinks\":", stdout);
    emit_devices_json(app->current.sinks, app->current.sink_count);
    fputs(",\"sources\":", stdout);
    emit_devices_json(app->current.sources, app->current.source_count);
    fputs(",\"streams\":", stdout);
    emit_streams_json(app, app->current.streams, app->current.stream_count, false);
    fputs(",\"recorders\":", stdout);
    emit_streams_json(app, app->current.recorders, app->current.recorder_count, true);
    fputs("}\n", stdout);
    fflush(stdout);
}

/* ---------- PulseAudio Introspection Callbacks ---------- */

static void start_refresh(App *app);
static void schedule_refresh(App *app, uint64_t delay_ms);

static void on_op_finished(App *app) {
    if (app->pending_ops > 0) {
        app->pending_ops--;
    }
    if (app->pending_ops == 0) {
        finalize_and_emit_snapshot(app);
        if (app->refresh_needed_again && app->connected && !app->quitting) {
            app->refresh_needed_again = false;
            schedule_refresh(app, DEBOUNCE_MS);
        }
    }
}

static void on_server_info(pa_context *c, const pa_server_info *i, void *userdata) {
    (void)c;
    App *app = (App *)userdata;
    if (i) {
        free(app->staging.default_sink);
        free(app->staging.default_source);
        app->staging.default_sink = i->default_sink_name ? xstrdup(i->default_sink_name) : NULL;
        app->staging.default_source = i->default_source_name ? xstrdup(i->default_source_name) : NULL;
    }
    on_op_finished(app);
}

static const char *pick_description(const char *desc, pa_proplist *props, const char *fallback_name) {
    if (desc && desc[0] && strcmp(desc, "(null)") != 0) return desc;
    const char *keys[] = {
        "node.description", "device.description", "node.nick",
        "alsa.card_name", "device.product.name"
    };
    for (size_t k = 0; k < sizeof(keys) / sizeof(keys[0]); k++) {
        const char *v = prop_str(props, keys[k]);
        if (v && strcmp(v, "(null)") != 0) return v;
    }
    return fallback_name ? fallback_name : "";
}

static void on_card_info(pa_context *c, const pa_card_info *i, int eol, void *userdata) {
    (void)c;
    App *app = (App *)userdata;
    if (eol != 0) {
        on_op_finished(app);
        return;
    }
    if (!i) return;

    AudioSnapshot *s = &app->staging;
    if (s->card_count == s->card_cap) {
        size_t nc = s->card_cap ? s->card_cap * 2 : 8;
        CardEntry *p = (CardEntry *)realloc(s->cards, nc * sizeof(CardEntry));
        if (!p) return;
        s->cards = p;
        s->card_cap = nc;
    }

    CardEntry *dst = &s->cards[s->card_count++];
    memset(dst, 0, sizeof(*dst));
    dst->index = i->index;
    dst->name = xstrdup(i->name);
    dst->description = xstrdup(pick_description(NULL, i->proplist, i->name));
    dst->bus = xstrdup(prop_str(i->proplist, "device.bus"));
    dst->api = xstrdup(prop_str(i->proplist, "device.api"));
    dst->form_factor = xstrdup(prop_str(i->proplist, "device.form_factor"));
    const char *icon = prop_str(i->proplist, "device.icon_name");
    if (!icon) icon = prop_str(i->proplist, "api.bluez5.icon");
    dst->icon_name = xstrdup(icon);

    if (i->active_profile2 && i->active_profile2->name) {
        dst->active_profile = xstrdup(i->active_profile2->name);
    } else if (i->active_profile && i->active_profile->name) {
        dst->active_profile = xstrdup(i->active_profile->name);
    }

    if (i->profiles2) {
        size_t count = 0;
        while (i->profiles2[count] != NULL) count++;
        if (count > 0) {
            dst->profiles = (ProfileEntry *)calloc(count, sizeof(ProfileEntry));
            if (dst->profiles) {
                size_t out = 0;
                for (size_t k = 0; k < count; k++) {
                    const pa_card_profile_info2 *pr = i->profiles2[k];
                    if (!pr || !pr->name) continue;
                    dst->profiles[out].name = xstrdup(pr->name);
                    dst->profiles[out].description = xstrdup(pr->description ? pr->description : pr->name);
                    dst->profiles[out].available = (pr->available != 0);
                    out++;
                }
                dst->profile_count = out;
            }
        }
    } else if (i->profiles && i->n_profiles > 0) {
        dst->profiles = (ProfileEntry *)calloc(i->n_profiles, sizeof(ProfileEntry));
        if (dst->profiles) {
            size_t out = 0;
            for (uint32_t k = 0; k < i->n_profiles; k++) {
                const pa_card_profile_info *pr = &i->profiles[k];
                if (!pr->name) continue;
                dst->profiles[out].name = xstrdup(pr->name);
                dst->profiles[out].description = xstrdup(pr->description ? pr->description : pr->name);
                dst->profiles[out].available = true;
                out++;
            }
            dst->profile_count = out;
        }
    }
}

static void on_sink_info(pa_context *c, const pa_sink_info *i, int eol, void *userdata) {
    (void)c;
    App *app = (App *)userdata;
    if (eol != 0) {
        on_op_finished(app);
        return;
    }
    if (!i || !i->name) return;

    AudioSnapshot *s = &app->staging;
    if (s->sink_count == s->sink_cap) {
        size_t nc = s->sink_cap ? s->sink_cap * 2 : 8;
        DeviceEntry *p = (DeviceEntry *)realloc(s->sinks, nc * sizeof(DeviceEntry));
        if (!p) return;
        s->sinks = p;
        s->sink_cap = nc;
    }

    DeviceEntry *dst = &s->sinks[s->sink_count++];
    memset(dst, 0, sizeof(*dst));
    dst->index = i->index;
    dst->card = i->card;
    dst->name = xstrdup(i->name);
    dst->description = xstrdup(pick_description(i->description, i->proplist, i->name));
    dst->active_port = (i->active_port && i->active_port->name) ? xstrdup(i->active_port->name) : NULL;
    dst->monitor_source_name = xstrdup(i->monitor_source_name);
    if (i->ports && i->n_ports > 0) {
        dst->ports = (PortEntry *)calloc(i->n_ports, sizeof(PortEntry));
        if (dst->ports) {
            size_t out = 0;
            for (uint32_t k = 0; k < i->n_ports; k++) {
                const pa_sink_port_info *pt = i->ports[k];
                if (!pt || !pt->name) continue;
                dst->ports[out].name = xstrdup(pt->name);
                dst->ports[out].description = xstrdup(pt->description ? pt->description : pt->name);
                dst->ports[out].available = (pt->available != PA_PORT_AVAILABLE_NO);
                out++;
            }
            dst->port_count = out;
        }
    }
    dst->cvolume = i->volume;
    dst->volume = cvolume_to_pct(&i->volume);
    dst->muted = (i->mute != 0);
    dst->channels = i->volume.channels > 0 ? i->volume.channels : 2;

    const char *bus = prop_str(i->proplist, "device.bus");
    const char *api = prop_str(i->proplist, "device.api");
    dst->is_bluetooth = (bus && str_eq_ci(bus, "bluetooth")) ||
                        (api && str_eq_ci(api, "bluez5")) ||
                        has_prefix_ci(i->name, "bluez_");
    dst->form_factor = xstrdup(prop_str(i->proplist, "device.form_factor"));
    const char *icon = prop_str(i->proplist, "device.icon_name");
    if (!icon) icon = prop_str(i->proplist, "api.bluez5.icon");
    dst->icon_name = xstrdup(icon);
}

static void on_source_info(pa_context *c, const pa_source_info *i, int eol, void *userdata) {
    (void)c;
    App *app = (App *)userdata;
    if (eol != 0) {
        on_op_finished(app);
        return;
    }
    if (!i || !i->name) return;

    AudioSnapshot *s = &app->staging;
    const char *dev_class = prop_str(i->proplist, "device.class");
    bool is_monitor = (i->monitor_of_sink != PA_INVALID_INDEX) ||
                      (dev_class && strcmp(dev_class, "monitor") == 0) ||
                      has_suffix(i->name, ".monitor");
    if (is_monitor) {
        add_monitor_source_id(s, i->index);
        return;
    }

    if (s->source_count == s->source_cap) {
        size_t nc = s->source_cap ? s->source_cap * 2 : 8;
        DeviceEntry *p = (DeviceEntry *)realloc(s->sources, nc * sizeof(DeviceEntry));
        if (!p) return;
        s->sources = p;
        s->source_cap = nc;
    }

    DeviceEntry *dst = &s->sources[s->source_count++];
    memset(dst, 0, sizeof(*dst));
    dst->index = i->index;
    dst->card = i->card;
    dst->name = xstrdup(i->name);
    dst->description = xstrdup(pick_description(i->description, i->proplist, i->name));
    dst->active_port = (i->active_port && i->active_port->name) ? xstrdup(i->active_port->name) : NULL;
    if (i->ports && i->n_ports > 0) {
        dst->ports = (PortEntry *)calloc(i->n_ports, sizeof(PortEntry));
        if (dst->ports) {
            size_t out = 0;
            for (uint32_t k = 0; k < i->n_ports; k++) {
                const pa_source_port_info *pt = i->ports[k];
                if (!pt || !pt->name) continue;
                dst->ports[out].name = xstrdup(pt->name);
                dst->ports[out].description = xstrdup(pt->description ? pt->description : pt->name);
                dst->ports[out].available = (pt->available != PA_PORT_AVAILABLE_NO);
                out++;
            }
            dst->port_count = out;
        }
    }
    dst->cvolume = i->volume;
    dst->volume = cvolume_to_pct(&i->volume);
    dst->muted = (i->mute != 0);
    dst->channels = i->volume.channels > 0 ? i->volume.channels : 2;

    const char *bus = prop_str(i->proplist, "device.bus");
    const char *api = prop_str(i->proplist, "device.api");
    dst->is_bluetooth = (bus && str_eq_ci(bus, "bluetooth")) ||
                        (api && str_eq_ci(api, "bluez5")) ||
                        has_prefix_ci(i->name, "bluez_");
    dst->form_factor = xstrdup(prop_str(i->proplist, "device.form_factor"));
    const char *icon = prop_str(i->proplist, "device.icon_name");
    if (!icon) icon = prop_str(i->proplist, "api.bluez5.icon");
    dst->icon_name = xstrdup(icon);
}

static void on_sink_input_info(pa_context *c, const pa_sink_input_info *i, int eol, void *userdata) {
    (void)c;
    App *app = (App *)userdata;
    if (eol != 0) {
        on_op_finished(app);
        return;
    }
    if (!i) return;

    AudioSnapshot *s = &app->staging;
    if (s->stream_count == s->stream_cap) {
        size_t nc = s->stream_cap ? s->stream_cap * 2 : 8;
        StreamEntry *p = (StreamEntry *)realloc(s->streams, nc * sizeof(StreamEntry));
        if (!p) return;
        s->streams = p;
        s->stream_cap = nc;
    }

    StreamEntry *dst = &s->streams[s->stream_count++];
    memset(dst, 0, sizeof(*dst));
    dst->index = i->index;
    dst->target_index = i->sink;
    const char *app_name = prop_str(i->proplist, PA_PROP_APPLICATION_NAME);
    if (!app_name) app_name = prop_str(i->proplist, "node.name");
    if (!app_name) app_name = i->name;
    dst->app_name = xstrdup(app_name ? app_name : "Stream");

    const char *app_id = prop_str(i->proplist, PA_PROP_APPLICATION_ID);
    if (!app_id) app_id = prop_str(i->proplist, PA_PROP_APPLICATION_PROCESS_BINARY);
    dst->app_id = xstrdup(app_id);

    const char *media = prop_str(i->proplist, PA_PROP_MEDIA_NAME);
    if (!media) media = i->name;
    dst->media_name = xstrdup(media);

    const char *icon = prop_str(i->proplist, PA_PROP_APPLICATION_ICON_NAME);
    if (!icon) icon = prop_str(i->proplist, PA_PROP_APPLICATION_PROCESS_BINARY);
    dst->icon_name = xstrdup(icon);

    const char *pid_str = prop_str(i->proplist, PA_PROP_APPLICATION_PROCESS_ID);
    uint32_t parsed_pid = 0;
    if (pid_str && parse_u32(pid_str, &parsed_pid)) {
        dst->pid = parsed_pid;
    }

    dst->cvolume = i->volume;
    dst->volume = cvolume_to_pct(&i->volume);
    dst->muted = (i->mute != 0);
    dst->corked = (i->corked != 0);
    dst->channels = i->volume.channels > 0 ? i->volume.channels : 2;
}

static void on_source_output_info(pa_context *c, const pa_source_output_info *i, int eol, void *userdata) {
    (void)c;
    App *app = (App *)userdata;
    if (eol != 0) {
        on_op_finished(app);
        return;
    }
    if (!i) return;

    /* Ignore our own internal peak-detect meter and per-stream activity probe streams. */
    if (is_internal_source_output_index(app, i->index)) {
        return;
    }

    /* Do NOT trust spoofable application.id / application.name bypasses for real mics;
     * monitor-source streams are filtered strictly by source index in finalize_and_emit_snapshot. */
    const char *app_id = prop_str(i->proplist, PA_PROP_APPLICATION_ID);

    AudioSnapshot *s = &app->staging;
    if (s->recorder_count == s->recorder_cap) {
        size_t nc = s->recorder_cap ? s->recorder_cap * 2 : 8;
        StreamEntry *p = (StreamEntry *)realloc(s->recorders, nc * sizeof(StreamEntry));
        if (!p) return;
        s->recorders = p;
        s->recorder_cap = nc;
    }

    StreamEntry *dst = &s->recorders[s->recorder_count++];
    memset(dst, 0, sizeof(*dst));
    dst->index = i->index;
    dst->target_index = i->source;

    const char *app_name = prop_str(i->proplist, PA_PROP_APPLICATION_NAME);
    if (!app_name) app_name = prop_str(i->proplist, "node.name");
    if (!app_name) app_name = i->name;
    dst->app_name = xstrdup(app_name ? app_name : "Recorder");

    if (!app_id) app_id = prop_str(i->proplist, PA_PROP_APPLICATION_PROCESS_BINARY);
    dst->app_id = xstrdup(app_id);

    const char *media = prop_str(i->proplist, PA_PROP_MEDIA_NAME);
    if (!media) media = i->name;
    dst->media_name = xstrdup(media);

    const char *icon = prop_str(i->proplist, PA_PROP_APPLICATION_ICON_NAME);
    if (!icon) icon = prop_str(i->proplist, PA_PROP_APPLICATION_PROCESS_BINARY);
    dst->icon_name = xstrdup(icon);

    const char *pid_str = prop_str(i->proplist, PA_PROP_APPLICATION_PROCESS_ID);
    uint32_t parsed_pid = 0;
    if (pid_str && parse_u32(pid_str, &parsed_pid)) {
        dst->pid = parsed_pid;
    }

    dst->cvolume = i->volume;
    dst->volume = cvolume_to_pct(&i->volume);
    dst->muted = (i->mute != 0);
    dst->corked = (i->corked != 0);
    dst->channels = i->volume.channels > 0 ? i->volume.channels : 2;
}

static void start_refresh(App *app) {
    if (!app || !app->connected || !app->ctx || app->quitting) return;
    if (app->pending_ops > 0) {
        app->refresh_needed_again = true;
        return;
    }

    snapshot_clear(&app->staging);
    app->pending_ops = 0;

    pa_operation *op;
    if ((op = pa_context_get_server_info(app->ctx, on_server_info, app)) != NULL) {
        app->pending_ops++;
        pa_operation_unref(op);
    }
    if ((op = pa_context_get_card_info_list(app->ctx, on_card_info, app)) != NULL) {
        app->pending_ops++;
        pa_operation_unref(op);
    }
    if ((op = pa_context_get_sink_info_list(app->ctx, on_sink_info, app)) != NULL) {
        app->pending_ops++;
        pa_operation_unref(op);
    }
    if ((op = pa_context_get_source_info_list(app->ctx, on_source_info, app)) != NULL) {
        app->pending_ops++;
        pa_operation_unref(op);
    }
    if ((op = pa_context_get_sink_input_info_list(app->ctx, on_sink_input_info, app)) != NULL) {
        app->pending_ops++;
        pa_operation_unref(op);
    }
    if ((op = pa_context_get_source_output_info_list(app->ctx, on_source_output_info, app)) != NULL) {
        app->pending_ops++;
        pa_operation_unref(op);
    }
}

static void on_debounce_timer(pa_mainloop_api *api, pa_time_event *e,
                              const struct timeval *tv, void *userdata) {
    (void)tv;
    App *app = (App *)userdata;
    if (app->debounce_timer == e) {
        api->time_free(e);
        app->debounce_timer = NULL;
    }
    start_refresh(app);
}

static void schedule_refresh(App *app, uint64_t delay_ms) {
    if (!app || !app->connected || app->quitting) return;
    if (delay_ms == 0) {
        if (app->debounce_timer) {
            app->api->time_free(app->debounce_timer);
            app->debounce_timer = NULL;
        }
        start_refresh(app);
        return;
    }

    struct timeval tv;
    pa_gettimeofday(&tv);
    pa_timeval_add(&tv, (pa_usec_t)(delay_ms * 1000ULL));

    if (app->debounce_timer) {
        app->api->time_restart(app->debounce_timer, &tv);
    } else {
        app->debounce_timer = app->api->time_new(app->api, &tv, on_debounce_timer, app);
    }
}

static void on_subscribe_event(pa_context *c, pa_subscription_event_type_t t,
                               uint32_t idx, void *userdata) {
    (void)c;
    App *app = (App *)userdata;
    if ((t & PA_SUBSCRIPTION_EVENT_FACILITY_MASK) == PA_SUBSCRIPTION_EVENT_SOURCE_OUTPUT &&
        is_internal_source_output_index(app, idx)) {
        return;
    }
    schedule_refresh(app, DEBOUNCE_MS);
}

/* ---------- Context Lifecycle & Reconnect ---------- */

static void connect_pulse(App *app);

static void on_reconnect_timer(pa_mainloop_api *api, pa_time_event *e,
                               const struct timeval *tv, void *userdata) {
    (void)tv;
    App *app = (App *)userdata;
    if (app->reconnect_timer == e) {
        api->time_free(e);
        app->reconnect_timer = NULL;
    }
    if (!app->quitting) {
        connect_pulse(app);
    }
}

static void schedule_reconnect(App *app) {
    if (!app || app->quitting) return;
    struct timeval tv;
    pa_gettimeofday(&tv);
    pa_timeval_add(&tv, (pa_usec_t)(app->reconnect_delay_ms * 1000ULL));

    if (app->reconnect_timer) {
        app->api->time_restart(app->reconnect_timer, &tv);
    } else {
        app->reconnect_timer = app->api->time_new(app->api, &tv, on_reconnect_timer, app);
    }

    app->reconnect_delay_ms *= 2;
    if (app->reconnect_delay_ms > RECONNECT_MAX_MS) {
        app->reconnect_delay_ms = RECONNECT_MAX_MS;
    }
}

static void stop_mic_meter(App *app) {
    if (!app) return;
    app->meter_active = false;
    if (app->meter_stream) {
        pa_stream_set_read_callback(app->meter_stream, NULL, NULL);
        pa_stream_set_state_callback(app->meter_stream, NULL, NULL);
        pa_stream_disconnect(app->meter_stream);
        pa_stream_unref(app->meter_stream);
        app->meter_stream = NULL;
    }
    free(app->meter_source);
    app->meter_source = NULL;
}

static void on_meter_read(pa_stream *s, size_t nbytes, void *userdata) {
    App *app = (App *)userdata;
    if (!app || !app->meter_active || s != app->meter_stream || nbytes == 0) return;

    const void *data = NULL;
    size_t len = 0;
    if (pa_stream_peek(s, &data, &len) < 0) return;
    if (len == 0) return;

    float peak = 0.0f;
    if (data && len >= sizeof(float)) {
        const float *samples = (const float *)data;
        size_t count = len / sizeof(float);
        for (size_t i = 0; i < count; i++) {
            float v = fabsf(samples[i]);
            if (isfinite(v) && v > peak) peak = v;
        }
        if (peak > 1.0f) peak = 1.0f;
    }
    pa_stream_drop(s);

    fprintf(stdout, "{\"event\":\"mic-level\",\"level\":%.4f}\n", (double)peak);
    fflush(stdout);
}

static void on_meter_state(pa_stream *s, void *userdata) {
    App *app = (App *)userdata;
    if (!app || s != app->meter_stream) return;
    pa_stream_state_t st = pa_stream_get_state(s);
    if (st == PA_STREAM_FAILED || st == PA_STREAM_TERMINATED) {
        stop_mic_meter(app);
    }
}

static void start_mic_meter(App *app, const char *source_name) {
    if (!app || !app->connected || !app->ctx || app->quitting) return;
    const char *target = (source_name && source_name[0] && strcmp(source_name, "@DEFAULT_SOURCE@") != 0)
        ? source_name
        : NULL;

    if (app->meter_stream && app->meter_active) {
        bool same_src = (!target && !app->meter_source) ||
                        (target && app->meter_source && strcmp(target, app->meter_source) == 0);
        if (same_src) return;
    }

    stop_mic_meter(app);

    pa_sample_spec ss;
    ss.format = PA_SAMPLE_FLOAT32LE;
    ss.rate = 25;
    ss.channels = 1;

    pa_proplist *props = pa_proplist_new();
    pa_proplist_sets(props, PA_PROP_APPLICATION_NAME, "shell-audio");
    pa_proplist_sets(props, PA_PROP_APPLICATION_ID, "org.shell.audio-meter");
    pa_proplist_sets(props, PA_PROP_MEDIA_NAME, "Peak detect");

    pa_stream *s = pa_stream_new_with_proplist(app->ctx, "Peak detect", &ss, NULL, props);
    pa_proplist_free(props);
    if (!s) return;

    pa_buffer_attr attr;
    memset(&attr, 0, sizeof(attr));
    attr.maxlength = (uint32_t)-1;
    attr.fragsize = sizeof(float);

    pa_stream_set_read_callback(s, on_meter_read, app);
    pa_stream_set_state_callback(s, on_meter_state, app);

    pa_stream_flags_t flags = (pa_stream_flags_t)(PA_STREAM_PEAK_DETECT | PA_STREAM_ADJUST_LATENCY);
    if (pa_stream_connect_record(s, target, &attr, flags) < 0) {
        pa_stream_unref(s);
        return;
    }

    app->meter_stream = s;
    app->meter_active = true;
    app->meter_source = target ? xstrdup(target) : NULL;
}

static void emit_stream_activity(uint32_t stream_index, bool audible) {
    fprintf(stdout, "{\"event\":\"stream-activity\",\"index\":%u,\"audible\":%s}\n",
            stream_index, audible ? "true" : "false");
    fflush(stdout);
}

static void update_probe_watchdog(App *app);

static void on_probe_watchdog(pa_mainloop_api *api, pa_time_event *e,
                              const struct timeval *tv, void *userdata) {
    (void)tv;
    App *app = (App *)userdata;
    if (!app) return;
    if (app->probe_watchdog_timer == e) {
        api->time_free(e);
        app->probe_watchdog_timer = NULL;
    }
    if (!app->connected || app->quitting) return;

    uint64_t now = monotonic_ms();
    for (size_t k = 0; k < MAX_STREAM_PROBES; k++) {
        StreamProbe *p = &app->stream_probes[k];
        if (!p->in_use || p->failed) continue;
        if (!p->has_reported && p->started_ms > 0 && (now - p->started_ms) >= STREAM_PROBE_INIT_GRACE_MS) {
            p->has_reported = true;
            p->audible = false;
            emit_stream_activity(p->stream_index, false);
        } else if (p->audible && (now - p->last_sound_ms) >= STREAM_SILENCE_HOLD_MS) {
            p->audible = false;
            emit_stream_activity(p->stream_index, false);
        }
    }

    update_probe_watchdog(app);
}

static void update_probe_watchdog(App *app) {
    if (!app || !app->api) return;
    bool need_watchdog = false;
    if (app->connected && !app->quitting) {
        for (size_t k = 0; k < MAX_STREAM_PROBES; k++) {
            const StreamProbe *p = &app->stream_probes[k];
            if (p->in_use && !p->failed && (!p->has_reported || p->audible)) {
                need_watchdog = true;
                break;
            }
        }
    }

    if (!need_watchdog) {
        if (app->probe_watchdog_timer) {
            app->api->time_free(app->probe_watchdog_timer);
            app->probe_watchdog_timer = NULL;
        }
        return;
    }

    if (!app->probe_watchdog_timer) {
        struct timeval tv;
        pa_gettimeofday(&tv);
        pa_timeval_add(&tv, (pa_usec_t)(STREAM_PROBE_WATCHDOG_MS * 1000ULL));
        app->probe_watchdog_timer = app->api->time_new(app->api, &tv, on_probe_watchdog, app);
    }
}

static void stop_stream_probe(StreamProbe *p) {
    if (!p || !p->in_use) return;
    if (p->stream) {
        pa_stream_set_read_callback(p->stream, NULL, NULL);
        pa_stream_set_state_callback(p->stream, NULL, NULL);
        pa_stream_disconnect(p->stream);
        pa_stream_unref(p->stream);
        p->stream = NULL;
    }
    memset(p, 0, sizeof(*p));
}

static void stop_all_stream_probes(App *app) {
    if (!app) return;
    if (app->probe_watchdog_timer && app->api) {
        app->api->time_free(app->probe_watchdog_timer);
        app->probe_watchdog_timer = NULL;
    }
    for (size_t k = 0; k < MAX_STREAM_PROBES; k++) {
        if (app->stream_probes[k].in_use) {
            stop_stream_probe(&app->stream_probes[k]);
        }
    }
}

static void on_stream_probe_read(pa_stream *s, size_t nbytes, void *userdata) {
    StreamProbe *p = (StreamProbe *)userdata;
    if (!p || !p->in_use || !p->app || p->app->quitting || s != p->stream || nbytes == 0) {
        return;
    }

    const void *data = NULL;
    size_t len = 0;
    if (pa_stream_peek(s, &data, &len) < 0) return;
    if (len == 0) return;

    float peak = 0.0f;
    if (data && len >= sizeof(float)) {
        const float *samples = (const float *)data;
        size_t count = len / sizeof(float);
        for (size_t i = 0; i < count; i++) {
            float v = fabsf(samples[i]);
            if (isfinite(v) && v > peak) peak = v;
        }
    }
    pa_stream_drop(s);

    uint64_t now = monotonic_ms();
    if (peak > STREAM_AUDIBLE_THRESHOLD) {
        p->last_sound_ms = now;
        if (!p->has_reported || !p->audible) {
            p->has_reported = true;
            p->audible = true;
            emit_stream_activity(p->stream_index, true);
            update_probe_watchdog(p->app);
        }
    } else if (!p->has_reported) {
        if (p->started_ms > 0 && (now - p->started_ms) >= STREAM_PROBE_INIT_GRACE_MS) {
            p->has_reported = true;
            p->audible = false;
            emit_stream_activity(p->stream_index, false);
            update_probe_watchdog(p->app);
        }
    } else if (p->audible && (now - p->last_sound_ms) >= STREAM_SILENCE_HOLD_MS) {
        p->audible = false;
        emit_stream_activity(p->stream_index, false);
        update_probe_watchdog(p->app);
    }
}

static void on_stream_probe_state(pa_stream *s, void *userdata) {
    StreamProbe *p = (StreamProbe *)userdata;
    if (!p || !p->in_use || s != p->stream) return;
    pa_stream_state_t st = pa_stream_get_state(s);
    if (st == PA_STREAM_FAILED || st == PA_STREAM_TERMINATED) {
        pa_stream_set_read_callback(s, NULL, NULL);
        pa_stream_set_state_callback(s, NULL, NULL);
        pa_stream_disconnect(s);
        pa_stream_unref(s);
        p->stream = NULL;
        p->failed = true;
        update_probe_watchdog(p->app);
    }
}

static const char *find_sink_monitor_source(const AudioSnapshot *s, uint32_t sink_index) {
    for (size_t i = 0; i < s->sink_count; i++) {
        if (s->sinks[i].index == sink_index) {
            return s->sinks[i].monitor_source_name;
        }
    }
    return NULL;
}

static void sync_stream_probes(App *app) {
    if (!app || !app->connected || !app->ctx || app->quitting) return;
    const AudioSnapshot *s = &app->current;
    if (s->stream_count == 0) {
        stop_all_stream_probes(app);
        return;
    }

    bool *wanted = (bool *)calloc(s->stream_count, sizeof(bool));
    if (!wanted) return;

    for (size_t i = 0; i < s->stream_count; i++) {
        wanted[i] = !s->streams[i].corked;
    }

    /* Drop probes for streams no longer wanted or whose output sink changed */
    for (size_t k = 0; k < MAX_STREAM_PROBES; k++) {
        StreamProbe *p = &app->stream_probes[k];
        if (!p->in_use) continue;
        bool keep = false;
        for (size_t i = 0; i < s->stream_count; i++) {
            if (wanted[i] &&
                s->streams[i].index == p->stream_index &&
                s->streams[i].target_index == p->sink_index) {
                keep = true;
                break;
            }
        }
        if (!keep) {
            stop_stream_probe(p);
        }
    }

    /* Start probes for newly-wanted multi-stream siblings */
    for (size_t i = 0; i < s->stream_count; i++) {
        if (!wanted[i]) continue;
        const StreamEntry *st = &s->streams[i];

        bool exists = false;
        StreamProbe *free_slot = NULL;
        for (size_t k = 0; k < MAX_STREAM_PROBES; k++) {
            StreamProbe *p = &app->stream_probes[k];
            if (p->in_use && p->stream_index == st->index) {
                exists = true;
                break;
            }
            if (!p->in_use && !free_slot) {
                free_slot = p;
            }
        }
        if (exists || !free_slot) continue;

        const char *monitor_src = find_sink_monitor_source(s, st->target_index);
        if (!monitor_src || !monitor_src[0]) continue;

        pa_sample_spec ss;
        ss.format = PA_SAMPLE_FLOAT32LE;
        ss.rate = 10;
        ss.channels = 1;

        pa_proplist *props = pa_proplist_new();
        pa_proplist_sets(props, PA_PROP_APPLICATION_NAME, "shell-audio");
        pa_proplist_sets(props, PA_PROP_APPLICATION_ID, "org.shell.audio-stream-probe");
        pa_proplist_sets(props, PA_PROP_MEDIA_NAME, "Stream activity probe");

        pa_stream *ps = pa_stream_new_with_proplist(app->ctx, "Stream activity probe", &ss, NULL, props);
        pa_proplist_free(props);
        if (!ps) continue;

        memset(free_slot, 0, sizeof(*free_slot));
        free_slot->in_use = true;
        free_slot->stream_index = st->index;
        free_slot->sink_index = st->target_index;
        free_slot->started_ms = monotonic_ms();
        free_slot->stream = ps;
        free_slot->app = app;

        pa_stream_set_read_callback(ps, on_stream_probe_read, free_slot);
        pa_stream_set_state_callback(ps, on_stream_probe_state, free_slot);

        pa_buffer_attr attr;
        memset(&attr, 0, sizeof(attr));
        attr.maxlength = (uint32_t)-1;
        attr.fragsize = sizeof(float);

        pa_stream_flags_t flags = (pa_stream_flags_t)(
            PA_STREAM_PEAK_DETECT |
            PA_STREAM_ADJUST_LATENCY |
            PA_STREAM_DONT_MOVE |
            PA_STREAM_DONT_INHIBIT_AUTO_SUSPEND
        );

        if (pa_stream_set_monitor_stream(ps, st->index) < 0 ||
            pa_stream_connect_record(ps, monitor_src, &attr, flags) < 0) {
            pa_stream_set_read_callback(ps, NULL, NULL);
            pa_stream_set_state_callback(ps, NULL, NULL);
            pa_stream_unref(ps);
            free_slot->stream = NULL;
            free_slot->failed = true;
        }
    }

    update_probe_watchdog(app);
    free(wanted);
}

typedef struct {
    App *app;
    char *card;
    char *event_name;
    bool refresh_after;
} BtMsgReq;

static void on_bt_message_reply(pa_context *c, int success, char *response, void *userdata) {
    (void)c;
    BtMsgReq *req = (BtMsgReq *)userdata;
    if (!req) return;

    if (req->event_name) {
        fputs("{\"event\":", stdout);
        print_json_str(stdout, req->event_name);
        fputs(",\"card\":", stdout);
        print_json_str(stdout, req->card);
        fprintf(stdout, ",\"ok\":%s,\"response\":", success ? "true" : "false");
        print_json_str(stdout, response ? response : "");
        fputs("}\n", stdout);
        fflush(stdout);
    }

    if (req->refresh_after && req->app && req->app->connected && !req->app->quitting) {
        schedule_refresh(req->app, 60);
    }

    free(req->card);
    free(req->event_name);
    free(req);
}

static void send_bt_card_message(App *app, const char *card_name, const char *msg,
                                 const char *params, const char *event_name, bool refresh_after) {
    if (!app || !app->connected || !app->ctx || !card_name || !card_name[0] || !msg) return;
    size_t path_len = strlen("/card/") + strlen(card_name) + strlen("/bluez") + 1;
    char *obj_path = (char *)malloc(path_len);
    if (!obj_path) return;
    snprintf(obj_path, path_len, "/card/%s/bluez", card_name);

    BtMsgReq *req = (BtMsgReq *)calloc(1, sizeof(BtMsgReq));
    if (!req) {
        free(obj_path);
        return;
    }
    req->app = app;
    req->card = xstrdup(card_name);
    req->event_name = event_name ? xstrdup(event_name) : NULL;
    req->refresh_after = refresh_after;

    pa_operation *op = pa_context_send_message_to_object(
        app->ctx, obj_path, msg, params, on_bt_message_reply, req);
    free(obj_path);
    if (op) {
        pa_operation_unref(op);
    } else {
        free(req->card);
        free(req->event_name);
        free(req);
    }
}

typedef struct {
    char *module_name;
} LoadModReq;

static void on_module_loaded(pa_context *c, uint32_t idx, void *userdata) {
    (void)c;
    LoadModReq *req = (LoadModReq *)userdata;
    fputs("{\"event\":\"module-loaded\",\"module\":", stdout);
    print_json_str(stdout, req ? req->module_name : "");
    if (idx == PA_INVALID_INDEX) {
        fputs(",\"index\":-1}\n", stdout);
    } else {
        fprintf(stdout, ",\"index\":%u}\n", idx);
    }
    fflush(stdout);
    if (req) {
        free(req->module_name);
        free(req);
    }
}

static void teardown_context(App *app) {
    stop_mic_meter(app);
    stop_all_stream_probes(app);
    if (app->debounce_timer) {
        app->api->time_free(app->debounce_timer);
        app->debounce_timer = NULL;
    }
    if (app->ctx) {
        pa_context_set_state_callback(app->ctx, NULL, NULL);
        pa_context_set_subscribe_callback(app->ctx, NULL, NULL);
        pa_context_disconnect(app->ctx);
        pa_context_unref(app->ctx);
        app->ctx = NULL;
    }
    app->connected = false;
    app->pending_ops = 0;
    app->refresh_needed_again = false;
    snapshot_clear(&app->staging);
    snapshot_clear(&app->current);
}

static void on_context_state(pa_context *c, void *userdata) {
    App *app = (App *)userdata;
    if (c != app->ctx) return;

    pa_context_state_t state = pa_context_get_state(c);
    switch (state) {
        case PA_CONTEXT_READY: {
            app->connected = true;
            app->reconnect_delay_ms = RECONNECT_MIN_MS;
            if (app->reconnect_timer) {
                app->api->time_free(app->reconnect_timer);
                app->reconnect_timer = NULL;
            }
            pa_context_set_subscribe_callback(c, on_subscribe_event, app);
            pa_operation *op = pa_context_subscribe(
                c,
                (pa_subscription_mask_t)(
                    PA_SUBSCRIPTION_MASK_SINK |
                    PA_SUBSCRIPTION_MASK_SOURCE |
                    PA_SUBSCRIPTION_MASK_SINK_INPUT |
                    PA_SUBSCRIPTION_MASK_SOURCE_OUTPUT |
                    PA_SUBSCRIPTION_MASK_SERVER |
                    PA_SUBSCRIPTION_MASK_CARD),
                NULL, NULL);
            if (op) pa_operation_unref(op);
            schedule_refresh(app, 0);
            break;
        }
        case PA_CONTEXT_FAILED:
        case PA_CONTEXT_TERMINATED: {
            bool was_connected = app->connected;
            teardown_context(app);
            if (!app->quitting) {
                if (was_connected) {
                    fputs("{\"event\":\"disconnected\",\"connected\":false}\n", stdout);
                    fflush(stdout);
                }
                schedule_reconnect(app);
            }
            break;
        }
        default:
            break;
    }
}

static void connect_pulse(App *app) {
    teardown_context(app);

    pa_proplist *props = pa_proplist_new();
    pa_proplist_sets(props, PA_PROP_APPLICATION_NAME, "shell-audio");
    pa_proplist_sets(props, PA_PROP_APPLICATION_ID, "org.shell.audio");
    app->ctx = pa_context_new_with_proplist(app->api, "shell-audio", props);
    pa_proplist_free(props);

    if (!app->ctx) {
        schedule_reconnect(app);
        return;
    }

    pa_context_set_state_callback(app->ctx, on_context_state, app);
    if (pa_context_connect(app->ctx, NULL, PA_CONTEXT_NOFLAGS, NULL) < 0) {
        teardown_context(app);
        schedule_reconnect(app);
    }
}

/* ---------- Stdin Command Dispatch (Zero Subprocesses) ---------- */

static const DeviceEntry *find_device(const DeviceEntry *arr, size_t count,
                                      const char *default_name, const char *selector) {
    if (!selector || !selector[0]) return NULL;
    if (strcmp(selector, "@DEFAULT_SINK@") == 0 || strcmp(selector, "@DEFAULT_SOURCE@") == 0) {
        selector = default_name;
        if (!selector || !selector[0]) return NULL;
    }
    uint32_t idx = 0;
    bool is_num = parse_u32(selector, &idx);
    for (size_t i = 0; i < count; i++) {
        if (is_num && arr[i].index == idx) return &arr[i];
        if (arr[i].name && strcmp(arr[i].name, selector) == 0) return &arr[i];
    }
    return NULL;
}

static const StreamEntry *find_stream(const StreamEntry *arr, size_t count, uint32_t idx) {
    for (size_t i = 0; i < count; i++) {
        if (arr[i].index == idx) return &arr[i];
    }
    return NULL;
}

static int parse_mute_arg(const char *arg, bool current_muted) {
    if (!arg) return -1;
    if (strcmp(arg, "0") == 0 || str_eq_ci(arg, "false") || str_eq_ci(arg, "unmute")) return 0;
    if (strcmp(arg, "1") == 0 || str_eq_ci(arg, "true") || str_eq_ci(arg, "mute")) return 1;
    if (str_eq_ci(arg, "toggle")) return current_muted ? 0 : 1;
    return -1;
}

static void handle_command(App *app, char *line) {
    size_t len = strlen(line);
    while (len > 0 && (line[len - 1] == '\r' || line[len - 1] == ' ' || line[len - 1] == '\t')) {
        line[--len] = '\0';
    }
    while (*line == ' ' || *line == '\t') line++;
    if (!*line) return;

    /* Tokenize into cmd, arg1, and arg2 (preserving remainder of line in arg2 for profile/port names) */
    char *p = line;
    char *cmd = p;
    while (*p && *p != ' ' && *p != '\t') p++;
    int n = 1;
    char *arg1 = NULL;
    char *arg2 = NULL;
    if (*p) {
        *p++ = '\0';
        while (*p == ' ' || *p == '\t') p++;
        if (*p) {
            arg1 = p;
            n = 2;
            while (*p && *p != ' ' && *p != '\t') p++;
            if (*p) {
                *p++ = '\0';
                while (*p == ' ' || *p == '\t') p++;
                if (*p) {
                    arg2 = p;
                    n = 3;
                }
            }
        }
    }

    if (strcmp(cmd, "quit") == 0) {
        app->quitting = true;
        pa_mainloop_quit(app->mainloop, 0);
        return;
    }

    if (!app->connected || !app->ctx) return;

    if (strcmp(cmd, "refresh") == 0) {
        schedule_refresh(app, 0);
        return;
    }

    pa_operation *op = NULL;

    if (strcmp(cmd, "set-sink-volume") == 0 && n >= 3) {
        int pct = atoi(arg2);
        const DeviceEntry *dev = find_device(app->current.sinks, app->current.sink_count,
                                             app->current.default_sink, arg1);
        pa_cvolume cv = build_scaled_cvolume(dev ? &dev->cvolume : NULL, dev ? dev->channels : 2, pct);
        uint32_t idx = 0;
        if (dev) {
            op = pa_context_set_sink_volume_by_index(app->ctx, dev->index, &cv, NULL, NULL);
        } else if (parse_u32(arg1, &idx)) {
            op = pa_context_set_sink_volume_by_index(app->ctx, idx, &cv, NULL, NULL);
        } else {
            const char *name = (strcmp(arg1, "@DEFAULT_SINK@") == 0 && app->current.default_sink)
                ? app->current.default_sink : arg1;
            op = pa_context_set_sink_volume_by_name(app->ctx, name, &cv, NULL, NULL);
        }
    } else if (strcmp(cmd, "set-sink-mute") == 0 && n >= 3) {
        const DeviceEntry *dev = find_device(app->current.sinks, app->current.sink_count,
                                             app->current.default_sink, arg1);
        int mute = parse_mute_arg(arg2, dev ? dev->muted : false);
        if (mute >= 0) {
            uint32_t idx = 0;
            if (dev) {
                op = pa_context_set_sink_mute_by_index(app->ctx, dev->index, mute, NULL, NULL);
            } else if (parse_u32(arg1, &idx)) {
                op = pa_context_set_sink_mute_by_index(app->ctx, idx, mute, NULL, NULL);
            } else {
                const char *name = (strcmp(arg1, "@DEFAULT_SINK@") == 0 && app->current.default_sink)
                    ? app->current.default_sink : arg1;
                op = pa_context_set_sink_mute_by_name(app->ctx, name, mute, NULL, NULL);
            }
        }
    } else if (strcmp(cmd, "set-sink-port") == 0 && n >= 3) {
        const DeviceEntry *dev = find_device(app->current.sinks, app->current.sink_count,
                                             app->current.default_sink, arg1);
        uint32_t idx = 0;
        if (dev) {
            op = pa_context_set_sink_port_by_index(app->ctx, dev->index, arg2, NULL, NULL);
        } else if (parse_u32(arg1, &idx)) {
            op = pa_context_set_sink_port_by_index(app->ctx, idx, arg2, NULL, NULL);
        } else {
            const char *name = (strcmp(arg1, "@DEFAULT_SINK@") == 0 && app->current.default_sink)
                ? app->current.default_sink : arg1;
            op = pa_context_set_sink_port_by_name(app->ctx, name, arg2, NULL, NULL);
        }
    } else if (strcmp(cmd, "set-default-sink") == 0 && n >= 2) {
        const DeviceEntry *dev = find_device(app->current.sinks, app->current.sink_count,
                                             app->current.default_sink, arg1);
        const char *name = (dev && dev->name) ? dev->name : arg1;
        op = pa_context_set_default_sink(app->ctx, name, NULL, NULL);
    } else if (strcmp(cmd, "set-source-volume") == 0 && n >= 3) {
        int pct = atoi(arg2);
        const DeviceEntry *dev = find_device(app->current.sources, app->current.source_count,
                                             app->current.default_source, arg1);
        pa_cvolume cv = build_scaled_cvolume(dev ? &dev->cvolume : NULL, dev ? dev->channels : 2, pct);
        uint32_t idx = 0;
        if (dev) {
            op = pa_context_set_source_volume_by_index(app->ctx, dev->index, &cv, NULL, NULL);
        } else if (parse_u32(arg1, &idx)) {
            op = pa_context_set_source_volume_by_index(app->ctx, idx, &cv, NULL, NULL);
        } else {
            const char *name = (strcmp(arg1, "@DEFAULT_SOURCE@") == 0 && app->current.default_source)
                ? app->current.default_source : arg1;
            op = pa_context_set_source_volume_by_name(app->ctx, name, &cv, NULL, NULL);
        }
    } else if (strcmp(cmd, "set-source-mute") == 0 && n >= 3) {
        const DeviceEntry *dev = find_device(app->current.sources, app->current.source_count,
                                             app->current.default_source, arg1);
        int mute = parse_mute_arg(arg2, dev ? dev->muted : false);
        if (mute >= 0) {
            uint32_t idx = 0;
            if (dev) {
                op = pa_context_set_source_mute_by_index(app->ctx, dev->index, mute, NULL, NULL);
            } else if (parse_u32(arg1, &idx)) {
                op = pa_context_set_source_mute_by_index(app->ctx, idx, mute, NULL, NULL);
            } else {
                const char *name = (strcmp(arg1, "@DEFAULT_SOURCE@") == 0 && app->current.default_source)
                    ? app->current.default_source : arg1;
                op = pa_context_set_source_mute_by_name(app->ctx, name, mute, NULL, NULL);
            }
        }
    } else if (strcmp(cmd, "set-source-port") == 0 && n >= 3) {
        const DeviceEntry *dev = find_device(app->current.sources, app->current.source_count,
                                             app->current.default_source, arg1);
        uint32_t idx = 0;
        if (dev) {
            op = pa_context_set_source_port_by_index(app->ctx, dev->index, arg2, NULL, NULL);
        } else if (parse_u32(arg1, &idx)) {
            op = pa_context_set_source_port_by_index(app->ctx, idx, arg2, NULL, NULL);
        } else {
            const char *name = (strcmp(arg1, "@DEFAULT_SOURCE@") == 0 && app->current.default_source)
                ? app->current.default_source : arg1;
            op = pa_context_set_source_port_by_name(app->ctx, name, arg2, NULL, NULL);
        }
    } else if (strcmp(cmd, "set-default-source") == 0 && n >= 2) {
        const DeviceEntry *dev = find_device(app->current.sources, app->current.source_count,
                                             app->current.default_source, arg1);
        const char *name = (dev && dev->name) ? dev->name : arg1;
        op = pa_context_set_default_source(app->ctx, name, NULL, NULL);
    } else if (strcmp(cmd, "set-stream-volume") == 0 && n >= 3) {
        uint32_t idx = 0;
        if (parse_u32(arg1, &idx)) {
            int pct = atoi(arg2);
            const StreamEntry *st = find_stream(app->current.streams, app->current.stream_count, idx);
            pa_cvolume cv = build_scaled_cvolume(st ? &st->cvolume : NULL, st ? st->channels : 2, pct);
            op = pa_context_set_sink_input_volume(app->ctx, idx, &cv, NULL, NULL);
        }
    } else if (strcmp(cmd, "set-stream-mute") == 0 && n >= 3) {
        uint32_t idx = 0;
        if (parse_u32(arg1, &idx)) {
            const StreamEntry *st = find_stream(app->current.streams, app->current.stream_count, idx);
            int mute = parse_mute_arg(arg2, st ? st->muted : false);
            if (mute >= 0) {
                op = pa_context_set_sink_input_mute(app->ctx, idx, mute, NULL, NULL);
            }
        }
    } else if (strcmp(cmd, "move-stream") == 0 && n >= 3) {
        uint32_t stream_idx = 0;
        if (parse_u32(arg1, &stream_idx)) {
            const DeviceEntry *dev = find_device(app->current.sinks, app->current.sink_count,
                                                 app->current.default_sink, arg2);
            uint32_t sink_idx = 0;
            if (dev) {
                op = pa_context_move_sink_input_by_index(app->ctx, stream_idx, dev->index, NULL, NULL);
            } else if (parse_u32(arg2, &sink_idx)) {
                op = pa_context_move_sink_input_by_index(app->ctx, stream_idx, sink_idx, NULL, NULL);
            } else {
                op = pa_context_move_sink_input_by_name(app->ctx, stream_idx, arg2, NULL, NULL);
            }
        }
    } else if (strcmp(cmd, "set-recorder-volume") == 0 && n >= 3) {
        uint32_t idx = 0;
        if (parse_u32(arg1, &idx)) {
            int pct = atoi(arg2);
            const StreamEntry *rec = find_stream(app->current.recorders, app->current.recorder_count, idx);
            pa_cvolume cv = build_scaled_cvolume(rec ? &rec->cvolume : NULL, rec ? rec->channels : 1, pct);
            op = pa_context_set_source_output_volume(app->ctx, idx, &cv, NULL, NULL);
        }
    } else if (strcmp(cmd, "set-recorder-mute") == 0 && n >= 3) {
        uint32_t idx = 0;
        if (parse_u32(arg1, &idx)) {
            const StreamEntry *rec = find_stream(app->current.recorders, app->current.recorder_count, idx);
            int mute = parse_mute_arg(arg2, rec ? rec->muted : false);
            if (mute >= 0) {
                op = pa_context_set_source_output_mute(app->ctx, idx, mute, NULL, NULL);
            }
        }
    } else if (strcmp(cmd, "move-recorder") == 0 && n >= 3) {
        uint32_t rec_idx = 0;
        if (parse_u32(arg1, &rec_idx)) {
            const DeviceEntry *dev = find_device(app->current.sources, app->current.source_count,
                                                 app->current.default_source, arg2);
            uint32_t src_idx = 0;
            if (dev && dev->name) {
                op = pa_context_move_source_output_by_name(app->ctx, rec_idx, dev->name, NULL, NULL);
            } else if (parse_u32(arg2, &src_idx)) {
                op = pa_context_move_source_output_by_index(app->ctx, rec_idx, src_idx, NULL, NULL);
            } else {
                op = pa_context_move_source_output_by_name(app->ctx, rec_idx, arg2, NULL, NULL);
            }
        }
    } else if (strcmp(cmd, "set-card-profile") == 0 && n >= 3) {
        uint32_t card_idx = 0;
        if (parse_u32(arg1, &card_idx)) {
            op = pa_context_set_card_profile_by_index(app->ctx, card_idx, arg2, NULL, NULL);
        } else {
            op = pa_context_set_card_profile_by_name(app->ctx, arg1, arg2, NULL, NULL);
        }
    } else if (strcmp(cmd, "bt-list-codecs") == 0 && n >= 2) {
        send_bt_card_message(app, arg1, "list-codecs", NULL, "bt-codecs", false);
        send_bt_card_message(app, arg1, "get-codec", NULL, "bt-codec", false);
    } else if (strcmp(cmd, "bt-switch-codec") == 0 && n >= 3) {
        /* PipeWire-pulse switch-codec expects a JSON string parameter, e.g. "\"ldac\"" */
        size_t clen = strlen(arg2);
        char *param = (char *)malloc(clen * 2 + 4);
        if (param) {
            char *dst = param;
            *dst++ = '"';
            for (size_t i = 0; i < clen; i++) {
                if (arg2[i] == '"' || arg2[i] == '\\') *dst++ = '\\';
                *dst++ = arg2[i];
            }
            *dst++ = '"';
            *dst = '\0';
            send_bt_card_message(app, arg1, "switch-codec", param, "bt-codec-switched", true);
            send_bt_card_message(app, arg1, "get-codec", NULL, "bt-codec", false);
            free(param);
        }
    } else if (strcmp(cmd, "start-mic-meter") == 0) {
        start_mic_meter(app, n >= 2 ? arg1 : NULL);
    } else if (strcmp(cmd, "stop-mic-meter") == 0) {
        stop_mic_meter(app);
    } else if (strcmp(cmd, "load-module") == 0 && n >= 2) {
        LoadModReq *req = (LoadModReq *)calloc(1, sizeof(LoadModReq));
        if (req) {
            req->module_name = xstrdup(arg1);
            op = pa_context_load_module(app->ctx, arg1, n >= 3 ? arg2 : "", on_module_loaded, req);
            if (!op) {
                free(req->module_name);
                free(req);
            }
        }
    } else if (strcmp(cmd, "unload-module") == 0 && n >= 2) {
        uint32_t mod_idx = 0;
        if (parse_u32(arg1, &mod_idx)) {
            op = pa_context_unload_module(app->ctx, mod_idx, NULL, NULL);
        }
    }

    if (op) pa_operation_unref(op);
}

static void on_stdin_io(pa_mainloop_api *api, pa_io_event *e, int fd,
                        pa_io_event_flags_t events, void *userdata) {
    (void)api;
    (void)e;
    App *app = (App *)userdata;

    if (events & (PA_IO_EVENT_HANGUP | PA_IO_EVENT_ERROR)) {
        app->quitting = true;
        pa_mainloop_quit(app->mainloop, 0);
        return;
    }

    char chunk[1024];
    for (;;) {
        ssize_t n = read(fd, chunk, sizeof(chunk));
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            app->quitting = true;
            pa_mainloop_quit(app->mainloop, 0);
            break;
        }
        if (n == 0) {
            app->quitting = true;
            pa_mainloop_quit(app->mainloop, 0);
            break;
        }
        for (ssize_t i = 0; i < n; i++) {
            char c = chunk[i];
            if (c == '\n') {
                if (!app->stdin_discard_line && app->stdin_buf) {
                    app->stdin_buf[app->stdin_len] = '\0';
                    handle_command(app, app->stdin_buf);
                }
                app->stdin_len = 0;
                app->stdin_discard_line = false;
                if (app->quitting) return;
                continue;
            }
            if (app->stdin_discard_line) continue;

            if (app->stdin_len + 1 >= app->stdin_cap) {
                if (app->stdin_cap >= MAX_STDIN_LINE_BYTES) {
                    app->stdin_len = 0;
                    app->stdin_discard_line = true;
                    continue;
                }
                size_t nc = app->stdin_cap ? app->stdin_cap * 2 : 1024;
                if (nc > MAX_STDIN_LINE_BYTES) nc = MAX_STDIN_LINE_BYTES;
                char *nb = (char *)realloc(app->stdin_buf, nc);
                if (!nb) {
                    app->stdin_len = 0;
                    app->stdin_discard_line = true;
                    continue;
                }
                app->stdin_buf = nb;
                app->stdin_cap = nc;
            }
            app->stdin_buf[app->stdin_len++] = c;
        }
    }
}

static void on_pa_signal(pa_mainloop_api *api, pa_signal_event *e, int sig, void *userdata) {
    (void)api;
    (void)e;
    (void)sig;
    App *app = (App *)userdata;
    app->quitting = true;
    pa_mainloop_quit(app->mainloop, 0);
}

int main(void) {
    pid_t initial_ppid = getppid();
    (void)prctl(PR_SET_PDEATHSIG, SIGTERM);
    if (getppid() != initial_ppid) {
        return 0;
    }
    signal(SIGPIPE, SIG_IGN);

    App app;
    memset(&app, 0, sizeof(app));
    app.reconnect_delay_ms = RECONNECT_MIN_MS;

    app.mainloop = pa_mainloop_new();
    if (!app.mainloop) {
        fprintf(stderr, "shell-audio: failed to create pa_mainloop\n");
        return 1;
    }
    app.api = pa_mainloop_get_api(app.mainloop);

    pa_signal_init(app.api);
    pa_signal_new(SIGTERM, on_pa_signal, &app);
    pa_signal_new(SIGINT, on_pa_signal, &app);

    struct stat sb;
    app.stdin_is_stream = (fstat(STDIN_FILENO, &sb) == 0 &&
                           (S_ISFIFO(sb.st_mode) || S_ISSOCK(sb.st_mode) || isatty(STDIN_FILENO)));
    if (app.stdin_is_stream) {
        int fl = fcntl(STDIN_FILENO, F_GETFL, 0);
        if (fl >= 0) (void)fcntl(STDIN_FILENO, F_SETFL, fl | O_NONBLOCK);
        app.stdin_io = app.api->io_new(app.api, STDIN_FILENO, PA_IO_EVENT_INPUT, on_stdin_io, &app);
    }

    connect_pulse(&app);

    int ret = 0;
    pa_mainloop_run(app.mainloop, &ret);

    if (app.reconnect_timer) {
        app.api->time_free(app.reconnect_timer);
        app.reconnect_timer = NULL;
    }
    if (app.stdin_io) {
        app.api->io_free(app.stdin_io);
        app.stdin_io = NULL;
    }
    teardown_context(&app);
    free(app.stdin_buf);
    pa_signal_done();
    pa_mainloop_free(app.mainloop);
    return ret;
}
