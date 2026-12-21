/*
 * shell-dictation — Native C streaming dictation daemon backed by libsherpa-onnx-c-api.so + PipeWire.
 *
 * - Runtime dlopen() of ~/.local/share/sauce/lib/{libonnxruntime.so,libsherpa-onnx-c-api.so}.
 * - Zero Python, zero venv, zero numpy.
 * - Instant start (<5ms): pw-cat begins streaming + emitting live 7-band waveform immediately
 *   while the ONNX model loads lazily in a parallel thread; incoming 16kHz PCM is buffered in
 *   RAM (up to 30s) and drained seamlessly once the recognizer is ready.
 * - Idle auto-unload (--idle-unload-sec, default 300s) frees ~650 MB ONNX RAM after inactivity
 *   while keeping the lightweight C helper resident.
 * - Single poll()-driven stdin loop (0 wakeups/sec when unloaded), self-pipe instant stop/cancel,
 *   reusable StrBuf/FloatBuf (zero per-frame heap churn), speech-tilted Goertzel bands.
 * - NDJSON protocol on stdin/stdout:
 *   ready, started, audio, partial, final, cancelled, unloaded, error.
 */

#define _POSIX_C_SOURCE 200809L

#include <ctype.h>
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include "sherpa_c_api.h"

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define SAMPLE_RATE 16000
#define CHUNK_SAMPLES 640 /* 40ms frames -> 25 Hz visualizer + snappy decode */
#define CHUNK_BYTES (CHUNK_SAMPLES * 2)
#define DRAIN_CHUNK_SAMPLES (CHUNK_SAMPLES * 4)
#define MAX_PREBUF_SAMPLES (SAMPLE_RATE * 30) /* 30s float32 cap (~1.9 MB) */
#define TAIL_PAD_SAMPLES 3200                 /* 0.20s zero-pad at 16kHz (>1 160ms chunk) */
#define BAND_COUNT 7
#define SUB_BINS 3
#define DEFAULT_THREADS 4
#define DEFAULT_BEAM_SIZE 4
#define DEFAULT_DECODING_METHOD "modified_beam_search"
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
static float g_window[CHUNK_SAMPLES];
static float g_goertzel_coeff[BAND_COUNT][SUB_BINS];
/* Gentle high-frequency speech tilt so upper formants (460..3800 Hz) animate evenly. */
static const float g_band_tilt_db[BAND_COUNT] = {
    0.0f, 1.5f, 3.5f, 5.5f, 7.5f, 9.5f, 11.5f
};

static void init_audio_tables(void) {
    static const float band_edges[BAND_COUNT + 1] = {
        100.0f, 165.0f, 275.0f, 460.0f, 770.0f, 1300.0f, 2200.0f, 3800.0f
    };
    for (int i = 0; i < CHUNK_SAMPLES; i++) {
        g_window[i] = 0.5f * (1.0f - cosf((2.0f * (float)M_PI * (float)i) / (float)(CHUNK_SAMPLES - 1)));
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

static void compute_audio_features(const float pcm[CHUNK_SAMPLES], float *out_level, float out_bands[BAND_COUNT]) {
    float windowed[CHUNK_SAMPLES];
    double sum_sq = 0.0;
    for (int i = 0; i < CHUNK_SAMPLES; i++) {
        float s = pcm[i];
        sum_sq += (double)s * (double)s;
        windowed[i] = s * g_window[i];
    }
    float rms = (float)sqrt(sum_sq / (double)CHUNK_SAMPLES);
    float rms_db = 20.0f * log10f(rms + 1e-6f);
    float lvl = (rms_db - (-48.0f)) / 34.0f;
    if (lvl < 0.0f) lvl = 0.0f;
    if (lvl > 1.0f) lvl = 1.0f;
    *out_level = lvl;

    const float inv_half_n = 2.0f / (float)CHUNK_SAMPLES;
    const float inv_half_n_sq = inv_half_n * inv_half_n;
    for (int b = 0; b < BAND_COUNT; b++) {
        float energy_sq = 0.0f;
        for (int k = 0; k < SUB_BINS; k++) {
            float coeff = g_goertzel_coeff[b][k];
            float q0 = 0.0f, q1 = 0.0f, q2 = 0.0f;
            for (int i = 0; i < CHUNK_SAMPLES; i++) {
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

static bool set_fd_flags(int fd) {
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) return false;
    int fdfl = fcntl(fd, F_GETFD, 0);
    if (fdfl >= 0) (void)fcntl(fd, F_SETFD, fdfl | FD_CLOEXEC);
    return true;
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
    int threads;
    long idle_unload_ms;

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

    /* Session state protected by lock. */
    pthread_mutex_t lock;
    bool active;
    bool worker_done;
    volatile sig_atomic_t stop_requested;
    volatile sig_atomic_t cancel_requested;
    volatile sig_atomic_t silent_stop;
    pid_t child_pid;
    int read_fd;
    int wake_pipe[2];
    pthread_t worker;
    bool has_worker;
} DictationCtx;

static void wake_worker(DictationCtx *ctx) {
    uint8_t b = 1;
    ssize_t r = write(ctx->wake_pipe[1], &b, 1);
    (void)r;
}

static void drain_wake_pipe(DictationCtx *ctx) {
    uint8_t buf[64];
    while (read(ctx->wake_pipe[0], buf, sizeof(buf)) > 0) {
    }
}

static void terminate_child(pid_t pid, int fd) {
    if (fd >= 0) close(fd);
    if (pid > 0) {
        kill(pid, SIGTERM);
        int status = 0;
        if (waitpid(pid, &status, WNOHANG) == pid) return;
        for (int i = 0; i < 40; i++) {
            struct timespec ts = {0, 5 * 1000 * 1000};
            nanosleep(&ts, NULL);
            pid_t r = waitpid(pid, &status, WNOHANG);
            if (r == pid || r < 0) return;
        }
        kill(pid, SIGKILL);
        waitpid(pid, &status, 0);
    }
}

static void *loader_thread(void *arg) {
    DictationCtx *ctx = (DictationCtx *)arg;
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
        cfg.hotwords_score = 1.5f;
    }
    cfg.enable_endpoint = 1;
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
    pthread_mutex_unlock(&ctx->lock);
    pthread_join(w, NULL);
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

    /*
     * Exit cleanly instead of calling destroy_recognizer() in-process: ONNX Runtime and
     * glibc heap arenas retain ~660 MB RSS (and grow ~19 MB/cycle), whereas exiting lets
     * the kernel reclaim 100% of memory and respawning this helper takes ~2.7 ms.
     */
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

    uint8_t raw_buf[CHUNK_BYTES];
    size_t filled = 0;
    float pcm[CHUNK_SAMPLES];
    float bands[BAND_COUNT];
    float level = 0.0f;
    bool emitted_error = false;
    const float inv_s16 = 1.0f / 32768.0f;
    /* 1-pole DC-blocking high-pass (~60 Hz @ 16 kHz) removes DC offset, fan rumble, and desk thumps. */
    float hp_prev_x = 0.0f;
    float hp_prev_y = 0.0f;

    struct pollfd pfds[2];
    pfds[0].fd = ctx->read_fd;
    pfds[0].events = POLLIN;
    pfds[1].fd = ctx->wake_pipe[0];
    pfds[1].events = POLLIN;

    while (!ctx->stop_requested) {
        int pr = poll(pfds, 2, -1);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pfds[1].revents & (POLLIN | POLLHUP | POLLERR)) break;
        if (ctx->stop_requested) break;

        if (pfds[0].revents & POLLIN) {
            ssize_t n = read(ctx->read_fd, raw_buf + filled, CHUNK_BYTES - filled);
            if (n < 0) {
                if (errno == EINTR) continue;
                break;
            }
            if (n == 0) break;
            filled += (size_t)n;
            if (filled < CHUNK_BYTES) continue;
            filled = 0;

            const int16_t *s16 = (const int16_t *)raw_buf;
            for (int i = 0; i < CHUNK_SAMPLES; i++) {
                float x = (float)s16[i] * inv_s16;
                float y = x - hp_prev_x + 0.976f * hp_prev_y;
                hp_prev_x = x;
                hp_prev_y = y;
                pcm[i] = y;
            }
            compute_audio_features(pcm, &level, bands);
            emit_audio(level, bands);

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
                    fb_append(&prebuf, pcm, CHUNK_SAMPLES);
                    continue;
                }
                stream = ctx->api.create_stream(rec);
                if (prebuf.len > 0) {
                    drain_prebuf(ctx, rec, stream, &prebuf);
                    if (ctx->cancel_requested) break;
                }
            }

            ctx->api.accept_waveform(stream, SAMPLE_RATE, pcm, CHUNK_SAMPLES);
            while (ctx->api.is_ready(rec, stream)) {
                ctx->api.decode(rec, stream);
            }
            process_stream_result(ctx, rec, stream, &committed, &joined, &last_emitted);
        } else if (pfds[0].revents & (POLLHUP | POLLERR | POLLNVAL)) {
            break;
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
                        stream = ctx->api.create_stream(rec);
                        if (prebuf.len > 0) {
                            drain_prebuf(ctx, rec, stream, &prebuf);
                        }
                    }
                }
            }

            if (!emitted_error && !ctx->cancel_requested && stream && rec) {
                if (filled >= 2) {
                    int rem_samples = (int)(filled / 2);
                    const int16_t *s16 = (const int16_t *)raw_buf;
                    for (int i = 0; i < rem_samples; i++) {
                        float x = (float)s16[i] * inv_s16;
                        float y = x - hp_prev_x + 0.976f * hp_prev_y;
                        hp_prev_x = x;
                        hp_prev_y = y;
                        pcm[i] = y;
                    }
                    ctx->api.accept_waveform(stream, SAMPLE_RATE, pcm, rem_samples);
                }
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
    pid_t pid = ctx->child_pid;
    int fd = ctx->read_fd;
    ctx->child_pid = -1;
    ctx->read_fd = -1;
    ctx->active = false;
    ctx->worker_done = true;
    pthread_mutex_unlock(&ctx->lock);

    terminate_child(pid, fd);
    return NULL;
}

static void session_start(DictationCtx *ctx) {
    reap_finished_worker(ctx);

    pthread_mutex_lock(&ctx->lock);
    if (ctx->active) {
        pthread_mutex_unlock(&ctx->lock);
        return;
    }

    drain_wake_pipe(ctx);

    int fds[2];
    if (pipe(fds) != 0) {
        pthread_mutex_unlock(&ctx->lock);
        emit_kv_str("error", "message", "Failed to create audio pipe");
        return;
    }

    pid_t pid = fork();
    if (pid < 0) {
        close(fds[0]);
        close(fds[1]);
        pthread_mutex_unlock(&ctx->lock);
        emit_kv_str("error", "message", "Failed to fork pw-cat");
        return;
    }
    if (pid == 0) {
        close(fds[0]);
        close(ctx->wake_pipe[0]);
        close(ctx->wake_pipe[1]);
        dup2(fds[1], STDOUT_FILENO);
        close(fds[1]);
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDERR_FILENO);
            close(devnull);
        }
        setenv("PIPEWIRE_LATENCY", "320/16000", 1);
        char *argv[] = {
            "pw-cat",
            "--record",
            "--raw",
            "--format=s16",
            "--rate=16000",
            "--channels=1",
            "--latency=20ms",
            "-",
            NULL
        };
        execvp("pw-cat", argv);
        _exit(127);
    }
    close(fds[1]);

    ctx->child_pid = pid;
    ctx->read_fd = fds[0];
    ctx->stop_requested = 0;
    ctx->cancel_requested = 0;
    ctx->silent_stop = 0;
    ctx->worker_done = false;
    ctx->active = true;
    pthread_mutex_unlock(&ctx->lock);

    /* Ensure parallel lazy model loading is active before worker checks model_lock. */
    ensure_model_loading(ctx);

    pthread_mutex_lock(&ctx->lock);
    if (pthread_create(&ctx->worker, NULL, worker_thread, ctx) != 0) {
        ctx->active = false;
        ctx->child_pid = -1;
        ctx->read_fd = -1;
        pthread_mutex_unlock(&ctx->lock);
        terminate_child(pid, fds[0]);
        emit_kv_str("error", "message", "Failed to spawn audio thread");
        return;
    }
    ctx->has_worker = true;
    pthread_mutex_unlock(&ctx->lock);

    emit_raw("{\"type\":\"started\"}");
}

static void session_stop(DictationCtx *ctx, bool cancel, bool silent) {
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

    wake_worker(ctx);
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
        "%.900s/.local/share/sauce/models/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-160ms-int8-2026-06-11",
        home ? home : ""
    );

    const char *model_dir = default_model;
    const char *decoding_method = DEFAULT_DECODING_METHOD;
    const char *hotwords = NULL;
    int beam_size = DEFAULT_BEAM_SIZE;
    int threads = DEFAULT_THREADS;
    int idle_unload_sec = DEFAULT_IDLE_UNLOAD_SEC;

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--model-dir") == 0 && i + 1 < argc) {
            model_dir = argv[++i];
        } else if (strcmp(argv[i], "--decoding-method") == 0 && i + 1 < argc) {
            const char *m = argv[++i];
            if (strcmp(m, "greedy_search") == 0 || strcmp(m, "modified_beam_search") == 0) {
                decoding_method = m;
            }
        } else if (strcmp(argv[i], "--beam-size") == 0 && i + 1 < argc) {
            beam_size = atoi(argv[++i]);
            if (beam_size < 1) beam_size = 1;
            if (beam_size > 16) beam_size = 16;
        } else if (strcmp(argv[i], "--hotwords") == 0 && i + 1 < argc) {
            hotwords = argv[++i];
        } else if (strcmp(argv[i], "--threads") == 0 && i + 1 < argc) {
            threads = atoi(argv[++i]);
            if (threads < 1) threads = 1;
            if (threads > 64) threads = 64;
        } else if (strcmp(argv[i], "--idle-unload-sec") == 0 && i + 1 < argc) {
            idle_unload_sec = atoi(argv[++i]);
            if (idle_unload_sec < 0) idle_unload_sec = 0;
        }
    }

    init_audio_tables();

    char err_buf[512] = {0};
    DictationCtx ctx;
    memset(&ctx, 0, sizeof(ctx));
    pthread_mutex_init(&ctx.lock, NULL);
    pthread_mutex_init(&ctx.model_lock, NULL);
    pthread_cond_init(&ctx.model_cond, NULL);
    ctx.child_pid = -1;
    ctx.read_fd = -1;
    ctx.wake_pipe[0] = -1;
    ctx.wake_pipe[1] = -1;
    snprintf(ctx.decoding_method, sizeof(ctx.decoding_method), "%s", decoding_method);
    ctx.beam_size = beam_size;
    ctx.hotwords = hotwords;
    ctx.threads = threads;
    ctx.idle_unload_ms = (long)idle_unload_sec * 1000L;
    ctx.last_activity_ms = now_ms();

    if (pipe(ctx.wake_pipe) != 0 || !set_fd_flags(ctx.wake_pipe[0]) || !set_fd_flags(ctx.wake_pipe[1])) {
        emit_kv_str("error", "message", "Failed to create wake pipe");
        return 1;
    }

    if (!load_sherpa_api(&ctx.api, err_buf, sizeof(err_buf))) {
        emit_kv_str("error", "message", err_buf);
        return 1;
    }

    snprintf(ctx.model_dir, sizeof(ctx.model_dir), "%s", model_dir);
    if (!pick_onnx(model_dir, "encoder", ctx.encoder, sizeof(ctx.encoder)) ||
        !pick_onnx(model_dir, "decoder", ctx.decoder, sizeof(ctx.decoder)) ||
        !pick_onnx(model_dir, "joiner", ctx.joiner, sizeof(ctx.joiner))) {
        snprintf(err_buf, sizeof(err_buf), "Missing encoder/decoder/joiner .onnx in %.300s", model_dir);
        emit_kv_str("error", "message", err_buf);
        return 1;
    }
    snprintf(ctx.tokens, sizeof(ctx.tokens), "%.1000s/tokens.txt", model_dir);
    struct stat st;
    if (stat(ctx.tokens, &st) != 0) {
        snprintf(err_buf, sizeof(err_buf), "Missing tokens.txt in %.300s", model_dir);
        emit_kv_str("error", "message", err_buf);
        return 1;
    }

    const char *base_name = strrchr(model_dir, '/');
    base_name = base_name ? base_name + 1 : model_dir;
    snprintf(ctx.base_name, sizeof(ctx.base_name), "%.511s", base_name);

    signal(SIGTERM, handle_sig);
    signal(SIGINT, handle_sig);
    signal(SIGPIPE, SIG_IGN);

    emit_ready(ctx.base_name, false, now_ms() - t0);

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

    close(ctx.wake_pipe[0]);
    close(ctx.wake_pipe[1]);
    if (ctx.api.sherpa_handle) dlclose(ctx.api.sherpa_handle);
    if (ctx.api.ort_handle) dlclose(ctx.api.ort_handle);
    pthread_cond_destroy(&ctx.model_cond);
    pthread_mutex_destroy(&ctx.model_lock);
    pthread_mutex_destroy(&ctx.lock);
    return 0;
}
