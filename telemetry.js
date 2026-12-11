// Diagnostic telemetry for Sendspin Cinema.
// Only active when "Send diagnostics" is enabled in the settings. Events are batched and POSTed
// once per second to tools/diag-server.mjs on a laptop; the response can carry whitelisted
// commands so experiments can run without publishing a new version.
// Kept compatible with older TV Chromium builds (no ||=, ??=, Array.prototype.at, etc.).

export const DIAG_DEFAULT_PORT = 8930;
export const DIAG_OPTION_KEYS = ['codecs', 'correctionMode', 'syncDelay', 'outputLatencyComp', 'outputMode', 'bufferCapacity', 'scheduleHorizon', 'latencyHint', 'coalesceMs', 'animations'];

const FLUSH_INTERVAL_MS = 1000;
const SNAPSHOT_INTERVAL_MS = 1000;
const MAX_QUEUE = 6000;
const MAX_BATCH = 500;
const MAX_STRING = 4000;
const CONSOLE_LIMIT_PER_SEC = 80;
const DETAILED_CHUNKS_PER_STREAM = 12;
const TRACE_MS = 5000;
const SLOW_COOLDOWN_MS = 30000;
// Frame-time histogram buckets (ms): <=20 (60 fps), <=34 (30 fps), <=50, <=100, >100.
const FRAME_BUCKETS = [20, 34, 50, 100];

function now() { return performance.now(); }

function truncate(text, max) {
    max = max || MAX_STRING;
    return text.length > max ? text.slice(0, max) + `…(+${text.length - max})` : text;
}

function safeValue(value, depth) {
    depth = depth || 0;
    if (value === null || value === undefined) return value;
    const type = typeof value;
    if (type === 'string') return truncate(value);
    if (type === 'number' || type === 'boolean') return value;
    if (type === 'bigint') return value.toString();
    if (type === 'function') return '[function]';
    if (value instanceof Error || (value && value.stack && value.message)) {
        return { name: value.name, message: value.message, stack: truncate(String(value.stack || ''), 2000) };
    }
    if (typeof Event !== 'undefined' && value instanceof Event) {
        return { event: value.type, target: value.target && value.target.constructor ? value.target.constructor.name : undefined };
    }
    if (value instanceof ArrayBuffer) return `[ArrayBuffer ${value.byteLength}]`;
    if (ArrayBuffer.isView && ArrayBuffer.isView(value)) return `[${value.constructor.name} ${value.length}]`;
    if (depth > 4) return '[depth]';
    if (Array.isArray(value)) return value.slice(0, 50).map(v => safeValue(v, depth + 1));
    const out = {};
    let n = 0;
    for (const key in value) {
        if (n++ > 60) { out['…'] = 'truncated'; break; }
        try { out[key] = safeValue(value[key], depth + 1); } catch (e) { out[key] = '[unreadable]'; }
    }
    return out;
}

function round(value, digits) {
    if (typeof value !== 'number' || !isFinite(value)) return value;
    const f = Math.pow(10, digits || 0);
    return Math.round(value * f) / f;
}

function makeStats() {
    return { n: 0, min: Infinity, max: -Infinity, sum: 0 };
}
function addStat(stat, value) {
    if (typeof value !== 'number' || !isFinite(value)) return;
    stat.n++; stat.sum += value;
    if (value < stat.min) stat.min = value;
    if (value > stat.max) stat.max = value;
}
function readStat(stat) {
    return stat.n ? { n: stat.n, min: round(stat.min, 1), avg: round(stat.sum / stat.n, 1), max: round(stat.max, 1) } : { n: 0 };
}

export function readDiagOptions() {
    const opts = {};
    DIAG_OPTION_KEYS.forEach(key => {
        try {
            const value = localStorage.getItem('diag_opt_' + key);
            if (value !== null && value !== '') opts[key] = value;
        } catch (e) { /* storage unavailable */ }
    });
    return opts;
}

export function createTelemetry(config) {
    const host = config.host;
    const port = config.port || DIAG_DEFAULT_PORT;
    const urlHost = host.indexOf(':') !== -1 && host[0] !== '[' ? `[${host}]` : host;
    const endpoint = `http://${urlHost}:${port}/t`;
    const session = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + '-' + Math.random().toString(36).slice(2, 6);
    const onStatus = config.onStatus || function () {};

    let seq = 0;
    let queue = [];
    let droppedEvents = 0;
    let sending = false;
    let sentOk = 0;
    let sendFail = 0;
    let lastError = null;
    let player = null;
    let verbose = false;
    let consoleBudget = CONSOLE_LIMIT_PER_SEC;
    let consoleSuppressed = 0;

    const counters = { rx: {}, tx: {}, rxBinary: 0, rxBinaryBytes: 0, wsOpen: 0, wsClose: 0, wsError: 0, timeRtt: makeStats() };
    let chunkWindow = null;
    let chunksSinceStreamStart = 0;
    let lastClientState = '';
    let lastDiag = null;
    let analyser = null;
    let analyserBuffer = null;
    let analyserContext = null;
    let peakSinceSnap = 0;
    let lastChunkAt = 0;
    let lastClock = null;
    let lastHeapMB = null;

    // ---------- main-thread / rendering performance ----------
    // Event-loop lag shows JS stalls (audio scheduling, GC); rAF frame times show UI stutter;
    // long tasks (if supported) name the blocking work. Key presses are timed until the next frame,
    // CSS transitions are timed with the frames they got, and DOM mutations are counted.
    let perf = null;
    let totalFrames = 0;
    let pendingKeyAt = 0;
    let trace = null;
    const activeTransitions = {};
    function resetPerf() {
        perf = {
            lagMaxMs: 0, lagOver50: 0, lagSumMs: 0, frames: 0, worstFrameMs: 0, framesOver50: 0, hist: [0, 0, 0, 0, 0],
            longTasks: 0, longTaskMs: 0, longTaskMaxMs: 0, keyToFrame: makeStats(), mutations: 0, selfMs: 0,
        };
    }
    resetPerf();
    function timed(fn) {
        const started = now();
        try { return fn(); } finally { perf.selfMs += now() - started; }
    }
    function startPerfMonitor() {
        let expected = now() + 50;
        setInterval(() => {
            const t = now();
            const lag = t - expected;
            if (lag > 0) perf.lagSumMs += lag;
            if (lag > perf.lagMaxMs) perf.lagMaxMs = lag;
            if (lag > 50) perf.lagOver50++;
            if (trace && lag > 8) trace.lags.push([Math.round(t - trace.start), Math.round(lag)]);
            expected = t + 50;
        }, 50);
        let last = 0;
        const frame = (ts) => {
            totalFrames++;
            if (last) {
                const dt = ts - last;
                perf.frames++;
                if (dt > perf.worstFrameMs) perf.worstFrameMs = dt;
                if (dt > 50) perf.framesOver50++;
                let b = 0;
                while (b < FRAME_BUCKETS.length && dt > FRAME_BUCKETS[b]) b++;
                perf.hist[b]++;
                for (const key in activeTransitions) {
                    if (dt > activeTransitions[key].worst) activeTransitions[key].worst = dt;
                }
                if (trace) trace.frames.push(Math.round(dt));
            }
            if (pendingKeyAt) {
                addStat(perf.keyToFrame, now() - pendingKeyAt);
                pendingKeyAt = 0;
            }
            last = ts;
            requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
        window.addEventListener('keydown', () => { if (!pendingKeyAt) pendingKeyAt = now(); }, true);
        try {
            if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes && PerformanceObserver.supportedEntryTypes.indexOf('longtask') !== -1) {
                new PerformanceObserver(list => {
                    list.getEntries().forEach(entry => {
                        perf.longTasks++;
                        perf.longTaskMs += entry.duration;
                        if (entry.duration > perf.longTaskMaxMs) perf.longTaskMaxMs = entry.duration;
                        if (trace) trace.longTasks.push([Math.round(entry.startTime - trace.start), Math.round(entry.duration)]);
                        if (entry.duration > 200) emit('longtask', { ms: Math.round(entry.duration), name: entry.name });
                    });
                }).observe({ entryTypes: ['longtask'] });
            }
        } catch (e) { /* not supported */ }
        try {
            const badge = document.getElementById('diag-badge');
            new MutationObserver(list => {
                for (let i = 0; i < list.length; i++) {
                    const target = list[i].target;
                    if (badge && (target === badge || (target.parentNode === badge))) continue;
                    perf.mutations++;
                }
            }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        } catch (e) { /* not supported */ }
        const transitionName = (e) => {
            const el = e.target;
            const id = el && (el.id || (typeof el.className === 'string' && el.className.split(' ')[0]) || el.tagName);
            return id + ':' + e.propertyName;
        };
        document.addEventListener('transitionstart', e => {
            activeTransitions[transitionName(e)] = { at: now(), frames: totalFrames, worst: 0 };
        });
        const finishTransition = (e, cancelled) => {
            const key = transitionName(e);
            const info = activeTransitions[key];
            if (!info) return;
            delete activeTransitions[key];
            const ms = now() - info.at;
            const frames = totalFrames - info.frames;
            emit('ui', { transition: key, ms: Math.round(ms), planned: Math.round((e.elapsedTime || 0) * 1000), frames: frames, fps: ms > 0 ? round(frames * 1000 / ms, 0) : null, worstFrameMs: Math.round(info.worst), cancelled: cancelled || undefined });
        };
        document.addEventListener('transitionend', e => finishTransition(e, false));
        document.addEventListener('transitioncancel', e => finishTransition(e, true));
    }

    // ---------- slow detection and short high-resolution traces ----------
    let lastSlowAt = -Infinity;
    function startTrace(ms, reason) {
        if (trace) return;
        trace = { start: now(), reason: reason, frames: [], lags: [], longTasks: [], chunkGaps: [], samples: [] };
        const sampler = setInterval(() => {
            if (!trace) return;
            const ap = player && player.audioProcessor;
            const ctx = ap && ap.audioContext;
            trace.samples.push([
                Math.round(now() - trace.start),
                ctx ? Math.round(ap.getScheduledAheadSec(ctx.currentTime) * 1000) : null,
                ap ? ap.audioBufferQueue.length : null,
                ap ? ap.scheduledSources.length : null,
            ]);
        }, 100);
        setTimeout(() => {
            clearInterval(sampler);
            const done = trace;
            trace = null;
            emit('trace', {
                reason: done.reason, ms: Math.round(now() - done.start),
                frames: done.frames, lags: done.lags, longTasks: done.longTasks, chunkGaps: done.chunkGaps,
                samples: done.samples, sampleFields: ['t', 'aheadMs', 'queue', 'scheduledSources'],
            });
        }, ms || TRACE_MS);
    }
    function checkSlow(snap) {
        const reasons = [];
        const p = snap.perf;
        if (!document.hidden) {
            if (p.fps && p.fps < 40) reasons.push('fps ' + p.fps);
            if (p.worstFrameMs > 100) reasons.push('frame ' + p.worstFrameMs + 'ms');
        }
        if (p.lagMaxMs > 100) reasons.push('lag ' + p.lagMaxMs + 'ms');
        if (p.longTaskMaxMs > 100) reasons.push('longtask ' + p.longTaskMaxMs + 'ms');
        if (snap.ctx && typeof snap.ctx.clockRatio === 'number' && snap.ctx.clockRatio < 0.985) reasons.push('audio clock ' + snap.ctx.clockRatio);
        const dd = snap.diagDelta || {};
        if (dd.underruns > 0) reasons.push('underrun ' + dd.underruns);
        if (dd.droppedLate > 0) reasons.push('dropped ' + dd.droppedLate);
        if ((dd.hardResyncError || 0) + (dd.hardResyncGap || 0) > 0) reasons.push('resync ' + ((dd.hardResyncError || 0) + (dd.hardResyncGap || 0)));
        if (snap.audioPerf && snap.audioPerf.endedLateMaxMs > 150) reasons.push('late events ' + snap.audioPerf.endedLateMaxMs + 'ms');
        if (snap.chunks && snap.chunks.gapMs && snap.chunks.gapMs.max > 500) reasons.push('network gap ' + snap.chunks.gapMs.max + 'ms');
        if (!reasons.length) return;
        const t = now();
        if (t - lastSlowAt < SLOW_COOLDOWN_MS) return;
        lastSlowAt = t;
        emit('slow', { reasons: reasons, perf: p, audioPerf: snap.audioPerf, sched: snap.sched, ctx: snap.ctx, ui: snap.ui });
        startTrace(TRACE_MS, reasons.join(', '));
    }

    function cpuBenchmark() {
        // Fixed workloads so TVs (and runs) can be compared: float math, typed-array writes, DOM style read.
        const t0 = now();
        let x = 0;
        for (let i = 0; i < 1000000; i++) x += Math.sqrt(i) * 1.0001;
        const t1 = now();
        const arr = new Float32Array(1 << 19);
        for (let i = 0; i < arr.length; i++) arr[i] = i * 0.5;
        const t2 = now();
        let objs = [];
        for (let i = 0; i < 100000; i++) objs.push({ i: i, v: i * 2 });
        objs = null;
        const t3 = now();
        emit('bench', { mathMs: round(t1 - t0, 1), typedArrayMs: round(t2 - t1, 1), allocMs: round(t3 - t2, 1), check: x > 0 });
    }

    function resetChunkWindow() {
        chunkWindow = { count: 0, bytes: 0, types: {}, leadMs: makeStats(), decodeMs: makeStats(), durationMs: makeStats(), gapMs: makeStats(), notSynced: 0 };
    }
    resetChunkWindow();

    function emit(type, data) {
        queue.push({ seq: ++seq, t: Math.round(now()), wall: Date.now(), type: type, data: data });
        if (queue.length > MAX_QUEUE) {
            queue.shift();
            droppedEvents++;
        }
    }

    function flush() {
        if (sending || queue.length === 0) return;
        sending = true;
        const batch = queue.splice(0, MAX_BATCH);
        const body = timed(() => JSON.stringify({ session: session, device: config.device, dropped: droppedEvents, events: batch }));
        let controller = null;
        let timer = null;
        if (typeof AbortController !== 'undefined') {
            controller = new AbortController();
            timer = setTimeout(() => controller.abort(), 4000);
        }
        // text/plain keeps this a "simple" CORS request (no preflight).
        fetch(endpoint, { method: 'POST', body: body, headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, signal: controller ? controller.signal : undefined })
            .then(res => res.ok ? res.json() : Promise.reject(new Error('HTTP ' + res.status)))
            .then(reply => {
                sentOk++;
                lastError = null;
                onStatus({ ok: true, sentOk: sentOk, sendFail: sendFail, endpoint: endpoint, session: session });
                if (reply && Array.isArray(reply.commands)) reply.commands.forEach(runCommand);
            })
            .catch(error => {
                sendFail++;
                lastError = String(error && error.message || error);
                // Put the batch back (oldest first) so nothing is lost while the laptop is unreachable.
                queue = batch.concat(queue);
                if (queue.length > MAX_QUEUE) {
                    droppedEvents += queue.length - MAX_QUEUE;
                    queue = queue.slice(queue.length - MAX_QUEUE);
                }
                onStatus({ ok: false, error: lastError, sentOk: sentOk, sendFail: sendFail, endpoint: endpoint, session: session });
            })
            .then(() => {
                if (timer) clearTimeout(timer);
                sending = false;
            });
    }

    // ---------- console / errors ----------
    function hookConsole() {
        ['log', 'info', 'warn', 'error', 'debug'].forEach(level => {
            const original = console[level];
            if (typeof original !== 'function') return;
            console[level] = function () {
                try {
                    if (consoleBudget > 0) {
                        consoleBudget--;
                        const args = Array.prototype.slice.call(arguments).map(a => safeValue(a));
                        emit('console', { level: level, args: args });
                    } else {
                        consoleSuppressed++;
                    }
                } catch (e) { /* never break logging */ }
                return original.apply(console, arguments);
            };
        });
        setInterval(() => {
            if (consoleSuppressed) emit('console', { level: 'meta', args: [`${consoleSuppressed} console messages suppressed (rate limit)`] });
            consoleSuppressed = 0;
            consoleBudget = CONSOLE_LIMIT_PER_SEC;
        }, 1000);

        window.addEventListener('error', e => emit('error', {
            kind: 'window.error', message: e.message, source: e.filename, line: e.lineno, col: e.colno, error: safeValue(e.error)
        }));
        window.addEventListener('unhandledrejection', e => emit('error', { kind: 'unhandledrejection', reason: safeValue(e.reason) }));
        document.addEventListener('visibilitychange', () => emit('page', { visibility: document.visibilityState, hidden: document.hidden }));
        window.addEventListener('pagehide', () => { emit('page', { event: 'pagehide' }); flush(); });
        window.addEventListener('online', () => emit('page', { event: 'online' }));
        window.addEventListener('offline', () => emit('page', { event: 'offline' }));
    }

    // ---------- environment ----------
    function collectEnvironment(extra) {
        const env = {
            href: location.href,
            userAgent: navigator.userAgent,
            platform: navigator.platform,
            languages: navigator.languages,
            hardwareConcurrency: navigator.hardwareConcurrency,
            deviceMemory: navigator.deviceMemory,
            online: navigator.onLine,
            screen: { w: screen.width, h: screen.height, iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio },
            isSecureContext: window.isSecureContext,
            timeOrigin: performance.timeOrigin,
            wallClock: Date.now(),
            tzOffsetMin: new Date().getTimezoneOffset(),
            features: {
                AudioContext: typeof window.AudioContext,
                webkitAudioContext: typeof window.webkitAudioContext,
                AudioDecoder: typeof window.AudioDecoder,
                AudioWorkletNode: typeof window.AudioWorkletNode,
                WebAssembly: typeof window.WebAssembly,
                BigInt: typeof window.BigInt,
                getBigInt64: typeof DataView.prototype.getBigInt64,
                mediaSession: !!navigator.mediaSession,
                AbortController: typeof window.AbortController,
                getOutputTimestamp: typeof (window.AudioContext && AudioContext.prototype.getOutputTimestamp),
                outputLatency: window.AudioContext ? ('outputLatency' in AudioContext.prototype) : false,
                baseLatency: window.AudioContext ? ('baseLatency' in AudioContext.prototype) : false,
            },
            tizen: {},
            storage: {},
        };
        try {
            if (window.tizen && tizen.systeminfo) {
                env.tizen.platformVersion = tizen.systeminfo.getCapability('http://tizen.org/feature/platform.version');
                env.tizen.webApiVersion = tizen.systeminfo.getCapability('http://tizen.org/feature/platform.web.api.version');
            }
        } catch (e) { env.tizen.systeminfoError = String(e); }
        try {
            if (window.webapis && webapis.productinfo) {
                env.tizen.model = webapis.productinfo.getModel();
                env.tizen.modelCode = webapis.productinfo.getModelCode && webapis.productinfo.getModelCode();
                env.tizen.firmware = webapis.productinfo.getFirmware();
            }
        } catch (e) { env.tizen.productinfoError = String(e); }
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                env.storage[key] = truncate(String(localStorage.getItem(key)), 200);
            }
        } catch (e) { env.storage = 'unavailable: ' + e; }
        try {
            const probe = document.createElement('audio');
            env.mediaCanPlay = {
                flac: probe.canPlayType('audio/flac'),
                ogg_opus: probe.canPlayType('audio/ogg; codecs="opus"'),
                webm_opus: probe.canPlayType('audio/webm; codecs="opus"'),
                wav: probe.canPlayType('audio/wav'),
            };
        } catch (e) { /* ignore */ }
        try {
            const canvas = document.createElement('canvas');
            const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
            if (gl) {
                const info = gl.getExtension('WEBGL_debug_renderer_info');
                env.gpu = {
                    vendor: gl.getParameter(info ? info.UNMASKED_VENDOR_WEBGL : gl.VENDOR),
                    renderer: gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER),
                    maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE),
                };
                const lose = gl.getExtension('WEBGL_lose_context');
                if (lose) lose.loseContext();
            }
        } catch (e) { env.gpuError = String(e); }
        try { env.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { /* ignore */ }
        if (extra) Object.keys(extra).forEach(k => { env[k] = extra[k]; });
        if (player) {
            try { env.supportedFormats = player.protocolHandler.getSupportedFormats(); } catch (e) { env.supportedFormatsError = String(e); }
            try { env.browserCodecs = Array.from(player.protocolHandler.getBrowserSupportedCodecs()); } catch (e) { /* ignore */ }
            env.outputMode = player.audioProcessor.outputMode;
            env.correctionMode = player.audioProcessor.correctionMode;
            env.syncDelayMs = player.audioProcessor.syncDelayMs;
            env.useNativeOpus = player.audioProcessor.useNativeOpus;
            env.latencyHint = player.audioProcessor.latencyHint;
            env.pcmCoalesceMs = player.audioProcessor.pcmCoalesceUs / 1000;
            env.scheduleHorizonSec = player.audioProcessor.maxScheduleHorizonSec;
        }
        return env;
    }

    // ---------- audio level ----------
    function ensureAnalyser() {
        const ap = player && player.audioProcessor;
        if (!ap || !ap.audioContext || !ap.gainNode) return;
        if (analyserContext === ap.audioContext) return;
        try {
            const ctx = ap.audioContext;
            analyser = ctx.createAnalyser();
            analyser.fftSize = 2048;
            const mute = ctx.createGain();
            mute.gain.value = 0;
            ap.gainNode.connect(analyser);
            analyser.connect(mute);
            mute.connect(ctx.destination);
            analyserBuffer = new Float32Array(analyser.fftSize);
            analyserContext = ctx;
        } catch (e) {
            emit('error', { kind: 'analyser', error: safeValue(e) });
        }
    }

    function measureLevel() {
        if (!analyser || !analyserBuffer) return null;
        try {
            analyser.getFloatTimeDomainData(analyserBuffer);
            let sum = 0, peak = 0;
            for (let i = 0; i < analyserBuffer.length; i++) {
                const v = analyserBuffer[i];
                sum += v * v;
                const a = v < 0 ? -v : v;
                if (a > peak) peak = a;
            }
            return { rms: round(Math.sqrt(sum / analyserBuffer.length), 4), peak: round(peak, 4) };
        } catch (e) { return { error: String(e) }; }
    }

    // ---------- snapshot ----------
    function diffCounters(current, previous) {
        const out = {};
        Object.keys(current).forEach(key => {
            const value = current[key];
            if (typeof value === 'number') out[key] = previous && typeof previous[key] === 'number' ? value - previous[key] : value;
        });
        return out;
    }

    function snapshot(reason) {
        timed(() => snapshotInner(reason));
    }

    function snapshotInner(reason) {
        const snap = { reason: reason || 'interval', queueOut: queue.length, droppedEvents: droppedEvents, sentOk: sentOk, sendFail: sendFail };
        snap.perf = {
            lagMaxMs: round(perf.lagMaxMs, 0), lagOver50: perf.lagOver50, lagSumMs: round(perf.lagSumMs, 0),
            fps: perf.frames, worstFrameMs: round(perf.worstFrameMs, 0), framesOver50: perf.framesOver50, frameHist: perf.hist,
            longTasks: perf.longTasks, longTaskMs: round(perf.longTaskMs, 0), longTaskMaxMs: round(perf.longTaskMaxMs, 0),
            keyToFrameMs: readStat(perf.keyToFrame), mutations: perf.mutations, selfMs: round(perf.selfMs, 1),
        };
        resetPerf();
        if (!player) { emit('snap', snap); checkSlow(snap); return; }
        const ap = player.audioProcessor;
        const sm = player.stateManager;
        const tf = player.timeFilter;
        const ctx = ap.audioContext;
        ensureAnalyser();
        snap.ws = { connected: player.wsManager.isConnected(), readyState: player.wsManager.getReadyState() };
        snap.player = {
            isPlaying: sm.isPlaying, playerState: sm.playerState, volume: sm.volume, muted: sm.muted,
            generation: sm.streamGeneration, needsActivation: player.audioNeedsActivation,
        };
        const format = sm.currentStreamFormat;
        snap.format = format ? { codec: format.codec, sample_rate: format.sample_rate, channels: format.channels, bit_depth: format.bit_depth, header: format.codec_header ? format.codec_header.length : 0 } : null;
        if (ctx) {
            snap.ctx = {
                state: ctx.state, currentTime: round(ctx.currentTime, 3), sampleRate: ctx.sampleRate,
                baseLatencyMs: round((ctx.baseLatency || 0) * 1000, 1), outputLatencyMs: round((ctx.outputLatency || 0) * 1000, 1),
                gain: ap.gainNode ? round(ap.gainNode.gain.value, 3) : null,
            };
            // Audio clock health: how much audio time passed per wall-clock second. Below ~0.985 means the
            // audio thread is stalling (audible glitches) even if the scheduling looks fine.
            let clockCtx = ctx.currentTime, clockPerf = now();
            try {
                if (ctx.getOutputTimestamp) {
                    const ts = ctx.getOutputTimestamp();
                    snap.ctx.outCtxTime = round(ts.contextTime, 3);
                    snap.ctx.outPerfLagMs = round(now() - ts.performanceTime, 1);
                    if (ts.performanceTime > 0) { clockCtx = ts.contextTime; clockPerf = ts.performanceTime; }
                }
            } catch (e) { /* ignore */ }
            if (lastClock && lastClock.ctx === ctx && ctx.state === 'running' && lastClock.state === 'running' && clockPerf > lastClock.perf) {
                const wallMs = clockPerf - lastClock.perf;
                const audioMs = (clockCtx - lastClock.time) * 1000;
                snap.ctx.clockRatio = round(audioMs / wallMs, 4);
                snap.ctx.clockLostMs = round(wallMs - audioMs, 1);
            }
            lastClock = { ctx: ctx, time: clockCtx, perf: clockPerf, state: ctx.state };
            snap.ctx.latencyHint = ap.latencyHint;
            snap.level = measureLevel();
            snap.peakSinceLast = round(peakSinceSnap, 4);
            peakSinceSnap = 0;
            snap.sched = {
                queue: ap.audioBufferQueue.length,
                scheduledSources: ap.scheduledSources.length,
                aheadMs: round(ap.getScheduledAheadSec(ctx.currentTime) * 1000, 0),
                nextPlaybackTime: round(ap.nextPlaybackTime, 3),
                smoothedOutputLatencyMs: ap.smoothedOutputLatencyUs !== null ? round(ap.smoothedOutputLatencyUs / 1000, 1) : null,
                clockSource: ap.activeAudioClockSource,
                horizonMs: round(ap.getTargetScheduledHorizonSec() * 1000, 0),
                timestampReject: ap._lastTimestampRejectReason,
            };
        } else {
            snap.ctx = null;
        }
        snap.time = { synced: tf.is_synchronized, count: tf.count, offsetMs: round(tf.offset / 1000, 2), errorMs: round(tf.error / 1000, 2), drift: tf.drift, rtt: readStat(counters.timeRtt) };
        counters.timeRtt = makeStats();
        try { snap.sync = player.syncInfo; } catch (e) { /* ignore */ }
        if (ap.takePerfStats) {
            const s = ap.takePerfStats();
            snap.audioPerf = {
                queueRuns: s.queueRuns, queueMsAvg: s.queueRuns ? round(s.queueMsSum / s.queueRuns, 2) : 0, queueMsMax: round(s.queueMsMax, 1),
                ended: s.ended, endedLateAvgMs: s.ended ? round(s.endedLateMsSum / s.ended, 1) : 0, endedLateMaxMs: round(s.endedLateMsMax, 0),
                decodeMsMax: round(s.decodeMsMax, 1), batches: s.batches, chunksPerBatch: s.batches ? round(s.batchChunks / s.batches, 1) : 0,
            };
        }
        if (ap.diag) {
            snap.diag = Object.assign({}, ap.diag);
            snap.diagDelta = diffCounters(ap.diag, lastDiag);
            lastDiag = Object.assign({}, ap.diag);
        }
        snap.chunks = {
            count: chunkWindow.count, bytes: chunkWindow.bytes, types: chunkWindow.types, notSynced: chunkWindow.notSynced,
            leadMs: readStat(chunkWindow.leadMs), decodeMs: readStat(chunkWindow.decodeMs), durationMs: readStat(chunkWindow.durationMs),
            gapMs: readStat(chunkWindow.gapMs),
        };
        resetChunkWindow();
        snap.messages = { rx: counters.rx, tx: counters.tx, rxBinary: counters.rxBinary, rxBinaryBytes: counters.rxBinaryBytes };
        const el = ap.audioElement;
        if (el) snap.audioElement = { paused: el.paused, readyState: el.readyState, muted: el.muted, volume: el.volume, error: el.error && el.error.code };
        snap.page = { hidden: document.hidden, focus: document.activeElement && (document.activeElement.id || document.activeElement.tagName) };
        if (performance.memory) {
            const heapMB = performance.memory.usedJSHeapSize / 1048576;
            snap.page.heapMB = round(heapMB, 1);
            snap.page.heapTotalMB = round(performance.memory.totalJSHeapSize / 1048576, 1);
            // A drop since the last snapshot means a garbage collection ran in between.
            if (lastHeapMB !== null && heapMB < lastHeapMB - 0.5) snap.page.gcFreedMB = round(lastHeapMB - heapMB, 1);
            lastHeapMB = heapMB;
        }
        if (config.getUiState) {
            try { snap.ui = config.getUiState(); } catch (e) { /* ignore */ }
        }
        emit('snap', snap);
        checkSlow(snap);
    }

    // ---------- player instrumentation ----------
    function wrap(target, name, makeWrapper) {
        const original = target[name];
        if (typeof original !== 'function') return;
        target[name] = makeWrapper(original);
    }

    function describeContext(ctx) {
        return { state: ctx.state, sampleRate: ctx.sampleRate, baseLatency: ctx.baseLatency, outputLatency: ctx.outputLatency, currentTime: ctx.currentTime };
    }

    function attachPlayer(instance, extra) {
        player = instance;
        const ph = player.protocolHandler;
        const ap = player.audioProcessor;
        const ws = player.wsManager;
        const tf = player.timeFilter;

        wrap(ph, 'handleServerMessage', original => function (message) {
            const type = message && message.type;
            counters.rx[type] = (counters.rx[type] || 0) + 1;
            if (type === 'server/time') {
                const p = message.payload || {};
                const t4 = now() * 1000;
                if (typeof p.client_transmitted === 'number') addStat(counters.timeRtt, (t4 - p.client_transmitted - (p.server_transmitted - p.server_received)) / 1000);
                if (verbose) emit('rx', message);
            } else {
                emit('rx', safeValue(message));
                if (type === 'stream/start') chunksSinceStreamStart = 0;
            }
            try {
                return original.apply(this, arguments);
            } catch (error) {
                emit('error', { kind: 'handleServerMessage', type: type, error: safeValue(error) });
                return undefined;
            }
        });

        wrap(ws, 'send', original => function (message) {
            const type = message && message.type;
            counters.tx[type] = (counters.tx[type] || 0) + 1;
            if (type === 'client/state') {
                const text = JSON.stringify(message.payload);
                if (text !== lastClientState || verbose) emit('tx', message);
                lastClientState = text;
            } else if (type !== 'client/time' || verbose) {
                emit('tx', safeValue(message));
            }
            if (!this.ws || this.ws.readyState !== 1) emit('warn', { kind: 'send-while-closed', type: type, readyState: this.ws ? this.ws.readyState : null });
            return original.apply(this, arguments);
        });

        wrap(ws, 'connect', original => function (url) {
            emit('ws', { event: 'connect', url: url });
            const result = original.apply(this, arguments);
            const socket = this.ws;
            if (socket) {
                const opened = now();
                socket.addEventListener('open', () => { counters.wsOpen++; emit('ws', { event: 'open', ms: Math.round(now() - opened) }); });
                socket.addEventListener('close', e => { counters.wsClose++; emit('ws', { event: 'close', code: e.code, reason: e.reason, wasClean: e.wasClean, afterMs: Math.round(now() - opened) }); });
                socket.addEventListener('error', () => { counters.wsError++; emit('ws', { event: 'error' }); });
            }
            if (result && result.catch) result.catch(() => { /* logged via events */ });
            return result;
        });

        wrap(ap, 'handleBinaryMessage', original => function (data) {
            counters.rxBinary++;
            const arrived = now();
            if (lastChunkAt) {
                const gap = arrived - lastChunkAt;
                addStat(chunkWindow.gapMs, gap);
                if (trace && gap > 60) trace.chunkGaps.push([Math.round(arrived - trace.start), Math.round(gap)]);
            }
            lastChunkAt = arrived;
            const bytes = data && data.byteLength || 0;
            counters.rxBinaryBytes += bytes;
            chunkWindow.count++;
            chunkWindow.bytes += bytes;
            let type = null, serverTimeUs = null, leadMs = null;
            try {
                const view = new DataView(data);
                type = view.getUint8(0);
                chunkWindow.types[type] = (chunkWindow.types[type] || 0) + 1;
                if (type === 4 && bytes >= 9) {
                    serverTimeUs = Number(view.getBigInt64(1, false));
                    if (tf.is_synchronized) {
                        leadMs = (tf.computeClientTime(serverTimeUs) - now() * 1000) / 1000;
                        addStat(chunkWindow.leadMs, leadMs);
                    } else {
                        chunkWindow.notSynced++;
                    }
                }
            } catch (e) {
                emit('error', { kind: 'chunk-parse', error: safeValue(e) });
            }
            if (verbose || chunksSinceStreamStart < DETAILED_CHUNKS_PER_STREAM) {
                chunksSinceStreamStart++;
                const head = [];
                try {
                    const u8 = new Uint8Array(data, 0, Math.min(24, bytes));
                    for (let i = 0; i < u8.length; i++) head.push(('0' + u8[i].toString(16)).slice(-2));
                } catch (e) { /* ignore */ }
                emit('chunk', { type: type, bytes: bytes, serverTimeUs: serverTimeUs, leadMs: round(leadMs, 1), synced: tf.is_synchronized, ctx: ap.audioContext ? ap.audioContext.state : null, head: head.join(' ') });
            }
            const result = original.apply(this, arguments);
            if (result && result.catch) {
                result.catch(error => emit('error', { kind: 'handleBinaryMessage', error: safeValue(error) }));
            }
            return result;
        });

        wrap(ap, 'decodeAudioData', original => function (audioData, format) {
            const started = now();
            const result = original.apply(this, arguments);
            Promise.resolve(result).then(buffer => {
                addStat(chunkWindow.decodeMs, now() - started);
                if (buffer) {
                    addStat(chunkWindow.durationMs, buffer.duration * 1000);
                } else {
                    emit('decode-fail', { codec: format && format.codec, bytes: audioData && audioData.byteLength, sampleRate: format && format.sample_rate });
                }
            }, error => emit('error', { kind: 'decodeAudioData', error: safeValue(error) }));
            return result;
        });

        wrap(ap, 'initAudioContext', original => function () {
            const existed = !!this.audioContext;
            try {
                const result = original.apply(this, arguments);
                if (!existed && this.audioContext) {
                    const ctx = this.audioContext;
                    emit('audio', { event: 'context-created', info: describeContext(ctx), outputMode: this.outputMode, fallback: this.diag && this.diag.contextSampleRateFallback, latencyHint: this.latencyHint, latencyHintRejected: this.diag && this.diag.latencyHintRejected });
                    ctx.addEventListener && ctx.addEventListener('statechange', () => emit('audio', { event: 'statechange', state: ctx.state, currentTime: ctx.currentTime }));
                    ensureAnalyser();
                }
                return result;
            } catch (error) {
                emit('error', { kind: 'initAudioContext', error: safeValue(error) });
                throw error;
            }
        });

        wrap(ap, 'resumeAudioContext', original => function () {
            const before = this.audioContext ? this.audioContext.state : null;
            const result = original.apply(this, arguments);
            Promise.resolve(result).then(() => {
                const after = this.audioContext ? this.audioContext.state : null;
                if (before !== after || before === 'suspended') emit('audio', { event: 'resume', before: before, after: after });
            });
            return result;
        });

        wrap(ap, 'clearBuffers', original => function () {
            emit('audio', { event: 'clearBuffers', queue: this.audioBufferQueue.length, scheduled: this.scheduledSources.length });
            return original.apply(this, arguments);
        });

        wrap(ap, 'performGuardedCutover', original => function (reason) {
            emit('audio', { event: 'cutover', reason: reason });
            return original.apply(this, arguments);
        });

        wrap(tf, 'update', original => function (measurement, maxError, t4) {
            const result = original.apply(this, arguments);
            emit('timesync', { measurementMs: round(measurement / 1000, 2), maxErrorMs: round(maxError / 1000, 2), synced: this.is_synchronized, count: this.count, offsetMs: round(this.offset / 1000, 2), errorMs: round(this.error / 1000, 2), drift: this.drift });
            return result;
        });

        wrap(tf, 'reset', original => function () {
            emit('timesync', { event: 'reset' });
            return original.apply(this, arguments);
        });

        // Track short peaks between snapshots (analyser window is only ~43 ms).
        setInterval(() => {
            const level = measureLevel();
            if (level && level.peak > peakSinceSnap) peakSinceSnap = level.peak;
        }, 250);

        emit('env', collectEnvironment(extra));
    }

    // ---------- remote commands ----------
    function playTestTone(route) {
        const ap = player && player.audioProcessor;
        if (!ap) return 'no player';
        ap.initAudioContext();
        const ctx = ap.audioContext;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 440;
        gain.gain.value = 0.25;
        osc.connect(gain);
        gain.connect(route === 'gain' && ap.gainNode ? ap.gainNode : ctx.destination);
        const start = ctx.currentTime + 0.05;
        osc.start(start);
        osc.stop(start + 1.5);
        return { route: route || 'destination', ctxState: ctx.state, gain: ap.gainNode ? ap.gainNode.gain.value : null };
    }

    function runCommand(command) {
        if (!command || typeof command.name !== 'string') return;
        const args = Array.isArray(command.args) ? command.args : [];
        let result;
        try {
            switch (command.name) {
                case 'snapshot': snapshot('command'); result = 'ok'; break;
                case 'trace': startTrace(Number(args[0]) || TRACE_MS, 'command'); result = 'tracing'; break;
                case 'bench': cpuBenchmark(); result = 'ok'; break;
                case 'env': emit('env', collectEnvironment()); result = 'ok'; break;
                case 'verbose': verbose = args[0] !== 'off'; result = verbose; break;
                case 'enableAudio': result = 'pending'; player.enableAudio().then(() => emit('cmd-result', { id: command.id, name: 'enableAudio', state: player.audioProcessor.audioContext && player.audioProcessor.audioContext.state }), e => emit('cmd-result', { id: command.id, error: safeValue(e) })); break;
                case 'reconnect': if (player.wsManager.ws) player.wsManager.ws.close(); result = 'closing; library reconnects in 5 s'; break;
                case 'reload': setTimeout(() => location.reload(), 300); result = 'reloading'; break;
                case 'correctionMode': player.setCorrectionMode(args[0]); result = player.correctionMode; break;
                case 'syncDelay': player.setSyncDelay(Number(args[0])); result = player.audioProcessor.syncDelayMs; break;
                case 'volume': player.setVolume(Number(args[0])); result = player.volume; break;
                case 'mute': player.setMuted(args[0] === 'true' || args[0] === 'on'); result = player.muted; break;
                case 'controller': player.sendCommand(args[0]); result = 'sent'; break;
                case 'testTone': result = playTestTone(args[0]); break;
                case 'clearLatency': localStorage.removeItem('sendspin-output-latency-us'); result = 'removed; reload to apply'; break;
                case 'setOption':
                    if (DIAG_OPTION_KEYS.indexOf(args[0]) === -1) throw new Error('unknown option ' + args[0]);
                    // The server splits args on commas, so re-join list values such as "codecs flac,pcm".
                    if (args.length < 2 || args[1] === '') localStorage.removeItem('diag_opt_' + args[0]);
                    else localStorage.setItem('diag_opt_' + args[0], args.slice(1).join(','));
                    result = readDiagOptions();
                    break;
                case 'clearOptions': DIAG_OPTION_KEYS.forEach(k => localStorage.removeItem('diag_opt_' + k)); result = 'cleared'; break;
                default: throw new Error('unknown command');
            }
        } catch (error) {
            emit('cmd-result', { id: command.id, name: command.name, args: args, error: safeValue(error) });
            return;
        }
        emit('cmd-result', { id: command.id, name: command.name, args: args, result: safeValue(result) });
    }

    function start() {
        hookConsole();
        startPerfMonitor();
        emit('hello', { session: session, device: config.device });
        setInterval(flush, FLUSH_INTERVAL_MS);
        setInterval(() => snapshot(), SNAPSHOT_INTERVAL_MS);
        setTimeout(cpuBenchmark, 4000);
    }

    return {
        start: start,
        emit: emit,
        attachPlayer: attachPlayer,
        flush: flush,
        endpoint: endpoint,
        session: session,
    };
}
