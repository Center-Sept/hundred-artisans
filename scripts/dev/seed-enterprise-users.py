#!/usr/bin/env python3
"""按 CSV 批量开通 hundred-artisans 用户（幂等，已存在的用户名跳过）。

CSV 列：username,displayName,role
- username：1–32 位 ASCII [A-Za-z0-9_.-]，首字符不能是 . 或 -；
- displayName：姓名/展示名；
- role：角色树里的角色名（大类或小类均可，例如 后端开发 / 项目经理）。

初始密码随机生成（≥10 位，含字母和数字），写入本地 600 CSV，只用于线下分发；
新用户首次登录会被强制改密。此脚本不打印任何密码。

用法：
    python3 scripts/dev/seed-enterprise-users.py \
        --base-url http://198.51.100.20:18084 \
        --password-file ~/.hundred-artisans-plan02-admin.pw \
        --csv temp/enterprise-pilot-users.csv \
        --out ~/.hundred-artisans-plan02-initial-passwords.csv

CSV 模板：
    username,displayName,role
    zhangsan,张三,后端开发
"""

from __future__ import annotations

import argparse
import csv
import http.cookiejar
import json
import secrets
import string
import sys
import urllib.error
import urllib.request
from pathlib import Path

USERNAME_OK = set(string.ascii_letters + string.digits + "_.-")


def valid_username(value: str) -> bool:
    if not 1 <= len(value) <= 32:
        return False
    if value[0] in ".-":
        return False
    if ".." in value:
        return False
    return set(value) <= USERNAME_OK


class Client:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar)
        )

    def csrf(self) -> str:
        for cookie in self.jar:
            if cookie.name == "ha_csrf":
                return cookie.value
        return ""

    def request(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.base_url + path, data=data, method=method)
        req.add_header("Content-Type", "application/json")
        token = self.csrf()
        if token:
            req.add_header("X-CSRF-Token", token)
        try:
            with self.opener.open(req) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as err:
            raw = err.read()
            try:
                payload = json.loads(raw) if raw else {}
            except json.JSONDecodeError:
                payload = {"raw": raw.decode(errors="replace")[:200]}
            return err.code, payload


def random_password() -> str:
    alphabet = string.ascii_letters + string.digits
    while True:
        value = "".join(secrets.choice(alphabet) for _ in range(16))
        if any(c.isalpha() for c in value) and any(c.isdigit() for c in value):
            return value


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr)
    sys.exit(1)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--admin", default="admin")
    parser.add_argument("--password-file", required=True)
    parser.add_argument("--csv", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--dry-run", action="store_true", help="validate the CSV and roles only")
    args = parser.parse_args()

    password = Path(args.password_file).expanduser().read_text().strip()
    client = Client(args.base_url)

    status, payload = client.request(
        "POST", "/api/auth/login", {"username": args.admin, "password": password}
    )
    if status != 200:
        fail(f"login returned {status} {payload.get('error', '')}")

    status, payload = client.request("GET", "/api/admin/roles")
    if status != 200:
        fail(f"list roles returned {status}")
    roles = {role["name"]: role["id"] for role in payload["roles"]}
    status, payload = client.request("GET", "/api/admin/users")
    if status != 200:
        fail(f"list users returned {status}")
    existing = {user["username"] for user in payload["users"]}

    rows: list[tuple[str, str, int]] = []
    with open(args.csv, newline="") as handle:
        for index, row in enumerate(csv.DictReader(handle), start=2):
            username = (row.get("username") or "").strip()
            display_name = (row.get("displayName") or "").strip()
            role_name = (row.get("role") or "").strip()
            if not valid_username(username):
                fail(f"{args.csv}:{index}: invalid username {username!r}")
            if not display_name:
                fail(f"{args.csv}:{index}: displayName is empty")
            if role_name not in roles:
                fail(f"{args.csv}:{index}: unknown role {role_name!r}")
            rows.append((username, display_name, roles[role_name]))

    out: list[tuple[str, str]] = []
    created = 0
    for username, display_name, role_id in rows:
        if username in existing:
            print(f"user exists, skipped: {username}")
            continue
        if args.dry_run:
            print(f"would create: {username} ({display_name})")
            created += 1
            continue
        generated = random_password()
        status, payload = client.request(
            "POST",
            "/api/admin/users",
            {
                "username": username,
                "displayName": display_name,
                "password": generated,
                "roleId": role_id,
            },
        )
        if status != 201:
            fail(f"create user {username} returned {status} {payload}")
        out.append((username, generated))
        created += 1
        print(f"user created: {username} ({display_name})")

    if args.dry_run:
        print(f"DRY_RUN_OK would_create={created} total={len(rows)}")
        return

    out_path = Path(args.out).expanduser()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out:
        with open(out_path, "w", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(["username", "initialPassword"])
            writer.writerows(out)
        out_path.chmod(0o600)
        print(f"initial passwords written to {out_path} (600, distribute offline)")
    else:
        print("no new users")

    print(f"SEED_USERS_OK created={created} total={len(rows)}")


if __name__ == "__main__":
    main()
