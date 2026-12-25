#!/usr/bin/env python3
"""Prints one compact JSON document for the local monitor check."""
import json
import os
import time

DIR = os.environ.get("MONITOR_DIR", "/home/deploy/hundred-artisans-plan02/monitor")


def load(name, default):
    try:
        with open(os.path.join(DIR, name), "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return default


def heartbeat():
    try:
        with open(os.path.join(DIR, "heartbeat"), "r", encoding="utf-8") as fh:
            return int(fh.read().strip())
    except Exception:
        return 0


def alerts(limit=100):
    rows = []
    try:
        with open(os.path.join(DIR, "alerts.ndjson"), "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except Exception:
                    continue
    except OSError:
        return []
    return rows[-limit:]


status = load("status.json", {})
out = {
    "now": int(time.time()),
    "heartbeat": heartbeat(),
    "status_ts": status.get("ts"),
    "cycle": status.get("cycle"),
    "docker_ok": status.get("docker_ok"),
    "services": status.get("services", {}),
    "plan01": status.get("plan01", {}),
    "health": status.get("health", {}),
    "tenants": status.get("tenants", {}),
    "host": status.get("host", {}),
    "backup": status.get("backup", {}),
    "delivery": status.get("delivery", {}),
    "audit": status.get("audit", {}),
    "active": status.get("anomalies_active", {}),
    "alerts": alerts(),
}
print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
