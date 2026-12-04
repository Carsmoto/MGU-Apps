#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
/* patchd — the root helper that applies and reverts the carplay and Android
 * Auto patches when the iDrive app asks, so no shell is needed. It is the
 * same model as mgu-updater: a root daemon on a /dev/shm socket
 * (root:tm_oap_app, 0660) that the unprivileged app drives.
 *
 * It does two privileged things. On an apply/revert request it plans the
 * patch in memory with the vetted patcher (carplay_patch.js, aapd_patch.js,
 * which refuse an unknown binary) and arms it (inmem.js), or turns it off; a
 * patch an earlier release wrote to the files is put back first, from
 * verified backups, with / remounted read-write only for that write. The
 * change takes effect when the service next starts: patchd restarts carplay
 * only when recmgr loaded its restart entry this boot and systemd loaded the
 * tool's drop-in for it (restartBlocked), else at the next head-unit start;
 * aapd's change always waits for the next head-unit start.
 * It applies no patch on its own. Explicit
 * capture commands go to the DLT capture service on its own socket; reading
 * logs does not change tracing mode. Started with --dlt-capture (its unit),
 * the daemon runs that service too (dlt_capture.js host, captureCheck): a
 * failure of it restarts the service, never the daemon, and its lines are
 * kept apart from the daemon's own log. It also reads which Wi-Fi band wireless CarPlay
 * runs on (wifi_band.js), from wpa_supplicant's D-Bus, which only root may
 * use, and reports it in its status.
 *
 * Protocol (newline-delimited JSON, one object per line):
 *   app -> patchd  {"cmd":"status"}
 *                  {"cmd":"apply","panel":"high"|"mid","mode":"fifo"|"udp"|"avb"}
 *                    all modes apply the variant gate + self-start; they differ
 *                    only in the sink. avb = stock avb:// sink (the mode the app
 *                    applies; the render joins the media bus); udp = udp://
 *                    stream sink (the bridge accepts a stream where it rejects a
 *                    file); fifo = file:// FIFO sink
 *                  {"cmd":"revert"}
 *                  {"cmd":"cp-safearea","value":"standard"|"yandex"|"x:NNN"}
 *                    save the global CarPlay guidance area; replan an enabled
 *                    patch in memory, or keep the choice for the next apply
 *                  {"cmd":"aa-apply"} | {"cmd":"aa-revert"}   the Android Auto patch
 *                  {"cmd":"aa-density","value":n} | {"cmd":"aa-card","value":"shown"|"hidden"}
 *                                   save the choice and, with the patch on,
 *                                   plan it again (one change per DENSITY_SPACING_MS)
 *                  {"cmd":"reboot"} activate a deferred patch with a normal
 *                                   head-unit restart through NSM (so carplay
 *                                   and aapd next start from the patched
 *                                   binaries). Only while a change, CarPlay's
 *                                   or Android Auto's, is pending; never
 *                                   stops/restarts carplay or aapd.
 *                                   reboot-reply carries ok/reason.
 *                  {"cmd":"logs"}   carplay + marker + avb log lines, dlt-receive health, patchd log,
 *                                   the capture service's log ("capture")
 *                                   (to the asker, read-only). LOGS_SOCK
 *                                   (root:systemd-journal, 0660: Save logs)
 *                                   takes this command alone, one a connection,
 *                                   and answers with the lines and health only
 *                  {"cmd":"cluster","on":0|1}
 *                  {"cmd":"hud","on":0|1}
 *                  {"cmd":"hud-size","hud_width_pct":0|20..100}   (over 85 saved as 85)
 *                  {"cmd":"hud-pos","hud_x":-800..800,"hud_y":-800..800}
 *                  {"cmd":"hud-keep-shown","on":0|1}
 *                                   the map on the cluster on or off, on the HUD on
 *                                   or off, the HUD's size
 *                                   (0: the default box), where it is moved from
 *                                   the centre (HUD pixels) and whether it stays
 *                                   shown over BMW's pop-ups, saved for the render's
 *                                   next start as "cluster", "hud", "hud_width_pct",
 *                                   "hud_offset_x", "hud_offset_y" and
 *                                   "hud_keep_shown" in MAP_STATE
 *                                   (the app changes the running render itself).
 *                                   Changes are written together MAP_SAVE_MS
 *                                   after the last one; the reply (cluster-reply,
 *                                   hud-reply, hud-size-reply, hud-pos-reply,
 *                                   hud-keep-shown-reply)
 *                                   follows the write and carries ok, the values
 *                                   saved, reason and the settings in effect.
 *                                   With "profile":"<id>"|null and "own":0|1
 *                                   (the driver profile and set the app's page
 *                                   showed), each is saved only while that
 *                                   profile and set are in effect; without, only
 *                                   while no driver has own settings. Otherwise
 *                                   nothing is saved and the reply carries ok
 *                                   false, refused "profile", reason, the
 *                                   settings in effect and own_settings.
 *                  {"cmd":"profile","id":"<id>"|null}
 *                  {"cmd":"profile-own","id":"<id>","on":0|1}
 *                                   the driver profile now (the head unit's user
 *                                   account, as the app reads it; null: none)
 *                                   and whether it has map settings of its own
 *                                   (profileCmd): its own or the shared ones are
 *                                   saved in MAP_STATE; profile-own only for the
 *                                   profile last told. The reply (profile-reply,
 *                                   profile-own-reply) carries ok, id, own, the
 *                                   settings in effect, changed (the render
 *                                   is to be moved to them) and own_settings, or
 *                                   reason. own_settings (also in each status):
 *                                   whether any driver has own map settings.
 *                  {"cmd":"capture-start"|"capture-stop"|"capture-status"}
 *                                   (capture-reply to the asker; every client gets
 *                                   ev capture, also once a second)
 *   patchd -> app  {"ev":"status","state":...,"panel":...,"mode":...,"res":...,"safe":...,"reason":...,"carplay":...,
 *                   "pending":...,"conflict":...,"removable":...,"busy":...,"restart":...,"aa":...}
 *                    state: original | patched | unknown | busy | error
 *                    removable: Remove patch would change carplay now (a
 *                    patch of ours on disk, waiting for a restart or not);
 *                    aa.removable the same for aapd and aapd.conf
 *                    mode (when patched): fifo | udp | avb
 *                    res, safe (when the IC_HIGH geometry is patched): the
 *                    advertised size "WxH" and its safe area "WxH+X+Y", else null
 *                    safearea: chosen guidance area, "standard" | "yandex" | "x:NNN"
 *                    carplay (after an apply/revert that changed the binary):
 *                    restarted | deferred (takes effect at the next head-unit
 *                    start; state is unknown with that reason until then)
 *                    pending: apply | revert, while a written change waits for
 *                    the next head-unit start (carplay is then deferred)
 *                    aa: Android Auto's patch, {state, reason, conflict, pending,
 *                    aapd (deferred), dpi and diskCard (on disk),
 *                    runDpi and runCard (while pending: what aapd runs until
 *                    the next start, null for no patch), density and card
 *                    (chosen), densities [min, max, step], changeAt (while a
 *                    density or card change is refused: when one is taken
 *                    again), error (why the last Android Auto change failed)}
 *                    busy: carplay | aa | restart while an operation runs, else null
 *                    restart: {state: idle | restarting | failed, code (when
 *                    failed: refused, stayed or error), reason, possibleAt
 *                    (while the restart limit holds: when one is taken again)}
 *                    recovered: n, while the original boot recovery restored
 *                    after n failed head-unit starts is on disk (also in aa,
 *                    with recoveredWhy: crash when the patched aapd
 *                    crashed, boot for failed head-unit starts)
 *                    removed: "user" while Remove patch keeps the patch off
 *                    (also in aa)
 *                    wifi: {band: "5" | "2.4", iface, freq (MHz)} while
 *                    CarPlay runs over Wi-Fi and its band is known, else
 *                    null (wifi_band.js); a status goes out when it changes
 *                    conflict: why the patch is not applied when the tool is
 *                    installed (a head unit that refuses our parts: "not
 *                    supported on this car (head unit: ...)"; a binary the
 *                    patcher cannot patch (an edit site not found or not
 *                    verified: "not patchable: ..."), one something else
 *                    modified, a cluster coding other than KI_KOMBI_VARIANT
 *                    7 (aapd_patch.js codingRefusal: "built in on this
 *                    cluster (...)" for 9 and 10, "not supported on this
 *                    car (KI_KOMBI_VARIANT 0: ...)", "not supported on this
 *                    cluster (...)"), a carplay.service that starts another
 *                    program)
 *                  {"ev":"refused","cmd":...,"reason":...}   to the asker: a command
 *                                   not taken (another operation runs, the
 *                                   spacing between changes, a bad value, an
 *                                   apply on a head unit that refuses it)
 *                  {"ev":"log","line":...}   the backlog on connect, then each new line
 *
 * Install-time activation (the deploy tool's activate and deactivate hooks,
 * run as root once a version is in place and before it is removed):
 *
 *   patchd.js activate     arms in memory what each Patch button applies, over
 *                          the original or an older patch of ours (put back
 *                          first), on any build the patcher plans (on trial
 *                          until it ran healthy on this car), unless the user
 *                          or boot recovery turned it off or a conflict
 *                          stands; never stops or restarts
 *                          carplay or aapd: the change waits for the next
 *                          head-unit start (pending apply). Once per unit, on
 *                          HIGH F, it also applies it over the original our
 *                          trusted backup holds (highfReset)
 *   patchd.js deactivate   turns both patches off (pending revert), puts back
 *                          an older patch of ours and drops our backups
 *
 * Each prints a JSON line last: "status" what it did, "reboot" why a head-unit
 * start is needed. It exits non-zero only when it changed nothing and could
 * not do its job (the install is then rolled back, the removal refused); a
 * refusal of the patcher to touch a binary it does not know is a conflict,
 * not a failure.
 *
 * Node 8.16.2 on the unit. No dependencies.
 */
'use strict';

var fs = require('fs');
var net = require('net');
var path = require('path');
var cp = require('child_process');

var lock = require('./remount_lock.js');
var bootIds = require('./boot_id.js');
var headUnit = require('./head_unit.js');
var record = require('./patch_record.js');
var wifiBand = require('./wifi_band.js');
var inmem = require('./inmem.js');

var HERE = __dirname;
var PATCHER = path.join(HERE, 'carplay_patch.js');
var TARGET = process.env.WOC_CARPLAY || '/usr/bin/carplay';
var FIFO = process.env.WOC_FIFO || '/run/waze-on-cluster/alt.h264';
/* The local UDP sink for udp mode. Must match the render's udp_port
 * (waze-on-cluster.conf); the render listens on 127.0.0.1:UDP_PORT. */
var UDP_PORT = process.env.WOC_UDP_PORT || '20557';
var HUD_MAX_PCT = 85;   /* the widest HUD map size: wider is cut off at the HUD's edges */
var SOCK = process.env.WOC_PATCH_SOCK || '/dev/shm/waze-on-cluster/patch.sock';
var SOCK_GROUP = process.env.WOC_PATCH_GROUP || 'tm_oap_app';
var LOGS_SOCK = process.env.WOC_PATCH_LOGS_SOCK || path.join(path.dirname(SOCK), 'patch-logs.sock');
var LOGS_GROUP = process.env.WOC_PATCH_LOGS_GROUP || 'systemd-journal';
var MOUNT = process.env.WOC_MOUNT || '/bin/mount';
var PROC_MOUNTS = process.env.WOC_PROC_MOUNTS || '/proc/mounts';

var AA_PATCHER = path.join(HERE, 'aapd_patch.js');
var AAPD = process.env.WOC_AAPD || '/usr/bin/aapd';
var AAPD_CONF = process.env.WOC_AAPD_CONF || '/etc/aapd.conf';
var CODING = process.env.WOC_CODING || '/dev/shm/rawcodingdata';
var aapdConf = require('./aapd_conf.js');
/* The density the owner chose for Android Auto, and the head-unit restarts
 * asked for, kept across updates. */
var STATE_DIR = process.env.WOC_STATE_DIR || '/var/opt/waze-on-cluster';
var AA_DPI_FILE = path.join(STATE_DIR, 'aa-density');
var AA_CARD_FILE = path.join(STATE_DIR, 'aa-card');
/* The saved global CarPlay guidance area; separate from driver profiles. */
var carplayArea = require('./carplay_area.js');
var CP_AREA_FILE = carplayArea.file(STATE_DIR);
/* With the turn card hidden, the crop waze-on-cluster.service passes to the
 * render (EnvironmentFile): the card's rows grow with the density. The
 * shipped waze-on-cluster.conf holds the crop for the card shown. */
var AA_CROP_ENV = path.join(STATE_DIR, 'aa-crop.env');
var REBOOTS_FILE = path.join(STATE_DIR, 'reboots.json');
/* The targets the HIGH F reset is done with (highfReset): { carplay, aa },
 * each "applied", "left" or "user". */
var HIGHF_MARKER = path.join(STATE_DIR, 'highf-repatched');
/* The boot a restart was asked for in: boot recovery takes the end of that
 * boot for an orderly one. */
var RESTART_FILE = path.join(STATE_DIR, 'restart-requested');
/* A density or turn-card change plans a new copy of aapd.conf: at most one
 * per DENSITY_SPACING_MS. A head-unit restart at most one per
 * REBOOT_SPACING_MS, across patchd restarts too. */
var DENSITY_SPACING_MS = parseInt(process.env.WOC_DENSITY_SPACING_MS, 10) || 10000;
var REBOOT_SPACING_MS = 10 * 60 * 1000;
/* The deploy tool SIGKILLs a hook after 120 s (mgu-deploy hookTimeoutMs).
 * A hook ends by HOOK_DEADLINE_MS: every command it runs is cut to what is
 * left, keeping RO_RESERVE_MS for putting / back read-only, and Android
 * Auto's step starts only with AA_HOOK_MIN_MS left. */
var HOOK_DEADLINE_MS = parseInt(process.env.WOC_HOOK_DEADLINE_MS, 10) || 105000;
var RO_RESERVE_MS = 22000;
var AA_HOOK_MIN_MS = 40000;
function monoMs() { var h = process.hrtime(); return h[0] * 1000 + Math.floor(h[1] / 1e6); }
var hookDeadline = 0;
function tmo(ms) { return hookDeadline ? Math.max(1000, Math.min(ms, hookDeadline - monoMs() - RO_RESERVE_MS)) : ms; }
function roTmo(ms) { return hookDeadline ? Math.max(1000, Math.min(ms, hookDeadline - monoMs())) : ms; }
/* A user's change waits this long for the shared remount lock, then gives
 * up: nothing writes / without it. */
var OP_LOCK_WAIT_MS = parseInt(process.env.WOC_OP_LOCK_WAIT_MS, 10) || 15000;

var clients = [];
var logLines = [];
var busy = null;             /* the target an operation runs for: 'carplay' | 'aa' */
var rebooting = false;       /* a reboot was requested; ignore further requests */
var quitting = false;        /* SIGTERM: finish the active patch operation */
var lastDensityAt = -Infinity;
var aaError = null;          /* why the last Android Auto change failed, until one succeeds */
var restartFail = null;      /* the last restart that failed: {code, reason}, until the next is taken */

/* A deferred patch is activated by a normal head-unit restart, which makes
 * carplay and aapd start from the patched binaries. Never a systemctl
 * stop/restart of either (that power-cycles the unit via the crash
 * handler). The restart is the Node State Manager's, the request the HMI's
 * own restart sends (reason 7, Application; a normal shutdown), so every
 * shutdown client gets its shutdown event; systemd's reboot stops BMW's
 * services by their KillSignal (SIGABRT for many). nsm_control exits 0
 * also when NSM did not take the request, and then prints
 * "[Error. <why>]". */
var REBOOT_CMD = (process.env.WOC_REBOOT_CMD || '/usr/bin/nsm_control --requestRestart 7 --normal').split(' ');
var REBOOT_CMD_TIMEOUT_MS = 30000;
/* A restart NSM took that has not taken the unit down by then failed. */
var REBOOT_WAIT_MS = parseInt(process.env.WOC_REBOOT_WAIT_MS, 10) || 180000;
/* The local conf waze-on-cluster up to 0.10.9 reads over its configuration;
 * later versions do not read it. It stays on the unit for a downgrade, kept
 * one every release starts with (moveMapSettings, moveFeatures). */
var LOCAL_CONF = process.env.WOC_LOCAL_CONF || '/var/opt/waze-on-cluster/waze-on-cluster.local.conf';
/* Where the map shows and the HUD map's size, place and whether it stays
 * shown over BMW's pop-ups, as the app chose them: the render reads this file (its map_state_file) over its
 * configuration. Not in LOCAL_CONF, which waze-on-cluster 0.8 refuses to
 * start with any of MAP_KEYS in. */
var MAP_STATE = path.join(STATE_DIR, 'map.state.conf');
var MAP_KEYS = ['cluster', 'hud', 'hud_width_pct', 'hud_offset_x', 'hud_offset_y', 'hud_keep_shown'];
/* The opt-in settings: the render reads this file (its features_file) over
 * its configuration. Not in LOCAL_CONF, which every release up to 0.10.7
 * refuses to start with any of FEATURE_KEYS in; no release before 0.10.9
 * reads FEATURES. */
var FEATURES = path.join(STATE_DIR, 'features.conf');
var FEATURE_KEYS = ['hosted_vpp_scale', 'always_packed'];

/* A key = value file's settings (a key += value line's value as the key's);
 * none when it cannot be read. */
function readConf(file) {
    var conf = {};
    try {
        fs.readFileSync(file, 'utf8').split('\n').forEach(function (l) {
            var m = /^\s*(\w+)\s*\+?\s*=\s*(.*?)\s*$/.exec(l);
            if (m) conf[m[1]] = m[2];
        });
    } catch (e) {}
    return conf;
}

/* Rewrites a key = value file: each key of set replaced or added, each key
 * of drop removed (its key += value lines too), the other lines kept as they
 * are. Atomic (saveFile). */
function rewriteConf(file, set, drop) {
    var lines = [];
    try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    var keys = Object.keys(set).concat(drop);
    lines = lines.filter(function (l) { return !keys.some(function (k) { return new RegExp('^\\s*' + k + '\\s*\\+?\\s*=').test(l); }); });
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    Object.keys(set).forEach(function (k) { lines.push(k + ' = ' + set[k]); });
    saveFile(file, lines.length ? lines.join('\n') + '\n' : '');
}

/* A map setting's value as a file holds it: a whole number in the key's
 * range (the commands' below). */
function mapValueOk(k, v) {
    var n = Number(v);
    return /^-?\d+$/.test(v) && (k === 'hud_width_pct' ? n === 0 || (n >= 20 && n <= 100)
        : /^hud_offset_/.test(k) ? n >= -800 && n <= 800 : n === 0 || n === 1);
}

/* Moves any of MAP_KEYS found in LOCAL_CONF into MAP_STATE, a value already
 * there kept and one out of range dropped, then removes them from
 * LOCAL_CONF, its other lines kept: waze-on-cluster 0.8 refuses to start
 * with a key it does not know in LOCAL_CONF, and "Undo update" goes back to
 * it. */
function moveMapSettings() {
    var local = readConf(LOCAL_CONF), state = readConf(MAP_STATE), move = {};
    var found = MAP_KEYS.filter(function (k) { return k in local; });
    if (!found.length) return;
    found.forEach(function (k) { if (!(k in state) && mapValueOk(k, local[k])) move[k] = local[k]; });
    try {
        if (Object.keys(move).length) rewriteConf(MAP_STATE, move, []);
        rewriteConf(LOCAL_CONF, {}, MAP_KEYS);
        log('map settings moved from ' + LOCAL_CONF + ' to ' + MAP_STATE + ': ' + found.map(function (k) {
            return k + (k in move ? ' ' + move[k] : ' dropped');
        }).join(', '));
    } catch (e) { log('moving the map settings out of ' + LOCAL_CONF + ' failed: ' + e.message); }
}

/* Moves any of FEATURE_KEYS found in LOCAL_CONF into FEATURES, a valid
 * value already there kept and one other than 0 or 1 dropped. LOCAL_CONF is
 * rewritten first, its other lines kept: cut short between the two writes,
 * the setting is lost but LOCAL_CONF is one every release starts with.
 * True when LOCAL_CONF holds none of FEATURE_KEYS. */
function moveFeatures() {
    var local = readConf(LOCAL_CONF), feat = readConf(FEATURES), move = {};
    var found = FEATURE_KEYS.filter(function (k) { return k in local; });
    if (!found.length) return true;
    function value(v) { return v.replace(/\s*#.*$/, ''); }
    found.forEach(function (k) {
        var v = value(local[k]);
        if (!(k in feat && /^[01]$/.test(value(feat[k]))) && /^[01]$/.test(v)) move[k] = v;
    });
    try {
        rewriteConf(LOCAL_CONF, {}, FEATURE_KEYS);
        if (Object.keys(move).length) rewriteConf(FEATURES, move, []);
        log('opt-in settings moved from ' + LOCAL_CONF + ' to ' + FEATURES + ': ' + found.map(function (k) {
            return k + (k in move ? ' ' + move[k] : ' dropped');
        }).join(', '));
    } catch (e) { log('moving the opt-in settings out of ' + LOCAL_CONF + ' failed: ' + e.message); }
    return !FEATURE_KEYS.some(function (k) { return k in readConf(LOCAL_CONF); });
}

/* A HUD offset: a whole number in -800..800. */
function isOffset(v) {
    return typeof v === 'number' && v === Math.floor(v) && v >= -800 && v <= 800;
}
/* The map's settings wait MAP_SAVE_MS after the last change and go to
 * MAP_STATE in one write (a press of Move or a turn of the slider each
 * sends one, and each write syncs the flash); quit() writes what waits.
 * Each request's reply follows the write: ok, or why it failed, and the
 * values saved for its keys. With driver profiles in use, PROFILES_FILE is
 * written first, in the same write (see Driver profiles). A write that
 * fails is tried again, SAVE_RETRY_MS later and then less often. */
var MAP_SAVE_MS = parseInt(process.env.WOC_MAP_SAVE_MS, 10) || 500;
var SAVE_RETRY_MS = parseInt(process.env.WOC_SAVE_RETRY_MS, 10) || 2000;
var SAVE_RETRY_MAX_MS = 60000;
var saveRetryMs = 0;
var mapSave = null;   /* { settings, asked: [{ sock, ev, keys, what }], profiles, timer } */
function pendingSave() {
    if (!mapSave) mapSave = { settings: {}, asked: [], profiles: false, timer: null };
    return mapSave;
}
function saveMapSettings(sock, ev, settings, what) {
    var m = pendingSave();
    Object.keys(settings).forEach(function (k) { m.settings[k] = settings[k]; });
    m.asked.push({ sock: sock, ev: ev, keys: Object.keys(settings), what: what });
    /* the set in effect, while PROFILES_FILE keeps it, keeps them */
    if (profiles && profilesKept(profiles) && Object.keys(settings).length) {
        var e = Object.assign({}, profileEntry(profiles) || mapSettingsNow());
        Object.keys(settings).forEach(function (k) { e[k] = settings[k]; });
        if (profiles.active) profiles.own[profiles.active] = e; else profiles.shared = e;
        m.profiles = true;
    }
    clearTimeout(m.timer);
    m.timer = setTimeout(flushMapSettings, MAP_SAVE_MS);
}
function flushMapSettings() {
    var m = mapSave, err = null;
    if (!m) return;
    mapSave = null;
    clearTimeout(m.timer);
    var keys = Object.keys(m.settings);
    var whats = m.asked.map(function (a) { return a.what; }).filter(function (w, i, all) { return w && all.indexOf(w) === i; }).join(', ');
    if (m.profiles) try { saveFile(PROFILES_FILE, profilesText(profiles)); } catch (e) { err = e; log('saving the driver profiles failed: ' + e.message); }
    if (!err && keys.length) try { rewriteConf(MAP_STATE, m.settings, []); } catch (e) { err = e; log('saving ' + (whats || 'the map settings') + ' failed: ' + e.message); }
    if (!err && keys.length) log(whats + ': ' + keys.map(function (k) { return k + ' ' + m.settings[k]; }).join(', ') + ' (saved for the next start)');
    if (err) saveLater(m.settings, m.profiles);
    else {
        saveRetryMs = 0;
        dropShared();
    }
    var inEffect = settingsInEffect();
    m.asked.forEach(function (a) {
        if (!a.sock) return;
        var r = { ev: a.ev, ok: !err, reason: err ? err.message : undefined, settings: inEffect };
        a.keys.forEach(function (k) { r[k] = m.settings[k]; });
        reply(a.sock, r);
    });
}
/* The same write again, SAVE_RETRY_MS later and then less often; what is
 * asked meanwhile joins it. Its replies are sent already. */
function saveLater(settings, withProfiles) {
    var again = pendingSave();
    Object.keys(settings).forEach(function (k) { again.settings[k] = settings[k]; });
    again.profiles = withProfiles;
    saveRetryMs = Math.min(saveRetryMs ? saveRetryMs * 2 : SAVE_RETRY_MS, SAVE_RETRY_MAX_MS);
    if (!quitting) again.timer = setTimeout(flushMapSettings, saveRetryMs);
}

/* Driver profiles. The map settings are shared by every driver profile; a
 * profile the app ticks Own settings for gets a copy of them that changes on
 * its own, and unticking goes back to the shared ones. MAP_STATE always
 * holds the settings in effect, so the render and a patchd without profiles
 * read it as they always have. While a profile has its own settings,
 * PROFILES_FILE holds every set, the one in effect too:
 *   { "shared": settings, "own": { "<id>": settings }, "active": "<id>" | null }
 * settings: every key of MAP_KEYS, a whole number; active: the profile whose
 * own settings are in effect (null: the shared ones). It is written before
 * MAP_STATE, so at every point PROFILES_FILE has each set right; at its start
 * patchd writes MAP_STATE again from it when the two differ. When the last
 * profile with its own settings is unticked, PROFILES_FILE keeps the shared
 * settings until MAP_STATE has them; then MAP_STATE alone holds the
 * settings, as without any profile with its own. The id
 * is the head unit's user account reference, as the app reads it: a key
 * here, never part of a path. A missing or unreadable PROFILES_FILE is no
 * profile with its own settings: the settings in MAP_STATE are the shared
 * ones. */
var PROFILES_FILE = path.join(STATE_DIR, 'profiles.json');
var PROFILE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@+={}-]{0,127}$/;
var MAX_OWN = 16;
var MAP_DEFAULTS = { cluster: 1, hud: 0, hud_width_pct: 0, hud_offset_x: 0, hud_offset_y: 0, hud_keep_shown: 0 };
var profiles = null;          /* PROFILES_FILE as read at the start, and changed since */
var currentProfile;           /* the profile the app last told (null: none; undefined: not told since the start) */
var restored = false;         /* MAP_STATE written from PROFILES_FILE at the start, not yet told to the app */

function profileIdOk(id) { return typeof id === 'string' && PROFILE_ID.test(id); }
/* A profile as the log names it: a short hash, not the account reference. */
function profileTag(id) { return id ? require('crypto').createHash('sha256').update(id).digest('hex').slice(0, 8) : 'none'; }
function profilesInUse(p) { return Object.keys(p.own).length > 0; }
/* PROFILES_FILE keeps the set in effect: a profile has its own settings, or
 * the shared ones wait to be in MAP_STATE. */
function profilesKept(p) { return profilesInUse(p) || !!p.shared; }
/* The settings in effect as PROFILES_FILE keeps them. */
function profileEntry(p) { return p.active ? p.own[p.active] : p.shared; }
/* Settings as PROFILES_FILE holds them, or null when any key is missing or
 * out of range; hud_keep_shown missing (a set saved before it) is its default. */
function profileSettings(o) {
    if (!o || typeof o !== 'object') return null;
    var s = {};
    for (var i = 0; i < MAP_KEYS.length; i++) {
        var k = MAP_KEYS[i];
        var v = typeof o[k] === 'number' ? String(o[k]) : k === 'hud_keep_shown' && !(k in o) ? String(MAP_DEFAULTS[k]) : null;
        if (v === null || !mapValueOk(k, v)) return null;
        s[k] = Number(v);
    }
    return s;
}
/* The settings MAP_STATE holds and what waits to be written there, the
 * render's defaults for a key it lacks. */
function mapSettingsNow() {
    var c = readConf(MAP_STATE), s = {};
    MAP_KEYS.forEach(function (k) { s[k] = k in c && mapValueOk(k, c[k]) ? Number(c[k]) : MAP_DEFAULTS[k]; });
    if (mapSave) MAP_KEYS.forEach(function (k) { if (k in mapSave.settings) s[k] = mapSave.settings[k]; });
    return s;
}
function sameSettings(a, b) { return MAP_KEYS.every(function (k) { return a[k] === b[k]; }); }
function readProfiles() {
    var p = { shared: null, own: Object.create(null), active: null }, j = null;
    try { j = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch (e) {
        if (e.code !== 'ENOENT') log('WARNING: driver profiles: ' + PROFILES_FILE + ' unreadable (' + e.message + '); the map settings in effect are the shared ones');
        return p;
    }
    if (!j || typeof j !== 'object' || !j.own || typeof j.own !== 'object' || Array.isArray(j.own)) {
        log('WARNING: driver profiles: ' + PROFILES_FILE + ' is not a profiles file; the map settings in effect are the shared ones');
        return p;
    }
    var dropped = 0;
    Object.keys(j.own).forEach(function (id) {
        var s = profileSettings(j.own[id]);
        if (profileIdOk(id) && s && Object.keys(p.own).length < MAX_OWN) p.own[id] = s; else dropped++;
    });
    p.shared = profileSettings(j.shared);
    p.active = profileIdOk(j.active) && p.own[j.active] ? j.active : null;
    if (dropped) log('WARNING: driver profiles: ' + dropped + ' unreadable profile(s) in ' + PROFILES_FILE + ' left out');
    if (j.active != null && !p.active) log('WARNING: driver profiles: the profile the map settings belong to is unknown; they are the shared ones');
    return p;
}
function profilesText(p) {
    var own = {};
    Object.keys(p.own).sort().forEach(function (id) { own[id] = p.own[id]; });
    return JSON.stringify({ shared: p.shared, own: own, active: p.active }) + '\n';
}
/* At the start: PROFILES_FILE, and MAP_STATE written from it when a write
 * between the two was cut short. */
function loadProfiles() {
    profiles = readProfiles();
    var want = profileEntry(profiles);
    if (want && !sameSettings(want, mapSettingsNow())) {
        try {
            rewriteConf(MAP_STATE, want, []);
            restored = true;
            log('driver profiles: the map settings of ' + (profiles.active ? 'driver profile ' + profileTag(profiles.active) : 'the shared settings') +
                ' written again from ' + PROFILES_FILE);
        } catch (e) {
            log('driver profiles: writing the map settings from ' + PROFILES_FILE + ' failed: ' + e.message);
            saveLater(want, false);
            return;
        }
    }
    dropShared();
}
/* No profile with its own settings, and MAP_STATE has the shared ones: they
 * are MAP_STATE's alone from here on. Kept, and tried again, while
 * PROFILES_FILE cannot be written. */
function dropShared() {
    if (!profiles || profilesInUse(profiles) || !profiles.shared) return;
    var shared = profiles.shared;
    profiles.shared = null;
    try { saveFile(PROFILES_FILE, profilesText(profiles)); } catch (e) {
        profiles.shared = shared;
        log('saving the driver profiles failed: ' + e.message);
        saveLater({}, true);
    }
}

/* {"cmd":"profile","id"}: the driver profile now (null: none), its own
 * settings or the shared ones put in effect. {"cmd":"profile-own","id","on"}:
 * the profile in effect's own settings on (a copy of the settings in effect)
 * or off (the shared ones back); refused for another id. Either replies
 * <cmd>-reply with ok, id, own, the settings in effect and changed: true when
 * they are not the ones the render started with or was last moved to, for
 * the app to move the running render to them. */
function profileCmd(msg, sock) {
    var ev = msg.cmd + '-reply', id = msg.id == null || msg.id === '' ? null : msg.id;
    if (id !== null && !profileIdOk(id)) { reply(sock, { ev: ev, ok: false, reason: 'not a profile id' }); return; }
    if (msg.cmd === 'profile-own' && (id === null || (msg.on !== 0 && msg.on !== 1))) {
        reply(sock, { ev: ev, ok: false, reason: 'profile-own takes a profile id and on 0 or 1' });
        return;
    }
    if (msg.cmd === 'profile-own' && id !== currentProfile) {
        reply(sock, { ev: ev, ok: false, reason: 'not the driver profile in effect' });
        return;
    }
    var p = profiles, before = profilesText(p);
    if (msg.cmd === 'profile-own' && msg.on && !p.own[id] && Object.keys(p.own).length >= MAX_OWN) {
        reply(sock, { ev: ev, ok: false, reason: 'at most ' + MAX_OWN + ' profiles have their own settings' });
        return;
    }
    var inUse = profilesInUse(p), now = settingsInEffect();
    if (msg.cmd === 'profile') currentProfile = id;
    if (msg.cmd === 'profile-own') {
        if (msg.on && !p.own[id]) {
            if (!inUse) p.shared = Object.assign({}, now);
            p.own[id] = Object.assign({}, now);
            log('driver profile ' + profileTag(id) + ': own map settings on');
        }
        if (!msg.on && p.own[id]) { delete p.own[id]; log('driver profile ' + profileTag(id) + ': own map settings off'); }
    }
    var target = id && p.own[id] ? id : null, want = target ? p.own[target] : p.shared;
    if (!want) {
        if (inUse) log('WARNING: driver profiles: no shared map settings kept; the ones in effect stay');
        want = now;
    }
    if (target !== p.active) log('driver profile ' + profileTag(id) + ': ' + (target ? 'its own' : 'the shared') + ' map settings in effect');
    p.active = target;
    var changed = !sameSettings(want, now);
    if (changed) saveMapSettings(null, null, want, 'driver profile ' + profileTag(id));
    if (profilesText(p) !== before && (profilesInUse(p) || fs.existsSync(PROFILES_FILE))) {
        var m = pendingSave();
        m.profiles = true;
        if (!m.timer) m.timer = setTimeout(flushMapSettings, MAP_SAVE_MS);
    }
    reply(sock, { ev: ev, ok: true, id: id, own: !!target, changed: changed || restored, settings: want, own_settings: ownSettings() });
    restored = false;
    if (profilesInUse(p) !== inUse && clients.length) status();
}

/* The map settings the app writes. A write names the driver profile its
 * page showed ("profile": the id, or null for none) and whether that
 * profile's own settings were the ones in effect ("own": 0 or 1). It is
 * saved only while patchd has that profile and that set in effect, so it
 * goes into those settings and no others: the reason it is refused, else
 * null. A write without "profile" (an app before it, or one while no
 * driver has own settings) is saved only while no driver has own settings:
 * the shared settings are then the only ones. */
var MAP_CMDS = ['cluster', 'hud', 'hud-size', 'hud-pos', 'hud-keep-shown'];
function ownSettings() { return !!profiles && profilesInUse(profiles); }
function mapWriteRefusal(msg) {
    if (!('profile' in msg)) return ownSettings() ? 'drivers have their own map settings: update Maps on cluster' : null;
    var id = msg.profile === '' ? null : msg.profile;
    if (id !== null && !profileIdOk(id)) return 'not a profile id';
    if (msg.own !== 0 && msg.own !== 1) return 'own must be 0 or 1';
    if (currentProfile === undefined) return 'no driver profile told since the start';
    if (id !== currentProfile) return 'not the driver profile in effect';
    var own = !!(id !== null && profiles && profiles.own[id]);
    if (own !== (msg.own === 1)) return own ? 'the driver profile has its own map settings' : 'the driver profile uses the shared map settings';
    return null;
}
function settingsInEffect() {
    return Object.assign({}, (profiles && profilesKept(profiles) && profileEntry(profiles)) || mapSettingsNow());
}
var statusWaiters = null;    /* the callers of the carplay_patch status read in flight */
var MAX_LINE = 64 * 1024;    /* drop a client that floods without a newline */

/* A ring of recent carplay log lines (carplay.service's journal and, by marker,
 * DLT), so the remote diagnostic endpoint can say why "no map" happened without
 * an HMI screenshot. The lines that matter are flagged (the verified carplay
 * 22.28.3 strings; on DLT any app's line with one of them counts). */
var CARPLAY_RING = 600;
var carplayLines = [];
/* The marker lines alone, in their own ring, so the few projection-config
 * markers are not evicted from carplayLines by journal volume over a long
 * capture window before the diagnostics are pulled. */
var MARKER_RING = 500;   /* generous: markers are small, and some patterns are broad */
var markerLines = [];
function pushCarplay(entry) {
    carplayLines.push(entry);
    if (carplayLines.length > CARPLAY_RING) carplayLines.shift();
    if (entry.marker) {
        markerLines.push(entry);
        if (markerLines.length > MARKER_RING) markerLines.shift();
    }
}
var CARPLAY_MARKERS = [
    /* start() preconditions: the variant gate and the advert run only after
     * ConfigCollector has every required property and configInitialized fires;
     * without these lines the gate/advert lines below never appear. */
    'Not all required properties present',                         /* ConfigCollector waiting */
    'configInitialized',                                            /* start() about to run */
    'setupDisplaysConfiguration',                                  /* the /info advert builder */
    'Kombi variant is =',                                           /* Edit 1 took effect */
    'Head-Unit does not support Alternate Displays feature.',       /* patch not active */
    'Adding display:',                                              /* 2 = alt display advertised */
    'The provided IC variant does not support 2nd video screen',    /* ICSafeArea refused */
    'Resolution =',                                                 /* ICSafeArea built a config */
    'Alternate Displays feature not supported by Mobile Device.',   /* the phone declined */
    'Projection Bridge successfully configured',                   /* sink accepted */
    'Projection Bridge configuration failed',                      /* sink rejected/open failed */
    'ShowUI', 'instrumentcluster', 'StopUI', 'ForceKeyframe', 'setStreamStatus',
];
function isMarker(line) {
    for (var i = 0; i < CARPLAY_MARKERS.length; i++)
        if (line.indexOf(CARPLAY_MARKERS[i]) >= 0) return true;
    return false;
}

/* AVB log lines (the streamhandler's journal and, by marker, DLT), for the "avb"
 * test mode (stock sink): does
 * the CarPlay->Kombi video talker (AVB_MGU_CarPlay_Kombi, stream 0x301a9ee108e)
 * appear/activate? Talker active with 0 FIFO bytes means the phone IS sending
 * and our file:// sink was the culprit; silent means the phone never streams. */
var avbLines = [];
var AVB_MARKERS = [
    '301a9ee',             /* the CarPlay->Kombi video stream id */
    'CarPlay', 'D14_1722', 'Talker', 'talker', 'TalkerActive',
];
function isAvbMarker(line) {
    for (var i = 0; i < AVB_MARKERS.length; i++)
        if (line.indexOf(AVB_MARKERS[i]) >= 0) return true;
    return false;
}

function log(line) {
    var l = '[' + new Date().toISOString() + '] ' + line;
    logLines.push(l);
    if (logLines.length > 60) logLines.shift();
    send({ ev: 'log', line: l });
    process.stdout.write(l + '\n');
}

function send(obj) {
    var s = JSON.stringify(obj) + '\n';
    clients.forEach(function (c) { try { c.write(s); } catch (e) {} });
}

function groupId(name) {
    try {
        var line = fs.readFileSync('/etc/group', 'utf8').split('\n').find(function (l) { return l.split(':')[0] === name; });
        if (line) return parseInt(line.split(':')[2], 10);
    } catch (e) {}
    return -1;
}

/* Why the patch should not be written without the user asking, or null: a
 * unit that starts another program than its binary (another tool's drop-in,
 * which the patch would switch off or which would bypass it). The stock unit
 * and drop-ins that only set an environment are fine. */
var UNIT_DIRS = (process.env.WOC_UNIT_DIRS || '/etc/systemd/system,/run/systemd/system').split(',');
function foreignStart(t) {
    var files = [];
    UNIT_DIRS.forEach(function (d) {
        files.push(path.join(d, t.unit));
        var dd = path.join(d, t.unit + '.d');
        try {
            fs.readdirSync(dd).sort().forEach(function (n) { if (/\.conf$/.test(n)) files.push(path.join(dd, n)); });
        } catch (e) {}
    });
    for (var i = 0; i < files.length; i++) {
        var text = readText(files[i]);
        if (text === null) continue;
        var lines = text.split('\n');
        for (var j = 0; j < lines.length; j++) {
            var m = /^\s*ExecStart\s*=\s*[-@:+!]*\s*(\S+)/.exec(lines[j]);
            if (m && m[1] !== t.target) return t.unit + ' starts ' + m[1] + ' (' + files[i] + ')';
        }
    }
    return null;
}

/* This boot's id, or null where the kernel has none. */
function bootId() { return bootIds.bootId() || null; }

/* A marker written in an earlier boot, whose start activated its change: its
 * boot id is another one. One without a boot id (an older patchd's) is
 * trusted: /dev/shm, where the markers live, starts empty at every boot. */
function markerStale(m) {
    var boot = bootId();
    return !!(m && m.boot && boot && m.boot !== boot);
}

/* The written change waiting for the next head-unit start, or null:
 * { action: "apply" | "revert" | null (a marker without one), reason, by:
 * "removal" for the tool's removal, else null, run: Android Auto's
 * {dpi, card} running until then (null: no patch), when the marker has it }.
 * A marker from an earlier boot is removed: its change is in effect. */
function readPending(t) {
    var text = readText(t.pending);
    if (text === null) return null;
    var p = null;
    try { p = JSON.parse(text); } catch (e) {}
    if (markerStale(p)) {
        unlinkQuiet(t.pending);
        log(t.name + ': the pending marker is from an earlier boot; its change is in effect');
        return null;
    }
    if (p && (p.action === 'apply' || p.action === 'revert')) {
        return { action: p.action, reason: t.reasons[p.action], by: p.by === 'removal' ? 'removal' : null,
                 run: p.hasOwnProperty('run') ? p.run : undefined, extra: typeof p.extra === 'string' ? p.extra : undefined };
    }
    return { action: null, reason: t.reasons.apply, by: null };
}

/* Who writes the change: "removal" while deactivate runs. */
var markBy = null;

/* World-readable, so the app can read it while patchd is not running yet (a
 * fresh install waits for the next head-unit start to start it). run:
 * Android Auto's {dpi, card} running until then (null: no patch), when
 * known (aaRunning). extra: the SHA-256s of the target's other files
 * (t.extra) the running service read, so a change undone before the
 * head-unit start is known to leave nothing waiting. */
function writePending(t, action, run, extra) {
    try {
        var m = { action: action, reason: t.reasons[action], boot: bootId() };
        if (markBy) m.by = markBy;
        if (t === AA && run !== undefined) m.run = run;
        if (extra !== undefined) m.extra = extra;
        fs.writeFileSync(t.pending, JSON.stringify(m) + '\n', { mode: 0o644 });
        fs.chmodSync(t.pending, 0o644);
    } catch (e) { log('pending marker: ' + e.message); }
}

/* The CarPlay state the edit lines of a patcher status say (status or
 * overlay): {state, mode, reason, res, safe, mapurl, panel, ours}. */
function editState(text, known) {
    var variant = /variant:\s+PATCHED -> IC_(HIGH|MID)/.exec(text);
    var redirect = /sink:\s+REDIRECTED -> (\S+)/.exec(text);
    var sinkRedirected = !!redirect;
    var sinkOriginal = /sink:\s+ORIGINAL/.test(text);
    var selfstart = /selfstart:\s+SELF-START/.test(text);
    var resMatch = /res:\s+PATCHED \(IC_HIGH advertises (\d+x\d+)/.exec(text);
    var safeMatch = /res:\s+PATCHED \(IC_HIGH advertises [^,\n]*, safe (\d+x\d+) at (\d+),(\d+)\)/.exec(text);
    var resOriginal = /res:\s+ORIGINAL/.test(text);
    /* The URL edits (map URL, ShowUI URL): 'eta' (the ShowUI URL with
     * the arrival-time card), 'map' (the map URL alone, on a build
     * without the ShowUI URL edit), 'no-eta' (either in a form CarPlay's
     * Patch button replaces or completes), 'off', or null where the
     * build lacks both or the status says neither. */
    var m5 = /^mapurl:\s+(ORIGINAL|PATCHED WITH ETA|PATCHED) /m.exec(text), m6 = /^showui:\s+(ORIGINAL|PATCHED) /m.exec(text);
    var e5 = m5 ? m5[1] : null, e6 = m6 ? m6[1] : null;
    var mapurl = e5 === 'PATCHED WITH ETA' || (e5 === 'PATCHED' && e6 === 'ORIGINAL') || (e5 === 'ORIGINAL' && e6 === 'PATCHED') ? 'no-eta'
        : e6 === 'PATCHED' ? 'eta' : e5 === 'PATCHED' ? 'map' : e5 === 'ORIGINAL' || e6 === 'ORIGINAL' ? 'off' : null;
    var state, mode = null, reason = null;
    var res = resMatch ? resMatch[1] : null;
    /* The advertised safe area as "WxH+X+Y". A patched binary with another
     * safe area than the one CarPlay's Patch button writes is still
     * patched; the app compares the two and offers that button. */
    var safe = safeMatch ? safeMatch[1] + '+' + safeMatch[2] + '+' + safeMatch[3] : null;
    var resOk = !variant || variant[1] !== 'HIGH' || !!resMatch;
    if (!known) state = 'unknown';
    else if (variant && selfstart && resOk && (sinkRedirected || sinkOriginal)) {
        state = 'patched';
        mode = !sinkRedirected ? 'avb' : /^file:\/\//.test(redirect[1]) ? 'fifo'
            : /^udp:\/\//.test(redirect[1]) ? 'udp' : redirect[1].replace(/:.*/, '');
    }
    else if (variant && !selfstart && (sinkRedirected || sinkOriginal)) {
        state = 'unknown';
        reason = 'self-start edit missing (older patch); CarPlay\'s Patch button applies it';
    }
    else if (variant && selfstart && resOriginal && (sinkRedirected || sinkOriginal)) {
        state = 'unknown';
        reason = 'resolution edit missing (older patch); CarPlay\'s Patch button applies it';
    }
    else if (/variant:\s+ORIGINAL/.test(text) && sinkOriginal) state = 'original';
    else state = 'unknown';
    return { state: state, mode: mode, reason: reason, res: res, safe: safe, mapurl: mapurl, panel: variant ? variant[1].toLowerCase() : null,
             ours: !!(variant || selfstart || resMatch || sinkRedirected) };
}

var cpCache = null;          /* { st, key, pid } */
var aaCache = null;          /* { st, key, pid } */
function invalidateStatusCache(t) {
    if (!t || t === CP) cpCache = null;
    if (!t || t === AA) aaCache = null;
}
function statKey(files) {
    return files.map(function (f) {
        if (!f) return '-';
        try { var s = fs.statSync(f); return s.ino + ':' + s.size + ':' + s.mtime.getTime(); }
        catch (e) { return '-'; }
    }).join('|');
}
function statusStatKey(t) {
    var ip = inmem.paths(t.name);
    var files = [t.target, t.target + '.woc-orig', record.recordPath(t.target), CODING, t.pending,
        ip.record, ip.plan, ip.env, ip.result, ip.err];
    if (t === AA) {
        files.push(AAPD_CONF, AAPD_CONF + '.woc-orig', AA_DPI_FILE, AA_CARD_FILE, AA_CROP_ENV);
        if (ip.copies && ip.copies[0]) files.push(ip.copies[0].state, ip.copies[0].run);
    }
    return statKey(files);
}
function cacheHit(t, entry) {
    if (!entry || entry.st.unreadable) return null;
    if (!(entry.pid > 0) || !fs.existsSync(path.join(PROC_DIR, String(entry.pid)))) return null;
    if (entry.key !== statusStatKey(t)) return null;
    return entry.st;
}

/* Read the patcher's state of the target binary. Only one hashing subprocess
 * runs at a time; a caller that arrives while one is in flight gets that
 * read's state. When `fresh` is false, a cached read whose watched files and
 * running PID have not changed is returned without spawning a subprocess. */
function readState(cb, fresh) {
    if (fresh === false) {
        var hit = cacheHit(CP, cpCache);
        if (hit) { cb(hit); return; }
    }
    if (statusWaiters) { statusWaiters.push(cb); return; }
    statusWaiters = [cb];
    var keyBefore = statusStatKey(CP);
    cp.execFile(process.execPath, [PATCHER, 'status', '--target', TARGET, '--coding', CODING], { timeout: tmo(15000) }, function (err, out) {
        var text = (out || '') + '';
        var known = /known:\s+NO/.test(text) ? false : true;
        var unknownWhy = /known:\s+NO — (.*)/.exec(text);
        var pristine = /known:\s+yes, pristine/.test(text);
        var restorable = /^restorable:\s+yes$/m.test(text);
        var backup = /backup:\s+(\S+)/.exec(text);
        var coding = /^coding:\s+KI_KOMBI_VARIANT (\d+)$/m.exec(text);
        var foreign = /^foreign:\s+yes$/m.test(text);
        var hasBackup = !!backup && backup[1] !== 'none';
        /* Our backup beside another build: one by its build-id is a car
         * software update's (replaced: the backup is dropped when the patch
         * is planned), any other a change it cannot tell from another
         * tool's. */
        var other = /^restorable:\s+no \(another build: (.*)\)$/m.exec(text), replaced = /^replaced:\s+yes$/m.test(text);
        /* "patched" requires every edit: the variant gate, a known sink
         * (redirected to this tool, or stock in avb mode), self-start, and —
         * on the high panel — the resolution geometry. A binary missing one
         * (variant+sink but stock self-start; or self-start but the stock
         * 1920x900 geometry) reports "unknown" with a reason — the app then
         * offers CarPlay's Patch button, and apply adds the missing edit. The mid panel
         * keeps the stock geometry by design. mode distinguishes the capture
         * sink: stock avb:// the media bus the render joins, udp:// the
         * stream sink the bridge accepts, file:// the FIFO. */
        var es = editState(text, known), state = es.state, mode = es.mode, reason = es.reason, res = es.res, safe = es.safe, mapurl = es.mapurl;
        /* What keeps the tool from arming the patch by itself: a head unit
         * that refuses our parts, a binary the patcher cannot patch (an edit
         * site not found, or one it does not recognise), one something else
         * modified (no backup of ours, not the pristine build), our backup
         * beside a build it cannot tell from another tool's change, a
         * coding the patch is not made for (codingConflict), or another
         * program started as carplay. Any other build is armed, on trial
         * until it ran healthy here. */
        var hu = headUnit.refused();
        var conflict = hu ? notSupported(hu)
            : err && !text ? 'carplay status unreadable: ' + err.message
            : codingConflict(coding) || (
                  other && !replaced ? 'carplay is another build than our backup'
                : !known ? 'not patchable' + (unknownWhy ? ': ' + unknownWhy[1] : '')
                : !hasBackup && !pristine ? 'carplay was modified by something else'
                : foreignStart(CP));
        /* A change waiting for the next head-unit start: the running carplay is
         * not the binary on disk, so neither state applies to it yet. */
        var carplay = null, binary = state;
        var pending = readPending(CP);
        if (pending) { state = 'unknown'; mode = null; reason = pending.reason; carplay = 'deferred'; }
        var st = { state: state, panel: es.panel, mode: mode, res: res, safe: safe, mapurl: mapurl, reason: reason, carplay: carplay,
                        pending: pending ? pending.action || 'apply' : null, pendingBy: pending ? pending.by : null,
                        conflict: conflict, coding: coding ? Number(coding[1]) : null, binary: binary, known: known, backup: hasBackup, restorable: restorable, recovered: recovered(TARGET),
                        otherBuild: !!other, replaced: replaced,
                        ours: es.ours, foreign: foreign, unreadable: !!(err && !text),
                        complete: !err && /^end:\s+complete$/m.test(text), _pid: 0 };
        st.diskConflict = conflict;
        inmemOverlay(CP, st, function () {
            if (!st.unreadable && statusStatKey(CP) === keyBefore) cpCache = { st: st, key: keyBefore, pid: st._pid || 0 };
            var waiters = statusWaiters;
            statusWaiters = null;
            waiters.forEach(function (w) { w(st); });
        });
    });
}

/* The status of t's patch in memory over the files' (st, changed in
 * place): with an enabled record for the files as they are, the state the
 * overlay of its plan says (the patcher's overlay), patched while the
 * running process runs the plan (runsPatch), else waiting for the next
 * start, or a conflict with the library's reason where it refused for the
 * running process; with the record turned off and the process still
 * running the patch, the removal waiting. st[t.svc]: deferred while a
 * change waits. */
var unusable = {};
function inmemOverlay(t, st, cb) {
    var rec = inmem.readRecord(t.name), cur = inmem.current(t.name);
    /* A migration's record that has not adopted the file yet: the file's
     * own state is what runs. An earlier release's Remove patch left the
     * original with our backup beside it (the install keeps it off). */
    if (!rec) {
        if (st.binary === 'original' && st.backup && !st.pending && !st.recovered && !st.otherBuild && !st.conflict) st.removed = 'user';
        cb();
        return;
    }
    if (rec.needsPlan) {
        st.state = 'error'; st[t.svc] = null; st.pending = null;
        st.reason = 'the patch in memory could not be planned (' + (rec.error || 'no reason given') + '); it is tried again at the next head-unit start';
        cb();
        return;
    }
    memOf(t, function (pid, mem) {
        st._pid = pid || 0;
        if (!cur) {
            if (rec.enabled === false && rec.by === 'user') st.removed = 'user';
            if (rec.by === 'recovery' && inmem.describes(t.name, rec)) {
                st.recovered = rec.fails || 1;
                if (t === AA) { st.recoveredWhy = rec.why === 'crash' ? 'crash' : 'boot'; st.recoveredRev = rec.rev || 1; }
            }
            if (mem === 'patched') { st.state = 'unknown'; st.reason = t.reasons.revert; st[t.svc] = 'deferred'; st.pending = 'revert'; st.removable = false; }
            cb();
            return;
        }
        var args = t === AA ? ['overlay'].concat(AA_FILES, ['--plan', inmem.paths('aapd').plan, '--conf-copy', inmem.paths('aapd').copies[0].state])
            : ['overlay', '--target', TARGET, '--plan', inmem.paths('carplay').plan];
        cp.execFile(process.execPath, [t.patcher].concat(args), { timeout: tmo(15000) }, function (err, out) {
            var text = (out || '') + '';
            if (err || !/^overlay:\s+ok$/m.test(text)) {
                st.state = 'unknown';
                st.conflict = 'in-memory plan unusable: ' + ((/^overlay:\s+NO — (.*)$/m.exec(text) || [])[1] || (err ? err.message : 'no answer'));
                if (unusable[t.name] !== st.conflict) { unusable[t.name] = st.conflict; log(t.name + ': ' + st.conflict); }
                cb();
                return;
            }
            var es = t.overlayState(text);
            Object.keys(es.show).forEach(function (k) { st[k] = es.show[k]; });
            st.removable = true;
            st.conflict = headUnit.refused() ? notSupported(headUnit.refused()) : codingConflict(st.coding === null || st.coding === undefined ? null : [null, String(st.coding)]) || foreignStart(t);
            var res = inmem.result(t.name);
            var running = runsPatch(t, pid, mem);
            if (!running && !inmem.armed(t.name)) {
                /* Planned but not armed (the library or the unit's user
                 * missing, /run not writable): the next start runs stock,
                 * and the next head-unit start tries again. */
                st.state = 'error'; st.mode = null; st[t.svc] = null; st.pending = null;
                st.reason = 'the patch in memory is not armed for ' + t.name + '\'s next start (' + (((inmem.armError(t.name) || '') + '').trim() || 'see the journal') + ')';
            } else if (running) {
                st.state = es.state; st.mode = es.mode; st.reason = es.reason; st[t.svc] = null;
                /* aapd runs the plan; a crop override the render reads at
                 * its start still waits for the head-unit start. */
                var waiting = t === AA ? readPending(AA) : null;
                if (waiting && waiting.action === 'apply') { st.state = 'unknown'; st.reason = waiting.reason; st[t.svc] = 'deferred'; st.pending = 'apply'; st.run = waiting.run; }
                else st.pending = null;
            } else if (res && res.pid === pid && res.applied === false) {
                /* The library refused for the running process: a restart
                 * would not change that. */
                st.state = 'unknown'; st.mode = null; st[t.svc] = null; st.pending = null;
                st.conflict = st.conflict || 'not applied in memory: ' + (res.why || 'no reason given');
            } else {
                var marker = readPending(t);
                st.state = 'unknown'; st.mode = null; st.reason = t.reasons.apply; st[t.svc] = 'deferred'; st.pending = 'apply';
                if (t === AA) st.run = marker && marker.action === 'apply' ? marker.run : mem === 'patched' ? undefined : null;
            }
            cb();
        });
    });
}

/* What the edit lines of carplay's overlay say: the state, and the fields
 * the status shows. */
function cpOverlayState(text) {
    var es = editState(text, true);
    return { state: es.state, mode: es.mode, reason: es.reason, show: { panel: es.panel, res: es.res, safe: es.safe, mapurl: es.mapurl } };
}

/* aapd's: every site patched and the geometry of the copy it reads. */
function aaOverlayState(text) {
    function get(k) { var m = new RegExp('^' + k + ':\\s+(.*)$', 'm').exec(text); return m ? m[1] : ''; }
    var g = /^PATCHED \((\d+) dpi, card (\w+)/.exec(get('geometry'));
    var all = ['gate', 'selfstart-call', 'selfstart-guard', 'screen'].every(function (k) { return get(k) === 'PATCHED'; }) &&
        /^(PATCHED|NOT APPLIED)/.test(get('readystart')) && /^(REDIRECTED|PATCHED)/.test(get('redirect'));
    return { state: all && g ? 'patched' : 'unknown', mode: null, reason: all && g ? null : 'the plan does not read patched', show: { dpi: g ? Number(g[1]) : null, diskCard: g ? g[2] : null } };
}

/* The failed head-unit starts after which boot recovery restored the
 * original that is on disk now, or null (patch_record.js). */
function recovered(target) {
    var rec = record.current(target);
    return rec && rec.by === 'recovery' ? rec.fails || 1 : null;
}

/* Why boot recovery restored the original aapd on disk now: 'crash' (the
 * patched aapd crashed) or 'boot' (failed head-unit starts), and the patch
 * revision it removed
 * (aapd_patch.js PATCH_REV, 1 for a record without one); null otherwise. */
function recoveredAa() {
    var rec = record.current(AAPD);
    return rec && rec.by === 'recovery' ? { why: rec.why === 'crash' ? 'crash' : 'boot', rev: rec.rev || 1 } : null;
}
var _aaPatchRev = null;
function aaPatchRev() {
    if (_aaPatchRev === null) _aaPatchRev = require('./aapd_patch.js').PATCH_REV;
    return _aaPatchRev;
}
/* The revision a turned-off record must reach to stay off: 2 for this
 * version's own plan of a build without the ready start's site, else
 * aapd_patch.js's PATCH_REV, so an earlier release's record at revision 2
 * (0.13.x) is planned again. */
function aaPlanRev(rec) { return rec.v >= 2 && Array.isArray(rec.edits) && rec.edits.indexOf('readystart') < 0 ? 2 : aaPatchRev(); }

/* The Android Auto patch as aapd_patch.js status reads it: { state:
 * original | patched | unknown | absent, reason, conflict, pending, dpi (the
 * density on disk), density (the chosen one), restorable, backup, known,
 * binary }. Only one read runs at a time; a caller meanwhile gets the last,
 * or with fresh, a read that starts after it (one an operation takes, so
 * nothing read before its command arrived decides it). */
var aaState = { state: 'unknown', density: aaDensity(), card: aaCard() };
var aaInFlight = false;
var aaFresh = [];     /* callers waiting for a read that starts after the one in flight */
function readAaState(cb, fresh) {
    if (fresh === false) {
        var hit = cacheHit(AA, aaCache);
        if (hit) { cb(hit); return; }
    }
    if (aaInFlight) {
        if (fresh) aaFresh.push(cb); else cb(aaState);
        return;
    }
    aaInFlight = true;
    var keyBefore = statusStatKey(AA);
    function done(st) {
        aaInFlight = false;
        aaState = st;
        if (!st.unreadable && statusStatKey(AA) === keyBefore) aaCache = { st: st, key: keyBefore, pid: st._pid || 0 };
        cb(st);
        var waiting = aaFresh.splice(0);
        if (waiting.length) readAaState(function (next) { waiting.forEach(function (w) { w(next); }); }, true);
    }
    cp.execFile(process.execPath, [AA_PATCHER, 'status', '--target', AAPD, '--conf', AAPD_CONF, '--coding', CODING], { timeout: tmo(15000) }, function (err, out, errOut) {
        var text = (out || '') + '';
        function get(k) { var m = new RegExp('^' + k + ':\\s+(.*)$', 'm').exec(text); return m ? m[1] : ''; }
        var st = { state: 'unknown', reason: null, conflict: null, dpi: null, density: aaDensity(), card: aaCard(), restorable: /^yes$/.test(get('restorable')),
                   complete: !err && /^end:\s+complete$/m.test(text) };
        if (!/^size:/m.test(text)) {
            var gone = !fs.existsSync(AAPD);
            st.state = gone ? 'absent' : 'unknown';
            st.conflict = gone ? 'no Android Auto on this head unit' : 'aapd status unreadable: ' + (((errOut || '') + '').trim() || (err && err.message));
            st.unreadable = !gone;
            done(st);
            return;
        }
        /* OUTDATED: an edit of ours as an earlier release wrote it, which
         * an apply brings up to date. */
        var edits = ['gate', 'selfstart-call', 'selfstart-guard', 'screen'].map(get).map(function (e) { return e === 'OUTDATED' ? 'PATCHED' : e; }), geom = get('geometry');
        st.ours = edits.indexOf('PATCHED') >= 0 || /^PATCHED/.test(geom);
        var dpi = /^PATCHED \((\d+) dpi, card (\w+)/.exec(geom), coding = /^KI_KOMBI_VARIANT (\d+)$/.exec(get('coding'));
        var backup = get('backup') !== 'none', known = !/^NO/.test(get('known')), pristine = /^yes, pristine/.test(get('known'));
        var unknownWhy = /^NO — (.*)$/.exec(get('known')), confWhy = /^UNKNOWN \((.*)\)$/.exec(geom);
        st.foreign = get('foreign') === 'yes';
        st.coding = coding ? Number(coding[1]) : null;
        st.dpi = dpi ? Number(dpi[1]) : null;
        st.diskCard = dpi ? dpi[2] : null;
        st.known = known;
        st.backup = backup;
        st.undo = get('undo');
        /* Our backups beside another aapd (a firmware update): not ours to
         * undo, so a removal leaves it, as carplay's does. */
        st.otherBuild = backup && !st.restorable && /another build/.test(get('restorable'));
        st.replaced = st.otherBuild && get('replaced') === 'yes';
        if (edits.every(function (e) { return e === 'PATCHED'; }) && dpi) st.state = 'patched';
        else if (edits.every(function (e) { return e === 'ORIGINAL'; }) && geom === 'ORIGINAL') st.state = 'original';
        else if (known) st.reason = 'partly patched; Android Auto\'s Patch button applies the rest';
        st.binary = st.state;
        var hu = headUnit.refused();
        st.conflict = hu ? notSupported(hu) : codingConflict(coding) || (
              st.otherBuild && !st.replaced ? 'aapd is another build than our backup'
            : !known && !backup ? 'not patchable' + (unknownWhy ? ': ' + unknownWhy[1] : '')
            : !backup && !pristine ? AA.modified
            : confWhy && !backup ? 'aapd.conf not usable: ' + confWhy[1]
            : foreignStart(AA));
        st.recovered = recovered(AAPD);
        var ra = recoveredAa();
        if (ra) { st.recoveredWhy = ra.why; st.recoveredRev = ra.rev; }
        var pending = readPending(AA);
        if (pending) {
            st.state = 'unknown'; st.reason = pending.reason; st.aapd = 'deferred'; st.pending = pending.action || 'apply'; st.pendingBy = pending.by;
            st.run = pending.run;
        }
        inmemOverlay(AA, st, function () { done(st); });
    });
}
/* The conflict of a coding a status read (its "coding:" line matched for
 * the variant, or null when it is unreadable), in the patchers' words
 * (aapd_patch.js codingRefusal): every coding but KI_KOMBI_VARIANT 7 has
 * one; an unreadable coding has none and is patched as 7. */
function codingConflict(coding) {
    return coding ? require('./coding.js').codingRefusal({ variant: Number(coding[1]) }) : null;
}

/* The conflict of a head unit that refuses our parts, in the words the
 * app shows as not supported. */
function notSupported(why) { return 'not supported on this car (' + why + ')'; }

/* The density and turn-card setting the owner chose, else the defaults. */
function aaDensity() {
    var n = parseInt(readText(AA_DPI_FILE), 10);
    return aapdConf.DENSITIES.indexOf(n) >= 0 ? n : aapdConf.DEFAULT_DPI;
}
function aaCard() {
    var c = (readText(AA_CARD_FILE) || '').trim();
    return aapdConf.CARDS.indexOf(c) >= 0 ? c : aapdConf.DEFAULT_CARD;
}

/* The crop override for card and dpi, null for the shipped one. */
function cropEnv(card, dpi) { return card === 'hidden' ? 'WOC_SRC_CROP=-s src_crop=' + aapdConf.srcCrop(card, dpi) + '\n' : null; }

function aaMsg(st) {
    var m = { state: busy === 'aa' ? 'busy' : st.state, density: st.density, card: st.card, densities: [aapdConf.DENSITY_MIN, aapdConf.DENSITY_MAX, aapdConf.DENSITY_STEP],
              removable: !!(st.restorable || st.removable) };
    /* While a change runs, the line says so; the values on disk stay. */
    if (busy !== 'aa') ['reason', 'conflict', 'aapd', 'recovered', 'recoveredWhy', 'removed'].forEach(function (k) { if (st[k]) m[k] = st[k]; });
    ['pending', 'dpi', 'diskCard'].forEach(function (k) { if (st[k]) m[k] = st[k]; });
    if (st.pending && st.run !== undefined) { m.runDpi = st.run ? st.run.dpi : null; m.runCard = st.run ? st.run.card : null; }
    var densityLeft = lastDensityAt + DENSITY_SPACING_MS - monoMs();
    if (densityLeft > 0) m.changeAt = Date.now() + Math.ceil(densityLeft);
    if (aaError) m.error = aaError;
    return m;
}

/* The restart's state for the app: restarting, or the last one that failed,
 * and while the limit holds, when a request is taken again. */
function restartMsg() {
    var m = { state: rebooting ? 'restarting' : restartFail ? 'failed' : 'idle' };
    if (!rebooting && restartFail) { m.code = restartFail.code; m.reason = restartFail.reason; }
    var recent = recentReboots(Date.now());
    if (recent.length) m.possibleAt = recent[recent.length - 1] + REBOOT_SPACING_MS;
    return m;
}

function status(extra, aaExtra, opts) {
    var fresh = opts && opts.fresh === true ? true : false;
    var sock = opts && opts.sock ? opts.sock : null;
    var st = null, aa = null, left = 2;
    function done() {
        if (--left) return;
        var cpBusy = busy === 'carplay';
        var msg = { ev: 'status', state: cpBusy ? 'busy' : st.state, panel: st.panel, mode: st.mode, res: st.res, safe: st.safe, safearea: carplayArea.read(STATE_DIR), mapurl: st.mapurl,
                    removable: !!(st.restorable || st.removable), busy: busy || (rebooting ? 'restart' : null), restart: restartMsg() };
        if (!cpBusy && st.reason) msg.reason = st.reason;
        if (!cpBusy && st.carplay) msg.carplay = st.carplay;
        if (!cpBusy && st.pending) msg.pending = st.pending;
        if (!cpBusy && st.conflict) msg.conflict = st.conflict;
        if (!cpBusy && st.recovered) msg.recovered = st.recovered;
        if (!cpBusy && st.removed) msg.removed = st.removed;
        if (extra) Object.keys(extra).forEach(function (k) { msg[k] = extra[k]; });
        msg.aa = aaMsg(aa);
        if (aaExtra) Object.keys(aaExtra).forEach(function (k) { msg.aa[k] = aaExtra[k]; });
        msg.wifi = wifi ? wifi.current() : null;
        msg.own_settings = ownSettings();
        if (sock) reply(sock, msg); else send(msg);
    }
    readState(function (s) { st = s; done(); }, fresh);
    readAaState(function (a) { aa = a; done(); }, fresh);
}

function remount(rw, cb) {
    cp.execFile(MOUNT, ['-o', 'remount,' + (rw ? 'rw' : 'ro'), '/'], { timeout: rw ? tmo(15000) : roTmo(15000) }, function (err) { cb(err); });
}

/* / is read-only on / per /proc/mounts. */
function rootIsReadOnly() {
    try {
        var lines = fs.readFileSync(PROC_MOUNTS, 'utf8').split('\n');
        var opts = null;
        /* The last `/` entry is the effective root mount (mgu-deploy.js scans
         * from the end too). */
        for (var i = 0; i < lines.length; i++) {
            var p = lines[i].split(' ');
            if (p[1] === '/') opts = p[3];
        }
        if (opts !== null) return /(^|,)ro(,|$)/.test(opts);
    } catch (e) {}
    return false;
}

/* Remount read-only and confirm it took, retrying a few times. */
function remountRo(tries, cb) {
    remount(false, function () {
        if (rootIsReadOnly()) { cb(null); return; }
        if (tries > 0 && (!hookDeadline || monoMs() < hookDeadline)) { setTimeout(function () { remountRo(tries - 1, cb); }, 500); return; }
        cb(new Error('/ is still read-write after remount'));
    });
}

/* Restarting carplay is safe only while nothing takes its SIGKILL for a
 * failure: recmgr loaded its entry this boot (recmgr_list.js) and systemd
 * loaded the tool's drop-in, whose SuccessExitStatus=SIGKILL keeps the kill
 * from failing carplay.service and so from running its
 * OnFailure=mediaddpserver_kill.service, which restarts the head unit
 * (PATCH.md "Activation"). aapd is never restarted (t.restartRefused): an
 * aapd started while the head unit runs gets no touch or controller input
 * until the next head-unit start. Otherwise a change is left to take effect
 * at the next head-unit start. */
var recmgrLoaded = require('./recmgr_list.js').recmgrLoaded;
var parseShow = inmem.parseShow;
var DROPIN = process.env.WOC_CARPLAY_DROPIN || '/etc/systemd/system/carplay.service.d/50-waze-on-cluster.conf';

/* cb(null) when t's service may be restarted, else cb(why not). */
function restartBlocked(t, cb) {
    if (t.restartRefused) { cb(t.restartRefused); return; }
    if (!recmgrLoaded(t.name)) { cb('recmgr did not load a ' + t.name + ' restart entry this boot'); return; }
    if (!t.dropin) { cb(null); return; }
    cp.execFile('systemctl', ['show', t.unit, '-p', 'DropInPaths'], { timeout: 15000 }, function (err, out) {
        var m = /^DropInPaths=(.*)$/m.exec((out || '') + '');
        cb(m && m[1].split(' ').indexOf(t.dropin) >= 0 ? null : 'systemd has not loaded ' + t.dropin);
    });
}

function readText(f) { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; } }

/* A change written while the service could not be restarted, and which one:
 * {"action":"apply"|"revert","reason":...}. The markers sit next to the
 * socket in /dev/shm, which the next head-unit start clears; until then
 * status reports them instead of the files' state. */
var PENDING = path.join(path.dirname(SOCK), 'activation-pending');
var PENDING_REASON = {
    apply: 'patch armed in memory; takes effect at the next head-unit start',
    revert: 'patch removed; carplay runs as it ships from the next head-unit start'
};
/* Each target: its unit, binary, patcher, the running binary's link, its
 * pending marker, the run restartUnit kills (for recovery.js) and the
 * drop-in a restart needs, or why it is never restarted (restartRefused),
 * and files besides the binary read at start (extra). */
var CP = { name: 'carplay', unit: 'carplay.service', target: TARGET, patcher: PATCHER, running: TARGET + '.woc-running',
           pending: PENDING, killed: path.join(path.dirname(SOCK), 'carplay-killed'), dropin: DROPIN, reasons: PENDING_REASON, extra: [],
           svc: 'carplay', modified: 'carplay was modified by something else', overlayState: cpOverlayState };
var AA = { name: 'aapd', unit: 'aapd.service', target: AAPD, patcher: AA_PATCHER, running: AAPD + '.woc-running',
           pending: path.join(path.dirname(SOCK), 'aa-pending'),
           /* aapd reads aapd.conf when it starts: a change there needs a start too. */
           extra: [AAPD_CONF],
           restartRefused: 'aapd restarted on its own leaves Android Auto without touch input',
           reasons: { apply: 'Android Auto patch armed in memory; takes effect at the next head-unit start',
                      revert: 'Android Auto patch removed; aapd runs as it ships from the next head-unit start' },
           svc: 'aapd', modified: 'aapd was modified by something else', overlayState: aaOverlayState };

/* Restart t's service: SIGKILL its main process, wait until systemd has
 * reaped it, `systemctl start` it, and confirm the unit is active. A systemd
 * stop or restart power-cycles the head unit (carplay dumps core on
 * SIGTERM), so neither is used, not even as a fallback: no
 * main PID, a failed start or a unit that never becomes active is an error.
 * Each wait is bounded (RESTART_TRIES x RESTART_POLL_MS). Only called when
 * restartBlocked found nothing, so never for aapd. */
var RESTART_POLL_MS = parseInt(process.env.WOC_RESTART_POLL_MS, 10) || 250;
var RESTART_TRIES = 40;
function restartUnit(t, cb) {
    cp.execFile('systemctl', ['show', t.unit, '-p', 'MainPID', '-p', 'InvocationID', '-p', 'ExecMainStartTimestampMonotonic'],
        { timeout: 15000 }, function (err, out) {
        if (err) { cb(new Error(t.name + ' restart: reading MainPID failed: ' + err.message)); return; }
        var run = parseShow((out || '') + ''), pid = run.pid;
        if (!(pid > 0)) { cb(new Error(t.name + ' restart: ' + t.unit + ' has no main PID (MainPID=' + pid + '); not restarted')); return; }
        log('restarting ' + t.name + ': SIGKILL main PID ' + pid + ', then systemctl start');
        /* The boot-recovery watcher takes the end of this run for patchd's
         * kill, not a crash. */
        try { fs.writeFileSync(t.killed, run.run + '\n'); } catch (e) { log('recording the killed run failed: ' + e.message); }
        try { process.kill(pid, 'SIGKILL'); }
        catch (e) { if (e.code !== 'ESRCH') { cb(new Error(t.name + ' restart: SIGKILL ' + pid + ': ' + e.message)); return; } }
        waitGone(t, pid, RESTART_TRIES, function (gErr) {
            if (gErr) { cb(gErr); return; }
            cp.execFile('systemctl', ['start', t.unit], { timeout: 30000 }, function (sErr) {
                if (sErr) { cb(new Error(t.name + ' restart: systemctl start failed: ' + sErr.message)); return; }
                waitActive(t, RESTART_TRIES, function (aErr) {
                    if (!aErr) try { fs.unlinkSync(t.pending); } catch (e) {}
                    cb(aErr);
                });
            });
        });
    });
}

/* The killed PID is gone once systemd has reaped it (a zombie still answers
 * signal 0), so the start below never lands on the dying instance. */
function waitGone(t, pid, tries, cb) {
    try { process.kill(pid, 0); }
    catch (e) { if (e.code === 'ESRCH') { cb(null); return; } }
    if (tries <= 0) { cb(new Error(t.name + ' restart: PID ' + pid + ' still present after SIGKILL; not started')); return; }
    setTimeout(function () { waitGone(t, pid, tries - 1, cb); }, RESTART_POLL_MS);
}

function waitActive(t, tries, cb) {
    cp.execFile('systemctl', ['is-active', t.unit], { timeout: 15000 }, function (err, out) {
        var st = ((out || '') + '').trim();
        if (st === 'active') { cb(null); return; }
        if (tries <= 0) { cb(new Error(t.name + ' restart: ' + t.unit + ' is ' + (st || 'unknown') + ' after start')); return; }
        setTimeout(function () { waitActive(t, tries - 1, cb); }, RESTART_POLL_MS);
    });
}

/* Follow one or more units' journals; onLine(text) decides what to keep.
 * Respawns if journalctl exits while not quitting; root reads the journal
 * directly. */
var journalProcs = [];
var journalTimers = [];
function followJournal(units, oformat, extraArgs, onLine) {
    if (quitting) return;
    var args = [];
    units.forEach(function (u) { args.push('-u', u); });
    args.push('-f', '-o', oformat, '-n', '0');
    if (extraArgs && extraArgs.length) args = args.concat(extraArgs);
    var j;
    try {
        j = cp.spawn('journalctl', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) { log('journalctl spawn failed: ' + e.message); return; }
    journalProcs.push(j);
    var buf = '';
    j.stdout.setEncoding('utf8');
    j.stdout.on('data', function (d) {
        buf += d;
        if (buf.length > 1 << 20) buf = buf.slice(-(1 << 16));
        var start = 0, i;
        while ((i = buf.indexOf('\n', start)) >= 0) {
            var line = buf.slice(start, i);
            start = i + 1;
            if (line) onLine(line);
        }
        if (start > 0) buf = start < buf.length ? buf.slice(start) : '';
    });
    j.on('close', function () {
        var idx = journalProcs.indexOf(j);
        if (idx >= 0) journalProcs.splice(idx, 1);
        if (quitting) return;
        var t = setTimeout(function () {
            var ti = journalTimers.indexOf(t);
            if (ti >= 0) journalTimers.splice(ti, 1);
            followJournal(units, oformat, extraArgs, onLine);
        }, 5000);
        journalTimers.push(t);
    });
    j.on('error', function (e) { log('journalctl error: ' + e.message); });
}

/* Follow CarPlay and the AVB talker units in one journalctl process: CarPlay
 * lines (timestamped, excluding libschedconfig noise) go to carplayLines with
 * marker flags, and AVB marker lines match on MESSAGE only so the unit name
 * does not trip them. */
function followCarplayJournal() {
    followJournal(['carplay.service', 'avbstreamhandler.service', 'avbsourcesinkcontroller.service'],
        'json', ['--output-fields=MESSAGE,_SYSTEMD_UNIT,UNIT,SYSLOG_IDENTIFIER,_PID'], function (line) {
        var entry;
        try { entry = JSON.parse(line); } catch (e) { return; }
        var msg = Array.isArray(entry.MESSAGE) ? Buffer.from(entry.MESSAGE).toString('utf8')
            : entry.MESSAGE == null ? '' : String(entry.MESSAGE);
        if (!msg) return;
        var unit = (entry._SYSTEMD_UNIT && entry._SYSTEMD_UNIT !== 'init.scope') ? entry._SYSTEMD_UNIT : String(entry.UNIT || '');
        var now = Date.now();
        if (unit === 'carplay.service') {
            if (msg.indexOf('libschedconfig') >= 0) return;
            var ident = entry.SYSLOG_IDENTIFIER || 'carplay';
            var pid = entry._PID ? '[' + entry._PID + ']' : '';
            var us = Number(entry.__REALTIME_TIMESTAMP);
            var ts = new Date(us > 0 ? Math.floor(us / 1000) : now).toISOString().replace(/\.\d+Z$/, 'Z');
            var text = ts + ' ' + ident + pid + ': ' + msg;
            pushCarplay({ t: now, msg: own(text.slice(0, 4096)), marker: isMarker(msg) });
        } else if (unit === 'avbstreamhandler.service' || unit === 'avbsourcesinkcontroller.service') {
            if (!isAvbMarker(msg)) return;
            avbLines.push({ t: now, msg: own(msg.slice(0, 4096)) });
            if (avbLines.length > 400) avbLines.shift();
        }
    });
}

/* carplay and the AVB streamhandler log to DLT (BMW's logging bus), not to the
 * journal — the journal carries only the LD_PRELOAD shim's noise — so the gate
 * and advert lines ("Kombi variant is =", "Adding display:", ...) are only on
 * DLT. dlt-receive -a connects to the DLT daemon over TCP and prints each
 * message's ASCII payload (prefixed with its app/context id); root may connect.
 * Lines are routed by content, not app id: carplay's marker strings to
 * carplayLines; the CarPlay->Kombi stream's ids and any AVB talker message to
 * avbLines. Kept lines are copied, so they do not pin the chunk they came from. */
var DLT_AVB_MARKERS = ['301a9ee', 'CarPlay_Kombi', 'D14_1722', 'alker'];
function isDltAvbMarker(line) {
    for (var i = 0; i < DLT_AVB_MARKERS.length; i++)
        if (line.indexOf(DLT_AVB_MARKERS[i]) >= 0) return true;
    return false;
}
var dltErrorLogged = false;
function own(s) { return Buffer.from(s, 'utf8').toString('utf8'); }

/* dlt-receive's health, so an empty DLT capture can be told apart from no
 * CarPlay activity. Each start of dlt-receive is a run: its DLT lines, when the
 * first and last arrived, and the last DLT_TAIL chars of its own messages
 * (stderr, and the "[..]~DLT~" / "DLT| " lines its logger may print on stdout,
 * which are not DLT data). failed_runs counts the runs in a row that ended
 * without a DLT line; a DLT line resets it. last_exit is the previous run as it
 * ended. The "logs" reply carries it all as "dlt". The patchd log gets a line
 * when DLT_FAIL_LOG_AFTER runs in a row fail, and when DLT lines arrive for the
 * first time or after such a streak; never one per retry. */
var DLT_RECEIVE = process.env.WOC_DLT_RECEIVE || 'dlt-receive';
var DLT_RETRY_MS = parseInt(process.env.WOC_DLT_RETRY_MS, 10) || 5000;
var DLT_RETRY_MAX_MS = parseInt(process.env.WOC_DLT_RETRY_MAX_MS, 10) || 60000;
var DLT_TAIL = 1024;
var DLT_FAIL_LOG_AFTER = 3;
var dlt = { state: 'starting', runs: 0, failed_runs: 0, run: null, last_exit: null };
var dltEverReceived = false;
var dltRetryTimer = null;      /* the pending dlt-receive restart */
var dltProc = null;            /* the running dlt-receive child */
var dltStreakLogged = false;   /* a failure streak was logged; log the recovery */
function isDltClientMsg(line) {
    var c = line.charCodeAt(0);
    return (c === 91 && /^\[[\d. ]+\]~DLT~/.test(line)) || (c === 68 && line.indexOf('DLT| ') === 0);
}
function dltMessage(run, s) { run.messages = own((run.messages + s).slice(-DLT_TAIL)); }
function dltHow(run) {
    var how = run.error || (run.signal ? 'signal ' + run.signal : 'exit code ' + run.code);
    var m = run.messages.replace(/\s+$/, '');
    m = m.slice(m.lastIndexOf('\n') + 1);
    return m ? how + ': ' + m.slice(-200) : how;
}
function dltReceiving(run, now) {
    run.first_data = now;
    dlt.state = 'receiving';
    if (!dltEverReceived || dltStreakLogged)
        log('dlt-receive: receiving DLT' + (dltStreakLogged ? ' after ' + dlt.failed_runs + ' failed starts' : ''));
    dltEverReceived = true;
    dltStreakLogged = false;
    dlt.failed_runs = 0;
}
function dltEnded(run, code, signal) {
    run.ended = Date.now();
    run.code = code;
    run.signal = signal;
    dlt.run = null;
    dlt.last_exit = run;
    if (run.lines) return;
    dlt.failed_runs++;
    if (dlt.failed_runs === DLT_FAIL_LOG_AFTER) {
        log('dlt-receive: no DLT data from ' + DLT_FAIL_LOG_AFTER + ' starts in a row (last: ' + dltHow(run) +
            '); backing off, see "dlt" in the logs reply');
        dltStreakLogged = true;
    }
}

/* How long to wait before the next dlt-receive start. A capped doubling delay
 * over consecutive failed starts, from DLT_RETRY_MS up to DLT_RETRY_MAX_MS, so a
 * DLT daemon that never accepts a local client (its socket is not opened at
 * startup) is not respawned every few seconds for the life of the unit; a run
 * that carries DLT data resets failed_runs and so the delay to the base. */
function dltRetryDelay() {
    var n = dlt.failed_runs > 0 ? dlt.failed_runs - 1 : 0;
    var d = DLT_RETRY_MS * Math.pow(2, n < 20 ? n : 20);
    return d < DLT_RETRY_MAX_MS ? d : DLT_RETRY_MAX_MS;
}

function followDlt() {
    var j;
    var run = { started: Date.now(), first_data: null, last_data: null, lines: 0, messages: '', error: null };
    dlt.runs++;
    dlt.run = run;
    dlt.state = 'starting';
    try {
        j = cp.spawn(DLT_RECEIVE, ['-a', 'localhost'], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
        log('dlt-receive spawn failed: ' + e.message + ' (DLT markers unavailable)');
        run.error = e.message;
        dltEnded(run, null, null);
        dlt.state = 'stopped';
        return;
    }
    dltProc = j;
    var buf = '';
    j.stderr.setEncoding('utf8');
    j.stderr.on('data', function (d) { dltMessage(run, d); });
    j.stdout.setEncoding('utf8');
    j.stdout.on('data', function (d) {
        buf += d;
        if (buf.length > 1 << 20) buf = buf.slice(-(1 << 16)); /* a stuck partial line cannot grow unbounded */
        var now = Date.now();
        var had = run.lines;
        var start = 0, i;
        while ((i = buf.indexOf('\n', start)) >= 0) {
            var line = buf.slice(start, i);
            start = i + 1;
            if (!line) continue;
            var end = line.length;
            while (end > 0) {
                var ch = line.charCodeAt(end - 1);
                if (ch === 32 || ch === 9 || ch === 13) end--;
                else break;
            }
            if (end === 0) continue;
            if (isDltClientMsg(line)) {
                dltMessage(run, (end < line.length ? line.slice(0, end) : line) + '\n');
            } else {
                run.lines++;
            }
            if (isMarker(line)) {
                var trimmed = end < line.length ? line.slice(0, end) : line;
                pushCarplay({ t: now, msg: own('DLT ' + trimmed.slice(0, 4096)), marker: true });
            } else if (isDltAvbMarker(line)) {
                var trimmedAvb = end < line.length ? line.slice(0, end) : line;
                avbLines.push({ t: now, msg: own('DLT ' + trimmedAvb.slice(0, 4096)) });
                if (avbLines.length > 400) avbLines.shift();
            }
        }
        if (start > 0) buf = start < buf.length ? buf.slice(start) : '';
        if (run.lines > had) {
            run.last_data = now;
            if (!run.first_data) dltReceiving(run, now);
        }
    });
    j.on('close', function (code, signal) {
        if (dltProc === j) dltProc = null;
        dltEnded(run, code, signal);
        if (quitting) { dlt.state = 'stopped'; return; }
        dlt.state = 'retrying';
        dltRetryTimer = setTimeout(function () { dltRetryTimer = null; followDlt(); }, dltRetryDelay());
    });
    j.on('error', function (e) {
        run.error = e.message;
        if (!dltErrorLogged) log('dlt-receive: ' + e.message + ' (DLT markers unavailable)');
        dltErrorLogged = true;
    });
}

var CAPTURE_SOCK = process.env.WOC_CAPTURE_SOCK || '/run/woc-dlt-capture/control.sock';
/* A capture may be opening or open: so at start, after a status that said
 * so, and after a failed one, until a status says otherwise. A reply to a
 * request sent before the last start or stop does not change it. */
var captureMayBeOpen = true;
var captureSent = 0, captureChanged = 0;
function captureCommand(command, cb) {
    var socket = net.connect(CAPTURE_SOCK), buf = '', done = false, sent = ++captureSent;
    if (command === 'start' || command === 'stop') captureChanged = sent;
    var timer = setTimeout(function () { finish(new Error('capture service timed out')); }, 3000);
    function finish(err, result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.destroy();
        var state = err ? { state: 'unavailable', error: err.message } : result;
        if (sent >= captureChanged) captureMayBeOpen = !!err || state.state === 'opening' || state.state === 'open';
        if (state.state === 'open') dltRetryNow();
        cb(state);
    }
    socket.on('connect', function () { socket.write(JSON.stringify({ cmd: command }) + '\n'); });
    socket.on('error', function (err) { finish(err); });
    socket.on('end', function () { finish(new Error('capture service closed without a reply')); });
    socket.on('data', function (data) {
        buf += data;
        if (buf.length > 8192) return finish(new Error('capture reply too large'));
        var i = buf.indexOf('\n');
        if (i < 0) return;
        try { finish(null, JSON.parse(buf.slice(0, i))); } catch (err) { finish(err); }
    });
}
function dltRetryNow() {
    if (!dltRetryTimer || quitting) return;
    clearTimeout(dltRetryTimer);
    dltRetryTimer = null;
    followDlt();
}

/* The capture service (dlt_capture.js) runs in this daemon when its unit
 * starts it with --dlt-capture. A waze-on-cluster-capture.service, which a
 * downgrade lays and an update removes, runs the same service on its own:
 * while that unit is installed or runs, or control.sock is no longer the
 * service's own socket here, the capture is not served here (one serving
 * here is stopped, which leaves the other's socket and capture alone).
 * Checked at start and every CAPTURE_RECHECK_MS, so the socket has one
 * server. The service's lines go to the journal and to captureLines (the
 * logs reply's "capture"), not to this daemon's own log. */
var HOSTS_CAPTURE = process.argv.slice(2).indexOf('--dlt-capture') >= 0;
var CAPTURE_UNIT = process.env.WOC_CAPTURE_UNIT || '/etc/systemd/system/waze-on-cluster-capture.service';
var CAPTURE_RECHECK_MS = parseInt(process.env.WOC_CAPTURE_RECHECK_MS, 10) || 30000;
var SYSTEMCTL = process.env.WOC_SYSTEMCTL || 'systemctl';
var CAPTURE_RING = 40;
var captureLines = [];
var capture = null;          /* the capture service, while it runs here */
var captureStopping = 0;     /* stops of it in progress */
var captureWhere = null;     /* 'here' | why it is not, as last logged */
function captureLog(line) {
    var l = '[' + new Date().toISOString() + '] ' + line;
    captureLines.push(l);
    if (captureLines.length > CAPTURE_RING) captureLines.shift();
    process.stdout.write(l + '\n');
}
function captureCheck() {
    if (quitting) return;
    var installed = fs.existsSync(CAPTURE_UNIT);
    if (capture && !installed && capture.ownsSocket() !== false) {
        captureWhere = 'here';
        setTimeout(captureCheck, CAPTURE_RECHECK_MS);
        return;
    }
    cp.execFile(SYSTEMCTL, ['is-active', path.basename(CAPTURE_UNIT)], { timeout: 15000 }, function (err, out) {
        if (quitting) return;
        var unitState = String(out || '').trim();
        var other = installed ? 'installed' : /^(active|activating|deactivating|reloading)$/.test(unitState) ? unitState : null;
        var why = other ? 'served by ' + path.basename(CAPTURE_UNIT) + ' (' + other + ')' :
            capture && capture.ownsSocket() === false ? 'control.sock taken by another server' : null;
        if (why && why !== captureWhere) captureLog('DLT capture: ' + why + (capture ? '; stopped here' : ''));
        if (why && capture) {
            var c = capture;
            capture = null;
            captureStopping++;
            c.stop(function (e) {
                if (e) captureLog('DLT capture: ' + e.message);
                captureStopping--;
                quitWhenIdle();
            });
        } else if (!other && !capture && !captureStopping) {
            if (captureWhere !== null) captureLog('DLT capture: served here');
            capture = require('./dlt_capture.js').host(captureLog);
            why = 'here';
        }
        captureWhere = why || captureWhere;
        setTimeout(captureCheck, CAPTURE_RECHECK_MS);
    });
}

/* SIGTERM: the capture service here restores a capture it opened, an
 * active patch operation finishes, then the daemon exits. */
function quit() {
    if (quitting) return;
    quitting = true;
    if (dltRetryTimer) { clearTimeout(dltRetryTimer); dltRetryTimer = null; }
    if (dltProc) { try { dltProc.kill('SIGTERM'); } catch (e) {} }
    journalTimers.splice(0).forEach(clearTimeout);
    journalProcs.splice(0).forEach(function (j) { try { j.kill('SIGTERM'); } catch (e) {} });
    flushMapSettings();
    if (capture) {
        var c = capture;
        capture = null;
        captureStopping++;
        c.stop(function (err) {
            if (err) captureLog('DLT capture: ' + err.message);
            captureStopping--;
            quitWhenIdle();
        });
    }
    quitWhenIdle();
}
function quitWhenIdle() {
    if (!quitting || busy || captureStopping) return;
    flushMapSettings();
    process.exit(0);
}

/* Restore / to read-only, and never leave it writable: if the remount keeps
 * failing (the old, now-unlinked binary is still held open), restart t's
 * service to drop it and try once more, whatever made the patch step fail —
 * when it is restartable (an install never restarts it). */
function finalizeRo(t, errSoFar, done, restartable) {
    remountRo(3, function (roErr) {
        if (!roErr || !restartable) { done(errSoFar, roErr); return; }
        log('/ still writable; restarting ' + t.name + ' to release the old binary, then retrying');
        restartUnit(t, function () {
            remountRo(3, function (roErr2) { done(errSoFar, roErr2); });
        });
    });
}

/* The running binary, kept linked (t.running) while a process still
 * executes it: the patcher replaces t.target by rename, and an unlinked file
 * still held open keeps / from going read-only again. Once nothing executes
 * it (after the next head-unit start, or a restart of the service) it is
 * removed: by the next write window, by patchd when it starts, and after the
 * tool's removal by the deploy tool (deactivate's "removeWhenUnused"). */
function needed(t) { return lock.holds(t.running, t.target); }
function unlinkQuiet(f) { try { fs.unlinkSync(f); } catch (e) {} }

/* Every name a running binary of t may be kept linked under: t.running, and
 * two more for a change a crash restart cuts across, when the file the
 * change replaced or the one it wrote is started while another still runs. */
function heldNames(t) { return [t.running, t.running + '.1', t.running + '.2']; }

function staleHeld(t) {
    return heldNames(t).filter(function (n) { return fs.existsSync(n) && !lock.holds(n, t.target); });
}

/* A name of t free to link the file at t.target under (an unused one is
 * removed first), or null when every one holds a running file. */
function freeHeld(t, from) {
    var names = heldNames(t).slice(from || 0);
    for (var i = 0; i < names.length; i++) {
        if (!fs.existsSync(names[i]) || !lock.holds(names[i], t.target)) { unlinkQuiet(names[i]); return names[i]; }
    }
    return null;
}

/* Links t.target's current file under a free extra name, so a process that
 * starts it while a change replaces it still finds it named; the name, or
 * null. */
function holdTarget(t) {
    var n = freeHeld(t, 1);
    if (!n) { log('every name for a running ' + t.name + ' is in use'); return null; }
    try { fs.linkSync(t.target, n); return n; } catch (e) { log('keeping ' + t.target + ' linked as ' + n + ' failed: ' + e.message); return null; }
}

/* After a change: each extra name that links a file nothing runs (or the
 * target's own file, or a file another name holds) goes; a running file is
 * kept, under t.running when that name is free. No file a process runs is
 * left without a name, so / can go read-only. */
function settleHeld(t) {
    var seen = [];
    heldNames(t).forEach(function (n) {
        var st;
        try { st = fs.statSync(n); } catch (e) { return; }
        var dup = seen.some(function (s) { return s.ino === st.ino && s.dev === st.dev; });
        if (dup || !lock.holds(n, t.target)) { unlinkQuiet(n); return; }
        seen.push(st);
    });
    heldNames(t).slice(1).forEach(function (n) {
        if (fs.existsSync(n) && !fs.existsSync(t.running)) {
            try { fs.renameSync(n, t.running); } catch (e) { log('renaming ' + n + ' failed: ' + e.message); }
        }
    });
}

/* Removes the links nothing executes, / read-write only for that. */
function dropUnusedRunning(cb) {
    var stale = [CP, AA].filter(function (t) { return staleHeld(t).length > 0; });
    if (!stale.length) { cb(); return; }
    lock.acquire(5000, function (got) {
        if (!got) { log('remount lock busy; unused links wait for the next write window'); cb(); return; }
        remount(true, function (mErr) {
            stale.forEach(function (t) {
                if (mErr) return;
                staleHeld(t).forEach(function (n) { unlinkQuiet(n); log('removed ' + n + ': nothing runs it'); });
            });
            remountRo(3, function (roErr) {
                if (roErr) log('WARNING: ' + roErr.message);
                lock.release();
                cb();
            });
        });
    });
}

function sameFile(a, b) {
    try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch (e) { return false; }
}
function sameStatAt(st, p) {
    try { var x = fs.statSync(p); return x.ino === st.ino && x.dev === st.dev; } catch (e) { return false; }
}
function sameInode(a, b) {
    try { var x = fs.statSync(a), y = fs.statSync(b); return x.ino === y.ino && x.dev === y.dev; } catch (e) { return false; }
}

/* One apply/revert (action) of t: remount rw, run the patcher; when a file
 * changed, restart the service unless the caller forbids it or
 * restartBlocked names a reason (so the new one takes effect and the old one
 * is dropped), else leave the change for the next head-unit start; then
 * finalizeRo. A change that writes the bytes the service runs (a pending
 * change undone), and nothing else it reads at start (t.extra), moves the
 * running binary's own file back into place, so nothing is pending
 * and no unlinked file stays open; when the service started meanwhile from
 * the file the change replaced (or, for aapd, the one it wrote), the change
 * still waits for a start. Every file a process runs keeps a name
 * (heldNames). done(err, roErr,
 * activation, patcherErr): "restarted", "deferred", or null for nothing to
 * activate; patcherErr is the patcher's own error line. */
function runPatch(t, args, action, noRestart, done, run) {
    (noRestart ? function (cb) { cb('installing'); } : function (cb) { restartBlocked(t, cb); })(function (blocked) { patchWith(t, args, action, blocked, done, run); });
}
function patchWith(t, args, action, blocked, done, run) {
    var restartable = !blocked;
    remount(true, function (mErr) {
        if (mErr) { finalizeRo(t, new Error('remount rw: ' + mErr.message), function (e, r) { done(e, r, null); }, restartable); return; }
        /* What the running service read at its start besides its binary: the
         * files as the first change still waiting found them, while the
         * service that change found still runs (its file kept linked); else,
         * started since, the files as they are. */
        var held = needed(t), waiting = readPending(t);
        var extraRun = held && waiting && waiting.extra !== undefined ? waiting.extra : t.extra.map(sha).join();
        if (!held) unlinkQuiet(t.running);
        var linked = false;
        if (!restartable && !fs.existsSync(t.running)) {
            try { fs.linkSync(t.target, t.running); linked = true; } catch (e) { log('keeping the running ' + t.name + ' linked failed: ' + e.message); }
        }
        var replaced = null, extraBefore = t.extra.map(sha).join();
        try { replaced = fs.statSync(t.target); } catch (e) {}
        /* The file the change replaces stays named while it runs, should
         * the service start from it during the change (a crash restart). */
        if (replaced) holdTarget(t);
        function fin(err, activation, why) { settleHeld(t); finalizeRo(t, err, function (e, r) { done(e, r, activation, why); }, restartable); }
        /* The change wrote a file: the binary replaced, or another (t.extra) changed. */
        function wroteAny() {
            var now = null;
            try { now = fs.statSync(t.target); } catch (e) {}
            return (!!replaced !== !!now) || (!!now && (now.ino !== replaced.ino || now.dev !== replaced.dev)) || t.extra.map(sha).join() !== extraBefore;
        }
        /* A process runs a file of t other than t.target's own, or runs it
         * but read the other files (t.extra) before the change wrote them. */
        function runsStale() {
            return heldNames(t).some(function (n) { return lock.holds(n, t.target); }) ||
                (!!replaced && !sameStatAt(replaced, t.target) && lock.runs(replaced)) ||
                (t.extra.map(sha).join() !== extraBefore && lock.inUse(t.target));
        }
        cp.execFile(process.execPath, [t.patcher].concat(args), { timeout: tmo(60000) }, function (pErr, out, errOut) {
            var text = (out || '') + '';
            text.split('\n').forEach(function (l) { if (l.trim()) log(l.trim()); });
            if (errOut) (errOut + '').split('\n').forEach(function (l) { if (l.trim()) log(l.trim()); });
            var why = /^error: (.*)$/m.exec((errOut || '') + '');
            why = why ? why[1] : null;
            var changed = !pErr && !/nothing to do|already at the original/i.test(text);
            /* The service runs these bytes already: its file goes back in
             * place, and nothing waits unless the service started from the
             * file the change replaced meanwhile (a crash restart). The
             * file the change wrote stays named through the put-back, should
             * the service start from it in between. */
            var putBack = changed && sameFile(t.running, t.target) && t.extra.map(sha).join() === extraRun;
            var written = null;
            if (putBack) {
                try { written = fs.statSync(t.target); } catch (e) {}
                /* With no name free for the written file it stays at
                 * t.target, and the change is handled as any other. */
                if (!holdTarget(t)) { log('no name is free for the file this change wrote; it stays at ' + t.target); putBack = false; }
            }
            if (putBack) {
                try { fs.renameSync(t.running, t.target); }
                catch (e) { log('putting the running ' + t.name + ' back failed: ' + e.message); putBack = false; }
            }
            /* Started from the file the change wrote, the service runs these
             * bytes, but may have read the other files (t.extra) before the
             * change reached them: then it waits too. */
            var startedMeanwhile = putBack && ((!!replaced && lock.runs(replaced)) || (t.extra.length > 0 && !!written && lock.runs(written)));
            if (startedMeanwhile) log(t.name + ' started during this change, its file kept linked; the change still waits for its start');
            if (putBack && !startedMeanwhile) {
                log(t.name + ' runs these bytes already; its binary is back in place and nothing waits for a head-unit start');
                unlinkQuiet(t.pending);
                fin(null, null);
            } else if (changed && restartable) {
                restartUnit(t, function (rErr) {
                    if (!rErr && !needed(t)) unlinkQuiet(t.running);
                    settleHeld(t);
                    finalizeRo(t, pErr || rErr || null, function (e, r) { done(e, r, 'restarted'); });
                });
            } else if (changed) {
                log(t.name + ' not restarted (' + blocked + '); ' + t.reasons[action]);
                if (!needed(t)) unlinkQuiet(t.running);
                writePending(t, action, run, extraRun);
                fin(null, 'deferred');
            } else if (pErr && wroteAny()) {
                /* The patcher failed after writing a file. While the service
                 * runs a file other than the one now on disk, or read the
                 * other files before they changed, the change waits for its
                 * start, which is not forced; else the status reads what is
                 * on disk. */
                var waits = runsStale();
                log(action + ' failed after writing' + (waits ? '; ' + t.reasons[action] : ''));
                if (!needed(t)) unlinkQuiet(t.running);
                if (waits) writePending(t, action, run, extraRun);
                fin(pErr, waits ? 'deferred' : null, why);
            } else {
                if (linked) unlinkQuiet(t.running);
                fin(pErr || null, null, why);
            }
        });
    });
}

/* Puts back a file an earlier release patched: carplay's, or aapd and
 * aapd.conf: the edits' regions or the whole verified backups, or, without
 * them, the files' own shipped content, each kept only when it verifies (the
 * patcher's revert); dropBackup also drops our backups. This version never
 * writes a patch into either file. */
function revertFile(t, noRestart, dropBackup, done) {
    log(t.name + ': revert');
    runPatch(t, (t === AA ? ['revert', '--yes'].concat(AA_FILES) : ['revert', '--target', TARGET, '--yes']).concat(dropBackup ? ['--drop-backup'] : []),
        'revert', noRestart, done);
}
function revert(noRestart, dropBackup, done) { revertFile(CP, noRestart, dropBackup, done); }

/* ---- the patches in memory (inmem.js, PATCH.md "In memory") ----
 *
 * The one mechanism of this version, for carplay and aapd alike: a plan
 * (the patcher's `plan`, from the stock file on disk; for aapd also the
 * copy of aapd.conf it reads) and its record on /var/opt; boot recovery
 * arms each start from them, and libwocpatch.so applies the plan in the
 * service's memory. A patch an earlier release wrote to the files is put
 * back to stock first. A plan that cannot be made leaves the service stock,
 * with the error in the status, and is tried again at the next head-unit
 * start (its boot step, the watcher) or by its Patch button. */

/* The plan's arguments for the patcher: the panel, the coding it checks
 * and the sink of the mode (avb: the stock sink; udp: the stream sink this
 * tool receives; fifo: the file:// FIFO). */
function planArgs(panel, mode) {
    var args = ['--panel', panel, '--coding', CODING];
    if (mode === 'udp') args.push('--sink', 'udp://127.0.0.1:' + UDP_PORT + '?mime_type=video/H264');
    else if (mode !== 'avb') args.push('--capture', FIFO);
    return carplayArea.reconcile(STATE_DIR, args);
}

/* Android Auto's: aapd.conf, the coding and the owner's density and
 * turn-card setting. */
function aaPlanArgs() {
    return ['--conf', AAPD_CONF, '--coding', CODING, '--dpi', String(aaDensity()), '--card', aaCard()];
}

/* t's main PID now (0 when none) and what its memory holds at the plan's
 * sites: 'patched', 'stock', 'mixed' or null. */
function memOf(t, cb, planText) {
    cp.execFile('systemctl', ['show', t.unit, '-p', 'MainPID'], { timeout: tmo(15000) }, function (err, out) {
        var m = /^MainPID=(\d+)/m.exec((out || '') + ''), pid = m ? parseInt(m[1], 10) : 0;
        cb(pid, pid > 0 ? inmem.memState(t.name, pid, planText) : null);
    });
}

/* Whether the running process (pid, its memory mem) runs t's enabled patch:
 * the plan's bytes at every site and, for aapd, the start that armed it with
 * the copy of aapd.conf the record names (a density or turn-card change
 * plans a new copy). */
function runsPatch(t, pid, mem) {
    return mem === 'patched' && (t !== AA || inmem.runsCurrent(t.name, pid, mem) === true);
}

/* Boot recovery's decision for this boot, run now (recovery.js _decide):
 * it records this boot's arm for the enabled patch and arms the service's
 * next start, or turns the patch off at the threshold. fresh: a new plan,
 * whose count starts at nothing (failures counted belong to the patch it
 * replaces). cb(result). */
function armNow(t, fresh, cb) {
    var rec = require('./recovery.js'), r = new rec.Recovery({ target: rec.TARGETS[t.name], log: log });
    if (fresh) r.resetCount();
    r._decide(function (res) { log(t.name + ': boot recovery: ' + res.action + (res.inmem ? ' in memory' : '')); cb(res); });
}

/* The patch in memory with no plan: the service runs stock, the status
 * says why, and the next head-unit start (the boot step, the watcher) or
 * the Patch button plans it again. */
function planFailed(t, args, why) {
    log(t.name + ': the patch in memory could not be planned (' + why + '); ' + t.name + ' runs as it ships until it is');
    inmem.disarm(t.name);
    try { inmem.planFailed(t.name, args, why); } catch (e) { log(t.name + ': recording that failed too: ' + e.message); }
}

/* The state read of t, fresh: one that starts after this call. */
function readFresh(t, cb) { if (t === AA) readAaState(cb, true); else readState(cb); }

/* Applies t's patch in memory, the one way this version patches:
 *   1. files another tool changed besides our edits, or that the patcher
 *      cannot read, are left as they are: a conflict, nothing armed;
 *   2. a patch an earlier release wrote to the files is put back to stock
 *      (our verified backups or the files' own shipped content), and our
 *      backups go;
 *   3. the plan is made from the stock files and armed for every next
 *      start of this boot; a plan that cannot be made leaves the service
 *      stock with the error recorded (planFailed).
 * Activation: where patchd may restart the service (not at install),
 * SIGKILL and start; a process that runs the plan already (an earlier
 * release's patch running its bytes) needs nothing; else the change waits
 * for the next start. done(err, roErr, activation, conflict, why). run:
 * Android Auto's {dpi, card} running until then, for a pending marker. */
function inmemApply(t, args, noRestart, done, run, preSt) {
    invalidateStatusCache(t);
    (preSt ? function (cb) { cb(preSt); } : function (cb) { readFresh(t, cb); })(function (st) {
        if (t === AA && st.state === 'absent') { done(null, null, null, st.conflict); return; }
        if (!st.known) { done(null, null, null, st.conflict || 'not patchable'); return; }
        if (st.foreign) { done(null, null, null, t.name + ' holds another change besides our earlier patch'); return; }
        var ours = st.ours || st.restorable;
        if (ours && !st.restorable) { done(null, null, null, 'our earlier patch in ' + t.name + ' cannot be put back (no backup of ours to trust)'); return; }
        if (!ours && !st.backup && st.conflict === t.modified) { done(null, null, null, st.conflict); return; }
        /* What an earlier patch ran: its bytes and its record, so a carplay
         * patch that ran these very bytes healthy here keeps its proven
         * state. */
        var before = null, drec = record.current(t.target);
        if (ours && t === CP) try { before = fs.readFileSync(TARGET); } catch (e) {}
        (ours || st.backup ? function (cb) {
            /* Recorded first as a plan still to make: a reset between the
             * revert and the plan leaves the service stock with a record
             * its boot step plans at the next head-unit start. */
            if (ours) {
                inmem.disarm(t.name);
                try { inmem.planFailed(t.name, args, 'not planned yet: putting ' + t.name + ' back was cut short'); } catch (e) { cb(e); return; }
            }
            log(t.name + ': putting ' + t.target + (t === AA ? ' and ' + AAPD_CONF : '') + ' back as they ship' + (ours ? ' (an earlier release patched them)' : ''));
            revertFile(t, true, true, function (rErr, roErr) {
                if (roErr) log('WARNING: ' + roErr.message + ' — the next head-unit start mounts / read-only again');
                cb(rErr);
            });
        } : function (cb) { cb(null); })(function (rErr) {
            if (rErr) { done(rErr, null, null); return; }
            plan(before, drec);
        });
    });
    function plan(before, drec) {
        var prior = inmem.readRecord(t.name);
        inmem.makePlan(t.name, args, tmo(60000), function (pErr, rec) {
            if (pErr) {
                if (pErr.refused) { inmem.disarm(t.name); try { inmem.remove(t.name); } catch (e) {} done(null, null, null, pErr.refused); return; }
                planFailed(t, args, pErr.message);
                done(null, null, null, null, t.name + ' runs as it ships: the patch in memory could not be planned (' + pErr.message + '); it is tried again at the next head-unit start');
                return;
            }
            var ran = false;
            if (t === CP && before && drec && drec.patched === true && drec.proven === true && drec.trial !== true && rec.coding !== 'unreadable') {
                try {
                    var a = require('./carplay_patch.js').againstPlan(before, fs.readFileSync(TARGET), fs.readFileSync(inmem.paths('carplay').plan, 'utf8'));
                    ran = !a.err && a.onlyPlan && a.same;
                } catch (e) {}
            }
            if (ran && !rec.proven && rec.trial) { try { rec = inmem.update(t.name, { proven: true, trial: false }); } catch (e) {} }
            log(t.name + ': in-memory patch planned (' + rec.edits.join(', ') + '), ' + (rec.proven ? 'proven' : rec.trial ? 'on trial' : 'unproven'));
            var fresh = !prior || prior.enabled !== true || prior.planSha256 !== rec.planSha256 || JSON.stringify(prior.copies || {}) !== JSON.stringify(rec.copies || {});
            armNow(t, fresh, function (r) {
                if (r.action !== 'armed' || r.armFailed) {
                    var why = 'boot recovery did not arm it (' + (r.armFailed || r.action) + ')';
                    done(null, null, null, null, t.name + ' runs as it ships: ' + why + '; it is tried again at the next head-unit start');
                    return;
                }
                activate(t, 'apply', noRestart, done, undefined, false, run);
            });
        });
    }
}

/* Turns t's patch off: the next start is stock (disarmed), and the record
 * says by whom (removal: record, plan and copies go). A patch an earlier
 * release wrote to the files is put back too. done(err, roErr,
 * activation). */
function inmemRevert(t, noRestart, removal, done, run) {
    invalidateStatusCache(t);
    /* The plan as it was, for the memory check after it goes. */
    var planText = inmem.readRecord(t.name) ? readText(inmem.paths(t.name).plan) : null;
    inmem.disarm(t.name);
    try {
        if (removal) inmem.remove(t.name);
        else if (inmem.readRecord(t.name)) inmem.disable(t.name, { by: 'user' });
    } catch (e) { done(e, null, null); return; }
    readFresh(t, function (st) {
        /* Our backups beside another build (a firmware update) are not ours
         * to write; a removal drops those of a build a car software update
         * replaced (by its build-id). */
        (st.ours || st.restorable || (removal && st.backup && (!st.otherBuild || st.replaced)) ? function (cb) { revertFile(t, noRestart, removal, cb); }
            : function (cb) { cb(null, null, null); })(function (pErr, roErr, diskActivation) {
            if (pErr) { done(pErr, roErr, null); return; }
            if (!planText) { done(null, roErr, diskActivation || null); return; }
            activate(t, 'revert', noRestart, function (e, r, a) { done(e, roErr || r, a || diskActivation || null); }, planText, diskActivation === 'deferred', run);
        });
    });
}

/* What t runs against what is wanted (action): nothing to do, a restart
 * where allowed (restartBlocked), else pending until the next start. */
function activate(t, action, noRestart, done, planText, keepPending, run) {
    memOf(t, function (pid, mem) {
        if (action === 'apply' ? runsPatch(t, pid, mem) : mem === 'stock' || !pid) {
            if (!keepPending) unlinkQuiet(t.pending);
            done(null, null, null);
            return;
        }
        (noRestart ? function (cb) { cb('installing'); } : function (cb) { restartBlocked(t, cb); })(function (blocked) {
            if (blocked) {
                log(t.name + ' not restarted (' + blocked + '); ' + t.reasons[action]);
                writePending(t, action, run);
                done(null, null, 'deferred');
                return;
            }
            restartUnit(t, function (rErr) {
                if (rErr) { done(rErr, null, null); return; }
                afterStart(t, action, function (pid2, mem2) {
                    var good = action === 'apply' ? runsPatch(t, pid2, mem2) : mem2 === 'stock';
                    log(t.name + ' restarted (MainPID ' + pid2 + '); its memory reads ' + (mem2 || 'unreadable') + ' at the edit sites');
                    done(good ? null : new Error(t.name + ' restarted but runs ' + (mem2 || 'unknown') + ' bytes at the edit sites; see ' + inmem.paths(t.name).result), null, 'restarted');
                }, 0, planText);
            });
        });
    }, planText);
}

/* t's memory once the started process is past the library's constructor:
 * for an apply, until its result names the new main PID (at most
 * RESTART_TRIES polls); a revert's start runs no library. */
function afterStart(t, action, cb, tries, planText) {
    memOf(t, function (pid, mem) {
        var r = inmem.result(t.name);
        if (action === 'apply' && mem !== 'patched' && !(r && r.pid === pid) && (tries || 0) < RESTART_TRIES) {
            setTimeout(function () { afterStart(t, action, cb, (tries || 0) + 1, planText); }, RESTART_POLL_MS);
            return;
        }
        cb(pid, mem);
    }, planText);
}

/* An enabled patch in memory the coding keeps from working: its record,
 * plan and copies go, and nothing is armed. */
function dropPlan(t, why) {
    var rec = inmem.readRecord(t.name);
    if (!rec || rec.enabled !== true) return;
    inmem.disarm(t.name);
    try { inmem.remove(t.name); } catch (e) { log(t.name + ': ' + e.message); }
    log(t.name + ': the patch in memory goes: ' + why);
}

/* The install hooks' step for carplay: cb(code, {status, conflict}). */
function inmemHook(which, cb) {
    function out(code, status, conflict, reset) {
        log(which + ': ' + status);
        var r = { status: status };
        if (conflict) r.conflict = conflict;
        if (reset) r.reset = true;
        cb(code, r);
    }
    if (which === 'deactivate') {
        inmemRevert(CP, true, true, function (err, roErr, activation) {
            if (roErr) log('WARNING: ' + roErr.message + ' — the next head-unit start mounts / read-only again');
            if (err) { out(1, 'CarPlay not undone (' + err.message + '): the tool stays to guard it'); return; }
            readState(function (st) {
                if (!cpUndone(st) || inmem.readRecord('carplay')) { out(1, 'CarPlay not undone (' + (!st.complete ? incomplete(st, 'carplay') : 'our edits read in carplay') + '): the tool stays to guard it'); return; }
                out(0, activation === 'deferred' ? 'map patch removed' : 'carplay runs as it ships');
            });
        });
        return;
    }
    readState(function (st) {
        var hu = headUnit.refused(), rec = inmem.readRecord('carplay');
        if (hu) { out(0, 'carplay left as it is: ' + notSupported(hu), notSupported(hu)); return; }
        var ours = st.ours || st.restorable;
        /* Turned off in memory or, by an earlier release, in the file: it
         * stays off. Remove patch's choice holds for any carplay, a firmware
         * update's included, until the Patch button; boot recovery's holds
         * for the file it turned off, and another build is planned again on
         * trial. */
        if (!ours && rec && rec.enabled === false && (rec.by === 'user' || (rec.by === 'recovery' && inmem.describes('carplay', rec)))) {
            out(0, rec.by === 'recovery' ? 'boot recovery turned the patch off after ' + (rec.fails || 1) + ' failed head-unit start' + (rec.fails === 1 ? '' : 's') + '; its Patch button applies it'
                : 'the patch was turned off; its Patch button applies it');
            return;
        }
        var reset = highfReset(CP, st), off = st.binary === 'original' && st.backup && !st.otherBuild && !st.pending && !(rec && rec.enabled === true);
        function settle() { if (highfInstall && (reset || !off)) highfMark(CP, reset ? 'applied' : 'left'); }
        if (st.recovered && !ours) { out(0, 'boot recovery removed the patch after ' + st.recovered + ' failed head-unit start' + (st.recovered === 1 ? '' : 's') + '; its Patch button applies it'); return; }
        if (off && !reset) { out(0, 'the patch was turned off; its Patch button applies it'); return; }
        /* A coding the patch is not made for and another program started
         * as carplay keep the install from planning; an earlier patch of
         * ours still goes back to stock (Remove patch semantics: nothing
         * else is written), and a plan made for another coding goes. */
        var cc = codingConflict(st.coding === null ? null : [null, String(st.coding)]), conflict = cc || foreignStart(CP);
        if (cc) dropPlan(CP, cc);
        if (conflict) {
            if (!ours || st.foreign || !st.restorable) { out(0, 'carplay left as it is: ' + conflict, conflict); return; }
            revert(true, true, function (rErr) {
                inmem.disarm('carplay');
                out(rErr ? 1 : 0, rErr ? 'putting carplay back failed: ' + rErr.message : 'carplay put back as it ships; not patched: ' + conflict, conflict);
            });
            return;
        }
        /* An install plans the user's own choices again (the arguments an
         * enabled plan was made with), with this version's edits. Any build
         * whose sites the patcher finds and verifies is planned, on trial
         * until it ran healthy on this car. */
        var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;
        inmemApply(CP, carplayArea.reconcile(STATE_DIR, keep || planArgs('high', 'avb')), true, function (err, roErr, activation, conflict2, why) {
            if (roErr) log('WARNING: ' + roErr.message + ' — the next head-unit start mounts / read-only again');
            if (conflict2) { out(0, 'carplay left as it is: ' + conflict2, conflict2); return; }
            if (err) { out(1, 'applying the map patch failed: ' + err.message); return; }
            if (why) { out(0, why); return; }
            settle();
            out(0, activation === 'deferred' ? 'map patch armed in memory; takes effect at the next carplay start' : 'map patch armed in memory; carplay runs it already', null, reset);
        }, undefined, st);
    });
}

/* The install hooks' step for Android Auto, as carplay's: cb(code,
 * {status, conflict}). A patch Remove patch turned off stays off; one boot
 * recovery turned off stays off for the files it turned off, unless this
 * version's patch revision is newer than the turned-off one. */
function aaHook(which, cb) {
    function out(code, status, conflict, reset) {
        log(which + ': ' + status);
        var r = { status: status };
        if (conflict) r.conflict = conflict;
        if (reset) r.reset = true;
        cb(code, r);
    }
    if (which === 'deactivate') {
        readAaState(function (st0) {
            if (st0.state === 'absent') { inmem.disarm('aapd'); try { inmem.remove('aapd'); } catch (e) {} out(0, st0.conflict); return; }
            /* A removal leaves Android Auto only when it knows what is ours to
             * undo; a state not read whole keeps the tool and its recovery. */
            if (!st0.complete) { out(1, 'Android Auto state unreadable: the tool stays to guard it', incomplete(st0, 'aapd')); return; }
            aaRevert(true, true, function (err, roErr, activation) {
                if (roErr) log('WARNING: ' + roErr.message + ' — the next head-unit start mounts / read-only again');
                if (err) log(which + ': Android Auto: ' + err.message);
                readAaState(function (st) {
                    if (!aaUndone(st) || inmem.readRecord('aapd')) {
                        out(1, 'Android Auto not undone (' + (!st.complete ? incomplete(st, 'aapd') : st.undo + (st.ours ? ', our edits read in it' : '')) + '): the tool stays to guard it');
                        return;
                    }
                    /* Our backups beside another aapd (a firmware update):
                     * not ours to undo, left as carplay's are. */
                    if (st.otherBuild) { out(0, 'aapd left as it is: ' + st.conflict, st.conflict); return; }
                    out(0, activation === 'deferred' ? 'Android Auto patch removed' : 'aapd runs as it ships');
                }, true);
            });
        }, true);
        return;
    }
    readAaState(function (st) {
        if (st.state === 'absent') { out(0, st.conflict); return; }
        var hu = headUnit.refused(), rec = inmem.readRecord('aapd');
        if (hu) { out(0, 'aapd left as it is: ' + notSupported(hu), notSupported(hu)); return; }
        var ours = st.ours || st.restorable;
        function recoveredWords(fails, why) {
            return why === 'crash' ? 'boot recovery removed the patch after the patched aapd crashed; its Patch button applies it'
                : 'boot recovery removed the patch after ' + (fails || 1) + ' failed head-unit start' + (fails === 1 ? '' : 's') + '; its Patch button applies it';
        }
        /* Turned off in memory: it stays off. Remove patch's choice holds
         * for any aapd and aapd.conf, a firmware update's included, until
         * the Patch button; boot recovery's holds for the files it turned
         * off at this patch revision or a newer one, and another build, or
         * a newer revision, is planned again on trial. */
        if (!ours && rec && rec.enabled === false && (rec.by === 'user' ||
            (rec.by === 'recovery' && inmem.describes('aapd', rec) && (rec.rev || 1) >= aaPlanRev(rec)))) {
            out(0, rec.by === 'recovery' ? recoveredWords(rec.fails, rec.why) : 'the patch was turned off; its Patch button applies it');
            return;
        }
        /* An earlier release's Remove patch still waiting for the next start
         * (not a removal's, and no record of this version's): it stays off. */
        if (!rec && st.pending === 'revert' && st.pendingBy !== 'removal') {
            out(0, 'the patch was turned off; its Patch button applies it');
            return;
        }
        var reset = highfReset(AA, st), retry = !!st.recovered && !!st.recoveredRev && st.recoveredRev < aaPatchRev();
        var off = st.binary === 'original' && st.backup && !st.otherBuild && !st.pending && !(rec && rec.enabled === true);
        function settle() { if (highfInstall && (reset || !off)) highfMark(AA, reset ? 'applied' : 'left'); }
        /* An earlier release's boot recovery put its patch in the files back
         * (the record beside them says so): it stays off, and what a restore
         * cut short left of it in the files goes too. */
        if (st.recovered && !retry && !(rec && rec.enabled === true)) {
            if (!ours) { out(0, recoveredWords(st.recovered, st.recoveredWhy)); return; }
            revertFile(AA, true, false, function (rErr) {
                out(rErr ? 1 : 0, rErr ? 'putting aapd back failed: ' + rErr.message : recoveredWords(st.recovered, st.recoveredWhy));
            });
            return;
        }
        if (off && !reset && !retry) { out(0, 'the patch was turned off; its Patch button applies it'); return; }
        /* A conflict keeps the install from planning (the coding, another
         * program started as aapd, a build or aapd.conf it cannot plan, a
         * firmware update beside our backups); an earlier patch of ours
         * still goes back to stock. Any other build is planned, on trial
         * until it ran healthy on this car. */
        var conflict = st.conflict && !aaRetryable(st.conflict) ? st.conflict : null;
        var acc = codingConflict(st.coding === null ? null : [null, String(st.coding)]);
        if (acc) dropPlan(AA, acc);
        if (conflict) {
            if (!ours || st.foreign || !st.restorable) { out(0, 'aapd left as it is: ' + conflict, conflict); return; }
            revertFile(AA, true, true, function (rErr) {
                inmem.disarm('aapd');
                out(rErr ? 1 : 0, rErr ? 'putting aapd back failed: ' + rErr.message : 'aapd put back as it ships; not patched: ' + conflict, conflict);
            });
            return;
        }
        aaApply(true, function (err, roErr, activation, conflict2, why) {
            if (roErr) log('WARNING: ' + roErr.message + ' — the next head-unit start mounts / read-only again');
            if (conflict2) { out(0, 'aapd left as it is: ' + conflict2, conflict2); return; }
            if (err) { out(1, 'applying the Android Auto patch failed: ' + err.message); return; }
            if (why) { out(0, why); return; }
            settle();
            out(0, activation === 'deferred' ? 'Android Auto patch armed in memory; takes effect at the next aapd start' : 'Android Auto patch armed in memory; aapd runs it already', null, reset);
        }, st);
    }, true);
}

var AA_FILES = ['--target', AAPD, '--conf', AAPD_CONF];

/* Writes or removes the crop override; true when it changed. */
function setCrop(text) {
    if (readText(AA_CROP_ENV) === text) return false;
    if (text === null) { unlinkQuiet(AA_CROP_ENV); return true; }
    saveFile(AA_CROP_ENV, text);
    return true;
}

/* What aapd runs, from a read that starts once the change's command has
 * arrived and before the change writes anything: a pending marker's run
 * (undefined when the marker has none), else the patch it runs, null
 * without one. A status read later in the change cannot alter it. */
function aaRunning(cb, preSt) {
    (preSt ? function (f) { f(preSt); } : function (f) { readAaState(f, true); })(function (st) {
        cb(st.pending ? st.run : st.state === 'patched' ? { dpi: st.dpi, card: st.diskCard } : null, st);
    });
}

/* The crop override the running render read at its start: its
 * WOC_SRC_CROP line, '' for none, or null when there is no render to read
 * (EnvironmentFile puts the line in its environment). */
var PROC_DIR = process.env.WOC_PROC || '/proc';
function renderCrop(cb) {
    cp.execFile('systemctl', ['show', 'waze-on-cluster.service', '-p', 'MainPID'], { timeout: tmo(15000) }, function (err, out) {
        var m = /^MainPID=(\d+)/m.exec((out || '') + ''), pid = m ? parseInt(m[1], 10) : 0;
        var env = pid > 0 ? readText(path.join(PROC_DIR, String(pid), 'environ')) : null;
        if (env === null) { cb(null); return; }
        var line = env.split('\0').filter(function (l) { return /^WOC_SRC_CROP=/.test(l); })[0];
        cb(line ? line + '\n' : '');
    });
}

/* Applies the chosen density and card in memory. The render reads its crop
 * when it starts, so a crop override other than the one the running render
 * read is left, with the copy of aapd.conf it goes with, for the next
 * head-unit start (with no render to read, any change of the file is);
 * otherwise the change takes effect as any other. done(err, roErr,
 * activation, conflict, why, run): run, what aapd runs, for a marker the
 * caller writes. */
function aaApply(noRestart, done, preSt) {
    var dpi = aaDensity(), card = aaCard(), crop = cropEnv(card, dpi), cropChange = readText(AA_CROP_ENV) !== crop;
    log('Android Auto: apply at ' + dpi + ' dpi, card ' + card);
    aaRunning(function (run, st) {
        inmemApply(AA, aaPlanArgs(), noRestart || cropChange, function (pErr, roErr, activation, conflict, why) {
            if (pErr || conflict || why) { done(pErr, roErr, activation, conflict, why, run); return; }
            var changed;
            try { changed = setCrop(crop); } catch (e) {
                done(new Error('writing ' + AA_CROP_ENV + ': ' + e.message), roErr, activation, conflict, why, run);
                return;
            }
            renderCrop(function (running) {
                var waits = running === null ? changed : running !== (crop || '');
                if (waits && activation !== 'deferred') { writePending(AA, 'apply', run); activation = 'deferred'; }
                done(null, roErr, activation, conflict, why, run);
            });
        }, run, st);
    }, preSt);
}

/* A conflict a new plan may clear: a plan the library or the overlay
 * refused. */
function aaRetryable(conflict) { return /^(not applied in memory|in-memory plan unusable)/.test(conflict || ''); }

/* Android Auto's Patch button (and a density or card change it
 * applies): refused for any conflict but those (aaRetryable), as the app
 * offers it. */
function aaEnable(done) {
    readAaState(function (st) {
        if (st.conflict && !aaRetryable(st.conflict)) { done(new Error(st.conflict)); return; }
        aaApply(false, function (e, r, a, conflict, why) { done(e || (conflict || why ? new Error(conflict || why) : null), r, a); }, st);
    }, true);
}

/* Android Auto's Remove patch (removal: the tool's removal, whose record,
 * plan and copy go): the patch in memory off, a patch an earlier release
 * wrote put back, the crop override gone. */
function aaRevert(noRestart, removal, done) {
    log('Android Auto: revert');
    aaRunning(function (run) {
        inmemRevert(AA, noRestart, removal, function (pErr, roErr, activation) {
            if (!pErr) unlinkQuiet(AA_CROP_ENV);
            done(pErr, roErr, activation, null, run);
        }, run);
    });
}

/* A file in STATE_DIR, written whole by rename. */
function saveFile(f, text) {
    try { fs.mkdirSync(STATE_DIR, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    var fd = fs.openSync(f + '.tmp', 'w', 0o644);
    /* The render (hmi_5000) reads the map settings, and an earlier version
     * the local conf, whatever umask the caller (an install hook) has. */
    try { fs.fchmodSync(fd, 0o644); fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(f + '.tmp', f);
}

/* The head-unit restarts asked for in the last REBOOT_SPACING_MS. */
function recentReboots(now) {
    var at = [];
    try { at = JSON.parse(fs.readFileSync(REBOOTS_FILE, 'utf8')).at; } catch (e) {}
    return (Array.isArray(at) ? at : []).filter(function (t) { return isFinite(t) && t <= now && now - t < REBOOT_SPACING_MS; });
}
function fsyncDir(dir) {
    try {
        var fd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (e) {}
}
function recordReboots(times) {
    try { fs.mkdirSync(STATE_DIR, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    var tmp = REBOOTS_FILE + '.tmp.' + process.pid;
    var fd = fs.openSync(tmp, 'w', 0o644);
    try {
        fs.fchmodSync(fd, 0o644);
        fs.writeSync(fd, JSON.stringify({ at: times }) + '\n');
        fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, REBOOTS_FILE);
    fsyncDir(STATE_DIR);
}

function reply(sock, obj) { try { sock.write(JSON.stringify(obj) + '\n'); } catch (e) {} }

/* Activate a deferred change with a normal head-unit restart. Guarded so a stray or
 * repeated press cannot reboot at the wrong time: only when a change is
 * actually pending, not while an operation runs, once, and at most once per
 * REBOOT_SPACING_MS, recorded on disk before the command runs. A failed
 * command takes out only its own record. */
function rebootCmd(sock) {
    var now = Date.now(), recent = null;
    var deny = rebooting ? 'a restart is already in progress'
        : busy ? 'another operation is running'
        : quitting ? 'patchd is stopping'
        : !readPending(CP) && !readPending(AA) ? 'no restart is pending'
        : null;
    if (!deny) {
        recent = recentReboots(now);
        if (recent.length) deny = 'a restart was asked for ' + Math.round((now - recent[recent.length - 1]) / 1000) + ' s ago; possible again in ' +
            Math.max(1, Math.ceil((recent[recent.length - 1] + REBOOT_SPACING_MS - now) / 60000)) + ' min';
    }
    if (!deny) try { recordReboots(recent.concat(now)); } catch (e) { deny = 'cannot record the restart: ' + e.message; }
    if (deny) { reply(sock, { ev: 'reboot-reply', ok: false, reason: deny }); return; }
    try { saveFile(RESTART_FILE, (bootId() || '') + '\n'); } catch (e) { log('recording the restart for boot recovery failed: ' + e.message); }
    rebooting = true;
    restartFail = null;
    log('restart requested: head-unit restart to activate the pending change (' + REBOOT_CMD.join(' ') + ')');
    reply(sock, { ev: 'reboot-reply', ok: true });
    status();
    /* code: refused (NSM did not take it), stayed (NSM took it, the unit
     * stayed up; its record keeps counting against the limit) or error */
    function failed(code, why) {
        if (!rebooting) return;
        clearTimeout(timer);
        rebooting = false;
        restartFail = { code: code, reason: why };
        if (code !== 'stayed') try { recordReboots(recentReboots(Date.now()).filter(function (t) { return t !== now; })); } catch (e) {}
        try { fs.unlinkSync(RESTART_FILE); } catch (e) {}
        log('reboot failed: ' + why);
        send({ ev: 'reboot-reply', ok: false, reason: why });
        status();
    }
    var timer = setTimeout(function () { failed('stayed', 'the head unit did not restart'); }, REBOOT_WAIT_MS);
    cp.execFile(REBOOT_CMD[0], REBOOT_CMD.slice(1), { timeout: REBOOT_CMD_TIMEOUT_MS }, function (err, stdout, stderr) {
        var refused = /\[Error\.\s*([^\]]*)\]/.exec((stdout || '') + '');
        if (refused) failed('refused', refused[1].trim());
        else if (err) failed('error', ((stderr || '') + '').trim().split('\n').pop() || err.message.split('\n')[0]);
    });
}

/* Runs one user operation for target ('carplay' | 'aa') under the shared
 * remount lock; busy is set before anything asynchronous, so no second
 * operation or reboot starts meanwhile. Without the lock within
 * OP_LOCK_WAIT_MS it gives up and writes nothing. */
function operate(target, label, fn) {
    busy = target;
    if (target === 'aa') status(null, { reason: label }); else status({ reason: label });
    lock.acquire(OP_LOCK_WAIT_MS, function (got) {
        if (!got) {
            busy = null;
            var why = 'another change to / is running; try again';
            log(label + ': ' + why);
            if (target === 'aa') { aaError = why; status(null, { state: 'error', reason: why }); } else status({ state: 'error', reason: why });
            quitWhenIdle();
            return;
        }
        fn(function (pErr, roErr, activation) {
            lock.release();
            busy = null;
            invalidateStatusCache();
            if (roErr) log('WARNING: ' + roErr.message + ' — run: mount -o remount,ro /');
            var t = target === 'aa' ? AA : CP;
            if (pErr || roErr) {
                var reason = [pErr && pErr.message, roErr && roErr.message].filter(Boolean).join('; ');
                log(label + ' failed: ' + reason);
                if (target === 'aa') { aaError = reason; status(null, { state: 'error', reason: reason }, { fresh: true }); }
                else status({ state: 'error', reason: reason }, null, { fresh: true });
            } else {
                if (target === 'aa') aaError = null;
                var pend = activation === 'deferred' ? readPending(t) : null;
                log(label + ' done' + (activation === 'restarted' ? '' : activation === 'deferred' ? ' (' + (pend ? pend.reason : t.reasons.apply) + ')' : ' (no change)'));
                if (target === 'aa') status(null, activation ? { aapd: activation } : null, { fresh: true });
                else status(activation ? { carplay: activation } : {}, null, { fresh: true });
            }
            quitWhenIdle();
        });
    });
}

/* The captured carplay and AVB lines (markers flagged), dlt-receive's
 * health and patchd's own log; now is patchd's clock, to read the times
 * against. */
function logsRings() {
    return { ev: 'logs', now: Date.now(), carplay: carplayLines.slice(), markers: markerLines.slice(), avb: avbLines.slice(),
             dlt: Object.assign({}, dlt, { window: undefined }), patchd: logLines.slice(),
             capture: captureLines.slice() };
}

/* For the remote diagnostic endpoint: the rings with the capture window and
 * the patches' state. Only to the asking client. */
function logsReply(sock) {
    captureCommand('status', function (capture) {
        dlt.window = capture;
        readState(function (st) {
            readAaState(function (aa) {
                reply(sock, Object.assign(logsRings(), { dlt: dlt, patch: st.state, panel: st.panel, mode: st.mode, res: st.res, safe: st.safe,
                                                         mapurl: st.mapurl, aa: aaMsg(aa) }));
            }, false);
        }, false);
    });
}

/* LOGS_SOCK: one {"cmd":"logs"} a connection, answered and closed; nothing
 * else is read from it, and its clients get no other message. The reply is
 * the rings alone (logsRings), at once: Save logs reads the patches' state
 * itself. */
function acceptLogs(sock) {
    var buf = '', asked = false;
    sock.setEncoding('utf8');
    sock.setTimeout(10000, function () { sock.destroy(); });
    sock.on('data', function (d) {
        if (asked) return;
        buf += d;
        var i = buf.indexOf('\n');
        if (i < 0) { if (buf.length > 1024) sock.destroy(); return; }
        var msg = null;
        try { msg = JSON.parse(buf.slice(0, i)); } catch (e) { /* not a request */ }
        asked = true;
        if (!msg || msg.cmd !== 'logs') { sock.destroy(); return; }
        reply(sock, logsRings());
        sock.end();
    });
    sock.on('error', function () {});
}

function handle(line, sock) {
    var msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    if (!msg || !msg.cmd) return;
    if (msg.cmd === 'status') {
        if (sock._initTimer) { clearTimeout(sock._initTimer); sock._initTimer = null; }
        status(null, null, { fresh: true });
        return;
    }
    if (msg.cmd === 'logs') { logsReply(sock); return; }
    if (quitting && msg.cmd === 'capture-start') return;
    if (msg.cmd === 'capture-start' || msg.cmd === 'capture-stop' || msg.cmd === 'capture-status') {
        captureCommand(msg.cmd.slice(8), function (state) {
            reply(sock, { ev: 'capture-reply', capture: state });
            broadcastCapture(state);
        });
        return;
    }
    /* Where the map shows and the HUD map's settings: not operations on
     * carplay, so not held back by one. Each is saved only into the driver
     * profile's settings it names (mapWriteRefusal). */
    if (MAP_CMDS.indexOf(msg.cmd) >= 0) {
        var refusal = mapWriteRefusal(msg);
        if (refusal) {
            log('not saved: ' + msg.cmd + (!('profile' in msg) ? ' without a driver profile' :
                ' for ' + (msg.own ? 'the own map settings of ' : 'the map settings in effect for ') + 'driver profile ' +
                (profileIdOk(msg.profile) ? profileTag(msg.profile) : msg.profile == null ? 'none' : '(not an id)')) + ': ' + refusal);
            reply(sock, { ev: msg.cmd + '-reply', ok: false, refused: 'profile', reason: refusal, settings: settingsInEffect(),
                own_settings: ownSettings() });
            return;
        }
    }
    if (msg.cmd === 'cluster' || msg.cmd === 'hud') {
        var set = {};
        if (msg.on !== 0 && msg.on !== 1) { reply(sock, { ev: msg.cmd + '-reply', ok: false, reason: 'on must be 0 or 1' }); return; }
        set[msg.cmd] = msg.on;
        saveMapSettings(sock, msg.cmd + '-reply', set, 'where the map shows');
        return;
    }
    if (msg.cmd === 'hud-size') {
        var pct = msg.hud_width_pct;
        if (!(pct === 0 || (typeof pct === 'number' && pct >= 20 && pct <= 100 && pct === Math.floor(pct)))) {
            reply(sock, { ev: 'hud-size-reply', ok: false, reason: 'HUD width must be 0 or 20-100 %' });
            return;
        }
        saveMapSettings(sock, 'hud-size-reply', { hud_width_pct: Math.min(pct, HUD_MAX_PCT) }, 'the HUD map size');
        return;
    }
    if (msg.cmd === 'hud-pos') {
        if (!isOffset(msg.hud_x) || !isOffset(msg.hud_y)) {
            reply(sock, { ev: 'hud-pos-reply', ok: false, reason: 'HUD offsets must be whole numbers from -800 to 800' });
            return;
        }
        saveMapSettings(sock, 'hud-pos-reply', { hud_offset_x: msg.hud_x, hud_offset_y: msg.hud_y }, 'the HUD map position');
        return;
    }
    if (msg.cmd === 'hud-keep-shown') {
        if (msg.on !== 0 && msg.on !== 1) { reply(sock, { ev: 'hud-keep-shown-reply', ok: false, reason: 'on must be 0 or 1' }); return; }
        saveMapSettings(sock, 'hud-keep-shown-reply', { hud_keep_shown: msg.on }, 'the HUD map over pop-ups');
        return;
    }
    /* The driver profile and its own settings: not operations on carplay either. */
    if (msg.cmd === 'profile' || msg.cmd === 'profile-own') { profileCmd(msg, sock); return; }
    if (msg.cmd === 'reboot') { rebootCmd(sock); return; }

    /* A command not taken changes no state: only the asker hears why. */
    function refuse(why) { reply(sock, { ev: 'refused', cmd: msg.cmd, reason: why }); }
    if (busy || quitting || rebooting) {
        refuse(quitting ? 'patchd is stopping' : rebooting ? 'a restart is in progress' : 'another operation is running');
        return;
    }

    var hu = (msg.cmd === 'apply' || msg.cmd === 'aa-apply' || msg.cmd === 'cp-safearea') && headUnit.refused();
    if (hu) { log(msg.cmd + ' refused: ' + hu); refuse(hu); return; }
    if (/^(aa-)?(apply|revert)$/.test(msg.cmd) && headUnit.variant() === 'HIGHF') highfMark(/^aa-/.test(msg.cmd) ? AA : CP, 'user');

    if (msg.cmd === 'cp-safearea') {
        if (carplayArea.xOf(msg.value) === null) { refuse('safe area must be standard, yandex or x:286–486'); return; }
        operate('carplay', 'changing the CarPlay guidance area', function (cb) {
            readState(function (st) {
                if (st.conflict) { cb(new Error(st.conflict)); return; }
                if (st.binary === 'patched' || st.backup || st.ours || st.restorable) { cb(new Error('remove the legacy disk patch with the stock controls first')); return; }
                var rec = inmem.readRecord('carplay');
                var enabled = (rec && rec.enabled === true) || st.binary === 'patched' || st.pending === 'apply';
                var args = rec && Array.isArray(rec.args) && rec.args.length ? rec.args : planArgs('high', 'avb');
                if (enabled && !carplayArea.supported(args)) {
                    cb(new Error('guidance area requires the standard IC_HIGH 1088x480 map')); return;
                }
                try { saveFile(CP_AREA_FILE, carplayArea.id(carplayArea.xOf(msg.value)) + '\n'); } catch (e) { cb(e); return; }
                log('CarPlay guidance area: ' + msg.value + ' chosen');
                /* Choosing an area while the map is off never turns it on. */
                if (!enabled) { cb(null); return; }
                inmemApply(CP, carplayArea.withArea(args, msg.value), false, function (e, ro, activation, conflict, why) {
                    cb(e || (conflict || why ? new Error(conflict || why) : null), ro, activation);
                });
            });
        });
        return;
    }

    if (msg.cmd === 'apply' || msg.cmd === 'revert') {
        var panel = msg.panel;
        var mode = (msg.mode === 'avb' || msg.mode === 'udp') ? msg.mode : 'fifo';   /* capture mode; default fifo */
        operate('carplay', msg.cmd === 'apply' ? 'applying' : 'reverting',
            msg.cmd === 'apply' ? function (cb) {
                if (panel !== 'high' && panel !== 'mid') { cb(new Error('panel must be high or mid')); return; }
                inmemApply(CP, planArgs(panel, mode), false, function (e, r, a, conflict, why) { cb(e || (conflict || why ? new Error(conflict || why) : null), r, a); });
            } : function (cb) { inmemRevert(CP, false, false, cb); });
    } else if (msg.cmd === 'aa-apply') {
        operate('aa', 'applying', aaEnable);
    } else if (msg.cmd === 'aa-revert') {
        operate('aa', 'reverting', function (cb) { aaRevert(false, false, cb); });
    } else if (msg.cmd === 'aa-density' || msg.cmd === 'aa-card') {
        var density = msg.cmd === 'aa-density', v = density ? Number(msg.value) : String(msg.value), now = monoMs();
        if ((density ? aapdConf.DENSITIES : aapdConf.CARDS).indexOf(v) < 0) {
            refuse(density ? 'density must be ' + aapdConf.DENSITY_MIN + '-' + aapdConf.DENSITY_MAX + ' in steps of ' + aapdConf.DENSITY_STEP
                : 'card must be ' + aapdConf.CARDS.join(' or '));
            return;
        }
        if (now - lastDensityAt < DENSITY_SPACING_MS) { refuse('changed moments ago; try again in a few seconds'); return; }
        /* Busy from here on. A conflict Patch is refused for refuses the
         * choice too, before it is saved; otherwise a patch of ours on disk
         * gets the new geometry, and without one the choice waits for the
         * next apply. */
        busy = 'aa';
        readAaState(function (aa) {
            function idle() { busy = null; status(); quitWhenIdle(); }
            if (aa.conflict && !aaRetryable(aa.conflict)) { refuse(aa.conflict); idle(); return; }
            lastDensityAt = now;
            try { saveFile(density ? AA_DPI_FILE : AA_CARD_FILE, v + '\n'); } catch (e) {
                aaError = 'saving the choice failed: ' + e.message;
                busy = null;
                status(null, { state: 'error', reason: aaError });
                quitWhenIdle();
                return;
            }
            log('Android Auto: ' + (density ? 'density ' + v + ' dpi' : 'turn card ' + v) + ' chosen');
            invalidateStatusCache(AA);
            var arec = inmem.readRecord('aapd');
            if ((arec && arec.enabled === true) || aa.state === 'patched' || aa.binary === 'patched' || aa.pending === 'apply') {
                operate('aa', 'applying', aaEnable);
                return;
            }
            idle();
        }, true);
    }
}

var lastCaptureKey = null;
var lastCaptureState = null;
function broadcastCapture(state) {
    var key = JSON.stringify(state);
    var changed = key !== lastCaptureKey;
    lastCaptureKey = key;
    lastCaptureState = state;
    var s = null;
    clients.forEach(function (c) {
        if (c._initTimer) return;
        if (!changed && c._captureKey === key) return;
        c._captureKey = key;
        if (!s) s = JSON.stringify({ ev: 'capture', capture: state }) + '\n';
        try { c.write(s); } catch (e) {}
    });
}

function accept(sock) {
    clients.push(sock);
    sock.setEncoding('utf8');
    var buf = '';
    sock.on('data', function (d) {
        buf += d;
        if (buf.length > MAX_LINE) { try { sock.destroy(); } catch (e) {} return; }
        var i;
        while ((i = buf.indexOf('\n')) >= 0) {
            var line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (line.trim()) handle(line.trim(), sock);
        }
    });
    sock.on('error', function () {});
    sock.on('close', function () {
        if (sock._initTimer) { clearTimeout(sock._initTimer); sock._initTimer = null; }
        clients = clients.filter(function (c) { return c !== sock; });
    });
    /* The backlog, then the current state after a brief delay so short-lived
     * one-shot clients (e.g. profile updates) do not trigger a status poll. */
    logLines.forEach(function (l) { reply(sock, { ev: 'log', line: l }); });
    sock._initTimer = setTimeout(function () {
        sock._initTimer = null;
        if (sock.destroyed || clients.indexOf(sock) < 0) return;
        status(null, null, { sock: sock });
        if (lastCaptureState && sock._captureKey !== lastCaptureKey) {
            sock._captureKey = lastCaptureKey;
            reply(sock, { ev: 'capture', capture: lastCaptureState });
        }
    }, 50);
}

/* Make the socket's directory exist and be a real directory this process's
 * user (root on the unit) owns, not a symlink or a folder another user planted
 * in the sticky, world-writable /dev/shm (the guard mgu-updater uses). Refuse
 * rather than chown/chmod through someone else's symlink. The
 * waze-on-cluster.socket unit normally creates it as root at boot before this
 * runs; a fresh install's activate creates it before that. */
function ensureDir(dir) {
    var st;
    try { st = fs.lstatSync(dir); } catch (e) { st = null; }
    if (st) {
        if (!st.isDirectory() || st.uid !== (process.getuid ? process.getuid() : 0)) {
            throw new Error(dir + ' is not a directory of uid ' + (process.getuid ? process.getuid() : 0) + '; refusing (uid ' + (st.uid) + ', symlink ' + st.isSymbolicLink() + ')');
        }
    } else {
        fs.mkdirSync(dir, 0o755);
    }
    fs.chmodSync(dir, 0o755);
}

/* ---- install-time activation (patchd.js activate | deactivate) ---------- */

/* waze-on-cluster 0.8.2 refused HIGH F head units, and its boot recovery
 * put every patch of ours there back to the original, keeping the backup,
 * as a Remove patch does; nothing on disk tells the two apart. So an install
 * on a HIGH F unit applies the patch to a target HIGHF_MARKER does not name
 * that is exactly the original its trusted backup records: every file of t
 * with a backup has a record whose SHA-256 is the backup's and the file's.
 * The marker names a target once an
 * install applied it this way ("applied") or found nothing to put back
 * ("left"), or once its Patch or Remove patch button was used ("user"). */
var highfInstall = false;
function highfKey(t) { return t === AA ? 'aa' : 'carplay'; }
function highfMarked() {
    try { return JSON.parse(fs.readFileSync(HIGHF_MARKER, 'utf8')) || {}; } catch (e) { return {}; }
}
function highfMark(t, how) {
    var m = highfMarked();
    if (m[highfKey(t)]) return;
    m[highfKey(t)] = how;
    try { saveFile(HIGHF_MARKER, JSON.stringify(m) + '\n'); } catch (e) { log(HIGHF_MARKER + ': ' + e.message); }
}
function highfReset(t, st) {
    if (!highfInstall || highfMarked()[highfKey(t)]) return false;
    var files = (t === AA ? [AAPD, AAPD_CONF] : [TARGET]).filter(function (f) { return fs.existsSync(f + '.woc-orig'); });
    return files.indexOf(t.target) >= 0 && files.every(function (f) {
        var meta = null;
        try { meta = JSON.parse(fs.readFileSync(f + '.woc-orig.json', 'utf8')); } catch (e) {}
        return !!meta && !!meta.sha256_original && sha(f + '.woc-orig') === meta.sha256_original && sha(f) === meta.sha256_original;
    });
}

function sha(f) {
    try { return require('crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch (e) { return null; }
}

/* After a removal, nothing of Android Auto's may be left to undo: its
 * status read whole, each file is at its original, has no backup of ours,
 * or is another build, and no edit of ours reads in either. */
function aaUndone(st) {
    var m = /^aapd (\w+), aapd\.conf (\w+)$/.exec(st.undo || '');
    return st.complete && !st.restorable && !st.ours && !!m && [m[1], m[2]].every(function (u) { return /^(none|original|other)$/.test(u); });
}

/* After a removal, nothing of CarPlay's may be left: its status read whole
 * and no edit of ours reads in carplay, or carplay is gone. */
function cpUndone(st) { return st.complete ? !st.ours && !st.restorable : st.unreadable && !fs.existsSync(TARGET); }

/* Why a status read is not whole: its error, or cut short. */
function incomplete(st, name) { return st.unreadable ? st.conflict : name + ' status cut short'; }

/* Runs activate or deactivate once and exits; the last stdout line is its
 * JSON result. Never stops or restarts carplay or aapd. CarPlay first: when
 * its step fails, Android Auto's does not run, so the install's rollback or
 * the refused removal finds Android Auto as it was. Android Auto's outcome
 * never fails an install: a refused or unsupported aapd is a conflict, and
 * one that could not be written is retried by the next install or Android
 * Auto's Patch button.
 * A removal that could not undo Android Auto's patch is refused, so the
 * boot recovery that guards it stays. */
function oneShot(which) {
    var result = {};
    hookDeadline = monoMs() + HOOK_DEADLINE_MS;
    function finish(code) {
        lock.release();
        /* After the removal nothing of this tool is left to remove the links:
         * one that holds nothing goes now; one left (a process runs it, or
         * dropping it failed) goes to the deploy tool, which removes it once
         * nothing runs it. A target's own file is not a link to hand over. */
        (which === 'deactivate' && monoMs() < hookDeadline - RO_RESERVE_MS ? dropUnusedRunning : function (cb) { cb(); })(function () {
            [CP, AA].forEach(function (t) {
                var p = readPending(t);
                if (p && !result.reboot) result.reboot = p.reason;
                if (which === 'deactivate') heldNames(t).forEach(function (n) {
                    if (fs.existsSync(n) && !sameInode(n, t.target)) (result.removeWhenUnused = result.removeWhenUnused || []).push(n);
                });
                /* A revert pending when the tool goes is the removal's: an
                 * install before the next start patches again. */
                if (which === 'deactivate' && p && p.action === 'revert' && p.by !== 'removal') writePending(t, 'revert', p.run, p.extra);
            });
            process.stdout.write(JSON.stringify(result) + '\n');
            process.exit(code);
        });
    }
    /* A version this one gives way to refuses to start with an opt-in key in
     * LOCAL_CONF: while one stays there the removal or the change is
     * refused, nothing else done. */
    if (!moveFeatures() && which === 'deactivate') {
        result.status = 'the opt-in settings could not be moved out of ' + LOCAL_CONF + '; nothing changed';
        log(which + ': ' + result.status);
        process.stdout.write(JSON.stringify(result) + '\n');
        process.exit(1);
    }
    if (which === 'deactivate') markBy = 'removal';
    else moveMapSettings();
    highfInstall = which === 'activate' && headUnit.variant() === 'HIGHF';
    try { ensureDir(path.dirname(SOCK)); } catch (e) { result.status = e.message; finish(1); return; }
    lock.acquire(20000, function (got) {
        if (!got) {
            result.status = 'the remount lock stayed held; nothing changed';
            log(which + ': ' + result.status);
            finish(1);
            return;
        }
        inmemHook(which, function (code, r) {
            result.status = r.status;
            if (r.conflict) result.conflict = r.conflict;
            if (r.reset) result.reset = true;
            if (code) { finish(code); return; }
            if (hookDeadline - monoMs() < AA_HOOK_MIN_MS) {
                result.aa = { status: which === 'deactivate' ? 'Android Auto not undone: out of time; the tool stays to guard it'
                    : 'Android Auto left as it is: out of time; the next install or Android Auto\'s Patch button applies it' };
                log(which + ': ' + result.aa.status);
                finish(which === 'deactivate' ? 1 : 0);
                return;
            }
            aaHook(which, function (aaCode, aaR) {
                result.aa = aaR;
                finish(which === 'deactivate' ? aaCode : 0);
            });
        });
    });
}

var wifi = null;   /* the Wi-Fi band sampler (wifi_band.js), in the daemon only */

/* LOGS_SOCK, group LOGS_GROUP, 0660; patchd goes on without it. */
function listenLogs() {
    try { if (fs.lstatSync(LOGS_SOCK)) fs.unlinkSync(LOGS_SOCK); } catch (e) {}
    var server = net.createServer(acceptLogs);
    server.maxConnections = 4;
    server.on('error', function (e) { log('logs socket ' + LOGS_SOCK + ': ' + e.message); });
    server.listen(LOGS_SOCK, function () {
        if (process.getuid && process.getuid() === 0 && LOGS_GROUP) {
            var gid = groupId(LOGS_GROUP);
            if (gid >= 0) try { fs.chownSync(LOGS_SOCK, 0, gid); } catch (e) {}
        }
        try { fs.chmodSync(LOGS_SOCK, 0o660); } catch (e) {}
    });
}

function main() {
    if (HOSTS_CAPTURE) captureCheck();
    var dir = path.dirname(SOCK);
    ensureDir(dir);
    moveFeatures();
    moveMapSettings();
    loadProfiles();
    try { if (fs.lstatSync(SOCK)) fs.unlinkSync(SOCK); } catch (e) {}

    var server = net.createServer(accept);
    /* Links left from before the last head-unit start go before the socket
     * opens. */
    dropUnusedRunning(function () { server.listen(SOCK, function () {
        if (process.getuid && process.getuid() === 0 && SOCK_GROUP) {
            var gid = groupId(SOCK_GROUP);
            if (gid >= 0) try { fs.chownSync(SOCK, 0, gid); } catch (e) {}
        }
        try { fs.chmodSync(SOCK, 0o660); } catch (e) {}
        log('patchd listening on ' + SOCK);
        listenLogs();
        followCarplayJournal();
        followDlt();
        wifi = wifiBand.start(log, function () { if (clients.length) status(); }, dir);
        /* The capture's state each second while a client is connected or a
         * capture may be open (for dltRetryNow); broadcast only when the state
         * changes or to a newly connected client. */
        setInterval(function () {
            if (!clients.length && !captureMayBeOpen) return;
            captureCommand('status', function (state) { broadcastCapture(state); });
        }, 1000);
    }); });
    server.on('error', function (e) { process.stderr.write('patchd: ' + e.message + '\n'); process.exit(1); });
    process.on('SIGTERM', quit);
    process.on('SIGINT', quit);
}

if (process.argv[2] === 'activate' || process.argv[2] === 'deactivate') oneShot(process.argv[2]);
else main();
