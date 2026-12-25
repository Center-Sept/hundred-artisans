# 腾讯会议 / 腾讯文档 skill 使用指引

> 面向 hundred-artisans 租户用户与管理员。两个 skill 由运行时镜像统一分发，**按个人身份和权限**访问腾讯云，
> Token 只保存在你自己的租户 home 中；管理台只显示「已配置/未配置」，不回显值。

## 1. 能做什么

| skill | 能力 |
|---|---|
| `tencent-meeting-mcp` | 预约/修改/取消会议，查询会议与参会人，录制列表与播放地址，转写全文，AI 智能纪要，企业通讯录解析 open_id，会中呼叫/踢人等 |
| `tencent-docs` | 新建/读取/编辑腾讯文档、表格、幻灯片、思维导图、流程图、智能表格；文件管理与导入导出；网页剪藏；本地 HTML 上云 |

两个 skill 都已分发给**所有角色**（`tencent-docs`、`tencent-meeting-mcp`）。实际调用依赖 bash 工具：

- 开发、测试、运维及其上级角色：已具备 bash，可直接使用。
- 产品、产品经理、项目经理：当前角色模板为 `shell: false`。需要使用时，管理员在「角色管理」把
  **shell** 打开（审批策略保持「每次询问」），或给该用户换用具备 bash 的角色。

## 2. 使用前检查

- 已登录管理台并进入自己的租户工作区（`http://198.51.100.20:18084/`）。
- 租户容器可访问 `meeting.tencent.com`、`mcp.meeting.tencent.com`、`docs.qq.com`（当前 `networkEgress`
  尚未按角色强制，出网走宿主共享路径）。
- 若在租户内看到 `mcporter not found`，说明运行的是旧镜像，联系管理员重建运行时镜像。

## 3. 腾讯会议：获取并保存 Token

1. 在浏览器打开 **https://meeting.tencent.com/ai-skill**，用你的腾讯会议企业账号登录。
2. 按页面提示创建/复制**个人 Token**（通常只展示一次，请立即保存）。
3. 登录 hundred-artisans 管理台，进入 **我的密钥 → 腾讯会议 Token**，粘贴并保存。
4. 保存后网关会加密入库，并热写入你的租户 home：`~/.config/hundred-artisans/tencent-meeting.token`（0600）。
   下一次工具调用即可用，不需要重启租户（租户已停止时会在下次启动写入）。
5. 验证：在工作区对 agent 说「用腾讯会议 skill 查一下我今天的会议」。

说明：

- skill 脚本优先读取环境变量 `TENCENT_MEETING_TOKEN`，没有时自动读取上面的 token 文件；两者都没有会
  提示去「我的密钥」配置。
- Token 代表你的个人会议权限。不要发给他人、不要粘贴到群聊或文档；泄露或离职时在获取页面吊销。
- 清除：管理台「我的密钥 → 腾讯会议 Token → 清除」，租户内的 token 文件会同时被清空。

## 4. 腾讯文档：首次扫码授权（推荐）

腾讯文档 skill 用 OAuth 换取短期 Token，不需要手工填写密钥：

1. 在工作区对 agent 提出文档需求，例如「用腾讯文档 skill 建一个本周排期表」。
2. agent 会执行 `tencent-docs/setup.sh tdoc_check_and_start_auth`，并给出一条 `AUTH_REQUIRED` 授权链接。
3. 你在浏览器打开该链接，用 **QQ 或微信**扫码/登录完成授权（链接有效期约 5 分钟）。
4. 回到对话回复「已完成授权」，agent 执行 `tdoc_fetch_token`，Token 自动写入租户 home 的
   mcporter 配置（`tencent-docs`、`slide-mcp`、`doc-mcp`、`sheet-mcp` 四个服务共用同一 Token）。
5. 之后直接提需求即可；Token 失效时重复上述授权流程。

- 运行时镜像已预装 `mcporter@0.8.1`（与 skill 自带 setup.sh 安装的版本一致），无需在租户内安装 Node/npm。
- 手动兜底：Token 也可在 **https://docs.qq.com/scenario/open-claw.html?nlc=1** 获取，但**不建议**在对话里
  粘贴 Token（会进入会话记录）；优先使用上面的扫码授权流程。
- 腾讯文档的部分能力需要 VIP，报 `vip_required` 时按页面提示升级或改用普通文档能力。

## 5. 示例话术

- 「用腾讯会议 skill 约明天下午 3 点跟张三开 30 分钟周会，并把会议号发我。」
- 「查一下我上周的会议录制，把最近一次的转写全文整理成纪要。」
- 「用腾讯文档 skill 新建一个智能表格，列出本周所有会议的议题和负责人。」
- 「把这份本地 markdown 上传成腾讯文档，链接回给我。」

## 6. 排障

| 现象 | 处理 |
|---|---|
| 腾讯会议提示「未配置腾讯会议 Token」 | 管理台「我的密钥 → 腾讯会议 Token」保存后重试 |
| 腾讯会议鉴权失败/Token 失效 | 在 https://meeting.tencent.com/ai-skill 重新获取并覆盖保存 |
| 腾讯文档提示 `mcporter_not_found` | 运行时镜像过旧（应为 0.8.1 预装），联系管理员重建镜像 |
| 腾讯文档 `AUTH_REQUIRED` 链接过期 | 重新发起需求，让 agent 重新生成授权链接 |
| 腾讯文档 `not_authorized` | 尚未完成扫码，完成后再回复「已完成授权」 |
| 角色没有 bash，agent 无法执行脚本 | 管理员在「角色管理」为该角色开启 shell（保持审批策略「每次询问」） |
| 网络超时 | 确认租户容器可出网到上述腾讯域名；当前 egress 白名单尚未强制 |

## 7. 维护者说明（镜像与分发）

- skill 源：工作区 `enterprise/.claude/skills/tencent-docs`、`enterprise/.claude/skills/tencent-meeting-mcp`
  （从上游安装目录复制；`tencent_meeting.py` 增加了一处 hundred-artisans 回退读取 token 文件的分支）。
- 镜像 staging：`scripts/dev/stage-runtime-assets.sh` 的 `SKILLS` allowlist 已包含两个 skill；
  运行时由 `apps/runtime/sync-skills.sh` 按角色列表装入租户 home。
- 角色分发：`scripts/dev/seed-enterprise-roles.py` 会给每个角色追加 `TENCENT_SKILLS`。已有环境重跑该脚本即可
  更新角色能力模板（幂等）。
- 升级 skill：替换工作区技能目录 → 重新构建/分发运行时镜像（`scripts/dev/ship-images.sh`）→ 租户下次访问
  时按镜像指纹自动重建。Token 不受影响（在 home 卷）。
