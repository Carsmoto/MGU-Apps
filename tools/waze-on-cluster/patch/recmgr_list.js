// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* Whether recmgr loaded a service's restart entry this boot, shared by patchd
 * and the boot-recovery watcher. recmgr reboots the head unit when a service
 * its restart list does not name stops, and it reads the list
 * (/etc/recmgr-restartlist.conf) only at boot. A service counts as listed when
 * its name is in both [Whitelist] and [WhitelistExitSuccess] of the list as it
 * stood at boot: the copy mgu-deploy saved before this boot's first write
 * (recmgr-at-boot.json) when there is one, else the file itself while it is
 * older than the boot. This is the rule mgu-deploy uses.
 *
 * recmgrLoadedOrSeen also takes the file when it stands as in an earlier boot
 * (recmgr-seen.json, mgu-deploy's record of the list's sha256 and a boot it
 * stood so in), whatever the clock says: a car's clock follows the instrument
 * cluster's and goes back (set by hand, a battery disconnect), which can leave
 * the list's mtime after every later boot time. mgu-deploy's status reports
 * pending restarts by the same rule. It is for starting a service again after
 * it ended, where a wrong yes costs little: recmgr restarts the head unit for
 * that end anyway. patchd's own kill of CarPlay goes by recmgrLoaded alone.
 *
 * Node 8 on the unit. No dependencies.
 */
var crypto = require('crypto');
var fs = require('fs');

var RECMGR_CONF = process.env.WOC_RECMGR_CONF || '/etc/recmgr-restartlist.conf';
var RECMGR_AT_BOOT = process.env.WOC_RECMGR_AT_BOOT || '/var/opt/mgu-deploy/recmgr-at-boot.json';
var RECMGR_SEEN = process.env.WOC_RECMGR_SEEN || '/var/opt/mgu-deploy/recmgr-seen.json';
var boot = require('./boot_id.js');

function recmgrHas(text, name) {
    var has = { Whitelist: false, WhitelistExitSuccess: false }, section = '';
    text.split('\n').forEach(function (line) {
        line = line.trim();
        if (/^\[.*\]$/.test(line)) { section = line.slice(1, -1); return; }
        if (has.hasOwnProperty(section) && line === name) has[section] = true;
    });
    return has.Whitelist && has.WhitelistExitSuccess;
}

function readText(f) { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return null; } }
function readJson(f) { try { return JSON.parse(readText(f)); } catch (e) { return null; } }

/* text stands as mgu-deploy noted it in a boot other than id. Each write of
 * the list by mgu-deploy notes the boot it was written in, just after the
 * write and unless noting it fails, so a record of an earlier boot means the
 * list has not been written since that boot, and recmgr loaded text at this
 * one. */
function seenBefore(text, id) {
    var seen = readJson(RECMGR_SEEN);
    return !!(id && seen && typeof seen.boot === 'string' && seen.boot && seen.boot !== id &&
        seen.sha256 === crypto.createHash('sha256').update(Buffer.from(text)).digest('hex'));
}

/* recmgr loaded name's entry this boot; seen: also when the list stands as
 * in an earlier boot. */
function loaded(name, seen) {
    var cur = readText(RECMGR_CONF);
    if (cur === null || !recmgrHas(cur, name)) return false;
    var at = readJson(RECMGR_AT_BOOT), id = boot.bootId();
    if (at && at.boot && at.boot === id) return recmgrHas(at.text || '', name);
    if (seen && seenBefore(cur, id)) return true;
    var btime = boot.bootTime();
    if (btime === null) return false;
    try { return fs.statSync(RECMGR_CONF).mtime.getTime() < btime; } catch (e) { return false; }
}
function recmgrLoaded(name) { return loaded(name, false); }
function recmgrLoadedOrSeen(name) { return loaded(name, true); }

module.exports = { recmgrHas: recmgrHas, recmgrLoaded: recmgrLoaded, recmgrLoadedOrSeen: recmgrLoadedOrSeen };
