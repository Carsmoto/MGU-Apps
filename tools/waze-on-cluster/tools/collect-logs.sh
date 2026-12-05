#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Robert Nisipeanu
# collect-logs.sh — gather what a report of the map on the cluster needs into
# one archive, to send back. Run it on the head unit as root:
#
#   sh /var/opt/waze-on-cluster/current/collect-logs.sh [-o <folder>]
#
# It writes woc-logs-<UTC date and time>.tar.gz into the folder (/tmp by
# default) and prints its path: both tools' log files (with their .1), the
# journal lines the journal service keeps (in RAM: journal.log and its
# rotations; on /var/opt: the journal-*.log written around failures and at
# shutdowns), CarPlay's boot recovery state with its log of how each start
# was counted, and the shutdown marks of carplay and aapd,
# the renderer's and the capture's status files, this boot's journal of the
# tools and of carplay (what the journal still holds), the list of boots,
# the carplay patch probe (where its edit sites are in this carplay), the
# tools' folders, their local settings, the time and the uptime,
# this boot's journal of aapd and the Android Auto boot step, the aapd
# patch's site report (aapd_patch.js probe: each edit's offset and bytes,
# the backup's and the running copy's SHA-256, the patch record),
# wifi.txt: CarPlay's Wi-Fi band as patchd last read it, each P2P
# interface's /proc/net/dev counters and the kernel's last 802.1X and DHCP
# lines for them, the aapd patch's status (aapd_patch.js status: its build,
# edits and backups, and the cluster coding), and what logs_extra.js reads:
# the patch records, the aapd boot recovery's state, the restart records the
# boot step kept, the deploy tool's versions and state, and the cluster the
# car is coded with, BMW's restart records, recmgr's crash table and the
# list of kept core dumps (root's to
# read: the logs service gets them from the snapshot its firewall unit takes
# as root, in SNAPSHOT; run by root, it takes them itself),
# patchd-logs.json: patchd's carplay, marker and AVB lines and its DLT
# reader's health, and incidents.txt: the tools' INCIDENT lines with the
# boots and this export, oldest first (logs_extra.js).
# Everything is gathered in a folder of its own, then scrubbed into the
# archive's (logs_extra.js scrub: VINs, MAC and IP addresses, network and
# device names, keys and tokens); a file that cannot be scrubbed is left out.
# Anything missing is left out, and a step that fails leaves out only its
# part. It changes nothing on the unit but the archive.
# POSIX sh, for the unit's shell.
set -u
umask 077

PROC_NET_DEV=${WOC_PROC_NET_DEV:-/proc/net/dev}
WIFI_BAND=${WOC_WIFI_FILE:-/dev/shm/waze-on-cluster/wifi-band.json}
SNAPSHOT=${WOC_LOGS_SNAPSHOT:-/run/waze-on-cluster-logs}
# prefixes the paths of the files copied (tests)
ROOT=${WOC_LOGS_ROOT:-}

OUTDIR=/tmp
if [ "${1:-}" = -o ] && [ -n "${2:-}" ]; then
    OUTDIR=$2
elif [ $# -gt 0 ]; then
    echo "usage: collect-logs.sh [-o <folder>]" >&2
    exit 2
fi

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
NAME=woc-logs-$STAMP
OUT=$OUTDIR/$NAME.tar.gz
PART=$OUTDIR/.$NAME.tar.gz.part
STAGE=$(mktemp -d /tmp/woc-logs.XXXXXX) || { echo "collect-logs: cannot make a folder in /tmp" >&2; exit 1; }
trap 'rm -rf "$STAGE"; rm -f "$PART"' EXIT
trap 'exit 1' INT TERM
# DIR: what is gathered, unscrubbed; OUTDIR/NAME: the archive's, scrubbed
DIR=$STAGE/raw
mkdir -p "$DIR" "$STAGE/$NAME"

# copy SRC DEST_NAME: a regular file (never a link), silently skipped otherwise
copy() {
    if [ -f "$1" ] && [ ! -L "$1" ]; then
        cat "$1" > "$DIR/$2" 2>/dev/null || rm -f "$DIR/$2"
    fi
}

for tool in cluster-render waze-on-cluster; do
    for f in "$tool.log" "$tool.log.1"; do
        copy "$ROOT/var/opt/$tool/log/$f" "$f"
    done
    copy "$ROOT/var/opt/$tool/$tool.local.conf" "$tool.local.conf"
done
for f in "$ROOT"/run/waze-on-cluster-journal/journal.log* "$ROOT"/var/opt/waze-on-cluster/journal/journal-*.log; do
    copy "$f" "kept-${f##*/}"
done
copy "$ROOT/var/opt/waze-on-cluster/boot-recovery.json" boot-recovery.json
copy "$ROOT/var/opt/waze-on-cluster/shutdown" boot-recovery-shutdown
copy "$ROOT/var/opt/waze-on-cluster/shutdown-aapd" boot-recovery-shutdown-aapd

for f in /run/cluster-render/*; do
    copy "$f" "run-cluster-render-${f##*/}"
done
for f in status.json probe.txt; do
    copy "/run/waze-on-cluster/$f" "run-waze-on-cluster-$f"
done

if command -v journalctl >/dev/null 2>&1; then
    for unit in cluster-render waze-on-cluster waze-on-cluster-patchd waze-on-cluster-boot waze-on-cluster-recovery \
            waze-on-cluster-capture waze-on-cluster-journal waze-on-cluster-journal.timer waze-on-cluster-logs \
            waze-on-cluster-logs-fw waze-on-cluster-aa-boot carplay aapd; do
        journalctl -b -o short-precise --no-pager -u "$unit" 2>/dev/null |
            grep -v -E '\] (Intercepting function|Blocked function|Notice in function: findThreadByName)' > "$DIR/journal-$unit.txt"
    done
    journalctl --list-boots --no-pager > "$DIR/boots.txt" 2>/dev/null
fi

HERE=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
NODE=$(command -v node || echo /usr/bin/node)
if [ -f "$HERE/carplay_patch.js" ]; then
    "$NODE" "$HERE/carplay_patch.js" probe > "$DIR/carplay-probe.txt" 2>&1
fi
AAPD=${WOC_AAPD:-/usr/bin/aapd}
if [ -f "$HERE/aapd_patch.js" ]; then
    if [ "$(id -u 2>/dev/null)" = 0 ]; then
        "$NODE" "$HERE/aapd_patch.js" status --target "$AAPD" --kombi "$ROOT/run/variant/kombi" > "$DIR/aapd-status.txt" 2>&1
    else
        # /run/variant/kombi is root's and the provider's: the cluster as
        # the root snapshot read it (coding.txt)
        "$NODE" "$HERE/aapd_patch.js" status --target "$AAPD" --coding-from "$SNAPSHOT/coding.txt" > "$DIR/aapd-status.txt" 2>&1
    fi
    "$NODE" "$HERE/aapd_patch.js" probe --target "$AAPD" > "$DIR/aapd-probe.txt" 2>&1
fi
if [ -f "$HERE/logs_extra.js" ]; then
    "$NODE" "$HERE/logs_extra.js" report "$DIR" > /dev/null 2>&1
    if [ "$(id -u 2>/dev/null)" = 0 ]; then
        "$NODE" "$HERE/logs_extra.js" snapshot "$DIR" > /dev/null 2>&1
    else
        for f in "$SNAPSHOT"/*; do
            copy "$f" "${f##*/}"
        done
    fi
    "$NODE" "$HERE/logs_extra.js" patchd "$DIR" > /dev/null 2>&1
fi

ls -l /var/opt/cluster-render /var/opt/waze-on-cluster /var/opt/waze-on-cluster/journal /var/opt/waze-on-cluster/saved \
    /run/waze-on-cluster-journal > "$DIR/ls.txt" 2>&1

# The kernel's lines for the P2P interfaces: the journal's (the logs
# service's group reads it), else dmesg's.
P2P_LINES='(802_1X|DHCP)\[p2p-'
{
    echo "-- CarPlay Wi-Fi band (patchd, $WIFI_BAND)"
    cat "$WIFI_BAND" 2>/dev/null || echo "(none)"
    echo "-- P2P interfaces in $PROC_NET_DEV"
    grep -E '^ *p2p-[^:]*:' "$PROC_NET_DEV" 2>/dev/null || echo "(none)"
    echo "-- 802.1X and DHCP lines for P2P interfaces (the last 60)"
    LINES=$(journalctl -k -b -o short-precise --no-pager 2>/dev/null | grep -E "$P2P_LINES" | tail -n 60)
    [ -n "$LINES" ] || LINES=$(dmesg 2>/dev/null | grep -E "$P2P_LINES" | tail -n 60)
    if [ -n "$LINES" ]; then echo "$LINES"; else echo "(none)"; fi
} > "$DIR/wifi.txt"

{
    echo "date: $(date 2>/dev/null)"
    echo "utc: $(date -u 2>/dev/null)"
    echo "uptime: $(uptime 2>/dev/null)"
} > "$DIR/time.txt"

if [ -f "$HERE/logs_extra.js" ]; then
    "$NODE" "$HERE/logs_extra.js" incidents "$DIR" > /dev/null 2>&1
    "$NODE" "$HERE/logs_extra.js" scrub "$DIR" "$STAGE/$NAME" > /dev/null 2>&1 ||
        echo "the scrub failed; what it had not written is left out" >> "$STAGE/$NAME/left-out.txt"
else
    echo "no scrubber; everything is left out" > "$STAGE/$NAME/left-out.txt"
fi

if ! tar -cf "$STAGE/$NAME.tar" -C "$STAGE" "$NAME" 2>/dev/null || ! gzip -c "$STAGE/$NAME.tar" > "$PART" ||
        ! mv "$PART" "$OUT"; then
    echo "collect-logs: could not write $OUT" >&2
    exit 1
fi
echo "$OUT"
