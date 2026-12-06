'use strict';
/* AR View: iDrive 8. */
const SH = require('./shaders');
const C = require('./card');

const KLASS = 'overlay';
const K1 = 0;                       // the lens term (car step C2 measures it; 0 = no correction)
const NOCAM_MS = 30000, CARD_MS = 1000, CARD_SLOW_MS = 3000, SLOW_CAP_KB = 3000, ANIM_MS = 200, SIGN_GAP = 8;
const DRAWN = { route: true, near: true, passed: true, recalc: true };
function camOf(cal) { return { cx: cal.x, cy: cal.h, cz: 0, crx: -cal.pitch, cry: -cal.yaw, crz: 0, fov: cal.fov }; }

function createScene(cr, o) {
    o = o || {};
    const log = o.log || (() => {}), now = o.now || Date.now;
    let target = 'arview';
    let refs = null, rect = null;
    let camera = 'off', cameraSince = now(), camreq = 'idle', capKb = 5500, noFront = false, disabled = false, onHu = false, nvOn = false;
    let cal = { h: 0.5, pitch: 12, fov: 60, yaw: 0, x: 0 };
    let vis = {}, uni = {}, travelSent = false, animAt = -Infinity, cardKey = '', cardWant = '', cardAt = -Infinity, noticeKey = null, lastNotice = null;

    const place = (w, h, at) => (at === 'top'
        ? { x: Math.round(rect.x + (rect.w - w) / 2), y: rect.y + 16, w, h }
        : { x: Math.round(rect.x + (rect.w - w) / 2), y: Math.round(rect.y + (rect.h - h) / 2), w, h });
    const cardRect = () => place(C.CARD.w, C.CARD.h, 'top');
    const noticeRect = () => place(C.NOTICE.w, C.NOTICE.h, 'mid');
    // the sign's highest top (NDC y of the rect): SIGN_GAP px under the card
    function signTop() { const c = cardRect(); return 1 - 2 * (c.y + c.h + SIGN_GAP - rect.y) / rect.h; }
    function make() {
        const base = { target, klass: KLASS, visible: false, contend: 0 };
        const mesh = (z) => cr.mesh(Object.assign({}, base, rect, { z, near: 0.5, far: 150 }, camOf(cal)));
        refs = { chevrons: mesh(10), marks: mesh(15) };
        cr.part(refs.chevrons, 1, { vs: SH.CHEVRON_VS, fs: SH.CHEVRON_FS, depth: false, cull: 'none', blend: 'alpha' });
        cr.geometry(refs.chevrons, 1, SH.signGeometry());
        cr.part(refs.marks, 1, { vs: SH.MARKS_VS, fs: SH.MARKS_FS, depth: false, cull: 'none', blend: 'alpha' });
        cr.geometry(refs.marks, 1, SH.marksGeometry());
        refs.card = cr.image(Object.assign({}, base, cardRect(), { z: 20, iw: C.CARD.w, ih: C.CARD.h }));
        refs.shade = cr.effect(Object.assign({}, base, rect, { z: 30, fs: SH.SHADE_FS }));
        refs.notice = cr.image(Object.assign({}, base, noticeRect(), { klass: 'overlay', z: 31, iw: C.NOTICE.w, ih: C.NOTICE.h }));
        cr.uniform(refs.shade, 'u_size', [rect.w, rect.h]);
        vis = {}; uni = {}; travelSent = false; animAt = -Infinity; cardKey = ''; cardAt = -Infinity; noticeKey = null;
        log(`scene: layers made on ${target} at ${rect.w}x${rect.h}@${rect.x},${rect.y}`);
    }
    function unmake() {
        if (!refs) return;
        ['chevrons', 'marks', 'card', 'shade', 'notice'].forEach((k) => cr.drop(refs[k]));
        refs = null;
        log(`scene: layers dropped from ${target}`);
    }
    function setVis(name, on) {
        if (vis[name] === on) return;
        vis[name] = on;
        cr.set(refs[name], { visible: on });
    }
    function uniform(name, v) {
        if (uni[name] !== undefined && Math.abs(uni[name] - v) <= 1e-4) return;
        uni[name] = v;
        cr.uniform(refs.chevrons, name, [v], { part: 1 });
    }
    function noticeOf(view, t) {
        if (noFront && !nvOn) return 'nofront';         // (user 2026-11-12: such a car gets that and nothing else)
        if (camera === 'stalled') return nvOn ? 'nonv' : 'busy';
        if (camera === 'refused') return 'full';        // (0.6.1: the cluster's 2 videos are other apps')
        if (camera === 'waiting' && t - cameraSince >= NOCAM_MS) return nvOn ? 'nonv' : 'nocam';
        if (camreq === 'refused' && !nvOn) return 'nocam';
        return null;
    }

    const sc = {
        rect(r) {
            if (!r || !(r.w > 0 && r.h > 0)) return;
            const moved = !rect || r.x !== rect.x || r.y !== rect.y || r.w !== rect.w || r.h !== rect.h;
            rect = { x: r.x, y: r.y, w: r.w, h: r.h };
            if (!refs) { if (!o.dropped) make(); return; }
            if (!moved) return;
            ['chevrons', 'marks', 'shade'].forEach((n) => cr.set(refs[n], rect));
            cr.set(refs.card, cardRect());
            cr.set(refs.notice, noticeRect());
            cr.uniform(refs.shade, 'u_size', [rect.w, rect.h]);
        },
        camera(s) { if (s !== camera) { camera = s; cameraSince = now(); } },
        camreq(s) { camreq = s || 'idle'; },
        noFront(on) { noFront = !!on; },
        disabled(on) { disabled = !!on; },
        hu(on) { onHu = !!on; },
        nv(on) { nvOn = !!on; },
        budget(kb) { if (typeof kb === 'number') capKb = kb; },
        setCal(c) {
            const was = JSON.stringify(camOf(cal));
            cal = Object.assign({}, cal, c);
            if (refs && JSON.stringify(camOf(cal)) !== was) { cr.set(refs.chevrons, camOf(cal)); cr.set(refs.marks, camOf(cal)); }
        },
        show(view, t) {
            if (!refs && rect && !o.dropped) make();
            if (!refs) return;
            const st = view.state, drawn = !!DRAWN[st], decoding = camera === 'decoding';
            const self = false, off = st === 'off' || onHu;
            const huNote = onHu && !self;
            const offNote = !huNote && off && disabled && !self;   // switched off: said, not black (iDrive 8's picked widget)
            const nofront = noFront && !nvOn;               // (0.10.0: Night Vision needs no front camera)
            const gone = self && (nofront || onHu);
            const shade = !gone && (huNote || offNote || (!off && (nofront || (view.video && !decoding))));
            const n = huNote ? 'hu' : offNote ? 'off' : shade ? noticeOf(view, t) : null;
            const turn = (st === 'near' || st === 'passed') && view.angle > 0;
            const want = { chevrons: !off && !gone && turn && decoding && !shade && !nvOn,
                marks: !off && !gone && st === 'calib' && decoding && !shade && !nvOn,
                card: !off && !gone && drawn && !shade, shade, notice: !!n };
            lastNotice = n;
            // pixels before they show: a layer without content would be stalled
            if (n && n !== noticeKey) { const p = C.notice(n); cr.pixels(refs.notice, null, p.rgba); noticeKey = n; }
            if (want.card) {
                const key = `${view.icon}|${view.text}|${view.dim ? 1 : 0}|${view.exit}`;
                if (key !== cardKey) cardWant = key;
                if (cardWant && cardWant !== cardKey && t - cardAt >= (capKb < SLOW_CAP_KB ? CARD_SLOW_MS : CARD_MS)) {
                    const p = C.card(view.icon, view.text, { dim: view.dim, exit: view.exit });
                    cr.pixels(refs.card, null, p.rgba);
                    cardKey = cardWant; cardAt = t;
                }
                if (!cardKey) want.card = false;          // nothing drawn yet
            }
            if (want.chevrons) {
                uniform('u_side', view.side); uniform('u_alpha', view.alpha); uniform('u_l0', view.l0);
                uniform('u_k1', K1); uniform('u_aspect', rect.w / rect.h); uniform('u_top', signTop());
                // again, not only animated - a replaced or refused animation falls back to the value the client set,
                // which stayed the first turn's travel, so every later turn sat hundreds of metres too far (faded out).
                // there the uniform alone, every tick; iDrive 8: the uniform + one animation per ANIM_MS (its keys span
                // that long; each a scene change cluster-render sends to the cluster - car 2026-11-07: the head unit lagged)
                if (!travelSent || t - animAt >= ANIM_MS) {
                    animAt = t; travelSent = true;
                    cr.uniform(refs.chevrons, 'u_travel', [view.travel], { part: 1 });
                    cr.animate(refs.chevrons, { part: 1, property: 'uniform', name: 'u_travel', anim: 1,
                        keys: `0:${view.travel.toFixed(3)} ${ANIM_MS}:${(view.travel + view.speed * ANIM_MS / 1000).toFixed(3)}` });
                }
            }
            Object.keys(want).forEach((k) => setVis(k, want[k]));
        },
        drop() {
            o.dropped = true;
            unmake();
        },
        retarget(t) {
            if (t !== 'arview' || t === target) return false;
            unmake();
            target = t;
            return true;
        },
        restore() { o.dropped = false; },
        status: () => ({ layers: Object.assign({ chevrons: false, marks: false, card: false, shade: false, notice: false }, vis),
            notice: lastNotice, made: !!refs }),
    };
    return sc;
}

/* 0.9.0 (user 2026-11-19, kerb parking): the head unit's picture - the camera's whole frame (8:3, camcluster --hu) on
 * the app's Camera page - with the cluster's card and turn sign over it, sized as on the iDrive 8 widget (640 px high:
 * card 360 x 150 at the top, 16 px down). Fractions of the picture (0..1, y down) for the app's video element:
 *   huOverlay(view, cal, nv) -> { card: { x, y, w, h } | null, sign: { quads: [[[x, y] x 4] x 6], a } | null }
 *   (nv, 0.10.0: Night Vision's picture - no sign) */
const HU_ASPECT = 8 / 3, HU_H = 640;
const HU_CARD = { w: C.CARD.w / (HU_H * HU_ASPECT), h: C.CARD.h / HU_H, y: 16 / HU_H };
const SIGN = SH.signGeometry();
function huOverlay(view, cal, nv) {
    const st = view.state, card = !!DRAWN[st] && !!view.icon;
    const c = card ? { x: (1 - HU_CARD.w) / 2, y: HU_CARD.y, w: HU_CARD.w, h: HU_CARD.h } : null;
    let sign = null;
    if (!nv && (st === 'near' || st === 'passed') && view.angle > 0) {
        const top = 1 - 2 * (c ? c.y + c.h + SIGN_GAP / HU_H : 0);
        const u = { l0: view.l0, travel: view.travel, side: view.side, alpha: view.alpha, top }, P = SIGN.positions, quads = [];
        let a = 0, ok = true;
        for (let q = 0; q < P.length / 12 && ok; q++) {
            const pts = [];
            for (let v = 0; v < 4; v++) {
                const j = (q * 4 + v) * 3, p = SH.signPoint(P[j], P[j + 1], u, cal, HU_ASPECT);
                if (!p) { ok = false; break; }
                a = p.a;
                pts.push([+((p.x + 1) / 2).toFixed(4), +((1 - p.y) / 2).toFixed(4)]);
            }
            quads.push(pts);
        }
        if (ok && a > 0.01) sign = { quads, a: +a.toFixed(3) };
    }
    return { card: c, sign };
}

module.exports = { createScene, camOf, huOverlay, K1, NOCAM_MS, CARD_MS, CARD_SLOW_MS, HU_ASPECT };
