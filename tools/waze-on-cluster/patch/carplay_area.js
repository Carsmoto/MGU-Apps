// SPDX-License-Identifier: GPL-3.0-or-later
// CarsMoto: bounded, global CarPlay guidance-area preference (Node 8).
'use strict';
var fs = require('fs'), path = require('path');
var MIN = 286, MAX = 486;
function xOf(value) {
    if (value === 'standard') return 286;
    if (value === 'yandex') return 433;
    if (typeof value !== 'string' || !/^x:[0-9]{3}$/.test(value)) return null;
    var x = Number(value.slice(2));
    return x >= MIN && x <= MAX ? x : null;
}
function id(x) { return x === 286 ? 'standard' : x === 433 ? 'yandex' : 'x:' + x; }
function file(dir) { return path.join(dir, 'carplay-safearea'); }
function saved(dir) {
    try { var x = xOf(fs.readFileSync(file(dir), 'utf8').trim()); return x === null ? null : id(x); }
    catch (e) { return null; }
}
function read(dir) { return saved(dir) || 'standard'; }
function supported(args) {
    if (!Array.isArray(args)) return false;
    var panel = args.indexOf('--panel'), res = args.indexOf('--res');
    return panel >= 0 && args[panel+1] === 'high' && (res < 0 || args[res+1] === '1088x480');
}
function withArea(args, value) {
    var x = xOf(value);
    if (x === null || !supported(args)) throw new Error('unsupported CarPlay guidance area');
    var out = [];
    for (var i=0; i<args.length; i++) { if (args[i] === '--safe') { i++; continue; } out.push(args[i]); }
    return out.concat(['--safe', '504x368+' + x + '+72']);
}
function reconcile(dir, args) {
    var v = saved(dir);
    return v !== null && supported(args) ? withArea(args, v) : args;
}
module.exports = { file:file, read:read, supported:supported, withArea:withArea, reconcile:reconcile, xOf:xOf, id:id };
