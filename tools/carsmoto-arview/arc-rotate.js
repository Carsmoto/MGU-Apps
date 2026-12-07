'use strict';
/* ID8 AR camera correction, field-test candidate. Only the Tool32-confirmed write is permitted.
 * Original TASU framing and VehicleCondition definitions: IterioDev car-apps, comfort.js / uds.js.
 * No checks for installation or presence of other applications.
 * The state machine is independent of the AR View camera/video/widget state.
 */
const fs = require('fs');
const SUB = 'sub 0xf8a6 128 1 1 0x8001';
const WRITE = 'call 0xf8a6 128 1 1 f2632e0000030000000340060100';
const VIDEO = 'call 0xf8a6 128 1 1 f263310000040000000401a360eb00';
const COND_SUB = 'sub 0x1531 1 1 2 0x8002';
const ACTIVE = [5, 7, 8, 10], OFF = [1, 2, 3];
const SETTLE = 2000, RETRY = 5000;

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
        confirmed: () => { try { return fs.readFileSync(file, 'utf8') === 'applied\n'; } catch (_) { return false; } },
        confirm: () => { try { if (fs.existsSync(file)) fs.writeFileSync(file, 'applied\n'); } catch (_) {} },
        clear: () => { try { fs.unlinkSync(file); return true; } catch (e) { return e.code === 'ENOENT'; } },
        take: () => {
            let fd;
            try { fd = fs.openSync(file, 'wx', 0o600); fs.closeSync(fd); return true; }
            catch (e) { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} return false; }
        }
    };
}

// The existing hmictl process owns both navigation and diagnostic traffic.
function createSharedWriter(o) {
    let active = null, subscribed = false, closed = false;
    function send(gate, claim, video) {
        if (closed || active) return Promise.resolve({ attempted: false, retry: true, detail: 'Diagnostic transport busy' });
        if (!gate()) return Promise.resolve({ attempted: false, detail: 'Vehicle condition unavailable or not eligible' });
        return new Promise(resolve => {
            const tx = { video: video === true, attempted: false, ack: false, reply: null, done: false };
            active = tx;
            function finish(r) { if (tx.done) return; tx.done = true; clearTimeout(tx.timer); if (active === tx) active = null; resolve(Object.assign({ attempted: tx.attempted }, r)); }
            tx.finish = finish;
            tx.maybe = () => { if (tx.ack && tx.reply) finish(tx.reply); };
            tx.timer = setTimeout(() => finish({ retry: !tx.attempted, detail: 'Diagnostic response timeout' }), o.timeout || 15000);
            Promise.resolve().then(async () => {
                if (!subscribed) {
                    const r = await o.command(SUB, () => active === tx && gate());
                    if (active !== tx) return;
                    if (!/^ok\b/.test(r)) return finish({ retry: true, detail: 'Diagnostic subscription failed' });
                    subscribed = true;
                }
                if (active !== tx) return;
                const r = await o.command(tx.video ? VIDEO : WRITE, () => {
                    if (active !== tx || !gate() || !claim()) return false;
                    tx.attempted = true; return true;
                });
                if (active !== tx) return;
                if (!/^ok\b/.test(r)) return finish({ retry: !tx.attempted, detail: 'Diagnostic request not confirmed' });
                tx.ack = true; tx.maybe();
            }).catch(e => finish({ retry: !tx.attempted, detail: String(e.message || e) }));
        });
    }
    function event(hex) {
        const tx = active; if (!tx || !tx.attempted || tx.reply) return;
        const r = parseReply(hex, tx.video); if (!r || r.nrc === 0x78) return;
        tx.reply = r.ok ? { ok: true, detail: tx.video ? 'Routine accepted; display not verified' : 'Correction accepted' } :
            { rejected: r.nrc !== undefined, detail: r.nrc !== undefined ? 'NRC ' + r.nrc.toString(16) : 'TASU refused ' + r.reject.toString(16) };
        tx.maybe();
    }
    function invalidate() { subscribed = false; if (active) active.finish({ retry: !active.attempted, detail: 'Diagnostic transport disconnected' }); }
    return { send, event, invalidate, close() { closed = true; invalidate(); } };
}
function createController(o) {
    const now = o.now || (() => Date.now()), supported = o.supported === true;
    let enabled = false, phase = 'unknown', win = null, generation = 0, busy = false, closed = false;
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
        if (o.claim.exists()) return show(o.claim.confirmed && o.claim.confirmed() ? 'applied' : 'unconfirmed', 'Already attempted this wake');
        win = { next: now() + SETTLE };
        show('waiting', 'Waiting for vehicle wake');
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
            if (prev !== 'off') { cancel(); o.claim.clear(); }
            if (enabled) show('waiting', 'Waiting for vehicle wake');
        } else if (next === 'active' && prev !== 'active') begin();
        else if (next === 'ending') { cancel(); if (enabled && status.state !== 'applied') show('waiting', 'Waiting for next wake'); }
    }
    function invalidate() {
        cancel(); phase = 'unknown';
        if (enabled) show('waiting', 'Waiting for vehicle state');
    }
    function available() { return !closed && supported && phase === 'active'; }
    function eligible() {
        const t = now();
        return available() && enabled && !!win && t >= win.next;
    }
    function tick() {
        if (!win || busy || closed) return;
        if (!eligible()) return;
        const w = win, g = generation; busy = true;
        show('applying', 'Applying camera correction');
        const gate = () => g === generation && eligible();
        Promise.resolve().then(() => o.write(gate, () => gate() && o.claim.take())).then((r) => {
            busy = false;
            if (closed || g !== generation || win !== w) return;
            if (r.ok === true) { if (o.claim.confirm) o.claim.confirm(); cancel(); return show('applied', r.detail); }
            // Retry only when the write was definitely not dispatched. Never repeat an uncertain rotation.
            if (!r.attempted && r.retry && !o.claim.exists()) {
                w.next = now() + RETRY; return show('waiting', r.detail + '; retry');
            }
            cancel(); show(r.attempted ? 'failed' : 'blocked', r.detail);
        }, (e) => { busy = false; if (!closed && g === generation) { cancel(); show('failed', String(e.message || e)); } });
    }
    return { setEnabled, vehicle, tick, invalidate, available, close: () => { closed = true; cancel(); }, state: () => status };
}
module.exports = { SUB, WRITE, VIDEO, COND_SUB, condition, parseReply, createClaim, createSharedWriter, createController };
