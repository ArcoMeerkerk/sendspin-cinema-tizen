#!/usr/bin/env node
// Diagnostics receiver for Sendspin Cinema (no dependencies).
//
//   node tools/diag-server.mjs [port]          (default port 8930)
//
// The TV POSTs event batches to /t once per second. Every event is appended to
// diag-logs/<session>.ndjson and diag-logs/live.ndjson; a compact line is printed live.
//
// Live viewer:      http://localhost:8930/
// Queue a command:  http://localhost:8930/cmd?name=testTone&args=destination
//   commands: snapshot | env | verbose on|off | enableAudio | reconnect | reload | trace [ms] | bench |
//             correctionMode sync|quality|quality-local | syncDelay <ms> | volume <0-100> |
//             mute true|false | controller <play|pause|next|previous> | testTone destination|gain |
//             clearLatency | setOption <codecs|correctionMode|syncDelay|outputLatencyComp|outputMode|bufferCapacity|
//                                       scheduleHorizon|latencyHint|coalesceMs|animations> [value] |
//             clearOptions
//   (setOption values take effect after "reload")

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const port = Number(process.argv[2] || process.env.DIAG_PORT || 8930);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const logDir = path.join(root, 'diag-logs');
fs.mkdirSync(logDir, { recursive: true });
const liveFile = path.join(logDir, 'live.ndjson');

const recent = [];          // ring buffer for the viewer
const RECENT_MAX = 3000;
let recentSeq = 0;
const pendingCommands = [];
let commandId = 0;
const sessions = new Map(); // session -> { device, lastSeen, events, remote }

const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
};

function send(res, status, body, type = 'application/json') {
    res.writeHead(status, { ...cors, 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const c = (code, text) => process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text;

function summarize(ev) {
    const d = ev.data || {};
    switch (ev.type) {
        case 'snap': {
            const ctx = d.ctx ? `${d.ctx.state}@${d.ctx.sampleRate} out=${d.ctx.outputLatencyMs}ms gain=${d.ctx.gain}` : 'ctx=none';
            const fmt = d.format ? `${d.format.codec}/${d.format.sample_rate}` : 'nofmt';
            const tm = d.time ? (d.time.synced ? `sync±${d.time.errorMs}ms off=${d.time.offsetMs}ms` : `unsynced(n=${d.time.count})`) : '';
            const ch = d.chunks ? `rx=${d.chunks.count} lead=${d.chunks.leadMs && d.chunks.leadMs.n ? `${d.chunks.leadMs.min}/${d.chunks.leadMs.avg}/${d.chunks.leadMs.max}` : '-'}` : '';
            const dd = d.diagDelta ? `sched+${d.diagDelta.scheduled} drop+${d.diagDelta.droppedLate} fail+${d.diagDelta.decodeFail} notRun+${d.diagDelta.queueSkipNotRunning} notSync+${d.diagDelta.queueSkipNotSynced}` : '';
            const q = d.sched ? `q=${d.sched.queue}/${d.sched.scheduledSources} ahead=${d.sched.aheadMs}ms` : '';
            const lvl = d.level ? `rms=${d.level.rms} peak=${d.peakSinceLast}` : '';
            const pl = d.player ? `${d.player.isPlaying ? 'PLAY' : 'idle'} vol=${d.player.volume}${d.player.muted ? ' MUTED' : ''}` : '';
            const rs = d.diagDelta ? `resync+${(d.diagDelta.hardResyncError || 0) + (d.diagDelta.hardResyncGap || 0)} cut+${d.diagDelta.cutSources || 0} underrun+${d.diagDelta.underruns || 0}` : '';
            const pf = d.perf ? `fps=${d.perf.fps} worstFrame=${d.perf.worstFrameMs}ms hist=${(d.perf.frameHist || []).join('/')} lag=${d.perf.lagMaxMs}/${d.perf.lagSumMs ?? '-'}ms long=${d.perf.longTasks}/${d.perf.longTaskMs}ms` +
                (d.perf.keyToFrameMs && d.perf.keyToFrameMs.n ? ` key→frame=${d.perf.keyToFrameMs.max}ms` : '') + ` dom=${d.perf.mutations ?? '-'} self=${d.perf.selfMs ?? '-'}ms` : '';
            const clk = d.ctx && typeof d.ctx.clockRatio === 'number' ? `clock=${d.ctx.clockRatio}` : '';
            const ap = d.audioPerf ? `qRun=${d.audioPerf.queueRuns}x≤${d.audioPerf.queueMsMax}ms endLate≤${d.audioPerf.endedLateMaxMs}ms batch=${d.audioPerf.chunksPerBatch}` : '';
            const gap = d.chunks && d.chunks.gapMs && d.chunks.gapMs.n ? `gap≤${d.chunks.gapMs.max}ms` : '';
            return `snap ${pl} ${fmt} ${ctx} ${clk} ${tm} ${ch} ${gap} ${dd} ${rs} ${q} ${ap} ${lvl} ${pf}`;
        }
        case 'rx':
        case 'tx': {
            const text = JSON.stringify(d.payload ?? d);
            return `${ev.type} ${d.type} ${text.length > 300 ? text.slice(0, 300) + '…' : text}`;
        }
        case 'slow':
            return `SLOW ${(d.reasons || []).join(', ')}`;
        case 'trace': {
            const frames = d.frames || [];
            const bad = frames.filter(f => f > 34).length;
            return `trace (${d.reason}) ${d.ms}ms frames=${frames.length} slow>34ms=${bad} worst=${frames.length ? Math.max(...frames) : '-'}ms lags=${(d.lags || []).length} longTasks=${(d.longTasks || []).length} chunkGaps=${(d.chunkGaps || []).length}`;
        }
        case 'ui':
            return d.ms !== undefined
                ? `ui ${d.transition} ${d.ms}ms (planned ${d.planned}) frames=${d.frames} fps=${d.fps} worst=${d.worstFrameMs}ms${d.cancelled ? ' cancelled' : ''}`
                : `ui ${JSON.stringify(d)}`;
        case 'console':
            return `console.${d.level} ${(d.args || []).map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ').slice(0, 400)}`;
        default: {
            const text = JSON.stringify(d);
            return `${ev.type} ${text.length > 400 ? text.slice(0, 400) + '…' : text}`;
        }
    }
}

function colorFor(ev) {
    if (ev.type === 'error' || ev.type === 'decode-fail') return 31;
    if (ev.type === 'console' && ev.data && ev.data.level === 'error') return 31;
    if (ev.type === 'console' && ev.data && ev.data.level === 'warn') return 33;
    if (ev.type === 'snap') return 90;
    if (ev.type === 'rx' || ev.type === 'tx') return 36;
    if (ev.type === 'cmd-result') return 35;
    if (ev.type === 'slow' || ev.type === 'trace') return 33;
    return 0;
}

function handleBatch(batch, remote) {
    const session = String(batch.session || 'unknown').replace(/[^\w.-]/g, '_');
    let info = sessions.get(session);
    if (!info) {
        info = { device: batch.device, events: 0, remote, first: Date.now() };
        sessions.set(session, info);
        console.log(c(32, `\n=== new session ${session} from ${remote} (${batch.device}) ===`));
    }
    info.lastSeen = Date.now();
    const lines = [];
    for (const ev of batch.events || []) {
        info.events++;
        const record = { session, recv: Date.now(), ...ev };
        lines.push(JSON.stringify(record));
        recent.push({ id: ++recentSeq, session, ...ev });
        if (recent.length > RECENT_MAX) recent.shift();
        const stamp = new Date(ev.wall || Date.now()).toISOString().slice(11, 23);
        console.log(c(colorFor(ev), `${stamp} #${ev.seq} ${summarize(ev)}`));
    }
    if (batch.dropped) console.log(c(33, `(device reports ${batch.dropped} dropped events so far)`));
    if (lines.length) {
        const text = lines.join('\n') + '\n';
        fs.appendFileSync(path.join(logDir, `${session}.ndjson`), text);
        fs.appendFileSync(liveFile, text);
    }
    const commands = pendingCommands.splice(0, pendingCommands.length);
    for (const cmd of commands) console.log(c(35, `→ sent command ${cmd.id} ${cmd.name} ${cmd.args.join(' ')}`));
    return { ok: true, commands };
}

const viewer = `<!doctype html><meta charset="utf-8"><title>Sendspin diagnostics</title>
<style>body{background:#0b1020;color:#e2e8f0;font:13px/1.4 ui-monospace,Consolas,monospace;margin:0}
header{position:sticky;top:0;background:#111a2e;padding:8px 12px;border-bottom:1px solid #263450}
#log div{padding:1px 12px;white-space:pre-wrap;word-break:break-all}.snap{color:#8b9bb5}.error,.decode-fail{color:#fca5a5}
.rx,.tx{color:#7dd3fc}.cmd-result{color:#f0abfc}.warn{color:#fcd34d}input{width:420px}</style>
<header>Sendspin diagnostics — <span id=st></span> <label><input type=checkbox id=snaps checked> snapshots</label>
<form id=f style="display:inline;margin-left:16px"><input id=cmd placeholder="command args (e.g. testTone destination)"><button>send</button></form></header>
<div id=log></div><script>
let after=0;const log=document.getElementById('log');
f.onsubmit=e=>{e.preventDefault();const p=cmd.value.trim().split(/\\s+/);fetch('/cmd?name='+encodeURIComponent(p[0])+'&args='+encodeURIComponent(p.slice(1).join(',')));cmd.value=''};
async function tick(){try{const r=await fetch('/events?after='+after);const j=await r.json();st.textContent=j.sessions.map(s=>s.session+' ('+s.device+') '+Math.round((Date.now()-s.lastSeen)/1000)+'s ago').join(' | ');
for(const ev of j.events){after=ev.id;if(ev.type==='snap'&&!snaps.checked)continue;const d=document.createElement('div');d.className=ev.type+(ev.data&&ev.data.level==='warn'?' warn':'')+(ev.data&&ev.data.level==='error'?' error':'');
d.textContent=new Date(ev.wall).toISOString().slice(11,23)+' '+ev.type+' '+JSON.stringify(ev.data);log.appendChild(d)}
while(log.childNodes.length>4000)log.removeChild(log.firstChild);if(j.events.length&&innerHeight+scrollY>=document.body.scrollHeight-200)scrollTo(0,document.body.scrollHeight)}catch(e){st.textContent='server unreachable'}setTimeout(tick,1000)}tick();
</script>`;

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (req.method === 'POST' && url.pathname === '/t') {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { body += chunk; if (body.length > 20e6) req.destroy(); });
        req.on('end', () => {
            try {
                send(res, 200, handleBatch(JSON.parse(body), req.socket.remoteAddress));
            } catch (error) {
                console.error('bad batch', error);
                send(res, 400, { ok: false, error: String(error) });
            }
        });
        return;
    }
    if (url.pathname === '/cmd') {
        const name = url.searchParams.get('name');
        if (!name) return send(res, 400, { ok: false, error: 'name required' });
        const args = (url.searchParams.get('args') || '').split(',').filter(a => a !== '');
        const cmd = { id: ++commandId, name, args };
        pendingCommands.push(cmd);
        console.log(c(35, `queued command ${cmd.id} ${name} ${args.join(' ')}`));
        return send(res, 200, { ok: true, queued: cmd });
    }
    if (url.pathname === '/events') {
        const after = Number(url.searchParams.get('after') || 0);
        return send(res, 200, {
            events: recent.filter(e => e.id > after).slice(-1000),
            sessions: [...sessions.entries()].map(([session, s]) => ({ session, ...s })),
        });
    }
    if (url.pathname === '/') return send(res, 200, viewer, 'text/html; charset=utf-8');
    send(res, 404, { ok: false });
});

server.listen(port, '0.0.0.0', () => {
    const addresses = Object.values(os.networkInterfaces()).flat()
        .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
    console.log(`Sendspin diagnostics server listening on port ${port}`);
    console.log(`Enter one of these on the TV: ${addresses.join(', ') || '(no LAN address found)'}`);
    console.log(`Viewer: http://localhost:${port}/   Logs: ${logDir}`);
});
