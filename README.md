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

### 0. Key 放哪里（先看这个）

插件有三样敏感值：**Device Key**、**加密 KEY**、**加密 IV**。它们有两条存放路径：

| 路径 | 怎么填 | 安全性 | 面板里看得到吗 |
| --- | --- | --- | --- |
| **加密存储 `storage.secrets`（推荐）** | 用命令写入（见下） | 加密保存在 `plugin-storage/bark-notify/secrets.json` | 看不到（这是好事） |
| 设置面板字段 | 直接在 Settings → Plugins 里填 | 明文存在 Alma 的插件设置里 | 看得到 |

**推荐做法：设置面板里这三个字段全部留空，用命令把值写进 `storage.secrets`。**
运行时优先用面板里的值；面板留空就自动用加密存储里的值。

#### 怎么运行插件命令（第一次用看这里）

Alma 的插件命令**不在设置页面里**，而是在**命令面板**：

1. 在 Alma 里按 **Cmd+K**（Windows/Linux 是 Ctrl+K），或点侧边栏顶部的 **Search**
2. 在弹出的框里输入 `bark`
3. 结果里有一个 **「Plugin commands」** 分组，下面就是本插件的命令：
   - `Bark: 设置服务器与设备 Key`
   - `Bark: 设置推送加密`
   - `Bark: 发送测试推送`
   - `Bark: 把面板里的 Key 搬进加密存储`
4. 回车执行。带输入框的命令会依次弹窗问你（服务器地址、Device Key、算法、Key、IV…），
   按提示填完即可，**不需要记参数**。

> 想快一点的话，也可以在设置页里直接把 key 填进面板字段——代价是明文保存。

#### `storage.secrets` 到底存在哪

它是 Alma 插件 API 的加密存储（`context.storage.secrets`），落盘位置：

```
~/Library/Application Support/alma/plugin-storage/bark-notify/secrets.json
```

- 文件是 `{"format":"alma-safestorage-v1","data":"…"}` 的密文结构，**内容已加密**，
  用文本编辑器打开看不到 key 明文
- 文件权限 600，只有你自己的账户能读
- 键名：`barkServer`、`barkKey`、`barkEncryptKey`、`barkEncryptIv`
- 不要手工编辑这个文件——用上面的命令写

#### 手动写入 `storage.secrets`

Alma 没有「直接写 secret」的 HTTP 接口，必须通过插件命令调
`context.storage.secrets.set(...)`。所以有两条可执行的路径：

**A. 命令面板（图形）** —— 见上，Cmd+K 输入 `bark`：

| 命令 | 写入的 secret 键 |
| --- | --- |
| `Bark: 设置服务器与设备 Key` | `barkServer`、`barkKey` |
| `Bark: 设置推送加密` | `barkEncryptKey`、`barkEncryptIv` |

**B. 命令行（脚本化）** —— 调 Alma 的本地 API：

```bash
BASE=http://127.0.0.1:23001

# Device Key → secret 键 barkKey
curl -s -X POST "$BASE/api/plugins/execute-command" \
  -H 'Content-Type: application/json' \
  -d '{"commandId":"bark-notify.barkNotify.configure","args":["https://api.day.app","<device-key>"]}'

# 加密配置 → secret 键 barkEncryptKey / barkEncryptIv
# 第 5 个参数是 IV，留空则每次推送随机生成（推荐）
curl -s -X POST "$BASE/api/plugins/execute-command" \
  -H 'Content-Type: application/json' \
  -d '{"commandId":"bark-notify.barkNotify.encryption","args":["AES256","CBC","pkcs7","<32位KEY>"]}'
```

**如果你已经在设置面板里填过明文**，运行一次
**「Bark: 把面板里的 Key 搬进加密存储」**（`barkNotify.migrateSecrets`）：
它把面板里的 `deviceKey` / `encryptKey` / `encryptIv` 复制进 `storage.secrets`，
然后把面板字段清空。之后 key 就只存在加密存储里了。

对应的 secret 键名（排查时用）：

| 用途 | secret 键 | 设置面板字段（可留空） |
| --- | --- | --- |
| Device Key | `barkKey` | `barkNotify.deviceKey` |
| 加密 KEY | `barkEncryptKey` | `barkNotify.encryptKey` |
| 加密 IV | `barkEncryptIv` | `barkNotify.encryptIv` |
| 服务器 | `barkServer` | `barkNotify.server` |

### 1. 填服务器与设备 Key

**推荐**：用命令 **「Bark: 设置服务器与设备 Key」**，或上面 B 里的 curl。
服务器地址也会写进设置面板的 `Server` 字段（它不是密钥，明文无妨）。

**不想用命令**：直接在 Settings → Plugins → Bark 手机通知 里填 `Server` 和 `Device Key`。
代价是 Device Key 会以明文存在 Alma 的设置里。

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

## 推送加密

Bark 官方支持端到端加密：推送内容在离开这台电脑前就用你设定的密钥加密，
Bark 服务器和 Apple APNs 都只能看到密文。开启后，本插件按 Bark 官方协议
（`ciphertext` + `iv`）发送，**默认关闭，关闭时行为与旧版完全一致（明文推送）**。

### 在 Bark App 里设置

1. 打开 Bark App 首页 →「推送加密」→ 加密设置
2. 选择算法（AES128 / AES192 / AES256）、模式（CBC / ECB / GCM）、填充（pkcs7）
3. 填写 KEY（长度必须匹配：AES128 = 16 位，AES192 = 24 位，AES256 = 32 位）
4. 保存

> IV 长度由模式决定：CBC 需要 16 位，GCM 需要 12 位，ECB 不用 IV。
> **IV 可以留空（推荐）**：Bark App 解密时以请求里带的 `iv` 为准
> （官方 `CiphertextProcessor` 里就是 `if let iv { fields.iv = iv }`），
> 留空时本插件每次推送随机生成一个 IV 并随请求发送，所以不需要和 App 里保存的 IV 对齐。
> 只有想用固定 IV 时才填满对应位数。

### 在插件里开启

**方式一：图形界面** —— 运行命令 **「Bark: 设置推送加密」**，按提示依次选择
算法 / 模式 / 填充，再填入 KEY（IV 可留空）。保存后自动开启 `barkNotify.encryptEnabled`。

**方式二：命令行**（脚本化）：

```bash
# IV 留空 → 每次随机生成
curl -s -X POST http://127.0.0.1:23001/api/plugins/execute-command \
  -H 'Content-Type: application/json' \
  -d '{"commandId":"bark-notify.barkNotify.encryption","args":["AES256","CBC","pkcs7","<32位KEY>"]}'

# 也可以指定固定 IV（第 5 个参数）
curl -s -X POST http://127.0.0.1:23001/api/plugins/execute-command \
  -H 'Content-Type: application/json' \
  -d '{"commandId":"bark-notify.barkNotify.encryption","args":["AES256","CBC","pkcs7","<32位KEY>","<16位IV>"]}'
```

清除已保存的密钥并关闭加密：

```bash
curl -s -X POST http://127.0.0.1:23001/api/plugins/execute-command \
  -H 'Content-Type: application/json' \
  -d '{"commandId":"bark-notify.barkNotify.encryption","args":["clear"]}'
```

**方式三：设置面板** —— 在 Settings → Plugins → Bark 手机通知 里改
`Encrypt Enabled` / `Encrypt Algorithm` / `Encrypt Mode` / `Encrypt Padding`。
`Encrypt Key` / `Encrypt IV` 这两个字段**推荐留空**：留空就用命令写进
`storage.secrets` 的值（见「0. Key 放哪里」）。填在面板里会以明文保存。

### 配置项

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `barkNotify.encryptEnabled` | `false` | 是否启用推送加密 |
| `barkNotify.encryptAlgorithm` | `AES256` | `AES128` / `AES192` / `AES256` |
| `barkNotify.encryptMode` | `CBC` | `CBC` / `ECB` / `GCM` |
| `barkNotify.encryptPadding` | `pkcs7` | `pkcs7` / `noPadding` |
| `barkNotify.encryptKey` | 空 | 加密 KEY（明文覆盖项，推荐留空用 secret `barkEncryptKey`） |
| `barkNotify.encryptIv` | 空 | 加密 IV（推荐留空：每次随机生成） |

### 行为说明

- 开启且 Key 填写正确 → 请求体为 `{"device_key":"…","ciphertext":"…","iv":"…"}`，
  其中 `ciphertext` 是整份推送 JSON（title / body / group / level / sound / icon / url）的密文。
  `device_key` 留在外层，因为服务端要靠它查设备 token。
- 未开启，或 Key 缺失、长度不符、IV 长度不符 → **自动回退明文推送**并记一条 warn 日志，
  不会因为配置写错而发不出去。
- GCM 模式的密文布局是 `base64(ciphertext ‖ authTag)`（16 字节 tag 拼在末尾），
  与 Bark 官方 Node 示例一致；CBC/ECB 用 PKCS#7 填充。

### 示例配置

**推荐（key 在加密存储里，面板字段留空）**：

```json
{
  "barkNotify.encryptEnabled": true,
  "barkNotify.encryptAlgorithm": "AES256",
  "barkNotify.encryptMode": "CBC",
  "barkNotify.encryptPadding": "pkcs7"
}
```

然后用命令写入 key：`barkNotify.encryption` 的 args 为
`["AES256","CBC","pkcs7","<32位KEY>"]`。

**不想用命令**才这样填（明文）：

```json
{
  "barkNotify.encryptKey": "<32位KEY>",
  "barkNotify.encryptIv": ""
}
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `bark-notify.barkNotify.setup` | 弹窗设置服务器地址 + Device Key（写入加密存储） |
| `bark-notify.barkNotify.configure` | 非交互写入，参数 `[server, key]`（key 写入加密存储） |
| `bark-notify.barkNotify.test` | 发一条测试推送 |
| `bark-notify.barkNotify.migrateSecrets` | 把设置面板里明文填的 key/iv 搬进加密存储并清空面板字段 |
| `bark-notify.barkNotify.encryption` | 设置推送加密（算法/模式/填充/KEY/IV，写入加密存储）；传 `["clear"]` 可清除 |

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
