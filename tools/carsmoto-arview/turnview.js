'use strict';
/* AR View: iDrive 8. */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { createNav, speedKmh, queryHex } = require('./nav');
const { createTrack } = require('./track');
const { createScene, huOverlay } = require('./scene');
const C = require('./card');
const AR = require('./arc-rotate');
const { createArcSession } = require('./arc-session');

const DATA = process.env.TURNVIEW_DATA || '/var/opt/carsmoto-arview';
const CTL = process.env.TURNVIEW_CTL || '/run/carsmoto-arview/ctl.sock';
// the head unit's picture (0.9.0): camcluster's frame file (the renderer reads /dev/shm/mgu-video-* only) and the card
const HU_FILE = process.env.TURNVIEW_HU_FILE || '/dev/shm/mgu-video-carsmoto-arview';
const CARD_FILE = process.env.TURNVIEW_CARD_FILE || '/run/carsmoto-arview/card.rgba';
const HMICTL = process.env.TURNVIEW_HMICTL || path.join(__dirname, 'hmictl');
const CAMCLUSTER = process.env.TURNVIEW_CAMCLUSTER || path.join(__dirname, 'mgu-camcluster');
const CR_SOCKET = process.env.TURNVIEW_CR_SOCKET || '/dev/shm/cluster-render/render.sock';
const TICK_MS = +process.env.TURNVIEW_TICK_MS || 100;
const START_MS = +process.env.TURNVIEW_START_MS || 30000;
const START_SOON_MS = +process.env.TURNVIEW_START_SOON_MS || 10000;   // (the app start while the MainApp starts up)
const CAMERA_UP = { waiting: true, decoding: true, stalled: true, refused: true };   // camcluster's decoder running
const APP_ID = 'carsmoto_arview';
const CAM_FPS = 15;                         // camcluster --fps (1-30)
const CAM_RECT = '1320x640@400,136';        // camcluster --rect: its widget default (it knows no `turnview`)
// centre widget (0.11.0)
const WIDGETS = { arview: 'AR View', widget: 'Cluster renderer' };
const SETTINGS = path.join(DATA, 'settings.json'), LOG = path.join(DATA, 'turnview.log');
const LOG_MAX = 1024 * 1024, PUSH_MS = 250, RESTART_MS = 5000, RESTART_MAX_MS = 60000, YOUNG_MS = 10000;
const SPEED_MS = 200, EVENTS_MS = 1000, NAV_SILENT_MS = 10000, BUSY_MS = 10000, KILL_MS = 2000;
const MAX_CLIENTS = 4, CLIENT_BUF = 65536, LINE_MAX = 65536;
const GEN = 8;
const SUBS = ['sub 0xfb1a 128 7 24 0x8018', 'sub 0xfb1a 128 7 3 0x8003', 'sub 0xfb1a 128 7 23 0x8017'];
const GETTERS = { dart: 'call 0xfb1a 128 30 7', state: 'call 0xfb1a 128 3 7', provider: 'call 0xfb1a 128 29 7' };
const EVENTS = { 0x8018: 'dart', 0x8003: 'state', 0x8017: 'provider' };
const SPEED = 'call 0xb519 1 8 1';
// Use the original ID8 platform marker, not the fallback generation guess.
const ARC_SUPPORTED = fs.existsSync('/usr/lib/oap-mainapp21');
const ARC_CLAIM = process.env.TURNVIEW_ARC_CLAIM || '/run/carsmoto-arview-arc-attempt';
const ARC_LEASE = process.env.TURNVIEW_ARC_LEASE || '/run/carsmoto-arview-arc-video';

const mono = () => { const t = process.hrtime(); return t[0] * 1000 + t[1] / 1e6; };

/* a child (a .js one, the tests' fakes, under this node) -> the process, or null when it could not start; done(why)
 * is called once, whatever the way it ended (spawn error, exit, close) */
function child(p, args, log, done) {
    let c, ended = false;
    const end = (why) => { if (!ended) { ended = true; done(why); } };
    try {
        c = /\.js$/.test(p) ? spawn(process.execPath, [p].concat(args), { stdio: ['pipe', 'pipe', 'inherit'] })
            : spawn(p, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    } catch (e) { log(`${path.basename(p)}: ${e.message}`); setImmediate(() => end(e.message)); return null; }
    c.on('error', (e) => { log(`${path.basename(p)}: ${e.message}`); }); // close confirms the process has ended
    c.on('close', (code, sig) => end(`exit ${code}${sig ? ` ${sig}` : ''}`));
    c.stdin.on('error', (e) => log(`${path.basename(p)}: ${e.message}`));   // it died with a line on its way (EPIPE)
    return c;
}
/* the delay before starting a child again: RESTART_MS, doubled up to RESTART_MAX_MS while it keeps dying young */
function backoff(st, now) {
    st.delay = now - st.startedAt < YOUNG_MS ? Math.min(RESTART_MAX_MS, (st.delay || RESTART_MS / 2) * 2) : RESTART_MS;
    return st.delay;
}
const stop = (c) => { if (!c) return; const live = () => c.exitCode === null && c.signalCode === null; if (!live()) return; try { c.kill(); } catch (e) { /* gone */ } setTimeout(() => { if (live()) try { c.kill('SIGKILL'); } catch (e) { /* gone */ } }, KILL_MS); };

// ---- settings (pure; tests) ----
const DEFAULT_CAL = { h: 0.6, pitch: 3, fov: 60, yaw: 0, x: 0 };   // mgu-m4 front camera: the horizon near the middle (photo 2026-11-07)
const RANGE = { h: [0.3, 1.2], pitch: [0, 30], fov: [30, 120], yaw: [-10, 10], x: [-0.5, 0.5] };
/* cal values: p's where they are numbers, else cur's, else the default; each within its slider's range */
function clampCal(cur, p) {
    const out = {};
    Object.keys(RANGE).forEach((k) => {
        const ok = (o) => o && typeof o === 'object' && typeof o[k] === 'number' && isFinite(o[k]);
        const v = ok(p) ? p[k] : ok(cur) ? cur[k] : DEFAULT_CAL[k];
        out[k] = Math.min(RANGE[k][1], Math.max(RANGE[k][0], v));
    });
    return out;
}
const PICTURES = ['cluster', 'hu'];                      // 0.9.0: where the picture goes
function mergeSettings(cur, p) {
    const out = { enabled: cur && typeof cur.enabled === 'boolean' ? cur.enabled : true,
        picture: cur && PICTURES.indexOf(cur.picture) >= 0 ? cur.picture : 'cluster',
        arcRotate: !!(cur && cur.arcRotate === true), cal: clampCal(cur && cur.cal) };
    if (!p || typeof p !== 'object') return out;
    if (typeof p.enabled === 'boolean') out.enabled = p.enabled;
    if (typeof p.arcRotate === 'boolean') out.arcRotate = p.arcRotate;
    if (PICTURES.indexOf(p.picture) >= 0) out.picture = p.picture;
    if (p.cal) out.cal = clampCal(out.cal, p.cal);
    return out;
}

function main() {
    if (!ARC_SUPPORTED) { console.error('AR View requires iDrive 8'); return; }
    try { fs.mkdirSync(DATA); } catch (e) { /* there */ }
    function log(m) {
        const line = `${new Date().toISOString()} ${m}`;
        console.log(m);
        try { if (fs.statSync(LOG).size > LOG_MAX) fs.renameSync(LOG, `${LOG}.1`); } catch (e) { /* no file yet */ }
        try { fs.appendFileSync(LOG, `${line}\n`); } catch (e) { /* no data dir */ }
    }
    let shuttingDown = false;
    let settings = mergeSettings(null, null);
    try { settings = mergeSettings(JSON.parse(fs.readFileSync(SETTINGS, 'utf8')), null); } catch (e) { /* defaults */ }
    const save = () => {
        const keep = settings;
        try { fs.writeFileSync(`${SETTINGS}.new`, JSON.stringify(keep, null, 2)); fs.renameSync(`${SETTINGS}.new`, SETTINGS); return true; } catch (e) { log(`settings: ${e.message}`); return false; }
    };
    // no front camera on this car (the app's camreq 'rearonly': the ECU gave the rear camera alone, never the front) -
    // kept in a file so the widget says so at once after every start, with or without a route; gone as soon as the
    // front view works or camcluster decodes (its frames hold the front camera). 0.2.1: 0.2.0's file `nofront` was
    // guessed from a front view that did not come (wrong on a BMW XM with cameras): dropped, and app 1.1.0's
    // 'nofront' counts as 'refused'
    const NOFRONT = path.join(DATA, 'rear-only');
    try { fs.unlinkSync(path.join(DATA, 'nofront')); } catch (e) { /* none */ }
    let noFront = fs.existsSync(NOFRONT);
    // was set before (never remembered), and the driver switches it on in the app; off it holds nothing (no camera
    // request, no video slot, the map area the stock map's / Waze's)
    log(`start: enabled ${settings.enabled}, cal ${JSON.stringify(settings.cal)}${noFront ? ', no front camera (saved)' : ''}`);

    const status = { camera: 'off', rect: null, route: 'none', provider: null, maneuver: null, cr: 'connecting', backend: null,
        nav: 'waiting', state: 'none', camreq: 'idle', noFront, widget: WIDGETS.widget, hu: 'off', slot: 'none' };
    const arcWriter = AR.createSharedWriter({ command: hmi });
    const arc = AR.createController({ supported: ARC_SUPPORTED, now: mono, claim: AR.createClaim(ARC_CLAIM), write: arcWriter.send,
        change: (s) => { status.arcRotate = s; log(`AR rotation: ${s.state} ${s.detail}`); push(); } });
    status.arcRotate = arc.state();
    status.arcVideo = { state: 'off', detail: '' };
    const releaseAcks = new Map(), cameraPeers = new Set(), releasePeers = new Set();
    status.cameraHold = 0;
    status.cameraDemand = false;
    function videoStatus(state, detail) {
        status.arcVideo = { state, detail }; log(`AR video: ${state} ${detail}`); push();
    }
    function released(id, peer) {
        return status.cameraHold === id && clients.has(peer) && !cam &&
            Array.from(releasePeers).every(c => releaseAcks.get(c) === id);
    }
    function hold(id) {
        status.cameraHold = id; releaseAcks.clear(); releasePeers.clear();
        if (id) cameraPeers.forEach(c => releasePeers.add(c));
        if (id) {
            status.cameraDemand = false; lastView = ''; video(false); hu(false); scene.drop();
            stopCamera();
        } else if (at.target) scene.restore();
        push();
    }
    function awaitRelease(id, peer) {
        releasePeers.add(peer);
        const end = mono() + 25000;
        return new Promise(resolve => {
            const poll = () => {
                if (released(id, peer)) return resolve(true);
                if (status.cameraHold !== id || !clients.has(peer) || mono() >= end) return resolve(false);
                setTimeout(poll, 100);
            }; poll();
        });
    }
    const arcSession = createArcSession({ eligible: () => ARC_SUPPORTED && !shuttingDown, hold, release: awaitRelease, released,
        write: arcWriter.send, status: videoStatus,
        reserve(ms) { try { fs.writeFileSync(ARC_LEASE + '.new', String(mono() + ms), { mode: 0o600 }); fs.renameSync(ARC_LEASE + '.new', ARC_LEASE); return true; } catch (e) { log('AR video lease: ' + e.message); return false; } },
        clear() { try { fs.unlinkSync(ARC_LEASE); } catch (_) {} } });
    const onHu = () => settings.picture === 'hu';
    // the turns are followed while AR View is on or the picture is the head unit's (its page works switched off too)
    const tracking = () => settings.enabled || onHu();
    let crTarget = null;                                // the target, from cluster-render's hello (null: none yet)
    function setNoFront(on) {
        if (on === noFront) return;
        noFront = on; status.noFront = on; scene.noFront(on);
        try { if (on) fs.writeFileSync(NOFRONT, 'rear camera only\n'); else fs.unlinkSync(NOFRONT); } catch (e) { log(`rear-only: ${e.message}`); }
        log(on ? 'camera: this car has no front camera' : 'camera: the front camera works');
    }
    const nav = createNav({ log, now: mono, gen: GEN }), track = createTrack({ passedMs: +process.env.TURNVIEW_PASSED_MS || 0 });
    let calibBy = null, lastNavAt = 0;
    track.enabled(tracking());

    // ---- cluster-render: the client keeps trying (also while the service is not installed yet) and makes every layer
    // again on each connection ----
    const { ClusterRender } = require('./cluster_render_client');
    const cr = new ClusterRender('carsmoto-arview', CR_SOCKET), scene = createScene(cr, { log, now: mono });
    scene.setCal(settings.cal); scene.noFront(noFront); scene.disabled(!settings.enabled); scene.hu(onHu());   // (each tick after)
    let at = { target: null, rect: null }, atKey = '';
    cr.on('ready', () => {
        status.backend = cr.backend;
        status.cr = cr.backend === 'id8' ? 'connected' : 'unsupported';
        if (status.cr !== 'connected') { crTarget = null; at = { target: null, rect: null }; atKey = ''; scene.drop(); video(false); push(); return; }
        crTarget = `,${cr.targets}`.indexOf(',arview:') >= 0 ? 'arview' : null;
        log(`cluster-render: target ${crTarget}`);
        place(); push();
    });
    cr.on('disconnected', () => { status.cr = 'not running'; crTarget = null; atKey = ''; place(); push(); });
    function place() {
        const w = { target: crTarget, rect: null }, key = JSON.stringify(w);
        if (key === atKey) return;
        atKey = key; at = w;
        status.widget = WIDGETS[crTarget] || WIDGETS.widget;
        if (!w.target || status.cameraHold) scene.drop();
        else { scene.restore(); scene.retarget(w.target); }
        if (cam && !camEnding && !w.target && !huOn) stopCamera();
        push();
    }
    cr.on('budget', (cap) => scene.budget(cap));
    cr.on('refused', (op, ref, reason) => log(`cluster-render refused ${op} (ref ${ref}): ${reason}`));
    cr.on('layer', (ref, state, reason) => { if (/error/.test(state)) log(`layer ${ref}: ${state} ${reason || ''}`); });
    cr.connect();
    setInterval(() => {                                    // not connected: not installed, or not up
        if (cr.ready) return;
        const s = process.platform === 'win32' || fs.existsSync(CR_SOCKET) ? 'not running' : 'missing';
        if (s !== status.cr) { status.cr = s; push(); }
    }, RESTART_MS);

    // ---- hmictl serve: one line out, one ok / error line back, in order; "ev" lines are notifications ----
    let hm = null, hmOut = '', busy = null, busyTimer = null, speedQueued = false, subscribedAt = 0, hmWait = null;
    const hmSt = { startedAt: 0, delay: 0 }, queue = [], seen = {};
    function hmi(line, before) { return new Promise((res) => { queue.push({ line, res, before }); pump(); }); }
    function hmStart() {
        hmSt.startedAt = mono();
        const c = child(HMICTL, ['serve'], log, (why) => {
            log(`hmictl ended (${why})`);
            arc.invalidate(); arcWriter.invalidate();
            if (hm === c) { hm = null; hmOut = ''; }
            clearTimeout(busyTimer);
            // what was asked is lost with it: everything queued is answered now (the subscriptions are made again on the
            // next start), so a crash loop never piles up commands
            const lost = busy ? [busy].concat(queue.splice(0)) : queue.splice(0);
            busy = null;
            lost.forEach((q) => q.res('error hmictl exited'));
            if (shuttingDown) return;
            const d = backoff(hmSt, mono());
            hmWait = setTimeout(() => { hmWait = null; subscribe(); }, d);
        });
        if (!c) return false;
        hm = c;
        c.stdout.on('data', (d) => {
            hmOut += d;
            if (hmOut.length > LINE_MAX && hmOut.indexOf('\n') < 0) hmOut = '';      // not ours
            for (let n; (n = hmOut.indexOf('\n')) >= 0; hmOut = hmOut.slice(n + 1)) {
                const line = hmOut.slice(0, n).replace(/\r$/, '');
                if (line.startsWith('ev ')) onEvent(line); else if (/^(ok|error)\b/.test(line)) done(line);
            }
        });
        return true;
    }
    function pump() {
        if (shuttingDown || busy || !queue.length || hmWait) return;
        if (!hm && !hmStart()) return;
        busy = queue.shift();
        if (busy.before && !busy.before()) { const q = busy; busy = null; q.res('error cancelled before dispatch'); pump(); return; }
        busyTimer = setTimeout(() => { log(`hmictl: no answer to "${busy && busy.line}" in ${BUSY_MS} ms`); stop(hm); }, BUSY_MS);
        hm.stdin.write(`${busy.line}\n`);
    }
    function done(line) {
        clearTimeout(busyTimer);
        const b = busy; busy = null;
        if (b) b.res(line);
        pump();
    }
    function field(name, hex) {
        lastNavAt = mono();
        if (status.nav !== 'ok') { status.nav = 'ok'; push(); }
        if (nav.payload(name, hex)) seen[name] = true;     // seen once decoded: else its getter is asked
    }
    function onEvent(line) {
        const w = line.split(' '), svc = parseInt(w[1], 16), ev = parseInt(w[2], 16);
        if (svc === 0xfb1a && EVENTS[ev]) field(EVENTS[ev], w[3] || '');
        else if (svc === 0x1531 && ev === 0x8002) arc.vehicle(w[3] || '');
        else if (svc === 0xf8a6 && ev === 0x8001) arcWriter.event(w[3] || '');
    }
    function subscribe() {
        subscribedAt = mono();
        SUBS.forEach((l) => hmi(l));
        if (ARC_SUPPORTED) hmi(AR.COND_SUB).then((r) => log(`AR VehicleCondition: ${r}`));
        setTimeout(() => Object.keys(GETTERS).forEach((f) => {                // a field silent 2 s after subscribing
            if (seen[f]) return;
            hmi(GETTERS[f]).then((r) => { if (r.startsWith('ok ') && !seen[f]) field(f, r.slice(3).trim()); });
        }), 2000);
    }
    setInterval(() => {                                     // the speed, by its getter: each reply is fresh
        if (speedQueued || hmWait) return;
        speedQueued = true;
        hmi(SPEED).then((r) => {
            speedQueued = false;
            const kmh = r.startsWith('ok ') ? speedKmh(r.slice(3).trim()) : null;
            track.speed(kmh, mono());
            arc.tick();
        });
    }, SPEED_MS);
    // CarPlay / Android Auto: the phone's maneuvers, asked of GuidanceEventList (no notifier without a view of our own);
    // in the options the dart was decoded with (the placeholder dart arrives first)
    let eventsQueued = false, queryOpts = null, query = '';
    setInterval(() => {
        const o = nav.opts();
        if (eventsQueued || hmWait || !o || nav.record().provider === 'BMW') return;
        if (o !== queryOpts) { queryOpts = o; query = `call 0xfb1b 128 4 5 ${queryHex(o, GEN)}`; }
        eventsQueued = true;
        hmi(query).then((r) => {
            eventsQueued = false;
            if (r.startsWith('ok ')) field('events', r.slice(3).trim());
        });
    }, EVENTS_MS);
    subscribe();

    // ---- mgu-camcluster: the video, as its status lines say ----
    let cam = null, camOut = '', videoOn = false, huOn = false, camEnding = false, camStopTimer = null, retryAt = 0;
    function stopCamera() {
        if (!cam || camEnding) return;
        const c = cam; camEnding = true;
        try { c.stdin.end(); } catch (_) {}
        camStopTimer = setTimeout(() => { if (cam === c) stop(c); }, 1000);
    }
    const camSt = { startedAt: 0, delay: 0 };
    function camPlace() { return ['arview', CAM_RECT, false]; }
    function camState(s) {
        if (status.camera === s) return;
        log(`camera: ${s}`); status.camera = s; scene.camera(s);
        if (s === 'decoding') setNoFront(false);
        push();
    }
    function camStart() {
        if (shuttingDown || cam || status.cameraHold || (!videoOn && !huOn) || (!huOn && !crTarget) || mono() < retryAt) return;                      // (one running, or no hello yet: the first one starts it)
        camSt.startedAt = mono();
        if (!fs.existsSync(CAMCLUSTER)) { camState('missing'); retryAt = mono() + backoff(camSt, mono()); return; }
        // the widget picked in the cluster's widget menu (user 2026-11-06: only where it is picked)
        // 0.3.1 (user 2026-11-13): 15 pictures a second, not camcluster's 20: room for the head unit (~3 MB/s upload)
        camEnding = false;
        const p = camPlace();
        const args = ['--control', 'stdin', '--target', p[0], '--rect', p[1]].concat(p[2] ? ['--crop', '--pixels', String(p[3])] : [], ['--fps', String(CAM_FPS), '--hu', HU_FILE]);
        const c = child(CAMCLUSTER, args, log, (why) => {
            const asked = camEnding;                          // we ended it (another place / picture), not a crash
            log(`mgu-camcluster ended (${why})`);
            if (cam === c) { clearTimeout(camStopTimer); camStopTimer = null; cam = null; camOut = ''; huState('off'); camState('off'); }
            // stopped for the other widget / slot or the other picture (0.10.0): on it at once; review: also when asked and the
            // place came back meanwhile (panel -> map -> panel before it exited): never the crash backoff for that
            if (asked || status.cameraHold || (!videoOn && !huOn)) return;
            camState('restarting'); retryAt = mono() + backoff(camSt, mono());
        });
        if (!c) return;
        cam = c;
        c.stdout.on('data', (d) => {
            if (cam !== c || camEnding) return;
            camOut += d;
            if (camOut.length > LINE_MAX && camOut.indexOf('\n') < 0) camOut = '';
            for (let n; (n = camOut.indexOf('\n')) >= 0; camOut = camOut.slice(n + 1)) camLine(camOut.slice(0, n).replace(/\r$/, ''));
        });
        c.stdin.write(`video ${videoOn ? 'on' : 'off'}\nhu ${huOn ? 'on' : 'off'}\n`);
    }
    function huState(s) {
        if (status.hu === s) return;
        log(`head unit picture: ${s}`); status.hu = s;
        push();
    }
    function camLine(line) {                                // anything else on its stdout (a library's print) is ignored
        let m;
        if ((m = /^rect full (\d+)x(\d+)@(-?\d+),(-?\d+)$/.exec(line))) {   // 0.5.0: the whole frame only
            if (camEnding || !at.target) return;          // (0.11.0: one leaving its old place, or nothing drawn)
            status.rect = 'full';
            scene.rect({ w: +m[1], h: +m[2], x: +m[3], y: +m[4] });
            push();
        } else if ((m = /^video (idle|waiting|decoding|stalled|off|refused)$/.exec(line))) camState(m[1]);   // 0.6.1: refused
        else if ((m = /^hu (off|waiting|decoding|stalled)$/.exec(line))) {                 // 0.9.0: the head unit's frames
            huState(m[1]);
            if (m[1] === 'decoding') setNoFront(false);
        }
    }
    function video(on) {
        if (on === videoOn) return;
        videoOn = on;
        log(`video ${on ? 'on' : 'off'}`);
        if (cam && !camEnding) cam.stdin.write(`video ${on ? 'on' : 'off'}\n`);   // (ending: the next one told at its start)
    }
    function hu(on) {                                       // 0.9.0: camcluster's frames for the head unit
        if (on === huOn) return;
        huOn = on;
        log(`head unit picture ${on ? 'on' : 'off'}`);
        if (cam && !camEnding) cam.stdin.write(`hu ${on ? 'on' : 'off'}\n`);
    }

    // ---- the app: started when the camera is wanted and it is not connected ----
    const clients = new Set();
    let startedAt = -Infinity;
    // after a start of the head unit it is not offered yet or answers "no reply" / code 4 (UNKNOWN_ERROR): asked again
    function startApp() {
        if (clients.size || mono() - startedAt < START_MS) return;
        startedAt = mono();
        hmi(`start ${APP_ID}`).then((r) => {
            log(`app start: ${r}`);
            if (/code 1\b/.test(r)) startedAt += 9 * START_MS;     // APP_NOT_INSTALLED: asked again far less often
            else if (/not there|no reply|code 4\b/.test(r)) startedAt -= START_MS - START_SOON_MS;   // not ready yet
        });
    }

    // ---- the tick ----
    nav.on('change', (r) => {
        track.nav(r, mono());
        status.route = r.active ? 'active' : r.recalc ? 'recalculating' : 'none';
        status.provider = r.active || r.recalc ? r.provider : null;
        status.maneuver = r.kind ? { kind: r.kind, angle: r.angle, side: r.side, exit: r.exit, text: r.text } : null;
        push();
    });
    let lastState = '';                  // closeAt: switched off in the slot at (OFF_MS, below)
    setInterval(() => {
        if (shuttingDown) return;
        const t = mono(), v = track.tick(t); arc.tick();
        if (v.state !== lastState) { log(`state ${lastState || '-'} -> ${v.state}`); lastState = v.state; status.state = v.state; push(); }
        if (status.nav === 'waiting' && t - subscribedAt > NAV_SILENT_MS && !lastNavAt) { status.nav = 'no navigation data'; push(); }
        if (status.cameraHold) { video(false); hu(false); stopCamera(); return; }
        // 0.9.0: the head unit's picture while its page is open (it needs no cluster-render)
        hu(onHu() && viewers.size > 0);
        if (huOn) sendView(v); else lastView = '';
        // The central-display frame path is not gated by the cluster renderer's state.
        if (status.cr === 'unsupported') video(false);              // not our cluster: nothing drawn
        // calibrating: the marks in the cluster as before, also with the picture on the head unit
        const inCluster = !onHu() || !!calibBy;
        scene.hu(!inCluster);
        scene.show(v, t);
        const cluster = v.video && inCluster && status.cr === 'connected' && !!at.target;
        video(cluster);
        const want = cluster || huOn;
        if (want) camStart(); else stopCamera();
        // The visible Camera page is itself sufficient demand; do not wait for the decoder to receive frames first.
        const demand = !!cam && !camEnding && ((cluster && CAMERA_UP[status.camera]) || huOn);
        if (demand !== status.cameraDemand) { status.cameraDemand = demand; push(); }
        // the app (it asks the camera ECU for the front view) only while the camera is really wanted: the widget shown
        // user 2026-11-15: never start in the background and take Drive Recorder's camera when not in use)
        if (demand) startApp();
    }, TICK_MS);

    // ---- the head unit's page (0.9.0): the card's pixels in CARD_FILE, its place and the sign's quads each tick ----
    const viewers = new Set();
    let lastView = '', cardKey = '', curCal = settings.cal;
    function writeCard(view) {
        const key = `${view.icon}|${view.text}|${view.dim ? 1 : 0}|${view.exit}`;
        if (key === cardKey) return cardKey;
        const p = C.card(view.icon, view.text, { dim: view.dim, exit: view.exit }), b = Buffer.from(p.rgba);
        for (let i = 0; i < b.length; i += 4) {                 // the renderer's pictures are premultiplied
            const a = b[i + 3];
            if (a < 255) { b[i] = Math.round(b[i] * a / 255); b[i + 1] = Math.round(b[i + 1] * a / 255); b[i + 2] = Math.round(b[i + 2] * a / 255); }
        }
        try { fs.writeFileSync(`${CARD_FILE}.new`, b); fs.chmodSync(`${CARD_FILE}.new`, 0o644); fs.renameSync(`${CARD_FILE}.new`, CARD_FILE); cardKey = key; } catch (e) { log(`card: ${e.message}`); }
        return cardKey;
    }
    function sendView(v) {
        const o = huOverlay(v, curCal);
        const m = JSON.stringify({ view: { hu: status.hu, card: o.card, cardKey: o.card ? writeCard(v) : '', cardW: C.CARD.w, cardH: C.CARD.h, sign: o.sign } });
        if (m === lastView) return;
        lastView = m;
        viewers.forEach((c) => send(c, `${m}\n`));
    }

    // ---- the control socket ----
    let pushTimer = null, pushedAt = -Infinity;
    const stateMsg = () => { const publicStatus = Object.assign({}, status); for (const key of ['arcRotate', 'arcVideo']) if (publicStatus[key]) { publicStatus[key] = Object.assign({}, publicStatus[key]); delete publicStatus[key].detail; } return `${JSON.stringify({ state: { settings, status: publicStatus } })}\n`; };
    function send(c, m) {                                   // a client that does not read is dropped, not buffered for
        if (c.destroyed) return;
        if (c.bufferSize > CLIENT_BUF) { c.destroy(); return; }
        c.write(m);
    }
    function push() {
        if (pushTimer) return;
        const wait = Math.max(0, Math.min(PUSH_MS, PUSH_MS - (mono() - pushedAt)));
        pushTimer = setTimeout(() => {
            pushTimer = null; pushedAt = mono();
            const m = stateMsg();
            clients.forEach((c) => send(c, m));
        }, wait);
    }
    const applyCal = (c) => { curCal = c; scene.setCal(c); };
    function calibOff() { track.calib(false); calibBy = null; applyCal(settings.cal); }
    function request(c, q) {
        if (q.op === 'set') {
            const was = settings.enabled, wasPic = settings.picture, wasArc = settings.arcRotate;
            settings = mergeSettings(settings, q.settings);
            if (!ARC_SUPPORTED) settings.arcRotate = wasArc;
            if (save()) arc.setEnabled(settings.arcRotate);
            else settings.arcRotate = wasArc;
            // 0.3.2: off keeps the layers - the widget picked says "AR View is off" (it was black: car 2026-11-14)
            if (settings.enabled !== was) scene.disabled(!settings.enabled);
            if (settings.picture !== wasPic) log(`picture on: ${settings.picture === 'hu' ? 'the head unit' : 'the cluster'}`);
            track.enabled(tracking());
            if (!calibBy) applyCal(settings.cal);
            push();
        } else if (q.op === 'arcVideo') {
            arcSession.start(c).catch(e => { log('AR video: ' + String(e.message || e)); videoStatus('failed', 'Routine failed'); });
        } else if (q.op === 'cameraReleased' && q.id === status.cameraHold && q.id > 0) {
            releaseAcks.set(c, q.id);
        } else if (q.op === 'preview') {
            applyCal(clampCal(settings.cal, q.cal));
        } else if (q.op === 'calib') {
            if (q.on === true && status.cameraHold) return;
            if (q.on === true) { track.calib(true); calibBy = c; } else calibOff();
            push();
        } else if (q.op === 'reset') {
            settings = mergeSettings(settings, { cal: DEFAULT_CAL });
            save(); applyCal(settings.cal); push();
        } else if (q.op === 'camreq' && typeof q.state === 'string') {
            cameraPeers.add(c);
            status.camreq = q.state === 'nofront' ? 'refused' : q.state.slice(0, 20); scene.camreq(status.camreq);
            if (status.camreq === 'rearonly' && status.camera !== 'decoding' && status.hu !== 'decoding') setNoFront(true);
            else if (status.camreq === 'on') setNoFront(false);
            push();
        } else if (q.op === 'view') {                       // 0.9.0: the app's Camera page shown / gone
            if (q.on === true) viewers.add(c); else viewers.delete(c);
            lastView = '';
            log(`camera page ${q.on === true ? 'open' : 'closed'} (${viewers.size})`);
        } else send(c, stateMsg());                       // 'get' and anything else
    }
    try { fs.unlinkSync(CTL); } catch (e) { /* none yet */ }
    const srv = net.createServer((c) => {
        if (clients.size >= MAX_CLIENTS) { c.destroy(); return; }
        clients.add(c);
        log(`control: a client connected (${clients.size})`);   // (the app, or a test tool: when the app came)
        let buf = '';
        c.setEncoding('utf8');
        c.on('data', (d) => {
            buf += d;
            if (buf.length > LINE_MAX) { c.destroy(); return; }
            for (let n; (n = buf.indexOf('\n')) >= 0; buf = buf.slice(n + 1)) {
                let q;
                try { q = JSON.parse(buf.slice(0, n)); } catch (e) { continue; }
                if (q && typeof q === 'object') { try { request(c, q); } catch (e) { log('control request: ' + String(e.message || e)); } }
            }
        });
        c.on('error', () => {});
        c.on('close', () => {
            clients.delete(c); cameraPeers.delete(c); releaseAcks.delete(c);
            if (viewers.delete(c)) lastView = '';
            log(`control: a client left (${clients.size})`);
            if (calibBy === c) { log('app gone while calibrating: saved calibration back'); calibOff(); push(); }
            // no app: nobody asks the camera any more (its "refused" would make the next handover read No camera at once)
            if (!clients.size && status.camreq !== 'idle') { status.camreq = 'idle'; scene.camreq('idle'); }
        });
        send(c, stateMsg());
    });
    srv.on('error', (e) => log(`control socket: ${e.message}`));
    srv.listen(CTL, () => { try { fs.chmodSync(CTL, 0o666); } catch (e) { /* a pipe on the PC */ } });

    try { const ms = Number(fs.readFileSync(ARC_LEASE, 'utf8')) - mono(); if (ms > 0 && ms <= 250000) arcSession.restore(ms); else fs.unlinkSync(ARC_LEASE); } catch (_) {}
    arc.setEnabled(settings.arcRotate);
    const quit = () => { if (shuttingDown) return; shuttingDown = true; arcSession.close(); arc.close(); arcWriter.close(); scene.drop(); cr.close(); video(false); hu(false); stopCamera(); if (hm) stop(hm); srv.close(); setTimeout(() => process.exit(0), 3500); }; 
    process.on('SIGTERM', quit);
    process.on('SIGINT', quit);
}

if (require.main === module) main();
module.exports = { mergeSettings, clampCal, backoff, DEFAULT_CAL, RANGE };
