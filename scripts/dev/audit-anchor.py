#!/usr/bin/env python3
"""hundred-artisans 审计链外部锚定。

每日把 `audit_chain_state` 的链头（id + hash + key_id）追加到锚定文件，并可
POST 到外部日志/SIEM 的 webhook。锚定文件的用途不是替代哈希链，而是把链头
交给「网关和数据库之外」的存储，让持有主密钥的宿主管理员事后回滚链头也能
被发现：只要外部还留着旧链头，`--check` 就能识别「链头回退/分叉」。

用法（在 dev 宿主机执行；从非 Linux 机器可经 audit-anchor.sh 分发）：

    audit-anchor.py                 # 追加一条锚定记录（配置了 webhook 就一并外送）
    audit-anchor.py --check         # 校验最近锚定是否新鲜、与当前链头一致
    audit-anchor.py --json          # 机器可读输出

默认值可用环境变量覆盖：TD_DB_PATH / TD_ANCHOR_FILE / TD_ANCHOR_WEBHOOK /
TD_ANCHOR_MAX_AGE_HOURS。
"""
import argparse
import json
import os
import sqlite3
import sys
import time
import urllib.request
from datetime import datetime, timezone

DEFAULT_DB = "/home/deploy/docker/data/volumes/hundred-artisans-plan02_hundred-artisans-data/_data/hundred-artisans.db"
DEFAULT_FILE = "/var/backups/hundred-artisans-plan02/audit-anchors.ndjson"
DEFAULT_MAX_AGE_HOURS = 26.0  # 每天 1 次 + 2 小时宽限


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def open_db(path):
    if not os.path.exists(path):
        raise FileNotFoundError(f"数据库不存在：{path}")
    return sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5)


def read_chain(con):
    row = con.execute(
        "select chain_start_id, archived_until_id, archived_until_hash, last_id, last_hash,"
        " key_id, state_mac from audit_chain_state where id = 1"
    ).fetchone()
    if row is None:
        raise RuntimeError("audit_chain_state missing: 数据库未迁移到 006-audit-chain")
    (
        chain_start_id,
        archived_until_id,
        archived_until_hash,
        last_id,
        last_hash,
        key_id,
        state_mac,
    ) = row
    count = con.execute("select count(*) from audit_events").fetchone()[0]
    last_event_at = None
    if last_id:
        found = con.execute("select created_at from audit_events where id = ?", (last_id,)).fetchone()
        last_event_at = found[0] if found else None
    return {
        "chainStartId": chain_start_id,
        "archivedUntilId": archived_until_id,
        "archivedUntilHash": archived_until_hash,
        "headId": last_id,
        "headHash": last_hash,
        "keyId": key_id,
        "stateMacSeeded": bool(state_mac),
        "events": count,
        "lastEventAt": last_event_at,
    }


def build_anchor(con):
    record = {
        "ts": now_iso(),
        "source": "hundred-artisans-audit-anchor",
        **read_chain(con),
    }
    return record


def deliver(webhook, record):
    """Returns (delivery_string, ok)."""
    if not webhook:
        return "disabled", True
    body = json.dumps(record, ensure_ascii=False).encode("utf-8")
    try:
        req = urllib.request.Request(
            webhook,
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.status >= 400:
                return f"failed: HTTP {resp.status}", False
            return "ok", True
    except Exception as exc:  # noqa: BLE001 - report, never crash the anchor
        return f"failed: {type(exc).__name__}: {exc}", False


def append_anchor(path, record):
    parent = os.path.dirname(path)
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, mode=0o750)
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o640)
    try:
        os.write(fd, (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode())
        os.fsync(fd)
    finally:
        os.close(fd)


def last_anchor(path):
    try:
        with open(path, "rb") as fh:
            lines = [line for line in fh.read().splitlines() if line.strip()]
    except OSError:
        return None
    for line in reversed(lines):
        try:
            return json.loads(line)
        except json.JSONDecodeError:
            continue
    return None


def check(path, current, max_age_hours):
    last = last_anchor(path)
    if last is None:
        return {"ok": False, "code": "no_anchor", "file": path}
    try:
        anchored = datetime.fromisoformat(last["ts"])
        age_h = (datetime.now(timezone.utc) - anchored).total_seconds() / 3600
    except (KeyError, ValueError):
        return {"ok": False, "code": "bad_anchor", "file": path, "last": last}
    out = {
        "ok": True,
        "file": path,
        "ageHours": round(age_h, 2),
        "maxAgeHours": max_age_hours,
        "anchoredHeadId": last.get("headId"),
        "anchoredHeadHash": last.get("headHash"),
        "currentHeadId": current["headId"],
        "currentHeadHash": current["headHash"],
    }
    if age_h > max_age_hours:
        out.update({"ok": False, "code": "stale"})
        return out
    if last.get("headId") == current["headId"] and last.get("headHash") != current["headHash"]:
        out.update({"ok": False, "code": "forked"})
        return out
    if isinstance(last.get("headId"), int) and isinstance(current["headId"], int):
        if last["headId"] > current["headId"]:
            out.update({"ok": False, "code": "rewound"})
            return out
    return out


def main(argv=None):
    parser = argparse.ArgumentParser(description="hundred-artisans 审计链锚定")
    parser.add_argument("--db", default=os.environ.get("TD_DB_PATH", DEFAULT_DB))
    parser.add_argument("--file", default=os.environ.get("TD_ANCHOR_FILE", DEFAULT_FILE))
    parser.add_argument("--webhook", default=os.environ.get("TD_ANCHOR_WEBHOOK", ""))
    parser.add_argument(
        "--max-age-hours",
        type=float,
        default=float(os.environ.get("TD_ANCHOR_MAX_AGE_HOURS", DEFAULT_MAX_AGE_HOURS)),
    )
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    try:
        con = open_db(args.db)
        try:
            current = read_chain(con)
            if args.check:
                result = check(args.file, current, args.max_age_hours)
                print(json.dumps(result, ensure_ascii=False) if args.json else _format_check(result))
                return 0 if result["ok"] else (4 if result.get("code") in ("rewound", "forked") else 1)
            record = build_anchor(con)
        finally:
            con.close()
    except (FileNotFoundError, RuntimeError, sqlite3.Error) as exc:
        print(f"ANCHOR_FAIL {exc}", file=sys.stderr)
        return 2

    delivery, delivered = deliver(args.webhook, record)
    record["delivery"] = delivery
    append_anchor(args.file, record)
    if args.json:
        print(json.dumps(record, ensure_ascii=False))
    else:
        print(
            f"ANCHOR_OK head={record['headId']} hash={record['headHash'][:16]}… "
            f"events={record['events']} delivery={delivery} file={args.file}"
        )
    return 0 if delivered else 3


def _format_check(result):
    if not result["ok"]:
        return f"ANCHOR_CHECK_FAIL code={result['code']} file={result.get('file')}"
    return (
        f"ANCHOR_CHECK_OK age={result['ageHours']}h/{result['maxAgeHours']}h "
        f"anchored={result['anchoredHeadId']} current={result['currentHeadId']}"
    )


if __name__ == "__main__":
    sys.exit(main())
