# Bark Notify for Alma

把 [Alma](https://alma.now) 的状态通过 [Bark](https://bark.day.app) 推送到 iPhone：

- **回复完成** —— 一轮对话结束、模型给出最终回复时
- **待回答问题** —— Alma 用 `AskUserQuestion` 问你选哪个
- **待审批** —— 有工具调用（Bash 等）等你批准

> 为什么需要它：自建 Alma relay 没有官方 APNs 签名密钥，没法给官方 iOS App 发系统推送。
> Bark 是一条独立通道，绕开 relay 与 APNs，也不需要 Apple 开发者账号。

## 安装

### 方式一：从 GitHub 安装（Alma 内置）

Settings → Plugins → Install → GitHub URL，填入本仓库地址即可。

### 方式二：手动放进插件目录

```bash
git clone https://github.com/bluenight91/alma-bark-notify.git \
  ~/.config/alma/plugins/bark-notify
```

然后在 Alma 里：Settings → Plugins → 刷新（Refresh），启用 **Bark 手机通知**。

## 配置

### 1. 填服务器与设备 Key

两种方式任选：

**图形界面**（推荐）：在 Alma 里运行命令 **「Bark: 设置服务器与设备 Key」**，依次输入：

| 字段 | 说明 |
| --- | --- |
| 服务器地址 | 官方 `https://api.day.app`，或自建的 `https://bark.example.com` |
| Device Key | Bark App 首页显示的那串 key |

**命令行**（脚本化）：

```bash
curl -s -X POST http://127.0.0.1:23001/api/plugins/execute-command \
  -H 'Content-Type: application/json' \
  -d '{"commandId":"bark-notify.barkNotify.configure","args":["https://api.day.app","<device-key>"]}'
```

设备 Key 存在插件自己的加密存储里（`plugin-storage/bark-notify/secrets.json`），不会写进设置或代码。

### 2. 测试

运行命令 **「Bark: 发送测试推送」**，或：

```bash
curl -s -X POST http://127.0.0.1:23001/api/plugins/execute-command \
  -H 'Content-Type: application/json' \
  -d '{"commandId":"bark-notify.barkNotify.test","args":[]}'
```

返回 `{"ok":true}` 且手机收到，就通了。

## 可配置项

全部在 **Settings → Plugins → Bark 手机通知** 里改，改完即时生效（轮询间隔会自动重建定时器）。

### 开关

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `barkNotify.enabled` | `true` | 总开关 |
| `barkNotify.notifyReplies` | `true` | 回复完成时推送 |
| `barkNotify.notifyQuestions` | `true` | 待回答问题时推送 |
| `barkNotify.notifyApprovals` | `true` | 待审批时推送 |
| `barkNotify.onlyWhenAway` | `true` | 仅当你不在电脑前时推送；关掉则一律推 |

### 何时算「不在电脑前」

`onlyWhenAway: true` 时，满足任一条件就推：

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `barkNotify.idleSeconds` | `60` | 键鼠闲置超过这么多秒（macOS `HIDIdleTime`） |
| `barkNotify.phoneRecentSeconds` | `120` | 手机最近这么多秒内与电脑通信过 |
| `barkNotify.phoneSendWindowSeconds` | `20` | 发消息时手机在这么多秒内有请求 → 标记为「手机发起的一轮」 |
| `barkNotify.turnTtlMinutes` | `60` | 这个标记的有效期（分钟）；这一轮结束前一直有效，哪怕人回到电脑前 |

### Bark 推送参数

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `barkNotify.server` | `https://api.day.app` | Bark 服务器地址 |
| `barkNotify.group` | `Alma` | 通知分组（iOS 通知中心按组折叠），留空不分 |
| `barkNotify.levelReply` | `active` | 回复完成的 Bark level |
| `barkNotify.levelUrgent` | `timeSensitive` | 待回答 / 待审批的 Bark level（可穿透专注模式） |
| `barkNotify.sound` | 空 | 铃声名，如 `minuet`、`bell`、`alarm` |
| `barkNotify.icon` | 空 | 图标 URL（iOS 15+） |
| `barkNotify.urlTemplate` | `alma://thread/{threadId}` | 点击通知跳转的 URL 模板，留空则不可点 |

### 文案模板

所有文案都可用变量拼，**变量留空会自动收拾掉多余的分隔符**（比如 `{header}` 为空时 `{header} — {question}` 只输出问题）。

| 配置项 | 默认 | 可用变量 |
| --- | --- | --- |
| `barkNotify.replyTitle` | `{thread}` | `{thread}` `{threadId}` `{model}` `{provider}` |
| `barkNotify.replyBody` | `{content}` | `{content}` `{thread}` `{threadId}` `{model}` `{provider}` |
| `barkNotify.questionTitle` | `{thread}` | `{thread}` `{threadId}` `{count}` |
| `barkNotify.questionBody` | `{header} — {question}` | `{header}` `{question}` `{thread}` `{threadId}` `{count}` |
| `barkNotify.approvalTitle` | `{thread}` | `{thread}` `{threadId}` |
| `barkNotify.approvalBody` | `{title} — {message}` | `{title}` `{message}` `{thread}` `{threadId}` |
| `barkNotify.testTitle` | `Alma 测试推送` | — |
| `barkNotify.testBody` | `如果你收到这条，说明 Bark 通道已通。` | — |

**示例**：想让标题带 emoji 和线程名，正文只显示回复前 140 字：

```json
{
  "barkNotify.replyTitle": "💬 {thread}",
  "barkNotify.replyBody": "{content}"
}
```

### 其他

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `barkNotify.pollSeconds` | `3` | 轮询待回答 / 待审批的间隔（秒） |
| `barkNotify.previewLength` | `140` | 回复正文预览最大字数 |

## 命令

| 命令 | 作用 |
| --- | --- |
| `bark-notify.barkNotify.setup` | 弹窗设置服务器地址 + Device Key |
| `bark-notify.barkNotify.configure` | 非交互写入，参数 `[server, key]` |
| `bark-notify.barkNotify.test` | 发一条测试推送 |

## 工作原理

```
Alma 桌面端
  ├─ chat.message.didReceive ──▶ 回复完成 ──┐
  ├─ 每 3s GET /api/handoff/user-questions ─┤──▶ 判断「该不该推」──▶ POST <bark-server>/push
  └─ 每 3s GET /api/handoff/tool-approvals ─┘
```

- 待回答 / 待审批靠轮询本地 API，**只推新出现的**（首次轮询只登记不补推，已处理的自动从去重表移除）。
- 「该不该推」的三条判据见上面表格；都不满足时不推，避免你在电脑前被手机吵。
- 只用了 Alma 的插件 API（`context.events` / `context.settings` / `context.storage.secrets` / `context.commands`），没有额外依赖，**不需要 `npm install`**。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `notifications` | 在 Alma 里弹操作结果提示 |
| `chat:read` | 读取线程标题，用作推送标题 |
| `settings:write` | 命令里写入服务器地址 |
| `shell:execute` | 调 `ioreg` 读 macOS 键鼠闲置时间 |
| `network:fetch` `network:localhost` | 调 Bark 与本地 Alma API |

## 已知限制

- **只在 macOS 上能判断「人是否在电脑前」**：闲置时间靠 `ioreg`。其他平台会一直返回 0（视为在用），此时只能靠「手机发起的一轮」和手机活跃度判断，建议把 `onlyWhenAway` 关掉。
- **手机活跃度可能误判**：手机 App 在后台也会偶尔与中继通信，`phoneRecentSeconds` 可能因此命中。发现人在电脑前也被推，就把它调小（如 `30`）或干脆关掉 `onlyWhenAway` 之外的这条判据。
- 回复正文会截断到 `previewLength` 字，完整内容还是要点开通知跳回 Alma 看。

## License

MIT
