'use strict';
/* ID8 AR camera correction, field-test candidate. Only the Tool32-confirmed write is permitted.
 * Original TASU framing and VehicleCondition definitions: IterioDev car-apps, comfort.js / uds.js.
 * No checks for installation or presence of other applications.
 * The state machine is independent of the AR View camera/video/widget state.
 */
const fs = require('fs');
const { spawn } = require('child_process');
const SUB = 'sub 0xf8a6 128 1 1 0x8001';
const WRITE = 'call 0xf8a6 128 1 1 f2632e0000030000000340060100';
const VIDEO = 'call 0xf8a6 128 1 1 f263310000040000000401a360eb00';
const COND_SUB = 'sub 0x1531 1 1 2 0x8002';
const ACTIVE = [5, 7, 8, 10], OFF = [1, 2, 3];
const SETTLE = 2000, WINDOW = 30000, FRESH = 1500, ZERO = 1000, RETRY = 2000;

function condition(hex) {
    if (typeof hex !== 'string' || !/^[0-9a-f]{14}$/i.test(hex) || parseInt(hex.slice(12, 14), 16) !== 2) return null;
    const v = parseInt(hex.slice(10, 12), 16);
    return ACTIVE.indexOf(v) >= 0 ? 'active' : OFF.indexOf(v) >= 0 ? 'off' : v === 12 ? 'ending' : null;
}
function parseReply(hex, video) {
    if (typeof hex !== 'string' || !/^[0-9a-f]+$/i.test(hex) || hex.length < 8 || hex.length % 2) return null;
    const n = parseInt(hex.slice(0, 8), 16), b = Buffer.from(hex.slice(8, 8 + n * 2), 'hex');
    if (b.length !== n) return null;
    if (b.length >= 5 && b[2] === 0x7f) return { reject: b[4] };
    if (b.length < 10 || b[6] !== 0x63) return null;
    const u = Array.from(b.slice(9));
    if (video ? (u.length >= 4 && u[0] === 0x71 && u[1] === 1 && u[2] === 0xa3 && u[3] === 0x60) :
        (u.length === 3 && u[0] === 0x6e && u[1] === 0x40 && u[2] === 0x06)) return { ok: true };
    if (u.length >= 3 && u[0] === 0x7f && u[1] === (video ? 0x31 : 0x2e)) return { nrc: u[2] };
    return null;
}
function createClaim(file) {
    return {
        exists: () => fs.existsSync(file),
        clear: () => { try { fs.unlinkSync(file); return true; } catch (e) { return e.code === 'ENOENT'; } },
        take: () => {
            let fd;
            try { fd = fs.openSync(file, 'wx', 0o600); fs.closeSync(fd); return true; }
            catch (e) { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} return false; }
        }
    };
}

// Short-lived diagnostic helper. It sends nothing unless the final stationary/wake gate is still valid.
// No second write after a timeout, negative reply or loss of the helper: its effect could be uncertain.
function createWriter(opts) {
    const timeout = opts.timeout || 15000;
    let current = null;
    function send(gate, claim, video) {
        video = video === true;
        if (current) return Promise.resolve({ attempted: false, retry: true, detail: 'Diagnostic helper busy' });

        if (!gate()) return Promise.resolve({ attempted: false, detail: 'Vehicle not stationary / awake' });
        return new Promise((resolve) => {
            let child, slot, buf = '', attempted = false, done = false, timer, killTimer;
            const finish = (result) => {
                if (done) return;
                done = true; clearTimeout(timer);
                // Keep the lock until close so a new wake cannot overlap the previous helper.
                if (child) {
                    try { child.kill(); } catch (e) {}
                    killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, 1000);
                } else if (current === slot) current = null;
                resolve(Object.assign({ attempted }, result));
            };
            try {
                child = /\.js$/.test(opts.bin) ? spawn(process.execPath, [opts.bin, 'serve'], { stdio: ['pipe', 'pipe', 'ignore'] }) :
                    spawn(opts.bin, ['serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
            } catch (e) { finish({ retry: true, detail: 'Diagnostic helper unavailable' }); return; }
            slot = { cancel: () => finish({ detail: 'Cancelled' }) }; current = slot;
            let stage = 'sub';
            child.on('error', () => finish({ retry: !attempted, detail: 'Diagnostic helper unavailable' }));
            child.on('close', () => {
                finish({ retry: !attempted, detail: 'Diagnostic helper exited' });
                clearTimeout(killTimer); if (current === slot) current = null;
            });
            child.stdin.on('error', () => finish({ retry: !attempted, detail: 'Diagnostic helper input failed' }));
            function line(l) {
                if (done) return;
                if (l.indexOf('ev ') === 0) {
                    const w = l.split(/\s+/);
                    if (!attempted || parseInt(w[1], 16) !== 0xf8a6 || parseInt(w[2], 16) !== 0x8001) return;
                    const r = parseReply(w[3], video); if (!r) return;
                    if (r.ok) return finish({ ok: true, detail: video ? 'MGU accepted 71 01 A3 60' : 'MGU accepted 6E 40 06' });
                    if (r.nrc === 0x78) return; // bounded by the hard timeout
                    if (r.nrc !== undefined) return finish({ detail: 'NRC ' + r.nrc.toString(16).toUpperCase() });
                    if (r.reject !== undefined) return finish({ detail: 'TASU refused ' + r.reject.toString(16).toUpperCase() });
                } else if (/^error\b/.test(l)) {
                    finish({ retry: !attempted, detail: attempted ? 'TASU request refused' : 'TASU subscription failed' });
                } else if (/^ok\b/.test(l) && stage === 'sub') {

                    if (!gate()) return finish({ detail: 'Vehicle not stationary / awake' });
                    if (!claim()) return finish({ detail: 'Wake attempt marker unavailable or already exists' });
                    attempted = true; stage = 'write';
                    try { child.stdin.write((video ? VIDEO : WRITE) + '\n'); } catch (e) { finish({ detail: 'Write delivery unconfirmed' }); }
                }
            }
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (d) => {
                if (done) return;
                buf += d;
                if (buf.length > 65536) return finish({ detail: 'Diagnostic helper output overflow' });
                for (let n; !done && (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) line(buf.slice(0, n).replace(/\r$/, ''));
            });
            timer = setTimeout(() => finish({ retry: !attempted, detail: attempted ? 'Write response timeout' : 'TASU subscription timeout' }), timeout);
            try { child.stdin.write(SUB + '\n'); } catch (e) { finish({ retry: true, detail: 'Diagnostic helper input failed' }); }
        });
    }
    return { send, close: () => { if (current) current.cancel(); } };
}
function createController(o) {
    const now = o.now || (() => Date.now()), supported = o.supported === true;
    let enabled = false, phase = 'unknown', win = null, speedAt = null, zeroAt = null, speedValue = null, generation = 0, busy = false, closed = false;
    let status = { supported, state: supported ? 'off' : 'unsupported', detail: '' };
    function show(state, detail) {
        detail = detail || '';
        if (status.state === state && status.detail === detail) return;
        status = { supported, state, detail };
        o.change(status);
    }
    function cancel() { generation++; win = null; }
    function begin() {
        cancel();
        if (!supported || !enabled || closed) return;
        if (phase !== 'active') return show('waiting', 'Waiting for vehicle wake');
        if (o.claim.exists()) return show('done', 'Already attempted this wake');
        const t = now(); win = { from: t, deadline: t + WINDOW, next: t + SETTLE, tries: 0 };
        if (speedValue !== null && speedValue > 0 && speedAt !== null && t - speedAt <= FRESH) {
            cancel(); return show('waiting', 'Vehicle moving; next wake');
        }
        show('waiting', 'Waiting for stationary vehicle');
    }
    function setEnabled(on) {
        on = supported && on === true;
        if (on === enabled) return;
        enabled = on;
        if (on) begin(); else { cancel(); show('off', 'Factory orientation after sleep'); }
    }
    function vehicle(hex) {
        if (!supported || closed) return;
        const next = condition(hex); if (!next) { invalidate(); return; }
        const prev = phase; phase = next;
        if (next === 'off') {
            // Only a valid parked/standby condition re-arms a previously claimed wake.
            if (prev !== 'off') { cancel(); speedAt = zeroAt = null; speedValue = null; o.claim.clear(); }
            if (enabled) show('waiting', 'Waiting for vehicle wake');
        } else if (next === 'active' && (prev === 'unknown' || prev === 'off')) begin();
        else if (next === 'ending') { cancel(); if (enabled && status.state !== 'applied') show('waiting', 'Waiting for next wake'); }
    }
    function invalidate() {
        cancel(); phase = 'unknown'; speedValue = speedAt = zeroAt = null;
        if (enabled) show('waiting', 'Waiting for vehicle state');
    }
    function stationary() {
        const t = now();
        return !closed && supported && phase === 'active' && speedValue === 0 && speedAt !== null && t - speedAt <= FRESH && zeroAt !== null && t - zeroAt >= ZERO;
    }
    function eligible() {
        const t = now();
        return !closed && supported && enabled && phase === 'active' && !!win && t <= win.deadline &&
            t >= win.next && speedValue === 0 && speedAt !== null && t - speedAt <= FRESH &&
            zeroAt !== null && t - zeroAt >= ZERO;
    }
    function tick() {
        if (!win || busy || closed) return;
        if (now() > win.deadline) { cancel(); return show('waiting', 'Wake window expired; next wake'); }
        if (!eligible()) return;
        const w = win, g = generation; busy = true; w.tries++;
        show('applying', 'Applying camera correction');
        const gate = () => g === generation && eligible();
        Promise.resolve().then(() => o.write(gate, () => gate() && o.claim.take())).then((r) => {
            busy = false;
            if (closed || g !== generation || win !== w) return;
            if (r.ok === true) { cancel(); return show('applied', r.detail); }
            if (!r.attempted && r.retry && w.tries < 3 && now() + RETRY < w.deadline && !o.claim.exists()) {
                w.next = now() + RETRY; return show('waiting', r.detail + '; retry');
            }
            cancel(); show(r.attempted ? 'failed' : 'blocked', r.detail);
        }, (e) => { busy = false; if (!closed && g === generation) { cancel(); show('failed', String(e.message || e)); } });
    }
    function speed(kmh) {
        if (!supported || closed) return;
        const t = now();
        const valid = typeof kmh === 'number' && Number.isFinite(kmh) && kmh >= 0;
        if (!valid) { speedValue = speedAt = zeroAt = null; tick(); return; }
        if (kmh === 0) { if (zeroAt === null || speedAt === null || t - speedAt > FRESH || speedValue !== 0) zeroAt = t; }
        else { zeroAt = null; if (win) { cancel(); show('waiting', 'Vehicle moving; next wake'); } }
        speedValue = kmh; speedAt = t; tick();
    }
    return { setEnabled, vehicle, speed, tick, invalidate, stationary, close: () => { closed = true; cancel(); }, state: () => status };
}
module.exports = { SUB, WRITE, VIDEO, COND_SUB, condition, parseReply, createClaim, createWriter, createController };
