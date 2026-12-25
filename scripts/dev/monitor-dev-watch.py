#!/usr/bin/env python3
"""Read-only dev watchdog for plan-01 (original dsh) and plan-02 tenants.

Runs on the dev host (198.51.100.10) as root. Samples every MONITOR_INTERVAL
seconds, writes status.json + heartbeat and appends an alert when a condition
turns bad or recovers. Plan-01 is never started/stopped/restarted; only the
three plan-02 control-plane containers are auto-started when they are down.

Files under MONITOR_DIR:
  status.json     latest snapshot (atomic replace)
  heartbeat       epoch seconds of the last completed cycle
  alerts.ndjson   append-only alert/recovery records (new line per event)
  state.json      internal active-anomaly / counter bookkeeping
  watchdog.log    stdout/stderr of the loop
"""
import glob
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

DIR = os.environ.get("MONITOR_DIR", "/home/deploy/hundred-artisans-plan02/monitor")
INTERVAL = int(os.environ.get("MONITOR_INTERVAL", "30"))
STATS_EVERY = int(os.environ.get("MONITOR_STATS_EVERY", "5"))
AUDIT_EVERY = int(os.environ.get("MONITOR_AUDIT_EVERY", "6"))
REPEAT = int(os.environ.get("MONITOR_REPEAT", "900"))

# 告警送达与备份检查（由 monitor.env 注入；缺省时只写 alerts.ndjson，不送达）。
ALERT_WEBHOOK = os.environ.get("MONITOR_ALERT_WEBHOOK", "")
ALERT_CMD = os.environ.get("MONITOR_ALERT_CMD", "")
BACKUP_DIR = os.environ.get("MONITOR_BACKUP_DIR", "/var/backups/hundred-artisans-plan02")
BACKUP_MAX_AGE_H = float(os.environ.get("MONITOR_BACKUP_MAX_AGE_H", "5"))
TENANT_ERROR_MIN = int(os.environ.get("MONITOR_TENANT_ERROR_MIN", "3"))

STATE_PATH = os.path.join(DIR, "state.json")
STATUS_PATH = os.path.join(DIR, "status.json")
ALERTS_PATH = os.path.join(DIR, "alerts.ndjson")
HEART_PATH = os.path.join(DIR, "heartbeat")

PLAN02_SERVICES = {
    "hundred-artisans-plan02-gateway": "plan-02 网关",
    "hundred-artisans-plan02-docker-proxy": "plan-02 docker-proxy",
}
PLAN02_ADMIN_PREFIX = "hundred-artisans-plan02-admin-ui"
PLAN01_CONTAINERS = {"hundred-artisans-gateway": "plan-01 网关"}
PLAN02_DB_GLOB = "/home/deploy/docker/data/volumes/hundred-artisans-plan02_hundred-artisans-data/_data/hundred-artisans.db"
PLAN01_DB = "/home/deploy/hundred-artisans/data/hundred-artisans.db"


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def run(args, timeout=20):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return (p.stdout or "").strip()
    except Exception:
        return ""


def http_code(url, timeout=4):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status
    except urllib.error.HTTPError as exc:
        return exc.code
    except Exception:
        return 0


def load_json(path, default):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return default


def atomic_write(path, payload):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        fh.write("\n")
    os.replace(tmp, path)


def rotate_alerts():
    try:
        if os.path.getsize(ALERTS_PATH) > 2 * 1024 * 1024:
            os.replace(ALERTS_PATH, ALERTS_PATH + ".1")
    except OSError:
        pass


def docker_rows():
    """name -> {state, status}. Empty dict when the daemon is unreachable."""
    out = run(["docker", "ps", "-a", "--format", "{{.Names}}\t{{.State}}\t{{.Status}}"], timeout=15)
    rows = {}
    if not out:
        return rows
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) >= 3:
            rows[parts[0]] = {"state": parts[1], "status": parts[2]}
    return rows


def inspect_started(name):
    return run(["docker", "inspect", "-f", "{{.State.StartedAt}} {{.RestartCount}}", name], timeout=10)


def started_age_seconds(name):
    """Seconds since the container started, or None when unknown."""
    out = run(["docker", "inspect", "-f", "{{.State.StartedAt}}", name], timeout=8)
    if not out:
        return None
    try:
        started = datetime.fromisoformat(out.replace("Z", "+00:00"))
        return (datetime.now(timezone.utc) - started).total_seconds()
    except ValueError:
        return None


def docker_stats(names):
    if not names:
        return {}
    out = run(
        ["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}"]
        + names,
        timeout=25,
    )
    stats = {}
    for line in out.splitlines():
        parts = line.split("\t")
        if len(parts) >= 4:
            stats[parts[0]] = {"cpu": parts[1], "mem": parts[2], "mem_pct": parts[3]}
    return stats


def meminfo():
    values = {}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                key, _, rest = line.partition(":")
                values[key] = int(rest.strip().split()[0])  # kB
    except OSError:
        pass
    total = values.get("MemTotal", 0)
    avail = values.get("MemAvailable", 0)
    return round(total / 1024), round(avail / 1024)


def disk_pct(path):
    try:
        usage = shutil.disk_usage(path)
        # 某些挂载点（如 macOS 的 /home automount）total 可能为 0。
        if not usage.total:
            return None
        return round(usage.used * 100 / usage.total, 1)
    except OSError:
        return None


def audit_counts(db_path, minutes):
    """Returns (counts_by_kind, recent_errors) or (None, None)."""
    if not db_path or not os.path.exists(db_path):
        return None, None
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat(timespec="seconds")
    try:
        con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2)
        try:
            counts = {
                row[0]: row[1]
                for row in con.execute(
                    "select kind, count(*) from audit_events where created_at >= ? group by kind",
                    (cutoff,),
                )
            }
            recent_errors = [
                {"kind": row[0], "target": row[1], "at": row[2], "detail": (row[3] or "")[:200]}
                for row in con.execute(
                    "select kind, target, created_at, detail_json from audit_events "
                    "where created_at >= ? and kind like '%error%' order by id desc limit 10",
                    (cutoff,),
                )
            ]
            return counts, recent_errors
        finally:
            con.close()
    except Exception:
        return None, None


def classify(counts, errors):
    """Only tenant start failures are actionable; the rest feeds the usage summary."""
    if counts is None:
        return None, []
    problems = []
    errors_n = int(counts.get("tenant.error", 0))
    starts = int(counts.get("tenant.start", 0))
    if errors_n:
        attempts = errors_n + starts
        ratio = errors_n / attempts if attempts else 1.0
        detail = ""
        if errors:
            first = errors[0]
            detail = f"（最近：{first['target']} {first['detail']}）"
        sev = (
            "critical"
            if errors_n >= TENANT_ERROR_MIN or (attempts >= 2 and ratio >= 0.5)
            else "warn"
        )
        problems.append(
            (
                "audit-tenant-error",
                sev,
                f"近 60 分钟 tenant.error={errors_n}、tenant.start={starts}"
                f"（启动失败率 {ratio:.0%}）{detail}",
            )
        )
    return counts, problems


def backup_status():
    """Returns (report, problem) where problem is (severity, message) or None."""
    report = {"dir": BACKUP_DIR, "max_age_h": BACKUP_MAX_AGE_H}
    last_success = os.path.join(BACKUP_DIR, "last-success.json")
    try:
        st = os.stat(last_success)
    except OSError:
        report.update({"last_success_at": None, "snapshot": None, "age_hours": None})
        return report, ("critical", f"没有成功备份记录（{last_success}）")
    age_h = (time.time() - st.st_mtime) / 3600
    meta = load_json(last_success, {})
    report.update(
        {
            "last_success_at": meta.get("at"),
            "snapshot": meta.get("snapshot"),
            "age_hours": round(age_h, 2),
        }
    )
    if age_h > BACKUP_MAX_AGE_H:
        return report, (
            "critical",
            f"最近成功备份在 {age_h:.1f}h 前（上限 {BACKUP_MAX_AGE_H:g}h，目录 {BACKUP_DIR}）",
        )
    return report, None


def collect(cycle, do_stats, do_audit):
    anomalies = {}  # key -> (severity, message, immediate)
    previous_status = load_json(STATUS_PATH, {})

    def bad(key, sev, msg, immediate=False):
        anomalies[key] = (sev, msg, immediate)

    rows = docker_rows()
    docker_ok = bool(rows)
    services = {}

    if not docker_ok:
        bad("docker-daemon", "critical", "docker 守护进程不可达（docker ps 无输出）", True)

    # ---- plan-02 control plane: auto-start stopped containers ----
    plan02_names = list(PLAN02_SERVICES.keys())
    admin_names = [n for n in rows if n.startswith(PLAN02_ADMIN_PREFIX)]
    if not admin_names:
        bad("missing:admin-ui", "critical", "plan-02 管理台容器不存在", True)
    plan02_names += admin_names
    healed = []
    for name in plan02_names:
        label = PLAN02_SERVICES.get(name, "plan-02 管理台")
        if name not in rows:
            bad(f"missing:{name}", "critical", f"{label} 容器不存在（{name}）", True)
            continue
        state = rows[name]["state"]
        if state != "running":
            out = run(["docker", "start", name], timeout=30)
            if out:
                healed.append(name)
                rows[name]["state"] = "running"
                time.sleep(1)
            else:
                bad(f"down:{name}", "critical", f"{label} 未运行且自动启动失败（state={state}）", True)
                continue
        services[name] = {"state": rows[name]["state"], "status": rows[name]["status"]}

    # ---- plan-01: read-only, never start/stop ----
    plan01 = {}
    for name, label in PLAN01_CONTAINERS.items():
        if name not in rows:
            bad(f"plan01-missing:{name}", "critical", f"{label} 容器不存在（{name}）", True)
            plan01[name] = {"state": "missing"}
        else:
            plan01[name] = {"state": rows[name]["state"], "status": rows[name]["status"]}
            if rows[name]["state"] != "running":
                bad(f"plan01-down:{name}", "critical", f"{label} 未运行（state={rows[name]['state']}），只告警不改动", True)

    # ---- health endpoints ----
    checks = {
        "plan01-gateway-healthz": ("http://127.0.0.1:18090/healthz", (200,), "critical"),
        "plan01-ui-18091": ("http://127.0.0.1:18091/", (200, 302, 401, 403), "warn"),
        "plan01-dsh-3080": ("http://198.51.100.10:3080/", (200, 302, 401, 403), "warn"),
        "plan02-gateway-healthz": ("http://127.0.0.1:18100/healthz", (200,), "critical"),
        "plan02-admin-18101": ("http://127.0.0.1:18101/", (200, 302), "warn"),
        "plan02-public-18084": ("http://198.51.100.20:18084/", (200, 302, 401, 403), "critical"),
    }
    health = {}
    for key, (url, ok_codes, sev) in checks.items():
        code = http_code(url)
        health[key] = code
        if code not in ok_codes:
            bad(key, sev, f"{url} 返回 {code}（期望 {ok_codes}）")

    # ---- tenants ----
    tenant_names = [n for n in rows if n.startswith("hundred-artisans-u-")]
    running = [n for n in tenant_names if rows[n]["state"] == "running"]
    tenant_info = {"total": len(tenant_names), "running": len(running), "names": running}
    if do_stats:
        stats = docker_stats(list(services.keys()) + running)
        for name, stat in stats.items():
            if name in services:
                services[name].update(stat)
        tenant_stats = {n: stats[n] for n in running if n in stats}
        tenant_info["stats"] = tenant_stats
        # model-router + dsh reachability inside each running tenant (stats cadence only)
        router_down, dsh_down = [], []
        for name in running:
            rc = run(
                ["docker", "exec", name, "curl", "-fsS", "--max-time", "3", "http://127.0.0.1:3090/healthz"],
                timeout=8,
            )
            if '"status":"ok"' not in rc:
                router_down.append(name)
            ip = run(
                ["docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name],
                timeout=8,
            )
            if ip:
                # A tenant started on access spends a few seconds booting dsh;
                # probing that window would alert on every cold start.
                age = started_age_seconds(name)
                if age is not None and age < 90:
                    continue
                # dsh binds to the container IP; probe from the host without a shell.
                code = http_code(f"http://{ip}:3080/")
                if code == 0:
                    dsh_down.append(name)
        tenant_info["router_down"] = router_down
        tenant_info["dsh_down"] = dsh_down
        for name in router_down:
            bad(f"tenant-router:{name}", "warn", f"{name} 内 model-router 不可达")
        for name in dsh_down:
            bad(f"tenant-dsh:{name}", "warn", f"{name} 运行中但 dsh:3080 不可达")
        # memory runaway (absolute values, parsed from "1.2GiB / 45GiB")
        for name, stat in tenant_stats.items():
            try:
                used = stat["mem"].split("/")[0].strip()
                value = float(used[:-3]) if used.endswith("GiB") else float(used[:-3]) / 1024 if used.endswith("MiB") else 0
            except Exception:
                value = 0
            if value > 4:
                bad(f"tenant-mem:{name}", "warn", f"{name} 内存使用 {stat['mem']}")
        for name in services:
            stat = services[name]
            if not stat.get("mem"):
                continue
            try:
                used = stat["mem"].split("/")[0].strip()
                value = float(used[:-3]) if used.endswith("GiB") else float(used[:-3]) / 1024 if used.endswith("MiB") else 0
            except Exception:
                value = 0
            if value > 2:
                bad(f"service-mem:{name}", "warn", f"{name} 内存使用 {stat['mem']}")

    # unexpected tenant states
    for name in tenant_names:
        state = rows[name]["state"]
        if state not in ("running", "exited", "created"):
            bad(f"tenant-state:{name}", "warn", f"{name} 状态异常：{state}", True)

    # stats/audit are sampled less often; carry the last snapshot forward so a
    # status read between samples still shows usage instead of an empty block.
    if not do_stats:
        prev_services = previous_status.get("services", {})
        for name, info in services.items():
            prev = prev_services.get(name)
            if prev:
                for field in ("cpu", "mem", "mem_pct"):
                    if field in prev:
                        info[field] = prev[field]
        prev_tenants = previous_status.get("tenants", {})
        if prev_tenants.get("stats"):
            tenant_info["stats"] = {n: v for n, v in prev_tenants["stats"].items() if n in running}
        for field in ("router_down", "dsh_down"):
            if field in prev_tenants:
                tenant_info[field] = [n for n in prev_tenants[field] if n in running]

    # ---- host ----
    mem_total, mem_avail = meminfo()
    cpu_count = os.cpu_count() or 1
    try:
        load1 = round(os.getloadavg()[0], 2)
    except OSError:
        load1 = 0.0
    home_pct = disk_pct("/home")
    root_pct = disk_pct("/")
    host = {
        "cpu_count": cpu_count,
        "load1": load1,
        "mem_total_mb": mem_total,
        "mem_available_mb": mem_avail,
        "disk_home_pct": home_pct,
        "disk_root_pct": root_pct,
    }
    if mem_total and mem_avail < 2048:
        bad("host-mem", "critical", f"可用内存仅 {mem_avail} MB", True)
    if load1 > cpu_count * 2:
        bad("host-load", "warn", f"load1={load1}，CPU={cpu_count}")
    for label, pct in (("home", home_pct), ("root", root_pct)):
        if pct is not None and pct > 85:
            bad(f"host-disk-{label}", "warn", f"/{label} 使用率 {pct}%", True)

    # ---- backup freshness (last-success.json 由 backup.sh 完整成功后原子更新) ----
    backup, backup_problem = backup_status()
    if backup_problem is not None:
        bad("backup-stale", backup_problem[0], backup_problem[1], True)

    # ---- audit ----
    audit = previous_status.get("audit", {})
    if do_audit:
        p02_db = glob.glob(PLAN02_DB_GLOB)
        counts, errors = audit_counts(p02_db[0] if p02_db else None, 60)
        audit["plan02"] = {"counts_60m": counts, "errors": errors}
        _, problems = classify(counts, errors)
        for key, sev, msg in problems:
            bad(key, sev, msg)
        counts1, errors1 = audit_counts(PLAN01_DB, 60)
        audit["plan01"] = {"counts_60m": counts1, "errors": errors1}

    # ---- restart detection (control plane + plan-01 only) ----
    previous = load_json(STATE_PATH, {})
    prev_started = previous.get("started", {})
    started = {}
    for name in list(services.keys()) + list(PLAN01_CONTAINERS.keys()):
        if name not in rows:
            continue
        value = inspect_started(name)
        started[name] = value
        if name in prev_started and value and prev_started[name] != value:
            if name.startswith(PLAN02_ADMIN_PREFIX) or name in PLAN02_SERVICES or name in PLAN01_CONTAINERS:
                bad(f"restarted:{name}", "info", f"{name} 在上一采样后被重启（{prev_started[name]} -> {value}）")

    # Conditions only evaluated on stats/audit cycles must not look "recovered"
    # on the cycles in between.
    prev_anomalies = previous_status.get("anomalies", {})
    carry_prefixes = []
    if not do_stats:
        carry_prefixes += ["tenant-router:", "tenant-dsh:", "tenant-mem:", "service-mem:"]
    if not do_audit:
        carry_prefixes += ["audit-"]
    for key, value in prev_anomalies.items():
        if any(key.startswith(prefix) for prefix in carry_prefixes):
            anomalies.setdefault(key, tuple(value))

    return {
        "ts": now_iso(),
        "cycle": cycle,
        "docker_ok": docker_ok,
        "healed": healed,
        "host": host,
        "backup": backup,
        "services": services,
        "plan01": plan01,
        "health": health,
        "tenants": tenant_info,
        "audit": audit,
        "anomalies": anomalies,
        "started": started,
        "_previous": previous,
    }


def apply_alerts(snapshot):
    previous = snapshot.pop("_previous", {})
    active = previous.get("active", {})
    counters = previous.get("counters", {})
    seq = int(previous.get("seq", 0))
    now = time.time()
    lines = []

    def emit(sev, key, msg, repeat=False):
        nonlocal seq
        seq += 1
        record = {
            "seq": seq,
            "ts": now_iso(),
            "key": key,
            "sev": sev,
            "msg": msg,
            "repeat": repeat,
        }
        lines.append(record)

    seen = {}
    for key, (sev, msg, immediate) in snapshot["anomalies"].items():
        seen[key] = msg
        count = int(counters.get(key, 0)) + 1
        counters[key] = count
        need = 1 if immediate else 2
        if count < need:
            continue
        if key not in active:
            emit(sev, key, msg)
            active[key] = {"since": now, "last_report": now, "sev": sev, "msg": msg}
        else:
            entry = active[key]
            entry["msg"] = msg
            if now - float(entry.get("last_report", now)) >= REPEAT:
                emit(sev, key, msg, repeat=True)
                entry["last_report"] = now

    # recoveries
    for key in list(active.keys()):
        if key not in seen:
            emit("info", key, f"已恢复：{active[key].get('msg', '')}")
            del active[key]

    for key in list(counters.keys()):
        if key not in seen:
            del counters[key]

    # auto-heal is always worth a record
    for name in snapshot.get("healed", []):
        emit("info", f"healed:{name}", f"{name} 原为停止状态，已自动 docker start")

    rotate_alerts()
    with open(ALERTS_PATH, "a", encoding="utf-8") as fh:
        for record in lines:
            fh.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")

    snapshot["anomalies_active"] = {k: v["msg"] for k, v in active.items()}
    snapshot["alerts_emitted"] = lines
    atomic_write(
        STATE_PATH,
        {
            "cycle": snapshot["cycle"],
            "seq": seq,
            "active": active,
            "counters": counters,
            "started": snapshot.get("started", {}),
        },
    )
    return snapshot


def deliver_alerts(lines):
    """把本轮新告警/恢复送到外部通道：webhook 与/或命令（可接邮件）。

    两个通道都按「配置了才发」处理；发送失败只记日志并写进 status.delivery，
    绝不让一轮投递失败中断监控循环。重复告警（REPEAT 间隔）会再次发送。
    """
    if not lines:
        return None
    payload = {
        "source": "hundred-artisans-watchdog",
        "ts": now_iso(),
        "alerts": lines,
        "text": "\n".join(f"[{r['sev']}] {r['key']}: {r['msg']}" for r in lines),
    }
    body = json.dumps(payload, ensure_ascii=False)
    result = {
        "ts": payload["ts"],
        "count": len(lines),
        "configured": bool(ALERT_WEBHOOK or ALERT_CMD),
        "webhook": False,
        "cmd": False,
    }
    errors = []
    if ALERT_WEBHOOK:
        try:
            req = urllib.request.Request(
                ALERT_WEBHOOK,
                data=body.encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status >= 400:
                    errors.append(f"webhook HTTP {resp.status}")
                else:
                    result["webhook"] = True
        except Exception as exc:
            errors.append(f"webhook {type(exc).__name__}: {exc}")
    if ALERT_CMD:
        try:
            proc = subprocess.run(
                ALERT_CMD,
                shell=True,
                input=body,
                text=True,
                timeout=15,
                capture_output=True,
            )
            if proc.returncode != 0:
                stderr = (proc.stderr or "").strip()[:200]
                errors.append(f"cmd exit {proc.returncode}: {stderr}")
            else:
                result["cmd"] = True
        except Exception as exc:
            errors.append(f"cmd {type(exc).__name__}: {exc}")
    if errors:
        result["error"] = "; ".join(errors)
        try:
            with open(os.path.join(DIR, "watchdog.log"), "a", encoding="utf-8") as fh:
                fh.write(f"{now_iso()} alert delivery failed: {result['error']}\n")
        except OSError:
            pass
    return result


def main():
    os.makedirs(DIR, exist_ok=True)
    once = "--once" in sys.argv
    if "--test-alert" in sys.argv:
        result = deliver_alerts(
            [
                {
                    "seq": 0,
                    "ts": now_iso(),
                    "key": "test-alert",
                    "sev": "info",
                    "msg": "告警通道测试",
                    "repeat": False,
                }
            ]
        )
        print(json.dumps(result, ensure_ascii=False))
        return
    cycle = int(load_json(STATE_PATH, {}).get("cycle", 0))
    while True:
        try:
            cycle += 1
            do_stats = cycle % STATS_EVERY == 0 or once
            do_audit = cycle % AUDIT_EVERY == 0 or once
            snapshot = collect(cycle, do_stats, do_audit)
            snapshot = apply_alerts(snapshot)
            delivery = deliver_alerts(snapshot.get("alerts_emitted") or [])
            if delivery is not None:
                snapshot["delivery"] = delivery
            atomic_write(STATUS_PATH, snapshot)
            with open(HEART_PATH, "w", encoding="utf-8") as fh:
                fh.write(f"{int(time.time())}\n")
        except Exception as exc:  # never let one bad cycle kill the watchdog
            try:
                with open(os.path.join(DIR, "watchdog.log"), "a", encoding="utf-8") as fh:
                    fh.write(f"{now_iso()} cycle error: {type(exc).__name__}: {exc}\n")
            except OSError:
                pass
        if once:
            break
        time.sleep(INTERVAL)


if __name__ == "__main__":
    main()
