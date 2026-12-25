#!/usr/bin/env python3
"""按设计文档 §5.3 在 dev 上创建 ENTERPRISE 试点角色树与能力模板（幂等）。

用法（管理页同源地址，管理员密码从文件读，不打印）：
    python3 scripts/dev/seed-enterprise-roles.py \
        --base-url http://198.51.100.20:18084 \
        --admin admin \
        --password-file ~/.hundred-artisans-plan02-admin.pw

只创建/更新角色与审批关系，不创建用户。重复执行会按名字匹配已有角色，
只重写能力模板与审批角色，不会产生重复节点。
"""

from __future__ import annotations

import argparse
import http.cookiejar
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

# 角色树：(名字, kind, 父名字, 审批角色名字)。审批角色必须是祖先。
ROLE_TREE: list[tuple[str, str, str | None, str | None]] = [
    ("产品", "category", None, None),
    ("产品经理", "subrole", "产品", "产品"),
    ("项目经理", "category", None, None),
    ("开发", "category", None, None),
    ("开发经理", "subrole", "开发", "开发"),
    ("后端开发", "subrole", "开发经理", "开发经理"),
    ("前端开发", "subrole", "开发经理", "开发经理"),
    ("测试", "category", None, None),
    ("测试经理", "subrole", "测试", "测试"),
    ("测试工程师", "subrole", "测试经理", "测试经理"),
    ("运维", "category", None, None),
    ("运维工程师", "subrole", "运维", "运维"),
]

BASE_EGRESS = ["gitlab", "model-gateway"]

# 设计 §4：角色 → skill 分配。skill 名必须是镜像内 /opt/hundred-artisans/skills 下的真实目录名。
DEV_SKILLS = ["enterprise-lifecycle", "enterprise-code-scan", "enterprise-deploy"]
RELEASE_SKILLS = ["enterprise-ticket", "enterprise-launch-merge"]
OPS_SKILLS = ["enterprise-deploy", "enterprise-ticket", "enterprise-launch-merge"]
# 腾讯会议 / 腾讯文档对所有角色开放（2026-12-05 要求“给大家用”）。脚本类 skill 需要 bash
# 工具才能执行；产品/项目经理类角色当前 shell=False，需管理员在角色页自行开启后才能实际调用。
TENCENT_SKILLS = ["tencent-docs", "tencent-meeting-mcp"]
ADMIN_SKILLS = sorted(DEV_SKILLS + RELEASE_SKILLS + TENCENT_SKILLS)

WRITE_TOOLS = ["read", "grep", "glob", "write", "edit"]
SHELL_TOOLS = ["bash", "read", "write", "edit", "grep", "glob"]

# 能力模板：只写该角色自己声明的字段；数组整体替换、标量按最近祖先继承。
# 产品/项目经理/测试类角色改为 workspace-write 并加 write/edit，让 enterprise-lifecycle 能产出
# 文档、enterprise-code-scan 能写扫描报告；shell 仍为 false、approvalPolicy 仍为 ask。
#
# MCP：网关登记的是 enterprise-gitlab / enterprise-oag / enterprise-ops 三个（其余名字会被忽略并告警）。
# 凭据全部来自个人密钥：GitLab PAT、OAG PAT、dev 运维配置（.enterprise-deploy.env）。
# enterprise-ops 在租户内固定只读模式（20 个只读工具）。
CAPABILITIES: dict[str, dict] = {
    "产品": {
        "sandboxMode": "workspace-write",
        "approvalPolicy": "ask",
        "shell": False,
        "subagents": False,
        "pluginInstall": False,
        "webAccess": True,
        "tools": WRITE_TOOLS,
        "mcpServers": [],
        "skills": ["enterprise-lifecycle"],
        "networkEgress": BASE_EGRESS,
        "approvalRules": ["workspace-write", "network-egress"],
    },
    "产品经理": {
        "sandboxMode": "workspace-write",
        "approvalPolicy": "ask",
        "shell": False,
        "subagents": False,
        "pluginInstall": False,
        "webAccess": True,
        "tools": WRITE_TOOLS,
        "skills": ["enterprise-lifecycle"],
        "networkEgress": BASE_EGRESS + ["oag"],
        "approvalRules": ["workspace-write", "network-egress"],
    },
    "项目经理": {
        "sandboxMode": "workspace-write",
        "approvalPolicy": "ask",
        "shell": False,
        "subagents": False,
        "pluginInstall": False,
        "webAccess": True,
        "tools": WRITE_TOOLS,
        "skills": ["enterprise-lifecycle"],
        "networkEgress": BASE_EGRESS + ["oag"],
        "approvalRules": ["workspace-write", "network-egress"],
    },
    "开发": {
        "sandboxMode": "workspace-write",
        "approvalPolicy": "ask",
        "shell": True,
        "subagents": True,
        "pluginInstall": False,
        "webAccess": True,
        "tools": SHELL_TOOLS,
        "mcpServers": ["enterprise-gitlab", "enterprise-oag", "enterprise-ops"],
        "skills": DEV_SKILLS,
        "networkEgress": BASE_EGRESS + ["npm-registry"],
        "approvalRules": ["danger-full-access", "plugin-install"],
    },
    "开发经理": {
        "mcpServers": ["enterprise-gitlab", "enterprise-oag", "enterprise-ops"],
        "skills": DEV_SKILLS + RELEASE_SKILLS,
    },
    "后端开发": {"skills": DEV_SKILLS},
    "前端开发": {"skills": DEV_SKILLS, "networkEgress": BASE_EGRESS + ["npm-registry"]},
    "测试": {
        "sandboxMode": "workspace-write",
        "approvalPolicy": "ask",
        "shell": True,
        "subagents": True,
        "pluginInstall": False,
        "webAccess": True,
        "tools": SHELL_TOOLS,
        "mcpServers": ["enterprise-gitlab", "enterprise-oag", "enterprise-ops"],
        "skills": ["enterprise-lifecycle"],
        "networkEgress": BASE_EGRESS,
        "approvalRules": ["danger-full-access", "plugin-install"],
    },
    "测试经理": {
        "sandboxMode": "workspace-write",
        "tools": SHELL_TOOLS,
        "mcpServers": ["enterprise-gitlab", "enterprise-oag", "enterprise-ops"],
        "skills": ["enterprise-lifecycle", "enterprise-code-scan"],
    },
    "测试工程师": {
        "sandboxMode": "workspace-write",
        "tools": SHELL_TOOLS,
        "skills": ["enterprise-lifecycle"],
    },
    "运维": {
        "sandboxMode": "workspace-write",
        "approvalPolicy": "ask",
        "shell": True,
        "subagents": True,
        "pluginInstall": False,
        "webAccess": True,
        "tools": SHELL_TOOLS,
        "mcpServers": ["enterprise-gitlab", "enterprise-oag", "enterprise-ops"],
        "skills": OPS_SKILLS,
        "networkEgress": BASE_EGRESS + ["npm-registry", "docker-registry", "jenkins"],
        "approvalRules": ["danger-full-access", "plugin-install"],
    },
    "运维工程师": {"skills": OPS_SKILLS},
}

# 能力模板里的 skills 数组补上腾讯系 skill；排序只为输出稳定。
for _caps in CAPABILITIES.values():
    _caps["skills"] = sorted({*_caps.get("skills", []), *TENCENT_SKILLS})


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
        req = urllib.request.Request(
            self.base_url + path, data=data, method=method
        )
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
        except urllib.error.URLError as err:
            # 连接被拒/超时/域名解析失败：给出可读错误，不要抛 traceback。
            return 0, {"error": f"connection failed: {err.reason}"}


def fail(message: str) -> None:
    print(f"FAIL: {message}", file=sys.stderr)
    sys.exit(1)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--admin", default="admin")
    parser.add_argument("--password-file", required=True)
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="只读：登录并列出将创建/更新的角色与能力，不写任何数据",
    )
    args = parser.parse_args()

    password = Path(args.password_file).expanduser().read_text().strip()
    client = Client(args.base_url)

    status, payload = client.request(
        "POST", "/api/auth/login", {"username": args.admin, "password": password}
    )
    if status != 200:
        fail(f"login returned {status} {payload.get('error', '')}")
    print("login ok")

    status, payload = client.request("GET", "/api/admin/roles")
    if status != 200:
        fail(f"list roles returned {status}")
    by_name: dict[str, dict] = {role["name"]: role for role in payload["roles"]}

    admin_role = next(
        (role for role in payload["roles"] if role.get("kind") == "admin"), None
    )

    if args.dry_run:
        print("[dry-run] 不写入任何数据；计划如下：")
        for name, kind, parent, approver in ROLE_TREE:
            action = "update capabilities" if name in by_name else f"create {kind}"
            print(f"  {action}: {name} (parent={parent or '-'}, approver={approver or '-'})")
        if admin_role is None:
            print("  [dry-run] 警告：未找到 kind=admin 的角色，正式执行会失败")
        else:
            print(f"  admin skills -> {','.join(ADMIN_SKILLS)}")
        print("DRY_RUN_OK")
        return

    # 按树序创建，父节点一定先于子节点。
    for name, kind, parent, _approver in ROLE_TREE:
        if name in by_name:
            continue
        body = {"name": name, "kind": kind}
        if parent is not None:
            body["parentId"] = by_name[parent]["id"]
        status, payload = client.request("POST", "/api/admin/roles", body)
        if status != 201:
            fail(f"create role {name} returned {status} {payload}")
        by_name[name] = payload["role"]
        print(f"role created: {name} (id={payload['role']['id']})")

    for name, _kind, _parent, approver in ROLE_TREE:
        role_id = by_name[name]["id"]
        caps = CAPABILITIES.get(name)
        if caps is not None:
            status, payload = client.request(
                "PUT", f"/api/admin/roles/{role_id}/capabilities", {"capabilities": caps}
            )
            if status != 204:
                fail(f"capabilities for {name} returned {status} {payload}")
        if approver is not None:
            status, payload = client.request(
                "PATCH",
                f"/api/admin/roles/{role_id}",
                {"approverRoleId": by_name[approver]["id"]},
            )
            if status != 200:
                fail(f"approver for {name} returned {status} {payload}")

    # 引导管理员角色不在 ROLE_TREE 里：读取其有效能力后补全 skill 列表，
    # 其它字段原样回写，不碰管理员角色的其它配置。
    if admin_role is None:
        fail("admin role (kind=admin) not found")
    status, payload = client.request(
        "GET", f"/api/admin/roles/{admin_role['id']}/effective-capabilities"
    )
    if status != 200:
        fail(f"admin effective capabilities returned {status}")
    admin_caps = dict(payload["capabilities"])
    admin_caps["skills"] = ADMIN_SKILLS
    status, payload = client.request(
        "PUT",
        f"/api/admin/roles/{admin_role['id']}/capabilities",
        {"capabilities": admin_caps},
    )
    if status != 204:
        fail(f"admin capabilities returned {status} {payload}")
    print("admin skills set")

    # 回读校验：叶子的能力确实继承了祖先字段。
    leaf = by_name["后端开发"]
    status, payload = client.request(
        "GET", f"/api/admin/roles/{leaf['id']}/effective-capabilities"
    )
    if status != 200:
        fail(f"effective capabilities returned {status}")
    caps = payload["capabilities"]
    assert caps["sandboxMode"] == "workspace-write", caps
    assert caps["shell"] is True, caps
    assert caps["tools"] == SHELL_TOOLS, caps
    assert caps["skills"] == sorted(DEV_SKILLS + TENCENT_SKILLS), caps

    print("roles seeded:")
    for name, _kind, parent, approver in ROLE_TREE:
        role = by_name[name]
        print(
            f"  {name:<8} id={role['id']:<3} parent={parent or '-':<6} "
            f"approver={approver or '-'}"
        )
    print("SEED_OK")


if __name__ == "__main__":
    main()
