# dsh-common-remote

给 **DeepSeek Harness（DSH）** 用的手机端 PWA 桥：在 iPhone / Android 手机上以「像聊天 App 一样」和智能体对话。

- 一个智能体一个固定对话：手机列表里是 **DSH**、**小龙虾（OpenClaw）** 这样的智能体卡片，而不是 DSH 的全部会话
- 每个智能体背后是一个**适配器**（DSH / OpenClaw 已实现，后续 OpenCode / Codex / Claude Code 继承同一个基类即可接入），在 DSH 设置页里直接管理，不用手改 JSON
- 通过 Cloudflare 命名隧道暴露到你自己的 HTTPS 域名，可添加到主屏幕、锁屏接收 Web Push
- 插件只监听 `127.0.0.1:3210`，不会绑定 `0.0.0.0`

当前版本 **1.0.0**：稳定版，包含适配器抽象、DSH 0.4 兼容、Android 适配与安全加固。完整变更见 [CHANGELOG.md](CHANGELOG.md)。P7 群聊暂缓，P8 聊天记录待规划。

## 截图

<p align="center">
  <img src="docs/screenshots/pwa-agents.jpg" width="260" alt="手机端智能体列表" />
  <img src="docs/screenshots/pwa-chat.jpg" width="260" alt="手机端聊天界面" />
</p>

左：手机端智能体列表；右：与小龙虾（OpenClaw）对话（截图拍摄于早期壳版本，当前壳为 v27）。

## 功能

| 功能 | 说明 |
|---|---|
| 配对与设备 | 设置页「手机连接」展示离线二维码与 6 位配对码（10 分钟、一次性）；配对失败按 IP 与全局预算限流；设备令牌 32 字节随机，只存 SHA-256；`HttpOnly; Secure; SameSite=Lax` cookie；设置页可随时吊销设备，手机端只能查看/吊销自己 |
| 智能体列表 | `agents` 配置决定手机列表，每个智能体固定映射到一条会话；默认示例为 DSH 一条 + OpenClaw 一条 |
| 适配器抽象 | DSH、OpenClaw 各自继承 `AgentAdapter` 基类，声明 `meta`（名称/说明/`configSchema`/`capabilities`）和 `normalizeConfig`；路由层不写死后端名字 |
| 设置页「智能体」 | DSH「设置 → 手机连接 → 智能体」：列表、可用状态、能力显示；添加 / 编辑 / 测试连接 / 停用 / 启用 / 删除，表单字段由适配器的 `configSchema` 动态生成 |
| 消息 | 文本、流式回复、停止生成、离线 outbox（网络/网关离线等瞬态错误不消耗重试次数，业务失败最多重试 3 次）、手机端待确认消息自动重发与手动重试、未读数 |
| 审批 | 手机与桌面共用 DSH 的 `approval/asked` / `approval/decided`；任一端决定后另一端的卡片会同步；只支持一次性「允许一次 / 拒绝」，不提供长期自动放行 |
| 附件 | 手机 ↔ DSH 支持图片/文件（单文件 ≤ 20 MB，总量 ≤ 200 MB / 200 个；单条消息最多 6 个附件）；不支持 `attachments` 能力的适配器（如小龙虾）手机端自动隐藏附件按钮 |
| Web Push | VAPID 自动生成、推送端点白名单、锁屏推送；DSH 与小龙虾的助手回复都可触发；主屏角标依赖平台 Badging API（iOS 主屏幕支持；Android Chrome 暂不支持） |
| 通道上下文 | 从 PWA 发出的消息只在本轮第一步注入一条「来自手机、请简短回复」的 developer 上下文；桌面消息不注入；文案与开关可在设置页改 |
| PWA 体验 | 独立窗口、深浅色、下拉刷新智能体列表、消息「复制」按钮 + iOS 原生选词、键盘不顶走顶栏、进入聊天贴到最新、右滑返回列表、壳版本更新提示与「更新」按钮；安装引导按平台显示（iOS Safari 文案，Android/桌面支持 `beforeinstallprompt` 时出现「安装到主屏幕」按钮），通知 `badge` 使用单色图标 |
| OpenClaw（小龙虾） | 网关 WebSocket 客户端，协议 4，固定专用会话，历史/发送/实时回复/停止/未读/推送；每个智能体的网关地址/令牌/令牌文件可单独配置（远程网关必须 `wss://`，令牌文件限制在 OpenClaw 目录内） |
| DSH 兼容 | `engines.dsh` 为 `>=0.2.3-0 <0.5.0-0`，已在 DSH `0.4.0-rc.2` 上实测 |

尚未包含：

- **P7 群聊**（暂缓）：建群、把多个智能体拉进同一对话、默认唤醒全员 + `[PASS]` 弃权 + 结构化「对谁/未决点」+ 轮次预算。等元认知能「主动不回复」后再做
- **P8 聊天记录**（待规划）：翻更早的历史、关键词搜索/日期跳转、跨智能体统一时间线
- 小龙虾的**附件发送**与**审批卡**（`exec.approval.*` / `plugin.approval.*`）
- OpenCode / Codex / Claude Code 适配器（框架已就绪，具体适配器待写）
- 语音输入/输出
- 多用户、多租户、多设备已读同步

## 已知限制

- **测试状态**：仓库不包含自动化测试/CI（测试脚本不随包发布）；1.0.0 的回归测试在维护者本地仓库外运行，发布前通过语法检查、依赖审计、回归测试与无头 Chrome 冒烟检查
- **平台验证**：iOS 路径已实测；Android 适配（安装引导、安卓通知小图标、平台通用文案）目前只在无头 Chrome 中验证过渲染，尚未做真机回归
- **OpenClaw**：适配的是网关协议 4，OpenClaw 升级后协议可能变化；当前只支持纯文本，不支持附件与审批
- **DSH 宿主 API**：DSH 仍处于 0.x，插件依赖宿主 `sessionQuery` / 审批 / 附件等接口，宿主升级可能破坏兼容（`engines` 已限制 `>=0.2.3-0 <0.5.0-0`）

## 环境要求

| 项 | 要求 |
|---|---|
| DSH | `>=0.2.3-0 <0.5.0-0`（`0.2.3` 是 WebServer 默认鉴权的下限；已在 0.4.0-rc.2 实测） |
| Node.js | `>=20`（插件自身）；DSH 0.3 自身要求 Node 24.9+，DSH 0.4 要求 Node `^24.22.3 || >=26.13.1` |
| 手机 | iOS 16.4+ 才能用 Web Push，且必须先「添加到主屏幕」；Android 建议用 Chrome（支持安装为 WebAPK 与 Web Push，建议先安装到主屏幕） |
| 公网访问 | 一个接在 Cloudflare 的域名 + `cloudflared` 命名隧道（只在本机用可跳过） |
| OpenClaw（可选） | 本机网关 `ws://127.0.0.1:18789`，token 在 `~/.openclaw/openclaw.json`；远程网关必须 `wss://` |

> 本插件是 DSH 的 bundle，**必须在 DSH 内运行**（依赖宿主的 Cordis 上下文、设置面板与 DSH 会话服务）；即使只接 OpenClaw，也需要一个可用的 DSH 桌面端。

## 从 0.8.x 升级到 1.0.0

- 最低 DSH 版本提升为 `0.2.3`；DSH 0.4 自身要求 Node `^24.22.3 || >=26.13.1`
- 审批只保留「允许一次 / 拒绝」，「本会话允许」已移除
- OpenClaw 远程网关必须 `wss://`（本机回环仍可用 `ws://`）；带凭据的 URL 会被拒绝，`tokenFile` 必须位于 OpenClaw 目录内
- 设置页智能体编辑支持「清除已保存的令牌」；更改网关地址/令牌文件后需要重新填写令牌
- PWA 壳升级到 **v27**，手机端打开后点一次「更新」
- 运行时依赖 `ws` 已升级到 `8.23.4`（修复 High 级 DoS 公告）

## 安装

### 方式一：DSH CLI（推荐）

从 GitHub Release 安装预打包的压缩包：

```powershell
dsh plugin --profile desktop add https://github.com/Data-GenploriX/dsh-common-remote/releases/download/v1.0.0/dsh-common-remote-1.0.0.tgz
dsh plugin --profile desktop list --depth 0
```

或者从本地源码目录安装（开发用）：

```powershell
dsh plugin --profile desktop add "D:\path\to\dsh-common-remote"
dsh plugin --profile desktop list --depth 0
```

安装后重启 DSH。若列表里没有该 bundle，检查 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 的
`dsh.profile.bundles` 是否包含 `dsh-common-remote`。

### 方式二：设置页

DSH → **设置 → 插件 → 添加插件**，填插件目录的绝对路径，安装后重启。

### 验证

```powershell
curl.exe http://127.0.0.1:3210/api/health
```

返回：

```json
{"ok":true,"service":"dsh-common-remote","version":"1.0.0","serverTime":...}
```

DSH 设置里应出现 **手机连接** 面板（智能体、二维码、配对码、服务地址、设备列表、推送测试、通道上下文开关）。

## 使用方法

### 1. 接入智能体（在 DSH 设置里）

打开 **DSH → 设置 → 手机连接 → 智能体**：

- 列表显示每个智能体的名称、类型、会话 id、可用状态和能力（流式 / 审批 / 附件 / 推送）
- 点击 **＋ 添加智能体**：先选「适配器类型」，表单会按该类型自动生成；填完可先点「测试连接」，再点「保存」
- 编辑、停用/启用、删除都在同一张卡片上；删除需要二次确认
- 保存后手机 PWA 下拉刷新列表即可看到

添加 **DSH** 智能体需要的字段：

| 字段 | 说明 |
|---|---|
| 显示名称 | 手机列表和标题显示的名字，例如「DSH」 |
| ID | 小写字母/数字/下划线/连字符，例如 `dsh`，保存后不可改 |
| DSH 会话 ID | 形如 `session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`，必须是 DSH 里存在、未归档的顶层会话 |

添加 **小龙虾（OpenClaw）** 智能体需要的字段：

| 字段 | 说明 |
|---|---|
| 显示名称 | 例如「小龙虾」 |
| ID | 例如 `openclaw` |
| OpenClaw 会话 Key | 该智能体的固定会话，例如 `agent:main:webchat:direct:dsh-common-remote`；不存在时首次发送会自动创建。不要复用微信 DM 的会话 key |
| 网关地址（可选） | 默认从令牌文件读 `gateway.port` 拼 `ws://127.0.0.1:<port>`；本机回环可用 `ws://`，远程网关必须 `wss://`，不允许 URL 内嵌凭据 |
| 令牌文件（可选） | 默认 `~/.openclaw/openclaw.json`，必须位于 OpenClaw 目录内（可用 `OPENCLAW_HOME` 指定该目录） |
| 令牌字段路径（可选） | 默认 `gateway.auth.token` |
| 令牌（可选） | 直接填时优先于令牌文件；接口不会回显已保存的令牌，留空保持原值；编辑时勾选「清除已保存的令牌」可删除已存值 |

> 一个智能体 = 一个适配器实例 + 一条固定会话。停用某个智能体只是保留配置、不让它出现在手机列表；删除会从配置里移除。

### 2. 让手机能访问：Cloudflare 命名隧道

1. 域名接入 Cloudflare（免费套餐），把 NS 改到 Cloudflare
2. 登录并建命名隧道：

```powershell
cloudflared tunnel login
cloudflared tunnel create dsh-chat
cloudflared tunnel route dns dsh-chat chat.example.com
```

3. `~/.cloudflared/config.yml`：

```yaml
tunnel: dsh-chat
credentials-file: C:\Users\<you>\.cloudflared\<tunnel-id>.json
ingress:
  - hostname: chat.example.com
    service: http://127.0.0.1:3210
  - service: http_status:404
```

4. 运行 `cloudflared tunnel run dsh-chat`
5. 在 DSH 设置页「公网隧道域名」填 `chat.example.com`（不要带 `https://` 或路径），保存

说明：

- 只有请求来自 127.0.0.1、Host 等于 `publicHost` 且带 Cloudflare `CF-Ray` 头时才信任 `CF-Connecting-IP`；其它本机反向代理必须自行清除客户端传来的 `CF-*` 头
- Cloudflare 终止 TLS，明文对 Cloudflare 可见（本插件只监听回环）
- 每次更换域名，PWA 的 Web Push 订阅都会失效，需要重新配对和订阅
- 长期使用建议做成开机自启（Windows 计划任务 / 服务）。如果计划任务直接跑 `cmd.exe` 会弹黑框，可用 `wscript` 跑一个 `Shell.Run "...", 0, False` 的 VBS 隐藏启动
- 临时 `*.trycloudflare.com` 隧道地址会变，不适合长期使用

### 3. 手机配对

1. 设置页「手机连接」显示二维码 / 6 位配对码；用手机相机扫码，或打开 `https://<publicHost>` 手动输码
2. 配对成功后回到列表：一张卡一个智能体（如 **DSH**、**小龙虾**）
3. 添加到主屏幕：iOS 在 Safari 里「分享 → 添加到主屏幕」；Android Chrome 在右上角菜单（⋮）里选「安装应用」或「添加到主屏幕」。页面出现安装引导时，也可直接点「安装到主屏幕」（Chrome 支持 `beforeinstallprompt` 时显示该按钮）
4. 在 PWA 里打开「通知」→「开启通知」：iOS 必须先添加到主屏幕且需在主屏 App 内点按；Android Chrome 直接点「开启通知」并在系统弹窗允许即可（建议先安装到主屏幕）

### 4. 日常使用

- 进入对话：消息流式出现；生成中可点「停止」
- 输入框左边 **＋** 选图片/文件（仅声明了 `attachments` 能力的适配器，例如 DSH；小龙虾会自动隐藏这个按钮），上传后发送
- 消息下方的时间旁有「复制」（整条复制）；iOS 上也支持长按气泡用系统选词/复制
- 列表页下拉刷新；右上角「更新」拉新壳并在 Service Worker 中重建离线壳缓存（不会清空后留下白屏）
- 需要审批时消息流里出现卡片：允许一次 / 拒绝（不提供本会话长期自动放行；默认 120 秒超时按拒绝处理）
- 锁屏/后台时助手回复会推送；打开 App 后自动拉取未读
- 发送失败的消息按指数退避重试 3 次；停网/重启后由服务端 outbox 恢复；手机端未确认的消息会本地暂存并在重连后自动重发，超时可手动「重试」

### 5. 审批同步

- 手机的审批卡与桌面的回答者同时竞争；桌面端先等 `phoneApprovalGraceMs`（手机在前台时）
- 并发审批按 DSH 的 `callId` 精确认领 `approval/asked`，无法唯一关联时直接交给桌面处理，避免把 B 工具的结果错给 A 工具
- 任何一端决定后，DSH 写入 `approval/decided`；插件在存在 pending 审批时每秒扫描会话事件（末尾 500 条），发现决定就调用 `settleApproval` 并**广播** `message.done`，所有打开该会话的设备更新卡片
- 手机点了之后桌面卡片是否立即消失取决于 DSH GUI；插件这边会把结果返回给 DSH 并记录 decided

### 6. Android 说明

- 建议使用 **Chrome**（需 HTTPS 域名）；其它浏览器（Samsung Internet、Firefox 等）未专门测试
- Web Push 走 FCM（`fcm.googleapis.com` 已在白名单里）：需允许 PWA 通知权限，并在系统设置里允许 Chrome / 安装后的 DSH 应用发通知
- 页面会在 Android Chrome 上显示安装引导；浏览器还没触发安装事件时，按文案去菜单里安装即可
- 主屏未读角标依赖 `navigator.setAppBadge()`，**Android Chrome 目前不支持**；未读数仍会显示在 PWA 列表和通知里
- 选择附件走系统文件/图片选择器（可选相机或相册），没有单独的相机按钮
- 硬件返回键/返回手势通过 `popstate` 回到智能体列表，右滑返回同样可用

## 配置

配置文件：`$DSH_HOME/remote/config.json`（默认 `~/.dsh/remote/config.json`，首次启动自动生成，权限 0600）。
一般用设置页即可；下面是字段参考：

| 字段 | 默认 | 说明 |
|---|---|---|
| `publicHost` | `""` | Cloudflare 隧道域名，例如 `chat.example.com` |
| `notifyMode` | `summary` | 推送内容：`summary` 带摘要，`none` 不显示正文 |
| `notifyAssistant` / `notifyApproval` / `notifySchedule` | `true` | 助手回复 / 审批 / 定时任务的推送开关 |
| `pushAllowedHosts` | FCM / Apple / WNS / Mozilla | 允许订阅的推送服务 host，支持 `*.example.com` 通配；列表外端点返回 `400 PUSH_ENDPOINT_NOT_ALLOWED` |
| `contextInjection` | `true` | 是否对 PWA 触发的一轮注入通道上下文 |
| `contextText` | 见示例 | 注入文案（≤ 800 字符） |
| `phoneApprovalGraceMs` | `4000` | 手机在线且前台时，桌面回答者等待手机的提前量（毫秒，0 关闭） |
| `agents` | DSH + 小龙虾各一条 | 手机端展示的智能体列表，详见下节 |

示例见 `examples/config.example.json`。

### agents

每项：`{ "id": "dsh", "name": "DSH", "type": "dsh", "config": { "sessionId": "session-<uuid>" } }`

- `type` 是适配器类型（目前 `dsh` / `openclaw`）；`config` 的字段由该适配器的 `configSchema` 定义
- `id`：`[a-z0-9][a-z0-9_-]{0,39}`；`name`：≤60 字符
- 每个智能体固定一条会话，`config.sessionId` 就是那一条：
  - `dsh`：DSH 会话 id（`session-...`），必须是你在 DSH 里存在、未归档的那条
  - `openclaw`：OpenClaw 会话 key，例如 `agent:main:webchat:direct:dsh-common-remote`；不存在时首次发送会自动 `sessions.create`
- `openclaw` 额外可选字段：`url`（默认 `ws://127.0.0.1:<port>`；远程必须 `wss://`，不允许 URL 内嵌凭据）、`tokenFile`（默认 `~/.openclaw/openclaw.json`，必须位于 OpenClaw 目录内）、`tokenPath`（默认 `gateway.auth.token`）、`token`（直接填，优先于文件；接口不会回显）
- 可选 `disabled: true` 停用某个智能体（保留配置，不出现在手机列表）
- 旧的 `backend` + 顶层 `sessionId` 写法会在加载时自动迁移成 `type` + `config`
- 手机只显示这里列出的智能体；默认值只是开发者的示例会话，换了机器请在设置页改

## 适配器（如何新增一个后端）

```
lib/adapters/
  base.js       AgentAdapter 基类：统一接口 + configSchema/capabilities 约定
  registry.js   类型 → 适配器类 的注册表
  dsh.js        DSH 适配器
  openclaw.js   OpenClaw 适配器
```

新增一个适配器（例如 OpenCode / Codex / Claude Code）：

1. 在 `lib/adapters/` 新建文件，`class XxxAdapter extends AgentAdapter`，声明：
   - `static type = "opencode"`
   - `static meta = { name, description, configSchema, capabilities }`
   - `static normalizeConfig(config)`（校验并返回规范化配置，非法返回 `null`）
2. 实现 `available / canSend / listThreads / getThread / getMessages / sendUserMessage / cancel`（可选 `start / stop / testConnection`；外部推送通过 `this.onMessage(threadId, message)` / `this.onRunState(threadId, state)` 发给路由层）
3. 在 `lib/adapters/registry.js` 的映射里加一行
4. 在 README 补该适配器的 `configSchema` 字段说明

`configSchema` 字段格式：`{ key, label, type: "text" | "password", required, placeholder, help }`；设置页按它生成表单。
`capabilities` 用布尔对象声明，例如 `{ text: true, streaming: true, approvals: true, attachments: true, push: true }`；没有的能力手机端会相应隐藏（如附件按钮）。

`BackendRouter`、配置校验、设置页表单、手机列表都不需要改。

### 现有适配器细节

**DSH**：调用宿主 `sessionQuery` / `sessionProjections` / `agents` 服务，实现历史折叠、流式回复、审批、附件、取消与 resume；审批桥接在 `thread-service.js` 的 `approval/request` 钩子里。

**OpenClaw（小龙虾）**：

- 每个 `type: "openclaw"` 的智能体都有自己的连接配置；缺省时读取 `~/.openclaw/openclaw.json` 的 `gateway.auth.token` 与 `gateway.port`（默认 18789），也可用环境变量 `OPENCLAW_HOME` 指定目录
- 可在智能体表单里填 `url`、`tokenFile`、`tokenPath`、`token`，支持连接多个 OpenClaw 实例或远程网关（本机回环 `ws://`，远程 `wss://`）；令牌文件必须在 OpenClaw 目录内
- 握手：`connect.challenge` 事件 → `connect`（`gateway-client` / `backend` / operator read+write）
- 方法：`sessions.describe` / `create` / `preview` / `send` / `abort` / `messages.subscribe`
- **必须先 `messages.subscribe` 再 `send`**，否则助手的 `session.message` 会丢
- 历史优先直接读会话文件 `agents/<agent>/sessions/<sessionId>.jsonl` 以保留真实时间戳；读不到时回退 `sessions.preview`（无时间）
- 只展示/发送 `user` 与 `assistant` 角色，`toolResult` 行会被过滤
- 当前只支持纯文本（capabilities 里没有 `attachments` / `approvals`）

## 数据与文件

运行时数据全部在 `$DSH_HOME/remote/`（默认 `~/.dsh/remote/`）：

| 文件 | 内容 |
|---|---|
| `state.json` | 配对状态、已用配对码、设备（只存 token 哈希） |
| `config.json` | 上表配置 |
| `vapid.json` | 自动生成的 VAPID 密钥对（勿提交、勿泄露） |
| `push-subscriptions.json` | 浏览器推送订阅 |
| `unread.json` | 未读数 |
| `outbox.jsonl` | 离线发送队列 |
| `attachments/` | 本地附件（入站/出站） |

插件包的「文件」清单只包含 `lib/`、`public/`、`scripts/`、`examples/`、文档与 `cordis.patch.yml`；运行时状态不在包内。

## 安全与隐私

- 只监听回环；公网流量只经过 Cloudflare 隧道；PWA API 校验 `Origin` / `Sec-Fetch-Site` 与 `Host`，拒绝跨站和非法 Host
- 设备令牌只在 `state.json` 里保存 SHA-256；API/日志不返回明文令牌；启动日志不再打印配对码
- 手机端只能查看/吊销自己的设备；管理设备请用 DSH 设置页
- 配对码 6 位、一次性、10 分钟过期；失败同时按 IP 与全局预算限流
- 设置页 `/remote/api/*` 路由显式要求 DSH 登录（`auth: "required"`），且 `engines.dsh` 下限为 `0.2.3`（更早版本 WebServer 没有默认鉴权）
- 智能体配置里的 `token` 不会由设置接口回显（返回空字符串 + `hasToken`）；编辑时留空会保留已存值（仅在连接来源未变时），更改网关地址/令牌文件后必须重新填写，也可勾选清除
- 附件配额在提交临界区校验，并发上传不能突破总量上限；单条消息最多 6 个附件
- 运行时依赖通过 `npm audit --omit=dev` 检查，1.0.0 发布时为 **0 漏洞**（`ws >= 8.23.4`）
- 附件与消息队列都在 `$DSH_HOME/remote/`；仓库里不应出现任何状态文件、VAPID 私钥、隧道凭据（见 `.gitignore` 与 `SECURITY.md`）

## 开发与调试

```powershell
# 语法检查
Get-ChildItem lib,public,scripts -Recurse -Filter *.js | ForEach-Object { node --check $_.FullName }
Get-ChildItem scripts -Filter *.mjs | ForEach-Object { node --check $_.FullName }

# 打包检查
npm pack --dry-run --json

# 依赖审计（应为 0 vulnerabilities）
npm audit --omit=dev
```

- `lib/` 改动后需要重启 DSH 才生效；`public/` 静态文件按请求实时读盘，但手机要等 Service Worker 缓存更新
- 更新前端壳时同步改 `public/version.txt`、`public/app.js` 的 `SHELL_VERSION`、`public/sw.js` 的 `CACHE_NAME`
- 开发时可以不用重装：把 profile 里的依赖改成 `link:D:/path/to/dsh-common-remote`
- 运行数据都在 `$DSH_HOME/remote/`，不会写进包目录

## 协议摘要

- HTTP（`127.0.0.1:3210`）：`/`、`/pair`、`/manifest*.webmanifest`、`/sw.js`、`/app.js`、`/styles.css`、`/version.txt`、图标；`POST /api/pair`；`GET /api/devices`（仅返回自己的设备）；`POST /api/devices/:id/revoke`（仅能吊销自己）；`GET /api/me`、`/api/health`；附件上传/下载 `/api/attachments*`；推送 `/api/push/*`；DSH 设置页同源接口 `/remote/api/status`、`/remote/api/config`、`/remote/api/adapters`、`/remote/api/agents*` 等
- WebSocket `/ws`（设备 cookie 认证）：上行 `hello`、`visibility`、`threads.list`、`thread.open`、`send`、`cancel`、`approval.decide`、`ping`；下行 `threads`、`thread.updated`（`history:true` 带历史、`messages` 用于增量/审批更新）、`message.delta`、`message.done`、`message.error`、`presence`、`error`
- 协议版本 5；`threads` 每行带 `agentId`/`agentName`/`type`/`typeName`/`capabilities`（能力数组，例如 `["text","streaming","approvals","attachments","push"]`），`title` 显示智能体名；`replying`、`unread` 随行更新
- 所有适配器的 thread 共用同一套 WebSocket 协议，由 `BackendRouter` 按 `agents[].config.sessionId` 路由到对应的适配器实例；未配置的会话返回 `THREAD_NOT_FOUND`

设置接口（同源，需 DSH 登录态；每条路由显式 `auth: "required"`）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/remote/api/status` | 状态、配置（token 已掩码）、智能体列表、适配器类型 |
| GET/POST | `/remote/api/config` | 通用配置读写 |
| GET | `/remote/api/adapters` | 适配器类型 + `configSchema` + capabilities |
| GET/POST | `/remote/api/agents` | 列出 / 保存（新增或按 id 更新）智能体 |
| POST | `/remote/api/agents/delete` | 删除智能体 |
| POST | `/remote/api/agents/toggle` | 停用 / 启用 |
| POST | `/remote/api/agents/test` | 用未保存的配置测试连接 |

## 排障

| 现象 | 检查 |
|---|---|
| `127.0.0.1:3210` 连不上 | DSH 日志里有没有 `[dsh-common-remote] PWA server listening`；端口被占用会写 `EADDRINUSE` |
| 设置页没有「手机连接」 | 插件是否装进当前 profile 并重启；`dsh.client.inject` 是否包含 settings/slots |
| 配对 401 / 429 | 码过期或已用，到设置页刷新；连续失败 5 次同 IP 限流 60 秒；全局失败预算触发时也会短暂 429 并轮换码 |
| 配对成功却回到配对页 | 浏览器没保存 `Secure` cookie；用 HTTPS 域名，或本机 `http://127.0.0.1` |
| 列表里没有 DSH / 小龙虾 | 在「设置 → 手机连接 → 智能体」看状态是否可用；DSH 会话是否存在未归档；小龙虾网关是否可达；是否被停用 |
| 发消息一直排队 | 看「智能体」里对应适配器是否可用；`outbox.jsonl` 里的状态；宿主/OpenClaw 恢复后自动重试，手机端未确认消息重连后自动重发 |
| 审批卡不出现 | 必须先在手机打开该会话；手机端不订阅、并发审批无法按 `callId` 精确关联，或请求不带 callId 时插件直接 `next()` 交给桌面 |
| 手机端审批后桌面卡片还在 | DSH GUI 是否消费 `approval/decided`；插件已广播并写回 DSH |
| 附件 413 / `ATTACHMENT_NOT_FOUND` | 单文件 >20MB 或总量 >200MB；附件已过期/被清理 |
| 小龙虾收不到文件 | 当前只支持纯文本，手机端已隐藏附件按钮 |
| 手机没有通知 | 必须 HTTPS；iOS 先添加到主屏幕；在 PWA 里点「开启通知」（需用户手势）；推送端点需在白名单；Android 还需允许系统通知权限（Chrome / 安装后的 DSH） |
| Android 没有「安装到主屏幕」按钮 | Chrome 需 HTTPS 且 manifest/SW 正常；`beforeinstallprompt` 只在满足安装条件时触发，否则用 Chrome 菜单「安装应用」或「添加到主屏幕」 |
| Android 点「开启通知」无反应 | 检查 HTTPS、浏览器通知权限以及系统设置里 Chrome / DSH 的通知开关；建议先安装到主屏幕 |
| Android 主屏没有未读角标 | Android Chrome 不支持 Badging API；未读数仍在 PWA 列表与通知里 |
| 推送 404/410 | 浏览器订阅过期，插件自动删除；PWA 点「重新订阅」 |
| 二维码是 127.0.0.1 | 未配置 `publicHost`；先配好隧道域名 |
| 隧道打开 502 | `cloudflared` 是否在跑；日志里是否有 QUIC 断连；ingress 是否为 `http://127.0.0.1:3210`；必要时 `--protocol http2` |
| 弹黑框 | 计划任务不要直接跑 `cmd.exe`，用 `wscript` + VBS 隐藏窗口，或注册为 Windows 服务 |
| 消息复制不了 | 壳版本需 ≥ v23（气泡可原生选词 + 消息下方「复制」按钮） |
| 改了 public 但手机没变 | Service Worker 缓存：点「更新」或改版本号让旧壳自动重载 |

## 文件结构

| 路径 | 作用 |
|---|---|
| `lib/index.js` | Cordis host 入口，装配状态、配对、HTTP/WS、outbox、thread service、适配器 |
| `lib/config.js` | `config.json` 读写与校验（含 `agents`、`phoneApprovalGraceMs`） |
| `lib/store.js` / `lib/pairing.js` | 配对状态、设备、失败限流 |
| `lib/http-server.js` | `127.0.0.1:3210` 的 HTTP/静态/配对/设备/附件/推送 API |
| `lib/ws-hub.js` | `/ws` 握手、协议分发、广播、订阅 |
| `lib/backend-router.js` | 按 `agents` 构建适配器实例并按会话路由；不写死任何后端名字 |
| `lib/adapters/base.js` / `registry.js` | `AgentAdapter` 基类与类型注册表（元信息、configSchema、capabilities） |
| `lib/adapters/dsh.js` | DSH 适配器：会话查询/历史/发送/取消/resume |
| `lib/adapters/openclaw.js` | OpenClaw 适配器：网关 WS 客户端（P6），连接参数来自该智能体的 config |
| `lib/thread-service.js` | 流式、线程串行、历史、审批桥接与同步、未读、外部消息推送 |
| `lib/outbox.js` / `lib/attachments.js` / `lib/unread.js` / `lib/push.js` | 离线队列、附件、未读、Web Push |
| `lib/messages.js` / `lib/settings-api.js` / `lib/util.js` | 消息构造与 ID、设置页同源接口、工具 |
| `lib/client.js` | 设置页「手机连接」客户端（智能体管理、二维码、设备、通知、通道上下文） |
| `public/` | PWA：`index.html`、`styles.css`、`app.js`、`sw.js`、`version.txt`、manifest、图标 |
| `scripts/` | `make-icons.mjs`（生成 PWA 图标） |
| `examples/config.example.json` | 配置示例 |
| `README.md` · `CHANGELOG.md` · `SECURITY.md` · `LICENSE` | 文档 |

## 第三方与许可

- 二维码编码器：内联自 [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator)（Kazuhiko Arase，MIT），不联网、不引 CDN
- 运行时依赖：`busboy ^1.6.0`、`web-push ^3.6.7`、`ws ^8.23.4`
- 许可证：MIT（见 `LICENSE`）
