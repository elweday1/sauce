/*
 * shell-dictation — Native C streaming dictation daemon backed by libsherpa-onnx-c-api.so + libpipewire-0.3.
 *
 * - Runtime dlopen() of ~/.local/share/sauce/lib/{libonnxruntime.so,libsherpa-onnx-c-api.so}.
 * - Zero Python, zero venv, zero numpy, zero pw-cat fork/exec overhead.
 * - Pre-connected inactive PipeWire capture stream (0% idle CPU, mic indicator off while idle);
 *   session_start() flips pw_stream_set_active(true) in <1ms and captures into a 4s lock-safe
 *   ring buffer while live 7-band waveforms emit immediately.
 * - Optional --preload warms the ONNX model in the background immediately after emitting `ready`;
 *   any PCM captured while loading is buffered in RAM (up to 30s) and drained seamlessly.
 * - On stop, remaining ring-buffer samples (including partial tail) are drained before finalizing.
 * - Single poll()-driven stdin loop (0 wakeups/sec when idle and --idle-unload-sec 0).
 * - NDJSON protocol on stdin/stdout:
 *   ready, model_ready, started, audio, partial, final, cancelled, unloaded, error.
 */

#define _POSIX_C_SOURCE 200809L

#include <ctype.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <math.h>
#include <pipewire/pipewire.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <spa/param/audio/format-utils.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#include "sherpa_c_api.h"

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define SAMPLE_RATE 16000
#define CHUNK_SAMPLES 320 /* 20ms frames -> snappy onset + streaming decode */
#define VIS_SAMPLES 640   /* 40ms Goertzel window -> crisp low-frequency resolution */
#define DRAIN_CHUNK_SAMPLES (CHUNK_SAMPLES * 4)
#define RING_CAP_SAMPLES (SAMPLE_RATE * 4)     /* 4s float32 ring (~256 KB) */
#define MAX_PREBUF_SAMPLES (SAMPLE_RATE * 30)  /* 30s float32 cap (~1.9 MB) */
#define TAIL_PAD_SAMPLES 3200                  /* 0.20s zero-pad at 16kHz (>1 160ms chunk) */
#define SPEECH_START_DB (-52.0f)               /* RMS gate to emit partials & accept utterance */
#define PRE_SPEECH_CHUNKS 6                    /* 120ms lookback (6 x 20ms) before speech onset */
#define NO_AUDIO_TIMEOUT_MS 1200               /* Fail early if PipeWire sends 0 samples */
#define MUTED_MIN_SAMPLES (SAMPLE_RATE * 6 / 10)   /* 0.6s of all-zero PCM -> muted/silent error */
#define MIN_SESSION_SAMPLES (SAMPLE_RATE * 15 / 100) /* 150ms minimum session length */
#define BAND_COUNT 7
#define SUB_BINS 3
#define DEFAULT_THREADS 4
#define DEFAULT_BEAM_SIZE 4
#define DEFAULT_DECODING_METHOD "modified_beam_search"
#define DEFAULT_LANGUAGE "en"
#define DEFAULT_IDLE_UNLOAD_SEC 300

typedef const SherpaOnnxOnlineRecognizer *(*FnCreateRecognizer)(const SherpaOnnxOnlineRecognizerConfig *);
typedef void (*FnDestroyRecognizer)(const SherpaOnnxOnlineRecognizer *);
typedef const SherpaOnnxOnlineStream *(*FnCreateStream)(const SherpaOnnxOnlineRecognizer *);
typedef void (*FnDestroyStream)(const SherpaOnnxOnlineStream *);
typedef void (*FnAcceptWaveform)(const SherpaOnnxOnlineStream *, int32_t, const float *, int32_t);
typedef void (*FnInputFinished)(const SherpaOnnxOnlineStream *);
typedef int32_t (*FnIsReady)(const SherpaOnnxOnlineRecognizer *, const SherpaOnnxOnlineStream *);
typedef void (*FnDecode)(const SherpaOnnxOnlineRecognizer *, const SherpaOnnxOnlineStream *);
typedef const SherpaOnnxOnlineRecognizerResult *(*FnGetResult)(const SherpaOnnxOnlineRecognizer *, const SherpaOnnxOnlineStream *);
typedef void (*FnDestroyResult)(const SherpaOnnxOnlineRecognizerResult *);
typedef int32_t (*FnIsEndpoint)(const SherpaOnnxOnlineRecognizer *, const SherpaOnnxOnlineStream *);
typedef void (*FnReset)(const SherpaOnnxOnlineRecognizer *, const SherpaOnnxOnlineStream *);
typedef void (*FnSetOption)(const SherpaOnnxOnlineStream *, const char *, const char *);

typedef struct {
    void *ort_handle;
    void *sherpa_handle;
    FnCreateRecognizer create_recognizer;
    FnDestroyRecognizer destroy_recognizer;
    FnCreateStream create_stream;
    FnDestroyStream destroy_stream;
    FnAcceptWaveform accept_waveform;
    FnInputFinished input_finished;
    FnIsReady is_ready;
    FnDecode decode;
    FnGetResult get_result;
    FnDestroyResult destroy_result;
    FnIsEndpoint is_endpoint;
    FnReset reset;
    FnSetOption set_option;
} SherpaApi;

/* Reusable growable string buffer — avoids per-frame malloc/strdup/free churn. */
typedef struct {
    char *data;
    size_t len;
    size_t cap;
} StrBuf;

static void sb_init(StrBuf *sb) {
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static void sb_free(StrBuf *sb) {
    free(sb->data);
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static void sb_clear(StrBuf *sb) {
    sb->len = 0;
    if (sb->data) sb->data[0] = '\0';
}

static bool sb_reserve(StrBuf *sb, size_t need) {
    if (need <= sb->cap) return true;
    size_t next = sb->cap ? sb->cap * 2 : 128;
    while (next < need) next *= 2;
    char *p = (char *)realloc(sb->data, next);
    if (!p) return false;
    sb->data = p;
    sb->cap = next;
    return true;
}

static bool sb_append_cleaned(StrBuf *sb, const char *src) {
    if (!src) return false;
    const unsigned char *p = (const unsigned char *)src;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p == '\0') return false;

    size_t src_len = strlen((const char *)p);
    while (src_len > 0) {
        unsigned char c = p[src_len - 1];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') src_len--;
        else break;
    }
    if (src_len == 0) return false;

    size_t sep = sb->len > 0 ? 1 : 0;
    if (!sb_reserve(sb, sb->len + sep + src_len + 1)) return false;
    if (sep) sb->data[sb->len++] = ' ';

    bool in_ws = false;
    for (size_t i = 0; i < src_len; i++) {
        unsigned char c = p[i];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
            if (!in_ws) {
                sb->data[sb->len++] = ' ';
                in_ws = true;
            }
        } else {
            sb->data[sb->len++] = (char)c;
            in_ws = false;
        }
    }
    sb->data[sb->len] = '\0';
    return true;
}

static void sb_join(StrBuf *out, const StrBuf *committed, const char *cur_raw) {
    sb_clear(out);
    if (committed->len > 0) {
        if (!sb_reserve(out, committed->len + 1)) return;
        memcpy(out->data, committed->data, committed->len);
        out->len = committed->len;
        out->data[out->len] = '\0';
    }
    (void)sb_append_cleaned(out, cur_raw);
}

static void sb_copy(StrBuf *dst, const StrBuf *src) {
    if (src->len == 0) {
        sb_clear(dst);
        return;
    }
    if (!sb_reserve(dst, src->len + 1)) return;
    memcpy(dst->data, src->data, src->len + 1);
    dst->len = src->len;
}

static const char *sb_cstr(const StrBuf *sb) {
    return (sb->data && sb->len > 0) ? sb->data : "";
}

/* Reusable float32 pre-buffer for PCM captured while the ONNX model loads. */
typedef struct {
    float *data;
    size_t len;
    size_t cap;
} FloatBuf;

static void fb_init(FloatBuf *fb) {
    fb->data = NULL;
    fb->len = 0;
    fb->cap = 0;
}

static void fb_free(FloatBuf *fb) {
    free(fb->data);
    fb->data = NULL;
    fb->len = 0;
    fb->cap = 0;
}

static void fb_clear(FloatBuf *fb) {
    fb->len = 0;
}

static void fb_append(FloatBuf *fb, const float *samples, size_t count) {
    if (count == 0 || fb->len >= MAX_PREBUF_SAMPLES) return;
    size_t avail = MAX_PREBUF_SAMPLES - fb->len;
    if (count > avail) count = avail;
    size_t need = fb->len + count;
    if (need > fb->cap) {
        size_t next = fb->cap ? fb->cap * 2 : (size_t)(SAMPLE_RATE * 2);
        while (next < need) next *= 2;
        if (next > MAX_PREBUF_SAMPLES) next = MAX_PREBUF_SAMPLES;
        float *p = (float *)realloc(fb->data, next * sizeof(float));
        if (!p) return;
        fb->data = p;
        fb->cap = next;
    }
    memcpy(fb->data + fb->len, samples, count * sizeof(float));
    fb->len += count;
}

static pthread_mutex_t g_out_lock = PTHREAD_MUTEX_INITIALIZER;
static float g_window[VIS_SAMPLES];
static float g_goertzel_coeff[BAND_COUNT][SUB_BINS];
/* Gentle high-frequency speech tilt so upper formants (460..3800 Hz) animate evenly. */
static const float g_band_tilt_db[BAND_COUNT] = {
    0.0f, 1.5f, 3.5f, 5.5f, 7.5f, 9.5f, 11.5f
};

static void init_audio_tables(void) {
    static const float band_edges[BAND_COUNT + 1] = {
        100.0f, 165.0f, 275.0f, 460.0f, 770.0f, 1300.0f, 2200.0f, 3800.0f
    };
    for (int i = 0; i < VIS_SAMPLES; i++) {
        g_window[i] = 0.5f * (1.0f - cosf((2.0f * (float)M_PI * (float)i) / (float)(VIS_SAMPLES - 1)));
    }
    for (int b = 0; b < BAND_COUNT; b++) {
        float lo = band_edges[b];
        float hi = band_edges[b + 1];
        for (int k = 0; k < SUB_BINS; k++) {
            float t = ((float)k + 0.5f) / (float)SUB_BINS;
            float f = lo * powf(hi / lo, t);
            float omega = (2.0f * (float)M_PI * f) / (float)SAMPLE_RATE;
            g_goertzel_coeff[b][k] = 2.0f * cosf(omega);
        }
    }
}

static void emit_raw(const char *json_line) {
    pthread_mutex_lock(&g_out_lock);
    fputs(json_line, stdout);
    fputc('\n', stdout);
    fflush(stdout);
    pthread_mutex_unlock(&g_out_lock);
}

static void write_json_escaped(FILE *fp, const char *s) {
    fputc('"', fp);
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
            unsigned char c = *p;
            if (c == '"' || c == '\\') {
                fputc('\\', fp);
                fputc(c, fp);
            } else if (c == '\n') {
                fputs("\\n", fp);
            } else if (c == '\r') {
                fputs("\\r", fp);
            } else if (c == '\t') {
                fputs("\\t", fp);
            } else if (c < 0x20) {
                fprintf(fp, "\\u%04x", c);
            } else {
                fputc(c, fp);
            }
        }
    }
    fputc('"', fp);
}

static void emit_kv_str(const char *type, const char *key, const char *val) {
    pthread_mutex_lock(&g_out_lock);
    fputs("{\"type\":", stdout);
    write_json_escaped(stdout, type);
    fprintf(stdout, ",\"%s\":", key);
    write_json_escaped(stdout, val ? val : "");
    fputs("}\n", stdout);
    fflush(stdout);
    pthread_mutex_unlock(&g_out_lock);
}

static void emit_ready(const char *model_name, bool loaded, long load_ms) {
    pthread_mutex_lock(&g_out_lock);
    fputs("{\"type\":\"ready\",\"model\":", stdout);
    write_json_escaped(stdout, model_name);
    fprintf(stdout, ",\"loaded\":%s,\"loadMs\":%ld}\n", loaded ? "true" : "false", load_ms);
    fflush(stdout);
    pthread_mutex_unlock(&g_out_lock);
}

static void emit_model_ready(const char *model_name, long load_ms) {
    pthread_mutex_lock(&g_out_lock);
    fputs("{\"type\":\"model_ready\",\"model\":", stdout);
    write_json_escaped(stdout, model_name);
    fprintf(stdout, ",\"loadMs\":%ld}\n", load_ms);
    fflush(stdout);
    pthread_mutex_unlock(&g_out_lock);
}

static void emit_audio(float level, const float bands[BAND_COUNT]) {
    char buf[256];
    int n = snprintf(
        buf,
        sizeof(buf),
        "{\"type\":\"audio\",\"level\":%.2f,\"bands\":[%.2f,%.2f,%.2f,%.2f,%.2f,%.2f,%.2f]}\n",
        level,
        bands[0], bands[1], bands[2], bands[3], bands[4], bands[5], bands[6]
    );
    if (n <= 0) return;
    size_t len = (size_t)n < sizeof(buf) ? (size_t)n : sizeof(buf) - 1;
    pthread_mutex_lock(&g_out_lock);
    (void)fwrite(buf, 1, len, stdout);
    fflush(stdout);
    pthread_mutex_unlock(&g_out_lock);
}

static long now_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (long)(ts.tv_sec * 1000L + ts.tv_nsec / 1000000L);
}

static void compute_audio_features(
    const float pcm[VIS_SAMPLES],
    float *out_level,
    float *out_rms_db,
    float out_bands[BAND_COUNT]
) {
    float windowed[VIS_SAMPLES];
    double sum_sq = 0.0;
    for (int i = 0; i < VIS_SAMPLES; i++) {
        float s = pcm[i];
        sum_sq += (double)s * (double)s;
        windowed[i] = s * g_window[i];
    }
    float rms = (float)sqrt(sum_sq / (double)VIS_SAMPLES);
    float rms_db = 20.0f * log10f(rms + 1e-6f);
    if (out_rms_db) *out_rms_db = rms_db;
    float lvl = (rms_db - (-48.0f)) / 34.0f;
    if (lvl < 0.0f) lvl = 0.0f;
    if (lvl > 1.0f) lvl = 1.0f;
    *out_level = lvl;

    const float inv_half_n = 2.0f / (float)VIS_SAMPLES;
    const float inv_half_n_sq = inv_half_n * inv_half_n;
    for (int b = 0; b < BAND_COUNT; b++) {
        float energy_sq = 0.0f;
        for (int k = 0; k < SUB_BINS; k++) {
            float coeff = g_goertzel_coeff[b][k];
            float q0 = 0.0f, q1 = 0.0f, q2 = 0.0f;
            for (int i = 0; i < VIS_SAMPLES; i++) {
                q0 = coeff * q1 - q2 + windowed[i];
                q2 = q1;
                q1 = q0;
            }
            float mag_sq = (q1 * q1 + q2 * q2 - q1 * q2 * coeff) * inv_half_n_sq;
            if (mag_sq < 0.0f) mag_sq = 0.0f;
            energy_sq += mag_sq;
        }
        float band_energy = sqrtf(energy_sq);
        float band_db = 20.0f * log10f(band_energy + 1e-6f) + g_band_tilt_db[b];
        float norm = (band_db - (-60.0f)) / 36.0f;
        if (norm <= 0.0f) {
            out_bands[b] = 0.0f;
        } else if (norm >= 1.0f) {
            out_bands[b] = 1.0f;
        } else {
            out_bands[b] = powf(norm, 0.85f);
        }
    }
}

static bool load_sherpa_api(SherpaApi *api, char *err_buf, size_t err_cap) {
    memset(api, 0, sizeof(*api));
    const char *home = getenv("HOME");
    if (!home || !home[0]) {
        snprintf(err_buf, err_cap, "HOME is unset");
        return false;
    }

    char ort_path[1024];
    char sherpa_path[1024];
    snprintf(ort_path, sizeof(ort_path), "%.960s/.local/share/sauce/lib/libonnxruntime.so", home);
    snprintf(sherpa_path, sizeof(sherpa_path), "%.960s/.local/share/sauce/lib/libsherpa-onnx-c-api.so", home);

    api->ort_handle = dlopen(ort_path, RTLD_NOW | RTLD_GLOBAL);
    if (!api->ort_handle) {
        snprintf(err_buf, err_cap, "dlopen %.200s failed: %.240s", ort_path, dlerror());
        return false;
    }
    api->sherpa_handle = dlopen(sherpa_path, RTLD_NOW | RTLD_LOCAL);
    if (!api->sherpa_handle) {
        snprintf(err_buf, err_cap, "dlopen %.200s failed: %.240s", sherpa_path, dlerror());
        return false;
    }

#define LOAD_SYM(field, sym_name)                                                     \
    do {                                                                              \
        api->field = dlsym(api->sherpa_handle, sym_name);                             \
        if (!api->field) {                                                            \
            snprintf(err_buf, err_cap, "Missing symbol %s: %s", sym_name, dlerror()); \
            return false;                                                             \
        }                                                                             \
    } while (0)

    LOAD_SYM(create_recognizer, "SherpaOnnxCreateOnlineRecognizer");
    LOAD_SYM(destroy_recognizer, "SherpaOnnxDestroyOnlineRecognizer");
    LOAD_SYM(create_stream, "SherpaOnnxCreateOnlineStream");
    LOAD_SYM(destroy_stream, "SherpaOnnxDestroyOnlineStream");
    LOAD_SYM(accept_waveform, "SherpaOnnxOnlineStreamAcceptWaveform");
    LOAD_SYM(input_finished, "SherpaOnnxOnlineStreamInputFinished");
    LOAD_SYM(is_ready, "SherpaOnnxIsOnlineStreamReady");
    LOAD_SYM(decode, "SherpaOnnxDecodeOnlineStream");
    LOAD_SYM(get_result, "SherpaOnnxGetOnlineStreamResult");
    LOAD_SYM(destroy_result, "SherpaOnnxDestroyOnlineRecognizerResult");
    LOAD_SYM(is_endpoint, "SherpaOnnxOnlineStreamIsEndpoint");
    LOAD_SYM(reset, "SherpaOnnxOnlineStreamReset");

#undef LOAD_SYM
    api->set_option = (FnSetOption)dlsym(api->sherpa_handle, "SherpaOnnxOnlineStreamSetOption");
    return true;
}

static bool pick_onnx(const char *dir_path, const char *prefix, char *out, size_t out_cap) {
    DIR *dir = opendir(dir_path);
    if (!dir) return false;
    size_t plen = strlen(prefix);
    char best[512] = {0};
    bool best_int8 = false;

    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        const char *name = ent->d_name;
        size_t nlen = strlen(name);
        if (nlen < plen + 5) continue;
        if (strncmp(name, prefix, plen) != 0) continue;
        if (strcmp(name + nlen - 5, ".onnx") != 0) continue;
        bool is_int8 = strstr(name, "int8") != NULL;
        if (best[0] == '\0' || (is_int8 && !best_int8) ||
            (is_int8 == best_int8 && strcmp(name, best) < 0)) {
            snprintf(best, sizeof(best), "%s", name);
            best_int8 = is_int8;
        }
    }
    closedir(dir);
    if (best[0] == '\0') return false;
    snprintf(out, out_cap, "%.500s/%.500s", dir_path, best);
    return true;
}

static bool contains_ci(const char *haystack, const char *needle) {
    size_t nlen = strlen(needle);
    for (const char *p = haystack; *p; p++) {
        size_t i = 0;
        while (i < nlen && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) {
            i++;
        }
        if (i == nlen) return true;
    }
    return false;
}

typedef struct {
    SherpaApi api;

    /* Immutable model configuration after startup. */
    char model_dir[1024];
    char encoder[1024];
    char decoder[1024];
    char joiner[1024];
    char tokens[1056];
    char base_name[512];
    char decoding_method[32];
    int beam_size;
    const char *hotwords;
    float hotwords_score;
    int threads;
    long idle_unload_ms;
    char target_source[256];
    char language[32];

    /* Lazy model state protected by model_lock / model_cond. */
    pthread_mutex_t model_lock;
    pthread_cond_t model_cond;
    const SherpaOnnxOnlineRecognizer *recognizer;
    bool model_loading;
    bool model_failed;
    char model_error[512];
    pthread_t loader;
    bool has_loader;
    long last_activity_ms;

    /* Native PipeWire capture loop & stream.
     * Lock ordering: pw_thread_loop lock is always outermost relative to lock/audio_lock/model_lock.
     */
    struct pw_thread_loop *pw_loop;
    struct pw_stream *pw_stream;
    bool pw_needs_reconnect;

    /* Ring buffer protected by audio_lock / audio_cond. */
    pthread_mutex_t audio_lock;
    pthread_cond_t audio_cond;
    float *ring;
    size_t ring_head;
    size_t ring_tail;
    size_t ring_len;
    bool capturing;

    /* Session state protected by lock. */
    pthread_mutex_t lock;
    bool active;
    bool worker_done;
    volatile sig_atomic_t stop_requested;
    volatile sig_atomic_t cancel_requested;
    volatile sig_atomic_t silent_stop;
    pthread_t worker;
    bool has_worker;
} DictationCtx;

static void ring_push_locked(DictationCtx *ctx, float sample) {
    if (!ctx->ring) return;
    if (ctx->ring_len == RING_CAP_SAMPLES) {
        /* Overwrite oldest sample if ring fills during heavy CPU stall. */
        ctx->ring_head = (ctx->ring_head + 1) % RING_CAP_SAMPLES;
        ctx->ring_len--;
    }
    ctx->ring[ctx->ring_tail] = sample;
    ctx->ring_tail = (ctx->ring_tail + 1) % RING_CAP_SAMPLES;
    ctx->ring_len++;
}

static size_t ring_pop_locked(DictationCtx *ctx, float *dst, size_t max_count) {
    if (!ctx->ring || ctx->ring_len == 0 || max_count == 0) return 0;
    size_t count = ctx->ring_len < max_count ? ctx->ring_len : max_count;
    size_t first = RING_CAP_SAMPLES - ctx->ring_head;
    if (first > count) first = count;
    memcpy(dst, ctx->ring + ctx->ring_head, first * sizeof(float));
    if (count > first) {
        memcpy(dst + first, ctx->ring, (count - first) * sizeof(float));
    }
    ctx->ring_head = (ctx->ring_head + count) % RING_CAP_SAMPLES;
    ctx->ring_len -= count;
    return count;
}

static void on_pw_state_changed(
    void *userdata,
    enum pw_stream_state old,
    enum pw_stream_state state,
    const char *error
) {
    (void)old;
    (void)error;
    DictationCtx *ctx = (DictationCtx *)userdata;
    if (!ctx) return;
    if (state == PW_STREAM_STATE_ERROR) {
        pthread_mutex_lock(&ctx->lock);
        ctx->pw_needs_reconnect = true;
        pthread_mutex_unlock(&ctx->lock);
    }
}

static void on_pw_process(void *userdata) {
    DictationCtx *ctx = (DictationCtx *)userdata;
    if (!ctx || !ctx->pw_stream) return;

    struct pw_buffer *b = pw_stream_dequeue_buffer(ctx->pw_stream);
    if (!b) return;

    struct spa_buffer *buf = b->buffer;
    if (buf && buf->n_datas > 0) {
        struct spa_data *d = &buf->datas[0];
        if (d->data != NULL && d->chunk != NULL && d->maxsize > 0 &&
            d->chunk->size > 0 && d->chunk->offset < d->maxsize) {
            uint32_t offset = d->chunk->offset;
            uint32_t size = d->chunk->size;
            uint32_t avail = d->maxsize - offset;
            if (size > avail) size = avail;
            const uint8_t *bytes = (const uint8_t *)d->data + offset;
            size_t count = size / sizeof(float);
            if (count > 0) {
                pthread_mutex_lock(&ctx->audio_lock);
                if (ctx->capturing) {
                    for (size_t i = 0; i < count; i++) {
                        float v = 0.0f;
                        memcpy(&v, bytes + i * sizeof(float), sizeof(float));
                        if (!isfinite(v)) v = 0.0f;
                        else if (v > 1.0f) v = 1.0f;
                        else if (v < -1.0f) v = -1.0f;
                        ring_push_locked(ctx, v);
                    }
                    pthread_cond_signal(&ctx->audio_cond);
                }
                pthread_mutex_unlock(&ctx->audio_lock);
            }
        }
    }
    pw_stream_queue_buffer(ctx->pw_stream, b);
}

static const struct pw_stream_events g_pw_stream_events = {
    PW_VERSION_STREAM_EVENTS,
    .state_changed = on_pw_state_changed,
    .process = on_pw_process,
};

static bool pw_connect_stream_locked(DictationCtx *ctx, bool start_active) {
    if (ctx->pw_stream) {
        pw_stream_destroy(ctx->pw_stream);
        ctx->pw_stream = NULL;
    }

    struct pw_properties *props = pw_properties_new(
        PW_KEY_MEDIA_TYPE, "Audio",
        PW_KEY_MEDIA_CATEGORY, "Capture",
        PW_KEY_MEDIA_ROLE, "DSP",
        PW_KEY_NODE_NAME, "sauce-dictation",
        PW_KEY_NODE_LATENCY, "256/16000",
        NULL);
    if (!props) return false;
    if (ctx->target_source[0] != '\0') {
        pw_properties_set(props, PW_KEY_TARGET_OBJECT, ctx->target_source);
    }

    struct pw_stream *stream = pw_stream_new_simple(
        pw_thread_loop_get_loop(ctx->pw_loop),
        "sauce-dictation",
        props,
        &g_pw_stream_events,
        ctx);
    if (!stream) return false;

    uint8_t pod_buf[256];
    struct spa_pod_builder b = SPA_POD_BUILDER_INIT(pod_buf, sizeof(pod_buf));
    struct spa_audio_info_raw info = SPA_AUDIO_INFO_RAW_INIT(
        .format = SPA_AUDIO_FORMAT_F32,
        .channels = 1,
        .rate = SAMPLE_RATE);
    const struct spa_pod *params[1];
    params[0] = spa_format_audio_raw_build(&b, SPA_PARAM_EnumFormat, &info);
    if (!params[0]) {
        pw_stream_destroy(stream);
        return false;
    }

    enum pw_stream_flags flags = PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS;
    if (!start_active) {
        flags |= PW_STREAM_FLAG_INACTIVE;
    }
    if (pw_stream_connect(stream, PW_DIRECTION_INPUT, PW_ID_ANY, flags, params, 1) < 0) {
        pw_stream_destroy(stream);
        return false;
    }

    ctx->pw_stream = stream;
    pthread_mutex_lock(&ctx->lock);
    ctx->pw_needs_reconnect = false;
    pthread_mutex_unlock(&ctx->lock);
    return true;
}

static const SherpaOnnxOnlineStream *create_configured_stream(
    const DictationCtx *ctx,
    const SherpaOnnxOnlineRecognizer *rec
) {
    const SherpaOnnxOnlineStream *stream = ctx->api.create_stream(rec);
    if (stream && ctx->api.set_option && ctx->language[0] != '\0') {
        ctx->api.set_option(stream, "language", ctx->language);
    }
    return stream;
}

static void *loader_thread(void *arg) {
    DictationCtx *ctx = (DictationCtx *)arg;
    long t0 = now_ms();
    SherpaOnnxOnlineRecognizerConfig cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.feat_config.sample_rate = SAMPLE_RATE;
    cfg.feat_config.feature_dim = 80;
    cfg.model_config.transducer.encoder = ctx->encoder;
    cfg.model_config.transducer.decoder = ctx->decoder;
    cfg.model_config.transducer.joiner = ctx->joiner;
    cfg.model_config.tokens = ctx->tokens;
    cfg.model_config.num_threads = ctx->threads;
    cfg.model_config.provider = "cpu";
    if (contains_ci(ctx->base_name, "nemotron") || contains_ci(ctx->base_name, "nemo")) {
        cfg.model_config.model_type = "nemo_transducer";
    }
    bool use_beam = (strcmp(ctx->decoding_method, "modified_beam_search") == 0);
    cfg.decoding_method = ctx->decoding_method;
    cfg.max_active_paths = ctx->beam_size;
    if (use_beam && ctx->hotwords && ctx->hotwords[0] != '\0') {
        cfg.hotwords_buf = ctx->hotwords;
        cfg.hotwords_buf_size = (int32_t)strlen(ctx->hotwords);
        cfg.hotwords_score = ctx->hotwords_score;
    }
    cfg.enable_endpoint = 0;
    cfg.rule1_min_trailing_silence = 3.5f;
    cfg.rule2_min_trailing_silence = 2.2f;
    cfg.rule3_min_utterance_length = 30.0f;

    const SherpaOnnxOnlineRecognizer *rec = ctx->api.create_recognizer(&cfg);
    if (!rec && use_beam) {
        cfg.decoding_method = "greedy_search";
        cfg.hotwords_buf = NULL;
        cfg.hotwords_buf_size = 0;
        cfg.hotwords_score = 0.0f;
        rec = ctx->api.create_recognizer(&cfg);
    }

    if (rec) {
        const SherpaOnnxOnlineStream *warm = create_configured_stream(ctx, rec);
        if (warm) {
            static const float zeros[5120] = {0}; /* 320ms silence warms ORT arena & thread pool */
            ctx->api.accept_waveform(warm, SAMPLE_RATE, zeros, 5120);
            while (ctx->api.is_ready(rec, warm)) {
                ctx->api.decode(rec, warm);
            }
            ctx->api.destroy_stream(warm);
        }
    }

    long load_ms = now_ms() - t0;
    pthread_mutex_lock(&ctx->model_lock);
    if (rec) {
        ctx->recognizer = rec;
        ctx->model_failed = false;
        ctx->model_error[0] = '\0';
    } else {
        ctx->model_failed = true;
        snprintf(ctx->model_error, sizeof(ctx->model_error),
                 "SherpaOnnxCreateOnlineRecognizer failed for %.300s", ctx->model_dir);
    }
    ctx->model_loading = false;
    ctx->last_activity_ms = now_ms();
    pthread_cond_broadcast(&ctx->model_cond);
    pthread_mutex_unlock(&ctx->model_lock);

    if (rec) {
        emit_model_ready(ctx->base_name, load_ms);
    }
    return NULL;
}

static void ensure_model_loading(DictationCtx *ctx) {
    for (;;) {
        pthread_mutex_lock(&ctx->model_lock);
        if (ctx->recognizer != NULL || ctx->model_loading) {
            pthread_mutex_unlock(&ctx->model_lock);
            return;
        }
        if (ctx->has_loader) {
            pthread_t prev = ctx->loader;
            ctx->has_loader = false;
            pthread_mutex_unlock(&ctx->model_lock);
            pthread_join(prev, NULL);
            continue;
        }
        ctx->model_failed = false;
        ctx->model_error[0] = '\0';
        ctx->model_loading = true;
        if (pthread_create(&ctx->loader, NULL, loader_thread, ctx) == 0) {
            ctx->has_loader = true;
        } else {
            ctx->model_loading = false;
            ctx->model_failed = true;
            snprintf(ctx->model_error, sizeof(ctx->model_error), "Failed to spawn model loader thread");
            pthread_cond_broadcast(&ctx->model_cond);
        }
        pthread_mutex_unlock(&ctx->model_lock);
        return;
    }
}

static void reap_finished_worker(DictationCtx *ctx) {
    pthread_mutex_lock(&ctx->lock);
    if (!ctx->has_worker || !ctx->worker_done) {
        pthread_mutex_unlock(&ctx->lock);
        return;
    }
    pthread_t w = ctx->worker;
    ctx->has_worker = false;
    ctx->worker_done = false;
    bool still_active = ctx->active;
    pthread_mutex_unlock(&ctx->lock);
    pthread_join(w, NULL);

    if (!still_active) {
        pthread_mutex_lock(&ctx->audio_lock);
        ctx->capturing = false;
        pthread_mutex_unlock(&ctx->audio_lock);
        if (ctx->pw_loop) {
            pw_thread_loop_lock(ctx->pw_loop);
            if (ctx->pw_stream) (void)pw_stream_set_active(ctx->pw_stream, false);
            pw_thread_loop_unlock(ctx->pw_loop);
        }
    }
}

static bool maybe_unload_idle_model(DictationCtx *ctx) {
    if (ctx->idle_unload_ms <= 0) return false;

    pthread_mutex_lock(&ctx->lock);
    bool busy = ctx->active || ctx->has_worker;
    pthread_mutex_unlock(&ctx->lock);
    if (busy) return false;

    pthread_mutex_lock(&ctx->model_lock);
    bool should_exit = (ctx->recognizer != NULL && !ctx->model_loading &&
                        (now_ms() - ctx->last_activity_ms) >= ctx->idle_unload_ms);
    pthread_mutex_unlock(&ctx->model_lock);
    if (!should_exit) return false;

    emit_raw("{\"type\":\"unloaded\"}");
    return true;
}

static void drain_prebuf(
    DictationCtx *ctx,
    const SherpaOnnxOnlineRecognizer *rec,
    const SherpaOnnxOnlineStream *stream,
    FloatBuf *prebuf
) {
    size_t offset = 0;
    while (offset < prebuf->len && !ctx->cancel_requested) {
        size_t chunk = prebuf->len - offset;
        if (chunk > DRAIN_CHUNK_SAMPLES) chunk = DRAIN_CHUNK_SAMPLES;
        ctx->api.accept_waveform(stream, SAMPLE_RATE, prebuf->data + offset, (int32_t)chunk);
        while (ctx->api.is_ready(rec, stream)) {
            ctx->api.decode(rec, stream);
        }
        offset += chunk;
    }
    fb_clear(prebuf);
}

static void process_stream_result(
    DictationCtx *ctx,
    const SherpaOnnxOnlineRecognizer *rec,
    const SherpaOnnxOnlineStream *stream,
    StrBuf *committed,
    StrBuf *joined,
    StrBuf *last_emitted
) {
    const SherpaOnnxOnlineRecognizerResult *res = ctx->api.get_result(rec, stream);
    const char *cur = (res && res->text) ? res->text : "";
    sb_join(joined, committed, cur);
    if (joined->len > 0 && strcmp(sb_cstr(joined), sb_cstr(last_emitted)) != 0) {
        sb_copy(last_emitted, joined);
        emit_kv_str("partial", "text", sb_cstr(joined));
    }
    if (ctx->api.is_endpoint(rec, stream)) {
        (void)sb_append_cleaned(committed, cur);
        ctx->api.reset(rec, stream);
    }
    if (res) ctx->api.destroy_result(res);
}

static void *worker_thread(void *arg) {
    DictationCtx *ctx = (DictationCtx *)arg;
    const SherpaOnnxOnlineRecognizer *rec = NULL;
    const SherpaOnnxOnlineStream *stream = NULL;
    StrBuf committed, joined, last_emitted;
    FloatBuf prebuf;
    sb_init(&committed);
    sb_init(&joined);
    sb_init(&last_emitted);
    fb_init(&prebuf);

    float pcm_raw[CHUNK_SAMPLES];
    float pcm[CHUNK_SAMPLES];
    float vis_buf[VIS_SAMPLES];
    memset(vis_buf, 0, sizeof(vis_buf));
    size_t chunk_idx = 0;
    float pre_speech[PRE_SPEECH_CHUNKS][CHUNK_SAMPLES];
    size_t pre_speech_idx = 0;
    size_t pre_speech_count = 0;
    size_t total_samples = 0;
    bool non_zero_seen = false;
    bool speech_started = false;
    float bands[BAND_COUNT];
    float level = 0.0f;
    float rms_db = -120.0f;
    bool emitted_error = false;
    /* 1-pole DC-blocking high-pass (~60 Hz @ 16 kHz) removes DC offset, fan rumble, and desk thumps. */
    float hp_prev_x = 0.0f;
    float hp_prev_y = 0.0f;

    struct timespec no_audio_deadline;
    clock_gettime(CLOCK_REALTIME, &no_audio_deadline);
    no_audio_deadline.tv_sec += NO_AUDIO_TIMEOUT_MS / 1000;
    no_audio_deadline.tv_nsec += (long)(NO_AUDIO_TIMEOUT_MS % 1000) * 1000000L;
    if (no_audio_deadline.tv_nsec >= 1000000000L) {
        no_audio_deadline.tv_sec += 1;
        no_audio_deadline.tv_nsec -= 1000000000L;
    }

    for (;;) {
        size_t got = 0;
        bool stop_now = false;
        bool cancel_now = false;
        bool timed_out = false;

        pthread_mutex_lock(&ctx->audio_lock);
        while (ctx->ring_len < CHUNK_SAMPLES && !ctx->stop_requested && !ctx->cancel_requested) {
            if (total_samples == 0 && ctx->ring_len == 0) {
                int wrc = pthread_cond_timedwait(&ctx->audio_cond, &ctx->audio_lock, &no_audio_deadline);
                if (wrc == ETIMEDOUT && ctx->ring_len == 0 && !ctx->stop_requested && !ctx->cancel_requested) {
                    ctx->capturing = false;
                    timed_out = true;
                    break;
                }
            } else {
                pthread_cond_wait(&ctx->audio_cond, &ctx->audio_lock);
            }
        }
        cancel_now = (ctx->cancel_requested != 0);
        stop_now = (ctx->stop_requested != 0);
        if (!timed_out && !cancel_now && ctx->ring_len >= CHUNK_SAMPLES) {
            got = ring_pop_locked(ctx, pcm_raw, CHUNK_SAMPLES);
        } else if (!timed_out && !cancel_now && stop_now && ctx->ring_len > 0) {
            /* Drain final partial tail (< CHUNK_SAMPLES) before finalizing. */
            got = ring_pop_locked(ctx, pcm_raw, ctx->ring_len);
        }
        pthread_mutex_unlock(&ctx->audio_lock);

        if (timed_out) {
            if (!ctx->silent_stop && !cancel_now) {
                emit_kv_str("error", "message", "No audio from microphone");
                emitted_error = true;
            }
            break;
        }
        if (cancel_now) break;
        if (got == 0) {
            if (stop_now) break;
            continue;
        }

        total_samples += got;
        if (!non_zero_seen) {
            for (size_t i = 0; i < got; i++) {
                if (fabsf(pcm_raw[i]) > 1e-6f) {
                    non_zero_seen = true;
                    break;
                }
            }
        }

        for (size_t i = 0; i < got; i++) {
            float x = pcm_raw[i];
            float y = x - hp_prev_x + 0.976f * hp_prev_y;
            hp_prev_x = x;
            hp_prev_y = y;
            pcm[i] = y;
        }
        if (got == CHUNK_SAMPLES) {
            double sum_sq = 0.0;
            for (size_t i = 0; i < got; i++) {
                sum_sq += (double)pcm[i] * (double)pcm[i];
            }
            float rms = (float)sqrt(sum_sq / (double)got);
            rms_db = 20.0f * log10f(rms + 1e-6f);
            memmove(vis_buf, vis_buf + CHUNK_SAMPLES, (VIS_SAMPLES - CHUNK_SAMPLES) * sizeof(float));
            memcpy(vis_buf + (VIS_SAMPLES - CHUNK_SAMPLES), pcm, CHUNK_SAMPLES * sizeof(float));
            if (chunk_idx == 0 || (chunk_idx % 2 == 0)) {
                compute_audio_features(vis_buf, &level, NULL, bands);
                emit_audio(level, bands);
            }
            chunk_idx++;
        }

        if (!speech_started) {
            if (got == CHUNK_SAMPLES && rms_db >= SPEECH_START_DB) {
                speech_started = true;
            } else {
                if (got == CHUNK_SAMPLES) {
                    memcpy(pre_speech[pre_speech_idx], pcm, CHUNK_SAMPLES * sizeof(float));
                    pre_speech_idx = (pre_speech_idx + 1) % PRE_SPEECH_CHUNKS;
                    if (pre_speech_count < PRE_SPEECH_CHUNKS) pre_speech_count++;
                }
                continue;
            }
        }

        if (!rec) {
            bool failed = false;
            char err_copy[512] = {0};
            pthread_mutex_lock(&ctx->model_lock);
            rec = ctx->recognizer;
            if (!rec && ctx->model_failed) {
                failed = true;
                snprintf(err_copy, sizeof(err_copy), "%s", ctx->model_error);
            }
            pthread_mutex_unlock(&ctx->model_lock);

            if (failed) {
                if (!ctx->silent_stop && !ctx->cancel_requested) {
                    emit_kv_str("error", "message", err_copy[0] ? err_copy : "Model load failed");
                    emitted_error = true;
                }
                break;
            }
            if (!rec) {
                if (pre_speech_count > 0) {
                    size_t start = (pre_speech_idx + PRE_SPEECH_CHUNKS - pre_speech_count) % PRE_SPEECH_CHUNKS;
                    for (size_t k = 0; k < pre_speech_count; k++) {
                        size_t slot = (start + k) % PRE_SPEECH_CHUNKS;
                        fb_append(&prebuf, pre_speech[slot], CHUNK_SAMPLES);
                    }
                    pre_speech_count = 0;
                    pre_speech_idx = 0;
                }
                fb_append(&prebuf, pcm, got);
                continue;
            }
            stream = create_configured_stream(ctx, rec);
            if (prebuf.len > 0) {
                drain_prebuf(ctx, rec, stream, &prebuf);
                if (ctx->cancel_requested) break;
            }
        }

        if (pre_speech_count > 0) {
            size_t start = (pre_speech_idx + PRE_SPEECH_CHUNKS - pre_speech_count) % PRE_SPEECH_CHUNKS;
            for (size_t k = 0; k < pre_speech_count; k++) {
                size_t slot = (start + k) % PRE_SPEECH_CHUNKS;
                ctx->api.accept_waveform(stream, SAMPLE_RATE, pre_speech[slot], CHUNK_SAMPLES);
                while (ctx->api.is_ready(rec, stream)) {
                    ctx->api.decode(rec, stream);
                }
            }
            pre_speech_count = 0;
            pre_speech_idx = 0;
        }

        ctx->api.accept_waveform(stream, SAMPLE_RATE, pcm, (int32_t)got);
        while (ctx->api.is_ready(rec, stream)) {
            ctx->api.decode(rec, stream);
        }
        if (got == CHUNK_SAMPLES) {
            process_stream_result(ctx, rec, stream, &committed, &joined, &last_emitted);
        }
    }

    if (!emitted_error) {
        if (!ctx->cancel_requested) {
            if (total_samples >= MUTED_MIN_SAMPLES && !non_zero_seen) {
                if (!ctx->silent_stop) {
                    emit_kv_str("error", "message", "Microphone is muted or silent");
                }
                emitted_error = true;
            } else if (!speech_started || total_samples < MIN_SESSION_SAMPLES) {
                if (!ctx->silent_stop) {
                    emit_kv_str("final", "text", "");
                }
                emitted_error = true;
            }
        }
    }

    if (!emitted_error) {
        if (!ctx->cancel_requested) {
            if (!stream) {
                char err_copy[512] = {0};
                pthread_mutex_lock(&ctx->model_lock);
                while (ctx->model_loading && !ctx->cancel_requested) {
                    pthread_cond_wait(&ctx->model_cond, &ctx->model_lock);
                }
                rec = ctx->recognizer;
                if (!rec && ctx->model_failed) {
                    snprintf(err_copy, sizeof(err_copy), "%s", ctx->model_error);
                }
                pthread_mutex_unlock(&ctx->model_lock);

                if (!ctx->cancel_requested) {
                    if (!rec) {
                        if (!ctx->silent_stop) {
                            emit_kv_str("error", "message", err_copy[0] ? err_copy : "Model load failed");
                        }
                        emitted_error = true;
                    } else {
                        stream = create_configured_stream(ctx, rec);
                        if (prebuf.len > 0) {
                            drain_prebuf(ctx, rec, stream, &prebuf);
                        }
                    }
                }
            }

            if (!emitted_error && !ctx->cancel_requested && stream && rec) {
                static float tail[TAIL_PAD_SAMPLES];
                ctx->api.accept_waveform(stream, SAMPLE_RATE, tail, TAIL_PAD_SAMPLES);
                ctx->api.input_finished(stream);
                while (ctx->api.is_ready(rec, stream)) {
                    ctx->api.decode(rec, stream);
                }
                const SherpaOnnxOnlineRecognizerResult *res = ctx->api.get_result(rec, stream);
                const char *cur = (res && res->text) ? res->text : "";
                sb_join(&joined, &committed, cur);
                if (res) ctx->api.destroy_result(res);
                emit_kv_str("final", "text", sb_cstr(&joined));
            } else if (!emitted_error && ctx->cancel_requested && !ctx->silent_stop) {
                emit_raw("{\"type\":\"cancelled\"}");
            }
        } else if (!ctx->silent_stop) {
            emit_raw("{\"type\":\"cancelled\"}");
        }
    }

    if (stream) ctx->api.destroy_stream(stream);
    sb_free(&committed);
    sb_free(&joined);
    sb_free(&last_emitted);
    fb_free(&prebuf);

    pthread_mutex_lock(&ctx->model_lock);
    ctx->last_activity_ms = now_ms();
    pthread_mutex_unlock(&ctx->model_lock);

    pthread_mutex_lock(&ctx->lock);
    ctx->active = false;
    ctx->worker_done = true;
    pthread_mutex_unlock(&ctx->lock);
    return NULL;
}

static void session_start(DictationCtx *ctx) {
    reap_finished_worker(ctx);

    pthread_mutex_lock(&ctx->lock);
    if (ctx->active) {
        pthread_mutex_unlock(&ctx->lock);
        return;
    }
    bool need_reconnect = ctx->pw_needs_reconnect;
    ctx->stop_requested = 0;
    ctx->cancel_requested = 0;
    ctx->silent_stop = 0;
    ctx->worker_done = false;
    ctx->active = true;
    pthread_mutex_unlock(&ctx->lock);

    pthread_mutex_lock(&ctx->audio_lock);
    ctx->ring_head = 0;
    ctx->ring_tail = 0;
    ctx->ring_len = 0;
    ctx->capturing = true;
    pthread_mutex_unlock(&ctx->audio_lock);

    bool stream_ok = true;
    if (ctx->pw_loop) {
        pw_thread_loop_lock(ctx->pw_loop);
        if (need_reconnect || !ctx->pw_stream) {
            stream_ok = pw_connect_stream_locked(ctx, true);
        } else if (pw_stream_set_active(ctx->pw_stream, true) < 0) {
            stream_ok = pw_connect_stream_locked(ctx, true);
        }
        pw_thread_loop_unlock(ctx->pw_loop);
    } else {
        stream_ok = false;
    }

    if (!stream_ok) {
        pthread_mutex_lock(&ctx->audio_lock);
        ctx->capturing = false;
        pthread_mutex_unlock(&ctx->audio_lock);
        pthread_mutex_lock(&ctx->lock);
        ctx->active = false;
        pthread_mutex_unlock(&ctx->lock);
        emit_kv_str("error", "message", "Failed to activate PipeWire capture stream");
        return;
    }

    /* Ensure parallel lazy model loading is active before worker checks model_lock. */
    ensure_model_loading(ctx);

    pthread_mutex_lock(&ctx->lock);
    if (pthread_create(&ctx->worker, NULL, worker_thread, ctx) != 0) {
        ctx->active = false;
        pthread_mutex_unlock(&ctx->lock);
        pthread_mutex_lock(&ctx->audio_lock);
        ctx->capturing = false;
        pthread_mutex_unlock(&ctx->audio_lock);
        pw_thread_loop_lock(ctx->pw_loop);
        if (ctx->pw_stream) (void)pw_stream_set_active(ctx->pw_stream, false);
        pw_thread_loop_unlock(ctx->pw_loop);
        emit_kv_str("error", "message", "Failed to spawn audio thread");
        return;
    }
    ctx->has_worker = true;
    pthread_mutex_unlock(&ctx->lock);

    emit_raw("{\"type\":\"started\"}");
}

static void session_stop(DictationCtx *ctx, bool cancel, bool silent) {
    /* Stop accepting new samples immediately before locking pw_loop (respecting lock order). */
    pthread_mutex_lock(&ctx->audio_lock);
    ctx->capturing = false;
    pthread_mutex_unlock(&ctx->audio_lock);

    if (ctx->pw_loop) {
        pw_thread_loop_lock(ctx->pw_loop);
        if (ctx->pw_stream) (void)pw_stream_set_active(ctx->pw_stream, false);
        pw_thread_loop_unlock(ctx->pw_loop);
    }

    pthread_mutex_lock(&ctx->lock);
    if (!ctx->active && !ctx->has_worker) {
        pthread_mutex_unlock(&ctx->lock);
        if (!silent) {
            if (cancel) emit_raw("{\"type\":\"cancelled\"}");
            else emit_kv_str("final", "text", "");
        }
        return;
    }
    ctx->silent_stop = silent ? 1 : 0;
    ctx->cancel_requested = cancel ? 1 : 0;
    ctx->stop_requested = 1;
    pthread_t worker = ctx->worker;
    bool join_it = ctx->has_worker;
    ctx->has_worker = false;
    ctx->worker_done = false;
    pthread_mutex_unlock(&ctx->lock);

    pthread_mutex_lock(&ctx->audio_lock);
    pthread_cond_broadcast(&ctx->audio_cond);
    pthread_mutex_unlock(&ctx->audio_lock);

    pthread_mutex_lock(&ctx->model_lock);
    pthread_cond_broadcast(&ctx->model_cond);
    pthread_mutex_unlock(&ctx->model_lock);

    if (join_it) pthread_join(worker, NULL);
}

static volatile sig_atomic_t g_quit = 0;

static void handle_sig(int sig) {
    (void)sig;
    g_quit = 1;
}

static void dispatch_cmd(DictationCtx *ctx, const char *line) {
    if (strstr(line, "\"start\"")) {
        session_start(ctx);
    } else if (strstr(line, "\"stop\"")) {
        session_stop(ctx, false, false);
    } else if (strstr(line, "\"cancel\"")) {
        session_stop(ctx, true, false);
    } else if (strstr(line, "\"quit\"")) {
        session_stop(ctx, true, true);
        g_quit = 1;
    }
}

int main(int argc, char **argv) {
    long t0 = now_ms();
    const char *home = getenv("HOME");
    char default_model[1024];
    snprintf(
        default_model,
        sizeof(default_model),
        "%.900s/.local/share/sauce/models/sherpa-onnx-nemotron-speech-streaming-en-0.6b-80ms-int8-2026-04-25",
        home ? home : ""
    );

    const char *model_dir = default_model;
    const char *decoding_method = DEFAULT_DECODING_METHOD;
    bool explicit_method = false;
    const char *hotwords = NULL;
    float hotwords_score = 2.0f;
    const char *target_source = NULL;
    const char *language = DEFAULT_LANGUAGE;
    int beam_size = DEFAULT_BEAM_SIZE;
    int threads = DEFAULT_THREADS;
    int idle_unload_sec = DEFAULT_IDLE_UNLOAD_SEC;
    bool preload = false;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--model-dir") == 0 && i + 1 < argc) {
            model_dir = argv[++i];
        } else if (strcmp(argv[i], "--decoding-method") == 0 && i + 1 < argc) {
            const char *m = argv[++i];
            if (strcmp(m, "greedy_search") == 0 || strcmp(m, "modified_beam_search") == 0) {
                decoding_method = m;
                explicit_method = true;
            }
        } else if (strcmp(argv[i], "--beam-size") == 0 && i + 1 < argc) {
            beam_size = atoi(argv[++i]);
            if (beam_size < 1) beam_size = 1;
            if (beam_size > 16) beam_size = 16;
        } else if (strcmp(argv[i], "--hotwords") == 0 && i + 1 < argc) {
            hotwords = argv[++i];
        } else if (strcmp(argv[i], "--hotwords-score") == 0 && i + 1 < argc) {
            hotwords_score = strtof(argv[++i], NULL);
            if (hotwords_score < 0.5f) hotwords_score = 0.5f;
            if (hotwords_score > 5.0f) hotwords_score = 5.0f;
        } else if (strcmp(argv[i], "--threads") == 0 && i + 1 < argc) {
            threads = atoi(argv[++i]);
            if (threads < 1) threads = 1;
            if (threads > 64) threads = 64;
        } else if (strcmp(argv[i], "--idle-unload-sec") == 0 && i + 1 < argc) {
            idle_unload_sec = atoi(argv[++i]);
            if (idle_unload_sec < 0) idle_unload_sec = 0;
        } else if (strcmp(argv[i], "--preload") == 0) {
            preload = true;
        } else if (strcmp(argv[i], "--target-source") == 0 && i + 1 < argc) {
            target_source = argv[++i];
        } else if (strcmp(argv[i], "--language") == 0 && i + 1 < argc) {
            language = argv[++i];
        }
    }
    if (hotwords && hotwords[0] != '\0' && !explicit_method) {
        decoding_method = "modified_beam_search";
    }

    init_audio_tables();

    char err_buf[512] = {0};
    DictationCtx ctx;
    memset(&ctx, 0, sizeof(ctx));
    pthread_mutex_init(&ctx.lock, NULL);
    pthread_mutex_init(&ctx.model_lock, NULL);
    pthread_cond_init(&ctx.model_cond, NULL);
    pthread_mutex_init(&ctx.audio_lock, NULL);
    pthread_cond_init(&ctx.audio_cond, NULL);
    snprintf(ctx.decoding_method, sizeof(ctx.decoding_method), "%s", decoding_method);
    ctx.beam_size = beam_size;
    ctx.hotwords = hotwords;
    ctx.hotwords_score = hotwords_score;
    ctx.threads = threads;
    ctx.idle_unload_ms = (long)idle_unload_sec * 1000L;
    if (target_source && target_source[0] != '\0') {
        snprintf(ctx.target_source, sizeof(ctx.target_source), "%s", target_source);
    }
    if (language && language[0] != '\0') {
        snprintf(ctx.language, sizeof(ctx.language), "%s", language);
    }
    ctx.last_activity_ms = now_ms();

    ctx.ring = (float *)calloc(RING_CAP_SAMPLES, sizeof(float));
    if (!ctx.ring) {
        emit_kv_str("error", "message", "Failed to allocate audio ring buffer");
        return 1;
    }

    if (!load_sherpa_api(&ctx.api, err_buf, sizeof(err_buf))) {
        emit_kv_str("error", "message", err_buf);
        free(ctx.ring);
        return 1;
    }

    snprintf(ctx.model_dir, sizeof(ctx.model_dir), "%s", model_dir);
    if (!pick_onnx(model_dir, "encoder", ctx.encoder, sizeof(ctx.encoder)) ||
        !pick_onnx(model_dir, "decoder", ctx.decoder, sizeof(ctx.decoder)) ||
        !pick_onnx(model_dir, "joiner", ctx.joiner, sizeof(ctx.joiner))) {
        snprintf(err_buf, sizeof(err_buf), "Missing encoder/decoder/joiner .onnx in %.300s", model_dir);
        emit_kv_str("error", "message", err_buf);
        free(ctx.ring);
        return 1;
    }
    snprintf(ctx.tokens, sizeof(ctx.tokens), "%.1000s/tokens.txt", model_dir);
    struct stat st;
    if (stat(ctx.tokens, &st) != 0) {
        snprintf(err_buf, sizeof(err_buf), "Missing tokens.txt in %.300s", model_dir);
        emit_kv_str("error", "message", err_buf);
        free(ctx.ring);
        return 1;
    }

    const char *base_name = strrchr(model_dir, '/');
    base_name = base_name ? base_name + 1 : model_dir;
    snprintf(ctx.base_name, sizeof(ctx.base_name), "%.511s", base_name);

    pw_init(NULL, NULL);
    ctx.pw_loop = pw_thread_loop_new("sauce-dictation-pw", NULL);
    if (!ctx.pw_loop) {
        emit_kv_str("error", "message", "Failed to create PipeWire thread loop");
        pw_deinit();
        free(ctx.ring);
        return 1;
    }
    pw_thread_loop_lock(ctx.pw_loop);
    (void)pw_connect_stream_locked(&ctx, false);
    pw_thread_loop_unlock(ctx.pw_loop);
    if (pw_thread_loop_start(ctx.pw_loop) < 0) {
        emit_kv_str("error", "message", "Failed to start PipeWire thread loop");
        pw_thread_loop_lock(ctx.pw_loop);
        if (ctx.pw_stream) {
            pw_stream_destroy(ctx.pw_stream);
            ctx.pw_stream = NULL;
        }
        pw_thread_loop_unlock(ctx.pw_loop);
        pw_thread_loop_destroy(ctx.pw_loop);
        pw_deinit();
        free(ctx.ring);
        return 1;
    }

    signal(SIGTERM, handle_sig);
    signal(SIGINT, handle_sig);
    signal(SIGPIPE, SIG_IGN);

    emit_ready(ctx.base_name, false, now_ms() - t0);
    if (preload) {
        ensure_model_loading(&ctx);
    }

    char inbuf[4096];
    size_t inlen = 0;
    struct pollfd pfd;
    pfd.fd = STDIN_FILENO;
    pfd.events = POLLIN;

    while (!g_quit) {
        reap_finished_worker(&ctx);
        if (maybe_unload_idle_model(&ctx)) {
            g_quit = 1;
            break;
        }

        pthread_mutex_lock(&ctx.model_lock);
        bool has_model = (ctx.recognizer != NULL);
        pthread_mutex_unlock(&ctx.model_lock);

        pthread_mutex_lock(&ctx.lock);
        bool has_worker = ctx.has_worker;
        pthread_mutex_unlock(&ctx.lock);

        int timeout = ((has_model && ctx.idle_unload_ms > 0) || has_worker) ? 1000 : -1;
        int pr = poll(&pfd, 1, timeout);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) continue;

        if (pfd.revents & POLLIN) {
            ssize_t n = read(STDIN_FILENO, inbuf + inlen, sizeof(inbuf) - 1 - inlen);
            if (n < 0) {
                if (errno == EINTR || errno == EAGAIN) continue;
                break;
            }
            if (n == 0) break;
            inlen += (size_t)n;
            inbuf[inlen] = '\0';

            char *start = inbuf;
            char *nl;
            while (!g_quit && (nl = memchr(start, '\n', (size_t)(inbuf + inlen - start))) != NULL) {
                *nl = '\0';
                dispatch_cmd(&ctx, start);
                start = nl + 1;
            }
            if (start > inbuf) {
                size_t rem = (size_t)(inbuf + inlen - start);
                if (rem > 0) memmove(inbuf, start, rem);
                inlen = rem;
                inbuf[inlen] = '\0';
            } else if (inlen >= sizeof(inbuf) - 1) {
                inlen = 0;
            }
        } else if (pfd.revents & (POLLHUP | POLLERR | POLLNVAL)) {
            break;
        }
    }

    session_stop(&ctx, true, true);

    if (ctx.pw_loop) {
        pw_thread_loop_lock(ctx.pw_loop);
        if (ctx.pw_stream) {
            pw_stream_destroy(ctx.pw_stream);
            ctx.pw_stream = NULL;
        }
        pw_thread_loop_unlock(ctx.pw_loop);
        pw_thread_loop_stop(ctx.pw_loop);
        pw_thread_loop_destroy(ctx.pw_loop);
        ctx.pw_loop = NULL;
    }
    pw_deinit();

    /* Ensure any in-flight loader thread finishes before destroy/dlclose. */
    pthread_mutex_lock(&ctx.model_lock);
    bool join_loader = ctx.has_loader;
    pthread_t loader = ctx.loader;
    ctx.has_loader = false;
    pthread_mutex_unlock(&ctx.model_lock);
    if (join_loader) pthread_join(loader, NULL);

    if (ctx.recognizer) {
        ctx.api.destroy_recognizer(ctx.recognizer);
        ctx.recognizer = NULL;
    }

    if (ctx.api.sherpa_handle) dlclose(ctx.api.sherpa_handle);
    if (ctx.api.ort_handle) dlclose(ctx.api.ort_handle);
    free(ctx.ring);
    pthread_cond_destroy(&ctx.audio_cond);
    pthread_mutex_destroy(&ctx.audio_lock);
    pthread_cond_destroy(&ctx.model_cond);
    pthread_mutex_destroy(&ctx.model_lock);
    pthread_mutex_destroy(&ctx.lock);
    return 0;
}
