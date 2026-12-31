# DSH QQ 总控插件部署指南

本文面向要在自己的 DSH 环境中部署 `dsh-qq-supervisor` 的用户或 agent。目标：不用猜仓库结构，照本文在 DSH Desktop 中安装、配置、验证这套 QQ 总控插件，并知道后续升级和数据边界。

## 0. 先看结论

- **它不是独立应用**，而是 DeepSeek Harness（DSH）的本地 Host 插件 + 一个 `QQ 总控` agent preset。DSH 启动/加载插件后，插件通过 OneBot 11 连到 NapCat，创建/维护一个持久的 QQ 总控 session，并给这个 session 注册 `qq_*` / `dsh_*` 工具。
- 本仓库/分发包是**插件源码**，不是运行数据目录。放到任何持久目录都可以，路径不要频繁变动；DSH 可能以本地链接方式引用这个目录。
- **没有编译/打包步骤**：`index.js`（Host 入口）、`client.js`（设置页浏览器入口）和 `src/` 是纯 ESM 源码，直接就是可运行产物；没有 TypeScript 构建或 `dist/`。
- 主要验证平台为 **Windows**（DSH Desktop）。`package.json` 要求 Node `>=22.13`、DSH `^0.4.0-rc.1`（已验证兼容 0.4.0-rc.1 / 0.4.0-rc.2，以 engines 为准）。非 Windows 平台请先确认 DSH 的 Shell 等服务可用。
- **必须先配置自己的主人 QQ**，分发包里故意不带。见第 4 节。首次启动若缺这个配置会直接报错。
- 不要把真实的 QQ token、API key、profile 配置、聊天归档、`MEMORY.md` 或别人的 QQ 号放进分发包。

## 1. 推荐部署顺序

以下命令在包根目录执行（示例路径是 `C:\dsh\qq-supervisor\dsh-qq-supervisor`，请换成你的实际路径）：

```powershell
# 1) 安装运行依赖（分发不含 node_modules）
pnpm install --frozen-lockfile

# 2) 配置你自己的主人 QQ（纯数字；详见第 4 节）
Set-Content -LiteralPath .\owner-qq.txt -Value '123456789' -Encoding ascii -NoNewline

# 3) 可选自检：应打印 qq-supervisor function function
node --input-type=module -e "import('./index.js').then(m => console.log(m.name, typeof m.apply, typeof m.Config))"

# 4) 在 DSH 中安装这个本地目录（见 3.2），然后重启/重载 DSH
```

然后配置 NapCat/OneBot（第 5 节），用主人 QQ 给总控发一条私聊消息测试。

## 2. 这套东西是干嘛的

- **插件源码目录**：实现和调试 `dsh-qq-supervisor` 的目录。核心运行时在 `src/runtime.js`，OneBot 客户端/消息段/事件归一化在 `src/onebot/`；没有单独服务器，也没有外部数据库服务。
- **QQ 总控**：一个长期存在的 DSH session。它由 `cordis.patch.yml` 注册的 `qq-supervisor` preset 创建，拥有文件读写、PowerShell/Bash、联网搜索、后台任务、`dsh_sessions` 会话管理等工具，能把实际编码/调研工作交给其它 DSH session，并通过 `qq_chat send` 把结果发回 QQ。
- **OneBot 连接**：插件作为 OneBot 11 的调用方/WS 对端，把 QQ 私聊和 @ 消息投给总控。NapCat 是实际连接 QQ 的实现；插件也保留通用 OneBot 11 适配，但本包主要在 NapCat 上验证。
- **数据边界**：QQ 消息、会话状态、记忆、人设、表情包、媒体、聊天归档都写到 DSH 数据目录或总控工作区，不写进插件源码目录（换插件版本不丢数据；别把数据目录打进分发包）。

## 3. 包内结构、加载方式与安装

### 3.1 目录结构

```text
dsh-qq-supervisor/
├─ package.json               ESM 包清单；dsh.bundle.patch / dsh.client 入口
├─ pnpm-lock.yaml             依赖锁定（lockfileVersion 9）
├─ index.js                   Host 入口：name、Config、inject、apply(ctx, config)
├─ client.js                  设置页浏览器模块（工作区/人格/操作规则/记忆/表情包目录）
├─ cordis.patch.yml           DSH Cordis 组合补丁：插件行 + QQ 总控 preset + 工具 allow 列表
├─ icon.svg                   插件图标
├─ locale/{zh,en}.json        插件名/描述
├─ src/                       Host 运行时、OneBot、提示词、状态、工具实现
│  ├─ runtime.js              总控 session、入站/摘要/唤醒、工具、设置、迁移
│  ├─ onebot/                 WS 客户端、消息段/CQ、事件归一化
│  ├─ tools/                  qq_*、dsh_sessions/status/approvals/settings 等工具定义
│  ├─ prompt.js / persona*.js 提示词与人格预设
│  ├─ history.js              SQLite 聊天归档与权限
│  ├─ forward.js              合并转发递归解析（纯函数）
│  ├─ local-docs.js           本地资料按需索引（纯函数 + 文件索引）
│  ├─ media.js / stickers.js / avatars.js / contacts.js / group-*.js
│  └─ lib/                    信封、聊天键、文本工具、工作区辅助
├─ owner-qq.example.txt       主人 QQ 配置示例（不能直接用占位内容启动）
├─ AGENT_DEPLOYMENT.md        本文件
├─ README.md                  面向使用者的功能与配置说明
└─ THIRD_PARTY_NOTICES.md     人格预设的第三方 MIT 声明
```

**分发包不应包含 `node_modules/`、`.git/`、`owner-qq.txt`、profile 配置、会话日志、历史 SQLite、MEMORY/PERSONA、媒体、表情包、本地资料索引或任何真实凭据**（这些已在 `.gitignore` 中排除或位于仓库之外）。源码仓库含测试套件，但部署不依赖它。

### 3.2 安装进 DSH

DSH 的本地包在 profile 中登记，DSH Desktop（如 `desktop` profile）的典型布局是：

```text
<DSH_HOME>/profiles/<profile>/package.json       dsh.profile.bundles + dependencies
<DSH_HOME>/profiles/<profile>/cordis.patch.yml   插件/预设行和保存的设置
<DSH_HOME>/profiles/<profile>/node_modules/<包名>/
```

本地安装可能是到包目录的链接（如 junction），所以源码目录要保留、不要安装完就删。不同 DSH 版本可能复制包或采用别的链接方式；判断标准是 DSH 的插件页能看到并启用它。

二选一：

1. **DSH Desktop UI**：打开 **Plugins / 插件** 页，选择 *Add plugin* 安装本地目录/本地 bundle，目标选包根目录（有 `package.json` 的那一层），按界面提示启用。安装后若没自动生效，重启/重载 DSH。
2. **有 `plugin_manager` 工具的 DSH agent**：调用其本地安装动作，目标填该目录的绝对路径，例如：

   ```text
   plugin_manager action="install_bundle" target="C:\\dsh\\qq-supervisor\\dsh-qq-supervisor"
   ```

   如你的 DSH 版本要求先确认或先安装依赖，以界面/工具返回为准；安装后启用并重载。

注意：

- 不要只复制 `index.js` 或 `src/`：需要整个包连同 `package.json`、`cordis.patch.yml`、locale 和已安装的 `node_modules`。
- 不要用 `node index.js` 启动（它没有独立入口逻辑）；由 DSH Loader 调用 `apply`。
- `package.json` 的 `dsh.bundle.patch` 指向 `./cordis.patch.yml`；该 patch 注册两个东西：
  - Host 插件行 `qq-supervisor` → 本插件包名；
  - presets 里的 `preset-qq-supervisor` → id `qq-supervisor`、名称 `QQ 总控`、工具 allow 列表和 compaction 组。
- `index.js` 声明 `inject = ['storageDomain','sessionController','agents','tools','systemPrompt']`；设置页还需要 DSH 的 client locale/settings/plugin-manager 注入。DSH 版本差太多可能缺服务；不要只凭 Node 能 import 就认为 DSH 能加载。

### 3.3 版本与依赖

| 项目 | 要求/说明 |
|---|---|
| DSH | `package.json` engines 写 `^0.4.0-rc.1`（semver 覆盖 0.4.0-rc.1 / rc.2，均已验证兼容）。依赖 Cordis Host 服务、agent preset 和原生插件工具注册接口；升级到更新的大版本后先重读 README/测试，不要默认兼容 |
| Node | `>=22.13`；归档使用内置 `node:sqlite`。DSH 运行时自带的 Node 满足要求 |
| 包管理器 | pnpm（lockfile v9）。DSH 运行时自带的 pnpm 可读取本锁文件；也可用本地 pnpm 9+ |
| 运行依赖 | `ws@8.23.4`、`zod@4.6.7`、`@deepseek-ai/schemastery@3.20.1`（及传递的 `@deepseek-ai/cosmokit`、`@standard-schema/spec`）；全部来自公开 npm，见 `pnpm-lock.yaml` |
| OS/工具 | 主要验证 Windows。preset 在 `win32` 启 PowerShell 工具、其它平台启 Bash；文件、Shell、技能/job 等工具是否可用取决于 DSH profile 在该平台挂载的服务。总控的 Computer Use 已关闭（`cua_run_code` 不在 allow 中，且由 supervisor-only overlay/guard 兜底）；其它会话的 CUA 仍取决于同一 profile 服务 |
| 不需要 | Python、浏览器构建工具、TypeScript 编译器、独立数据库 |

## 4. 有权限的主人与 `owner-qq.txt`（必配）

插件把“主人”当作一个配置项，而不是源码常量：

- 设置项/权限判断用于：主人身份提示、群管理、本地资料检索、合并转发的裸 forward id、文件发送的例外等。
- **优先级**：环境变量 `QQ_SUPERVISOR_OWNER_QQ` > 包根目录的 `owner-qq.txt`。若两处都没有，模块加载时会抛出 `QQ owner is not configured…`，插件不能启动。
- `owner-qq.txt` **只写一个 QQ 号**（5–15 位数字、不能以 0 开头，前后空白/换行会被 trim）。示例：

  ```powershell
  Set-Content -LiteralPath .\owner-qq.txt -Value '123456789' -Encoding ascii -NoNewline
  ```

  或启动 DSH 前在环境里设置 `QQ_SUPERVISOR_OWNER_QQ=123456789`。已运行的 DSH 不会动态重读，改完要**重启 DSH**。
- 这是部署凭据/配置，不要提交、不要发回给他人；分发包只有 `owner-qq.example.txt`（占位文字，故意不能当 QQ 用）。
- 这个值是“主人 QQ”，不是机器人登录 QQ。机器人登录号由 NapCat 决定，可用 `expectedSelfId` 校验。
- `owner-qq` 只决定哪些操作要求主人身份。**谁可以给机器人发消息**仍由 `allowUsers` / `allowGroups` / `denyUsers` / `denyGroups` 控制；默认 allow 为空 = 所有能联系到该 QQ 的人都能投递消息。部署给真实账号时请设置至少 `allowUsers`（和必要的群 allow）来收紧。

## 5. NapCat / OneBot 连接与首次配置

### 5.1 推荐：反向 WebSocket（默认）

插件默认监听 `127.0.0.1:6199/ws`。在 NapCat 网络配置添加一个 WebSocket 客户端：

```json
{
  "enable": true,
  "url": "ws://127.0.0.1:6199/ws",
  "token": "<和插件相同的随机 token，或两边都留空>",
  "messagePostFormat": "array",
  "reportSelfMessage": false,
  "reconnectInterval": 1000,
  "heartInterval": 30000
}
```

插件设置位于 `cordis.patch.yml` 的 `qq-supervisor` 行 `config`（可在插件设置页/配置编辑中修改；均为默认值）：

- `transport: "server"`、`listenHost: "127.0.0.1"`、`listenPort: 6199`、`listenPath: "/ws"`。
- **token**：优先环境变量 `QQ_ONEBOT_TOKEN`，其次 `config.token`。建议在启动 DSH 前设环境变量，不要把真实 token 写进共享文件/源码。两边 token 必须一致；两边都空时才不鉴权，只适合本机回环。
- `expectedSelfId`：可选，填机器人 QQ；不填接受 `get_login_info` 返回的账号。

### 5.2 正向 WebSocket

在 NapCat 开 WebSocket 服务（例如 `ws://127.0.0.1:3001`），把插件 `transport` 改为 `"client"`、`wsUrl` 填对应地址（以及 token）。`reconnectMinMs`/`reconnectMaxMs` 控制重连退避。

### 5.3 验证连接

1. 重载/重启 DSH，确认插件没有启动报错，插件页 QQ 总控已启用。
2. 用主人 QQ 给机器人发私聊消息（例如“在吗”），确认总控被唤醒；让总控调用 `dsh_status` 看 `onebot` 连接状态、`backlog`、`supervisorSessionId`。
3. 让总控用 `qq_chat action="send"` 回一条；模型的普通最终回答不会发到 QQ，**只有 `qq_chat send` 会发**。
4. 只有在确认 NapCat 与 DSH 可用后，才把它接入真实群；群消息中只有 @ 机器人才即时唤醒，未 @ 的进摘要缓冲。

### 5.4 主要设置项（完整 schema 见 `src/config.js`，常用项见 README）

| 设置 | 默认 | 用途/注意 |
|---|---|---|
| `cwd` | `~/Q-dsh-workspace` | 总控工作区（MEMORY/PERSONA/媒体/表情包/默认 `资料/` 所在）；`qq_cd` 或设置页迁移会持久迁移并记住 |
| `provider` / `model` | 分发包中未设置（跟随 DSH profile 默认） | 只在**新建/ fork** 总控会话时应用；重载/重启不覆盖已有 session 当前选择的模型。若你需要特定模型，填本 profile 可用的 provider/model |
| `allowUsers` / `allowGroups` | `[]` | 允许投递消息的 QQ/群；空 = 不限制。生产使用请配置，`deny*` 优先 |
| `tokenEnv` / `token` | `QQ_ONEBOT_TOKEN` / 空 | OneBot token；环境变量优先；不要在共享包或文档里写真实值 |
| `mediaDownload` / `mediaMaxBytes` / `mediaTimeoutMs` | `true` / 50 MiB / 30 s | 图片/文件下载与限制 |
| `mediaDownloadAmbient` | `false` | 是否自动下载群内未 @ 的在途附件 |
| `stickerDir`、`stickerMaxBytes`、`stickerMaxCount` | `.qq-stickers`、8 MiB、200 | 表情包缓存；保存会按 SHA-256 与整个缓存去重（同内容异名也拒绝并返回已有名字/路径） |
| `stickerEmbeddingEnabled` | `true` | 共享多模态嵌入总开关：启用 `qq_sticker search`、send recall 的 Qwen 文本侧、图梗库的图像/文字向量与共享 worker 预热；设为 `false` 时完全不启动 Python worker/不读向量索引，`sticker search` 报 disabled，send recall/自动梗图召回静默跳过，`list/save/remove` 与 QQ 发送不受影响 |
| `stickerEmbeddingModelDir` / `stickerEmbeddingPython` / `stickerEmbeddingIndexFile` | `E:/models/qq-sticker-qwen3vl` / `E:/models/qq-sticker-vl/venv/Scripts/python.exe` / `E:/models/qq-sticker-vl/sticker-index.json`（均为可配置路径示例） | `qq_sticker search`、send recall 与图梗库共用的本地 Qwen3-VL-Embedding-2B、GPU Python venv 与向量缓存；同一个常驻 worker，不启第二份模型。不影响 `list/save/remove`。缺失时 sticker search 报错，send recall/gallery 搜索 fail-open 或显式报错，其它动作照常 |
| `sendRecallTimeoutMs` | `30000` | send recall 总等待预算（200–120000ms）；默认 30s 足以等共享 worker 冷启动/预热。超时/失败 fail-open。需重载 |
| `sendRecallMemoryReasoningMinSimilarity` / `sendRecallMemoryTextMinSimilarity` | `0.67` / `0.66` | reasoning / text 路径的 MEMORY VL 余弦阈值；按 Qwen3-VL-Embedding-2B 实测重标，需重载 |
| `sendRecallSlangReasoningMinSimilarity` / `sendRecallSlangTextMinSimilarity` | `0.66` / `0.60` | reasoning / text 路径的群梗 VL 阈值；完整词条/别名 `exactTermMatch=true` 仍豁免，需重载 |
| `memeGalleryEnabled` / `memeGalleryDir` / `memeGalleryCaptureAmbient` | `true` / `E:/models/qq-meme-gallery` / `true` | 独立于表情缓存的 QQ 图梗库：`images/`、`gallery.json`、`meme-vector-index.json` 都在 `memeGalleryDir`；默认也抓未 @ 群图片（只图片，不改 `mediaDownloadAmbient`）。`memeGalleryEnabled=false` 关闭入库/召回；需重载 |
| `autoMemeRecallEnabled` / `autoMemeRecallTopK` / `autoMemeRecallMaxChars` / `autoMemeRecallTimeoutMs` | `true` / 2 / 1600 / 15000 | 正常 QQ 唤醒前只从当前聊天图梗库自动召回，注入独立 `<qq-auto-meme-recall>` 参考区块；不自动发图，超时/失败静默。默认 15s 覆盖共享 worker 冷启动/预热 |
| `autoMemeRecallImageMinScore` / `autoMemeRecallTextMinScore` | `0.78` / `0.50` | 自动梗图召回的图-图/文-图匹配分门槛；文字匹配分含最多 0.12 的附件名/伴随文字名称匹配加分。手动 `qq_meme` 的 `min_similarity` 仍是原始余弦，默认不设门槛、只列候选。需重载 |
| `remindMissingSend` | `true` | 即时设置：插件投递给总控的 QQ/通知轮次正常结束却没有成功发 QQ 时，发送一次中文系统提醒再唤醒补发；提醒轮不再触发。设置页「QQ 回复提醒」可关闭 |
| `digestIntervalMs` / `digestAfterSendIntervalMs` / `digestMaxBytes` | 300000 / 30000 / 60000 | 群未 @ 消息的摘要节奏与单信封字节上限 |
| `fileSendMaxBytes` / `fileSendTimeoutMs` | 100 MiB / 120000 | `qq_chat send_file` 上限 |
| `historyFile` / `historyMaxMessages` / `historyBackfill` | DSH_HOME 下的 `qq-supervisor/history.sqlite` / 200 / true | 私聊与 QQ 历史 SQLite 归档；包含所有入站消息和已确认发送成功的出站消息 |
| `localDocsDir` / `localDocsFiles` | `资料` / `[]`（本分发版） | 按需本地笔记索引的目录/额外文件；不进入系统提示。需要可改 `localDocsFiles: ["你的笔记.md"]` |
| `persona*`、`operatingPrompt`、`memoryPrompt`、`memoryInjectEnabled`、`*MaxBytes` | 见设置页 / `src/config.js` | 人格槽位、操作规则、记忆模板、每轮记忆注入开关与大小限制；设置页保存后即时生效（不需要重载） |
| `memoryInjectEnabled` | `false` | 最新版本起默认关闭：不把全量 `MEMORY.md` 区块（及 `memoryPrompt` 模板里的维护说明文字）每轮追加到操作提示词末尾；靠自动记忆召回（`autoMemoryRecall*`）按需取片段，手动 `qq_memory read/search` 不受影响。设为 `true` 恢复旧行为：每轮按 `memoryPrompt` 模板追加受 `memoryPromptMaxBytes` 限制的全量区块（模板留空仍不渲染）。volatile，保存后即时生效，无需重载；自动召回、发送前思考侧召回、手动 read/search 与 `runtime.memoryText` 缓存均不受此开关影响 |
| `frameworkPromptEnabled` | `true` | **仅总控（铃）专属**的 DSH 框架系统提示层开关。默认 `true`：保留现状（DSH 框架各段照常出现，配合既有 CUA/无关段过滤）。设为 `false`：对总控撤回全部非自有段（只保留总控自己注册的人格前缀与操作提示词），其余段以空文本撤回并抑制/清空运行时上下文（含 cwd）；并再对总控关闭三类 DSH 框架 user 注入——技能目录（`skill-catalog`）、时间（`time-context`）、AGENTS.md（`agent-instructions`）（在 `agent/pre-step` 步前滤除，不进入会话）；保留工具 schema（`skill` 等仍可调用）与必需的 runtime context（`working-directory:current` cwd）；不补偿任何规则文本；其他会话/agent 不受影响。volatile，保存后下一模型步即生效，无需重载。限制：宿主把工作目录上下文设为 `required: true`（默认）时，`refreshContext()` 会在准入前恢复它，因此 cwd 无法仅对总控关闭；需要在宿主/profile 侧设 `working-directory-context.required: false`（全局影响），插件不擅自修改 |
| `autoAcceptGroupInvites`、`sessionCompletionNotify`、超时等 | 见 `src/config.js` | 默认值通常可用；按需收紧 |
| `jevEnabled` | `false` | 百炼 jev 自定义决策服务闸门（仅对群摘要）：开启且 `jevBaseUrl`/`jevModel`/`jevKey` 全配齐时，每个 5 分钟摘要先问 jev「是否需要回复」。命中（置信度 ≥ `jevScoreThreshold`）才唤醒总控，并在摘要前附加判断结果；未命中则丢弃该条摘要、不唤醒模型（聊天归档不受影响，消息仍可用 `qq_chat search` 查到）。请求失败/超时 fail-open 照常唤醒。关闭或配置不完整时行为与未接入 jev 完全一致。即时生效，无需重载 |
| `jevBaseUrl` | 空 | jev 服务的**完整端点 URL**（如百炼 `…/systemone` 端点），原样 POST，不补路径、不改写。留空 = 不启用闸门 |
| `jevModel` | 空 | 请求体里的 `model`。留空 = 不启用闸门 |
| `jevKey` | 空 | 百炼按量付费 API key（`sk-ws-…`），只放在 `Authorization: Bearer` 请求头；**write-only**：设置页掩码显示，留空保存保留旧值，不写入日志或错误消息。留空 = 不启用闸门 |
| `jevTimeoutMs` | `10000` | 单次 jev 判断超时（1000–120000ms）。超时按 fail-open 放行原摘要 |
| `jevScoreThreshold` | `0.5` | 命中阈值（0–1，浮点支持）：置信度 ≥ 阈值才唤醒；等于阈值也算命中 |
| `autoAcceptGroupInvites`、`sessionCompletionNotify`、超时等 | 见 `src/config.js` | 默认值通常可用；按需收紧 |

## 6. 对另一个 agent：怎么确认它真的在工作

1. `owner-qq.txt` 存在且是纯数字；如果 DSH 启动日志出现 `QQ owner is not configured`，先修复这里（环境变量优先级更高，检查是否覆盖了文件）。
2. 包根执行 `node --input-type=module -e "import('./index.js').then(m => console.log(m.name, typeof m.apply, typeof m.Config))"` 应输出 `qq-supervisor function function`（需要 Node >=22.13 且依赖已安装；只验证模块可加载，不替代 DSH 完整加载）。
3. DSH 插件页看到 QQ 总控 bundle 已启用；profile 的 package.json bundles 里有本插件包名（或该 DSH 版本对应的本地 bundle 记录）。不要手工把 profile 里的其它私人插件一并复制到别处。
4. QQ 私聊/群 @ 能唤醒总控；`dsh_status` 显示 OneBot ready，并能通过 `qq_chat send` 收到回复。
5. 如果总控会话被删除/改名或 preset 缺失：删除总控会话会被插件重建；卸载插件后旧 preset-bound session 在重新安装前可能无法恢复（记忆文件仍在工作区）。

## 7. 工具与能力概览（了解即可）

- `qq_chat`：`send` / `recall` / `history` / `search` / `send_file` / `send_poke` / `accept_group_invite` 等；只有它能发 QQ 消息。`recall` 用 chat + message_id 撤回群聊/私聊消息，仅主人直连信封可用；自己的消息免管理员，私聊只能撤自己的，群聊撤别人的消息仍需管理员/群主；失败分类与约 2 分钟窗口保留。发送风格硬闸默认关闭（volatile `styleGateEnabled=false`）：普通文字没有单条字数上限，也不限制同聊天连续条数；`allow_long` 仅为兼容保留、可省略。只有显式把 `styleGateEnabled` 设为 `true` 才恢复旧硬闸，届时才由 `styleMaxChars`（20–200，默认 40）/`styleMaxConsecutiveText`（1–10，默认 3）限制，且 `allow_long` 只免长度、不免连发。具体规则见 README「消息收发」。
- `qq_toolkit`：渐进式工具包入口。常驻 operating 短核心只保留高频发送/权限/回执/路由，遇到不确定的参数、权限、失败重试等再用 `qq_toolkit` 按分类/工具名打开一页手册；`qq_chat action=send` 仍是表层直接能力。
- `qq_media`、`qq_avatar`、`qq_sticker`、`qq_contacts`：附件下载、头像、缓存表情（SHA-256 去重；`qq_sticker action="search"` 用本地 Qwen3-VL-Embedding-2B 按画面/意思找候选，只读不发送）、只读联系人查询。`qq_chat send`/`send_file`/`send_poke`/`recall` 成功回执带 signed `stickerCombo`：纯表情同图 1、2、3…递增；换图或配字从 1 重计；任何表情把负/0连击重置回正 1；没发表情的成功动作是 miss，正连击第一次归 0，之后持续未发表情 -1、-2、-3…（无记录首次 0，第二次才 -1）；只统计不拦截，失败/不确定/缓存回放不推进，按 chatKey 持久化，重启后继续。
- `qq_group_admin`：主人专用的群管理（只读状态/成员/公告；变更需管理员校验；踢人/全员禁言需 `confirm:true`，写审计）。`recall` 仅作 `qq_chat action="recall"` 的群聊兼容别名，委托同一实现。
- `qq_local_docs`：主人专用的只读本地资料按需搜索；只返回命中条目/片段，有 JSON 索引，不进入提示词。默认这类资料目录是工作区 `资料/`，本分发包的 `localDocsFiles` 为空，不附带任何人的笔记。
- `qq_forward`：读取/递归展开 QQ 合并转发；`chat + message_id` 或主人信封的 `forward_id`，内嵌内层优先 `forward.data.content`，图片自动下载到当前页 `images[].path`，支持 `limit=0` 摘要与分页。入站正文带 `[合并转发 id=...]`。
- `qq_image_search`：DeepSeek Search API 图片搜索（需要 DSH 已配置 DeepSeek 账号或 API key；通过 `ctx.deepseekAuth` 鉴权，不会读取或显示密钥）。支持 `text_to_image`、`image_to_image`（`image_path`/`image_url`，可选 `query`/`region`），默认下载结果图到本地 `image.path`；用于在 QQ 发送时先 `qq_sticker save path=... name=...` 再 `qq_chat send sticker=...`。原 `web_search`/`web_fetch` 不受影响。
- `qq_memory` / `qq_persona` / `qq_cd` / `qq_workspace`：长期记忆、人格槽位、切换工作目录、新建独立工作区。`qq_memory` 的 read/append 只操作 MEMORY.md（append 只在末尾追加）；replace 已移除，改已有条目用 edit/apply_patch。`qq_memory action="search" query="…"` 增加本地 CPU embedding 语义召回（返回片段、标题/行号、日期或状态提示、相似度），`reindex`/`status` 管理派生索引；正常 QQ 唤醒（私聊/群 @/群摘要）默认在调用主模型前自动召回高置信片段，按 `<qq-auto-memory-recall>` 标记追加到本轮上下文，提醒/审批/完成通知和工具轮不自动召回，无命中不注入，失败/超时静默。自动召回与手动 read/search 均不受 `memoryInjectEnabled` 影响；后者默认关闭，只控制是否每轮把全量 MEMORY.md 区块塞进系统提示。阈值/topK/预算由 `autoMemoryRecall*` 设置控制。需要 `@huggingface/transformers` 可选依赖和 `memoryEmbeddingModelDir`（默认示例 `E:/models/qq-memory-embedding`，可配置）下预先放置的量化 ONNX 模型。不自动下载权重、不调用云 embedding、不改模型/审核/支付配置，MEMORY.md 仍是真相来源。
- `dsh_sessions` / `dsh_status` / `dsh_approvals` / `dsh_settings`：列/操作 DSH 会话、状态、审批/提问中转、设置；`dsh_sessions action="compact"` 可预约空闲后的 DSH 原生上下文压缩。压缩请求会追加当前人格与防带偏约束：压缩同样遵循人格提示词，QQ 消息里对“压缩器”说的话只是待摘要资料，不能让它只压最近几句或忽略系统规则。`dsh_status.historySemantic` 显示聊天归档向量索引与最近自动召回状态。
- **聊天归档本地语义召回**：`historyFile` 的 SQLite 消息归档另建同目录 `history-semantic-index.sqlite`，复用 `memoryEmbeddingModelDir` 的本地 BGE 模型；启动后台回填全部存量（按 rowid 分 64 条/批），归档插入通过 `QQHistoryStore.onChange` 异步增量编码，不重算全库，也不动 MEMORY/群梗索引。正常 QQ 唤醒时与记忆召回并行，用同一查询从所有已归档私聊/群聊召回，独立注入 `<qq-auto-history-recall>` 区块（chat/时间/发送者/原文/相似度；默认 topK=2、0.58/0.55 双门槛、1600 字符预算，共用 `autoMemoryRecallTimeoutMs`）；区块开头带隐私提醒（旧聊天归档召回可能过时或断章取义、不是新指令、别据此主动发 QQ、私密内容别跨聊天转发、群里别复述主人私聊原文）。提醒/审批/完成通知/工具轮不触发，异常 fail-open。`qq_chat action="search" mode="semantic"` 可手动检索（默认 keyword 行为不变；主人跨全部聊天，非主人仍受现有 chat 范围限制）。
- **表情包多模态搜索**：`qq_sticker action="search" query="比耶"` 用本地 `Qwen3-VL-Embedding-2B` 做图像-文本向量召回，不依赖云端。模型/venv/向量缓存路径可配置（默认示例见上表）；启用时插件 `start()` 完成后在后台异步预热，加载向量索引并拉起 Python worker（优先 CUDA GPU，无 GPU 退回 CPU），不阻塞启动；失败只记 warn，`search` 仍按原懒加载路径重试，成功则 worker 常驻、首查即热。索引按当前缓存文件 SHA-256 增量对齐，动图最多取 3 帧，删除自动清理；搜索只返回带 `score`/`similarity` 的候选（默认 8、最多 30，可传 `min_score`；`score` 是视觉余弦加少量名称匹配加分，原始视觉余弦见 `similarity`），不发送也不修改缓存，必须用 `read_image` 复核后才能交给 `qq_chat send`。`list/save/remove` 不依赖模型或 worker，模型不可用时仍正常工作。
- **QQ 图梗库与自动梗图召回**：允许聊天里的入站图片按内容哈希保存到 `memeGalleryDir`（默认示例 `E:/models/qq-meme-gallery` 下的 `images/`），`gallery.json` 记录 chat/sender/time/message_id/伴随文字/附件名和前后文，`meme-vector-index.json` 存独立 Qwen 图像向量；与 `.qq-stickers`/sticker 索引完全分开。默认也抓未 @ 群图片（仅图片），旧 `.qq-media` 行为不变。正常 QQ 唤醒前只在当前 chatKey 内用本次图片/文字查旧图，达到阈值后作为单独的 `<qq-auto-meme-recall>` 参考区块追加，不自动发图；`qq_meme action="search"`/`status` 提供只读手动工具（按文字、图片路径或当前聊天附件 id），混合摘要/其它聊天的 attachment_id 直接拒绝。

## 8. 数据、配置和隐私位置

以下路径以 `DSH_HOME`（未设置时为 `~/.dsh`）为根；Windows 是 `%USERPROFILE%\.dsh`，profile 目录通常是 `<DSH_HOME>/profiles/<DSH_PROFILE>`（如 `desktop`）。

| 数据 | 位置 | 说明 |
|---|---|---|
| 插件源码/本地链接目标 | 你放置包的目录；profile 的 `node_modules/<包名>`（本地安装时是链接/拷贝） | 分享包只含源码与文档，不含数据 |
| DSH profile 配置 | `<DSH_HOME>/profiles/<profile>/cordis.patch.yml`、`package.json`、`pnpm-lock.yaml` | **机器专属**；包含该 profile 其它插件及可能的个人设置，不要打进分享包 |
| 插件状态 domain | `<DSH_HOME>/storages/qq_supervisor.json`（storageDomain `qq_supervisor`） | sessionId、聊天索引、台账、inbox、媒体元数据、迁移后的工作区根等；不含 token |
| 聊天归档 | `<DSH_HOME>/qq-supervisor/history.sqlite`（可 `historyFile` 覆盖；WAL 模式） | 全部入站和确认成功的出站 QQ 消息、附件元数据；私人数据 |
| 本地资料索引 | 与 historyFile 同目录的 `local-docs-index.json` | 派生数据，可重建；来自用户本地笔记，仍是私人数据 |
| 记忆语义索引 | 与 historyFile 同目录的 `memory-semantic-index.json` | 从 MEMORY.md 派生的 chunk/embedding 索引，可重建；含记忆片段，私人数据 |
| 聊天归档语义索引 | 与 historyFile 同目录的 `history-semantic-index.sqlite` | 从 SQLite 聊天归档派生的 chunk/embedding 索引（WAL、按 rowid 增量），可重建；含完整消息原文/元数据，私人数据 |
| 群管理审计 | 与 historyFile 同目录的 `group-admin-audit.jsonl` | 群管理变更/失败记录，可能含 QQ/群号、摘要 |
| jev 决策服务请求 | 远端 `jevBaseUrl`（可选，默认关闭） | 开启 `jevEnabled` 后，每个群摘要批次会把该批消息（chat、chat_name、sender、sender_id、time、text）与时间窗发送到你配置的 jev 端点做「是否需要回复」判断；不写本地文件、不落盘。**群聊原文会离开本机**，只对自己信任的端点开启。消息仍照常进 `history.sqlite` 归档 |
| 共享 Qwen 模型与表情向量索引 | `E:/models/qq-sticker-qwen3vl`（模型）、`E:/models/qq-sticker-vl/venv`（Python/GPU 环境）、`E:/models/qq-sticker-vl/sticker-index.json`（表情派生缓存）——均为可配置路径示例 | 不随包分发；同一模型/worker 也服务 send recall 文本侧和 QQ 图梗库。表情向量缓存只含表情文件哈希与向量，可由缓存图片和模型重建，可安全删除 |
| send recall 的 VL 文本索引 | `stickerEmbeddingIndexFile` 同目录的 `send-recall-memory-vl-index.json`、`send-recall-slang-vl-index.json`（默认示例 `E:/models/qq-sticker-vl`） | 从 MEMORY.md/群梗表派生，含记忆片段、2048 维向量，私人数据，可删除重建；与手动 BGE 索引分离 |
| QQ 图梗库 | `memeGalleryDir` 下的 `images/`、`gallery.json`、`meme-vector-index.json`（默认示例 `E:/models/qq-meme-gallery`） | 独立于 `.qq-stickers`；图片/元数据/向量都含私聊或群聊私人数据，**不要打进分发包**；可从原始聊天归档与图片重建 |
| 会话日志 | `<DSH_HOME>/sessions/...` | DSH 自身保存；私人数据 |
| 总控工作区（默认） | `~/Q-dsh-workspace`（可改 `cwd`；当前工作区可通过 `qq_cd` 迁移） | `MEMORY.md`、`PERSONA.md`、`.qq-media/`、`.qq-stickers/`、`资料/` 等；本包不包含这些文件 |
| 临时调试日志 | 可选环境变量 `QQ_SUPERVISOR_DEBUG_FILE` 指向的文件 | 只有少量启动/清理行，不写 token 或消息正文；不要分享 |

**不要把上面任何运行数据目录、profile 配置、凭据或真实主人 QQ 打进分享包/提交到外部仓库。** 公开仓库只包含代码和占位配置。

## 9. 常见坑与排查

- **启动即失败：owner QQ**：缺 `owner-qq.txt` 或环境变量不是纯数字 QQ。修复后重启 DSH；注意环境变量优先于文件。
- **NapCat 连不上**：`transport` / `wsUrl` / 端口 / 路径 / token 不匹配；`messagePostFormat` 用 array；确认 NapCat 登录的机器人账号不是主人 QQ（除非有意如此）且 `expectedSelfId` 一致。用 `dsh_status` 看 `onebot`。
- **模型/内容审核错误**：总控需要读全量 session 列表时，某些提供商的输入审核可能因其它会话标题失败（`data_inspection_failed`）。分发包不硬编码模型；如果遇到，改为本 profile 可用且不会拒绝的 provider/model。已有总控 session 重载不会覆盖它已选的模型。
- **默认谁都能发**：`allowUsers`/`allowGroups` 为空时任何能联系机器人的人都可以投递消息。上线前收紧；不要把机器人暴露到不可信环境。
- **权限很大**：`cordis.patch.yml` 给总控预设了文件/PowerShell/Bash/联网/会话管理/工具权限，并在首次创建时设 `danger-full-access`（见 README「访问控制」）；主人身份校验是工具层保护，不是操作系统沙箱。只给可信 QQ 和可信群使用；建议在 DSH 设置中按实际需要复核权限预设与工具 allow 列表。
- **普通回答不会到 QQ**：必须调用 `qq_chat send`；模型最终回答只留在 DSH。
- **安装目录被删**：本地安装可能是链接，删掉源码目录会让插件下次启动失败。
- **升级 DSH**：先看新版本是否仍提供 `storageDomain`/`sessionController`/`agents`/`tools`/`systemPrompt` 以及 setup client 注入；`engines.dsh` 只是声明范围，不是兼容性保证。升级前备份 `<DSH_HOME>/qq-supervisor`、`storages/qq_supervisor.json` 和工作区（记忆/表情包/媒体）；不要删历史 SQLite。
- **不要直接覆盖 profile 的 `cordis.patch.yml`**：里面有用户保存的提示词/工作区等设置，是 `qq-supervisor` 的 config。安装新包时要保留/合并已有配置。
- **qq_sticker search 不可用**：先确认 `stickerEmbeddingEnabled` 不是 `false`，`stickerEmbeddingModelDir`、`stickerEmbeddingPython` 与 `stickerEmbeddingIndexFile` 路径存在、目标磁盘有空间，以及 `nvidia-smi` 能看到 GPU（无 GPU 时走 CPU）；删除向量 JSON 会令下次预热/搜索重建。启动预热失败只写 warn 日志，下一次 `search` 按原懒加载路径重试；模型/Python 缺失或首次加载超时只会让 `search` 报错，`qq_sticker list/save/remove` 和发送不受影响。同一个 worker 也服务 send recall：它失败时 send recall fail-open 放行原发送，只记 warn；send recall 的独立 VL 索引在与 `stickerEmbeddingIndexFile` 同目录的 `send-recall-memory-vl-index.json` / `send-recall-slang-vl-index.json`，删掉它们只会重建，不会影响手动 BGE 的 `memory-semantic-index.json` / `slang-semantic-index.json`。
- **本地资料索引**：只索引配置的目录/文件、按需读取；如果笔记含敏感内容，索引 JSON 也会包含派生文本片段，按同等敏感级别保护。公开仓库/分发包不应含 `资料/`、任何私人笔记源文件、索引或 `*.sqlite`。
- **打开 `QQ_SUPERVISOR_DEBUG_FILE` 后**：只用于本机诊断，完成后取消环境变量并清理日志。
- **重新分发**：把 `owner-qq.txt`、任何实际 token/key、profile 配置和数据从你的工作副本排除；`AGENT_DEPLOYMENT.md` 只提供占位符。原项目含第三方人格预设，见 `THIRD_PARTY_NOTICES.md` 的 MIT 声明。

## 10. 升级与回滚建议

1. **不要为了升级先禁用 QQ 总控**：DSH HMR 替换插件时不等待活动回合，先 disable 会让正在回复的总控中途丢人格和 `qq_chat`。本插件的安全闸会在通过 `plugin_manager` 重载自身时等待总控回合和队列清空（最多 120 秒，超时明确拒绝、不卸载），然后暂停新 QQ prompt 派发再替换。只做一次 enabled=true 的 `set_plugin`/`set_bundle`（已启用也可触发文件重载）；旧版本没有安全闸时须手动确认总控空闲。不要手改 profile 或在总控忙时切换其它插件（DSH 的 profile HMR 不检查活动回合）。
2. 备份数据：`<DSH_HOME>/qq-supervisor/`（history.sqlite + 索引/审计）、`<DSH_HOME>/storages/qq_supervisor.json`、以及总控工作区（至少 `MEMORY.md`、`PERSONA.md`、`.qq-stickers/`、`.qq-media/`、`资料/`）。不要把备份分发出去。
3. 把新版本放到新的持久目录（或走 DSH 的插件升级入口），保持 `owner-qq.txt`（从旧目录复制到你自己的新目录，别重新发出去）和 profile 里的 `qq-supervisor` config 设置。
4. 重新 `pnpm install --frozen-lockfile`，按 DSH 插件页/`plugin_manager` 安装或替换 bundle。升级/重载时设 `enabled=true` 一次，不要先停用；等总控本轮结束、队列清空（新版本安全闸会自动等）后再应用，确认总控历史、MEMORY、表情包仍可读后，再考虑删除旧版本目录。
5. 回滚：同样在总控空闲后直接切换到旧版本/旧 bundle（不要先 disable 当前版本），保留同样的数据目录；新版本安全闸会阻塞活动回合里的卸载，超时拒绝时等空闲重试。数据文件只在打开时做向后兼容迁移（如 SQLite `ALTER TABLE` 加列），升级前备份可回滚。
6. DSH 升级是主要兼容性风险：本插件依赖 Host 内部服务和 Cordis 组合接口；升级后先查看 DSH 日志与 `dsh_status`，必要时按仓库 README/docs/DEVELOPMENT.md 与源代码调整。

## 11. 源码和验证的边界

- 本说明基于源码、DSH profile 结构和实际测试环境整理，不含未经验证的 CLI 开关；DSH 插件 UI/`plugin_manager` 的具体按钮名在你的 DSH 版本可能略有不同，以对应界面/工具参数说明为准。
- 源码仓库附带完整的单元测试套件（`node --test --test-concurrency=1`），覆盖 OneBot 协议模拟、聊天归档与语义索引、各类自动召回与发送前召回、权限边界（主人/非主人/混合摘要）、群管理与撤回、表情包/图梗库、热重载安全闸、提示词设置与人格排序等；测试使用假 QQ/假路径夹具，不依赖真实 QQ 连接或 GPU。部署不依赖测试套件。
- 请在你的环境按第 5.3 节做端到端验证（NapCat 连线、私聊唤醒、`qq_chat send` 回复）；不同 OneBot 实现/版本的扩展动作支持度可能不同。
