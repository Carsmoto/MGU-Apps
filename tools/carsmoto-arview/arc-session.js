'use strict';
// ARC_VIDEO acknowledges a diagnostic routine, not the destination of the picture.
// Never run it alongside our own legacy camera capture. No automatic retry/renewal.
function createArcSession(o) {
    let current = null, serial = 0, closed = false, timer = null;
    const active = () => current !== null;
    function finish(s, detail) {
        if (timer) clearTimeout(timer);
        timer = null; current = null;
        if (o.clear) o.clear();
        o.hold(0); o.status(s, detail);
    }
    function start(peer) {
        if (closed || current) return Promise.resolve(false);
        if (!o.eligible()) { o.status('blocked', 'Vehicle condition unavailable or not eligible'); return Promise.resolve(false); }
        const tx = { id: ++serial, peer, sent: false };
        current = tx;
        return Promise.resolve().then(() => {
            if (closed || current !== tx) return false;
            o.hold(tx.id); o.status('applying', 'Releasing own camera resources');
            return o.release(tx.id, peer);
        }).then((ok) => {
            if (closed || current !== tx) return false;
            if (!ok) { finish('failed', 'Camera release not confirmed'); return false; }
            if (!o.eligible()) { finish('blocked', 'Vehicle condition changed'); return false; }
            return o.write(() => !closed && current === tx && o.eligible() && o.released(tx.id, peer), () => { if (o.reserve && !o.reserve((o.duration || 235000) + 15000)) return false; tx.sent = true; return true; }, true).then((r) => {
                if (closed || current !== tx) return false;
                if ((!r.attempted && !tx.sent) || r.rejected === true) { finish('failed', r.detail); return false; }
                // Both acknowledgement and uncertain delivery require holding the old source off.
                o.status(r.ok ? 'accepted' : 'unconfirmed', r.detail);
                timer = setTimeout(() => { if (current === tx) finish('off', 'Routine interval elapsed'); }, o.duration || 235000);
                return !!r.ok;
            });
        }).catch((e) => {
            if (closed || current !== tx) return false;
            if (!tx.sent) finish('failed', String(e.message || e));
            else { o.status('unconfirmed', String(e.message || e)); timer = setTimeout(() => { if (current === tx) finish('off', 'Routine interval elapsed'); }, o.duration || 235000); }
            return false;
        });
    }
    function restore(ms) {
        if (closed || current || !(ms > 0)) return;
        const tx = { id: ++serial, sent: true }; current = tx; o.hold(tx.id); o.status('unconfirmed', 'Previous routine interval has not elapsed');
        timer = setTimeout(() => { if (current === tx) finish('off', 'Routine interval elapsed'); }, ms);
    }
    return { start, active, restore, close() { closed = true; if (timer) clearTimeout(timer); timer = null; current = null; } };
}
module.exports = { createArcSession };
