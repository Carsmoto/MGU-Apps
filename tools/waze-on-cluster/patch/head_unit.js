// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Robert Nisipeanu
'use strict';
/* Whether this head unit refuses every part of ours that touches the car's
 * media, GPU or cluster (PATCH.md "Supported head units"), by the
 * bootloader's hwvariant= on the kernel command line (rule;
 * cluster-render's head_unit.cpp holds the same rule for the native
 * services, and both run the cases in
 * cluster-render/test/head_unit_cases.jsonl), and by the head-unit
 * software's vsomeip 3: waze-on-cluster runs on iDrive 7 only, where the
 * map needs cluster-render-idrive7 and Android Auto woc-aa-relays, which
 * link libvsomeip3.so.3 (2019 software has only vsomeip 2;
 * head_unit_vsomeip3_refused in head_unit.cpp). WOC_CMDLINE and
 * WOC_VSOMEIP3 (the library's path) point it elsewhere for tests.
 *
 * Node 8 on the unit. No dependencies.
 */
var fs = require('fs');

/* The hwvariant= values on the command line's text, unquoted, upper case. */
function values(cmd) {
    var v = [], re = /(?:^|\s)hwvariant=(\S*)/g, m;
    while ((m = re.exec(cmd))) v.push(m[1].replace(/^"|"$/g, '').toUpperCase());
    return v;
}

/* The rule on the command line's text (null: unreadable). */
function rule(cmd) {
    function unknown(why) { return 'head unit: unknown variant is not supported (' + why + ')'; }
    if (cmd === null) return unknown('kernel command line unreadable');
    var v = values(cmd);
    if (!v.some(Boolean)) return unknown('no hwvariant= on the kernel command line');
    var other = v.filter(function (x) { return x !== v[0]; });
    if (other.length) return unknown('the kernel command line says hwvariant=' + v[0] + ' and hwvariant=' + other[0]);
    return null;
}

var NO_VSOMEIP3 = 'head unit: software without vsomeip 3 is not supported (no libvsomeip3.so.3)';

function exists(p) { try { fs.statSync(p); return true; } catch (e) { return false; } }

function vsomeip3() {
    var lib = process.env.WOC_VSOMEIP3;
    return lib ? exists(lib) : exists('/usr/lib/libvsomeip3.so.3') || exists('/lib/libvsomeip3.so.3');
}

function cmdline() {
    try { return fs.readFileSync(process.env.WOC_CMDLINE || '/proc/cmdline', 'utf8'); } catch (e) { return null; }
}

/* Why our parts must stay inert on this head unit, or null where they run. */
function refused() { return rule(cmdline()) || (vsomeip3() ? null : NO_VSOMEIP3); }

/* This head unit's variant (HIGH, MID, HIGHF, ...), or null where it is
 * refused. */
function variant() {
    var cmd = cmdline();
    return rule(cmd) || !vsomeip3() ? null : values(cmd)[0];
}

module.exports = { refused: refused, rule: rule, variant: variant, NO_VSOMEIP3: NO_VSOMEIP3 };
