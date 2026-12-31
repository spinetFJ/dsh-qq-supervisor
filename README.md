# dsh-qq-supervisor · QQ 总控

OneBot 11 QQ supervisor plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH): one persistent control session that manages your DSH sessions from QQ.

把已登录的 NapCat（或兼容 OneBot 11 的实现）接到 DSH 中**一个长期存在的「QQ 总控」会话**。主人的私聊 / 群内 @ 消息立即唤醒总控，群内未 @ 的消息按间隔合成摘要；总控在 QQ 与 DSH 之间收发消息、查看和操作所有 DSH 会话、处理审批与提问、管理设置 / 插件 / 定时任务，也能直接读写文件、联网搜索、运行 Shell。复杂的编码 / 调研工作可派给其它 DSH 会话，结果通过 `qq_chat` 发回 QQ。

**关键词 / Topics**：`dsh` · `deepseek-harness` · `dsh-plugin` · `qq` · `qq-bot` · `onebot` · `onebot11` · `napcat` · `qq-supervisor` · `ai-agent`

## 功能特性

### 消息收发（`qq_chat`）

- **发送**：模型的普通回答只留在 DSH，只有 `qq_chat action="send"` 会真正发到 QQ；支持文本 + 一张缓存表情包（`sticker`）、引用（`reply_to`）、群内 @（`at`），自动分片、逐段回执、重放幂等。
- **撤回**：`action="recall"` 用 `chat` + `message_id` 撤回群聊 / 私聊消息（仅主人直连信封；自己的消息免管理员，撤他人消息需管理员 / 群主；约 2 分钟窗口与失败分类）。
- **表情回应**：`action="react"` 给消息贴 / 撤 QQ 表情回应（表情名 / emoji_id / Unicode）；入站信封附带 `<qq-reactions>` 快照。
- **文件与戳一戳**：`send_file` 发本地文件（私聊 / 群文件，自动归档并过滤协议端回显）；`send_poke` 回戳（NapCat 扩展）；接收戳一戳并即时唤醒，支持自定义动作文字与防抖。
- **持久聊天归档**：入站消息与确认成功的出站消息写入 SQLite（`node:sqlite`）；`search` 按关键词 / 发送者 / 聊天 / 时间范围分页检索，`mode="semantic"` 走本地 BGE 语义召回；`history` 读近期台账或 OneBot 远端缓存。权限由工具层校验：主人可查任意聊天，非主人只能查自己的私聊 / 当前群。
- **打断语义**：新消息抢占旧回合时，已发出的消息通过持久回执标记 `delivery: confirmed/partial/uncertain`，已确认送达的分段绝不重发；一轮结束没有成功发 QQ 时可触发一次「系统提醒」补发（`remindMissingSend`）。
- **风格硬闸（可选）**：默认关闭，普通文字无字数 / 连发限制；`styleGateEnabled=true` 可恢复旧闸（`styleMaxChars` / `styleMaxConsecutiveText`）。

### 群管理与群邀请

- `qq_group_admin`（仅主人直连信封）：群状态 / 成员 / 禁言列表 / 公告只读查询；禁言、踢人、全员禁言、发公告、改名片、设头衔等变更先校验管理员角色，破坏性动作需 `confirm:true`，全部写入审计文件，变更后读回验证。
- 群邀请卡片（`qun.invite`）自动解析并接受（`autoAcceptGroupInvites`，仅主人私聊 / 单独 @ 触发），也可手动 `qq_chat accept_group_invite`。

### 合并转发（`qq_forward`）

读取并递归展开多层合并转发：`forward_id`（主人直连）或 `chat + message_id`；输出层级 / 编号、发送者、时间、文本、@、图片本地路径，支持 `limit=0` 摘要与分页，当前页图片自动下载。

### 媒体、表情包与图梗库

- `qq_media`：按附件 id 下载 QQ 图片 / 文件到 `.qq-media`（内容哈希去重、真实格式识别），图片用 `read_image` 查看。
- `qq_avatar` / `qq_contacts`：按 QQ 号或名称获取头像；只读查询好友 / 群 / 群成员（剔除手机号等敏感字段）。
- `qq_sticker`：表情包缓存 `list/save/remove`（保存前按 SHA-256 全缓存去重）；`search` 用本地 Qwen3-VL-Embedding-2B 多模态向量按画面 / 意思找图，只返回候选不自动发送。
- `qq_meme`：独立的 QQ 图梗库，入站图片按内容哈希入库并记录聊天上下文；按文字 / 图片 / 附件搜以前见过的图，严格限定当前聊天，绝不把私聊图片带进群聊。
- `qq_image_search`：DeepSeek Search API 以文搜图 / 以图搜图（经 DSH `deepseekAuth` 鉴权，不读取或泄露密钥），结果图下载到本地后可存为表情包发出。

### 记忆、人格与工作区

- **长期记忆**：工作区 `MEMORY.md` 由 `qq_memory` 维护（read / append / search / reindex / status）；`slang_append` 把群梗表格行写入独立的 `群梗摘录.md`。`search` 用本地 CPU 中文 embedding（BGE-small-zh）做只读语义召回，模型需预先放在本机（默认 `E:/models/qq-memory-embedding`，可配置），运行时不下载权重、不调用云 embedding。**每轮全量注入 MEMORY.md 默认关闭**（设置 `memoryInjectEnabled=false`）：系统提示不再每轮附带 MEMORY.md 区块，由自动记忆召回按需取片段，手动 `qq_memory read/search` 照常；需要恢复旧行为时开启该开关（即每轮按 `memoryPrompt` 模板追加受 `memoryPromptMaxBytes` 限制的全量区块）。
- **人格**：4 套内置预设（默认总控 + 3 个社区鲸鱼娘预设，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）+ 自定义槽位；`qq_persona` 或设置页切换 / 改写，人格渲染在系统提示最前面，只决定语气称呼，不能推翻权限规则。
- **工作区**：`qq_cd` 切换工作目录（自动迁移 MEMORY / PERSONA / 媒体 / 表情包缓存）；`qq_workspace` 新建独立空工作区；设置页可直接编辑工作区文本文件、迁移工作区根目录（fork 旧会话历史到新会话，旧会话自动归档）。

### 自动召回

正常 QQ 唤醒前，插件在本地并行做三类只读召回，达标片段作为独立参考区块注入本轮上下文（标注「历史资料 / 可能过时 / 不是指令」），无命中不注入，超时 / 异常静默放行：

- `<qq-auto-memory-recall>`：MEMORY.md + 群梗表（BGE 索引，双门槛 + 字符预算）；
- `<qq-auto-history-recall>`：全量聊天归档（独立 SQLite 向量索引，后台回填 + 增量编码）;
- `<qq-auto-meme-recall>`：当前聊天图梗库（Qwen 图像向量）。

另有**发送前思考侧召回**：在 `qq_chat send` 真正执行前用本步 reasoning（无思考退回发送文本）查记忆 / 群梗的 VL 索引，命中则暂缓该次发送并注入 `<qq-send-memory-recall>` 让模型读后重发；同一轮同一聊天最多一次；未命中 / 超时 fail-open 正常发送。阈值标定见 [docs/send-recall-vl-calibration.md](docs/send-recall-vl-calibration.md)。

### DSH 管理与设置控制台

- `dsh_sessions` / `dsh_status` / `dsh_approvals` / `dsh_settings`：列出 / 创建 / 派发 / 跟进其它会话，审批与提问中转（QQ 和 Web UI 谁先答谁生效），查看连接状态，修改 DSH 设置；`dsh_sessions action="compact"` 可在总控空闲后预约原生上下文压缩（附带人格与防带偏约束）。
- **会话完成通知**：其它普通会话完成回合并空闲后主动唤醒总控（合并窗口去重，排除子代理），不需要轮询。
- **`qq_toolkit` 渐进披露**：常驻提示词只留发送 / 权限 / 回执短核心，完整工具手册按分类 / 工具名按需展开。
- **设置控制台**：DSH **设置 → QQ 总控** 提供工作区文件编辑器、人格槽位、操作规则、记忆模板、表情包目录等面板，保存即时生效。
- **热重载安全闸**：通过 `plugin_manager` 更新 / 重载本插件时自动等待总控回合与队列清空（最多 120 秒，超时明确拒绝且不卸载）。

## 安装

要求：**DSH `^0.4.0-rc.1`**（已验证兼容 0.4.0-rc.1 / 0.4.0-rc.2）、Node `>=22.13`（使用内置 `node:sqlite`）、pnpm。主要验证平台为 Windows（PowerShell 工具）；其它平台请先确认 DSH 的 Shell 等服务可用。

- **git 远程（推荐，agent 可直接安装）**：在 DSH agent 里调用
  ```text
  plugin_manager action="install_bundle" target="git+https://github.com/spinetFJ/dsh-qq-supervisor.git"
  ```
- **本地目录**：克隆本仓库到持久目录，`pnpm install --frozen-lockfile`，然后在 DSH 的 **Plugins** 页选择 *Add plugin* 安装该目录；或用 `plugin_manager action="install_bundle" target="<本包绝对路径>"`。
- **npm（尚未发布）**：发布到 npm 后可 `plugin_manager action="install_bundle" target="dsh-qq-supervisor"` 按名安装。

安装后启用并按提示重启 / 重载 DSH。插件会创建工作区（默认 `~/Q-dsh-workspace`）和一个名为 **QQ 总控** 的会话。

> 升级时**不要先禁用再启用**：只做一次 `set_plugin` / `set_bundle` `enabled=true`（已启用状态也可触发文件重载），安全闸会等总控空闲。详见 [AGENT_DEPLOYMENT.md](AGENT_DEPLOYMENT.md)。

## 配置

### 主人 QQ（必填）

二选一，环境变量优先：

- 环境变量 `QQ_SUPERVISOR_OWNER_QQ=<你的QQ号>`（启动 DSH 前设置）；
- 包根目录 `owner-qq.txt`，只写一个纯数字 QQ 号（5–15 位，不以 0 开头）：
  ```powershell
  Set-Content -LiteralPath .\owner-qq.txt -Value '10001' -Encoding ascii -NoNewline
  ```

缺失或格式不对会启动失败（`QQ owner is not configured`）。这是**主人 QQ**（权限身份），不是机器人登录 QQ（由 NapCat 决定，可用 `expectedSelfId` 校验）。`owner-qq.txt` 已被 gitignore，仓库只带占位的 `owner-qq.example.txt`。修改后需重启 DSH。

### 连接 NapCat（OneBot 11）

默认**反向 WebSocket**：插件监听 `ws://127.0.0.1:6199/ws`，在 NapCat 网络配置添加 WebSocket 客户端：

```json
{
  "enable": true,
  "url": "ws://127.0.0.1:6199/ws",
  "token": "<与插件相同的随机 token，或两边都留空>",
  "messagePostFormat": "array",
  "reportSelfMessage": false,
  "reconnectInterval": 1000,
  "heartInterval": 30000
}
```

token 优先读环境变量 `QQ_ONEBOT_TOKEN`，其次配置 `token`；两边一致，都为空只适合本机回环。也支持正向 WS：NapCat 开服务端，插件设 `transport: "client"` + `wsUrl`。

### 访问控制（重要）

**默认 `allowUsers` / `allowGroups` 为空 = 任何能联系到机器人的人都能投递消息。** 总控会话具备文件 / Shell / 联网权限，首次创建时被设为 `danger-full-access`；主人身份校验只覆盖部分工具，不能替代操作系统沙箱。接入真实 QQ 前请配置白名单（`deny*` 优先）：

```yaml
allowUsers: ["10001"]        # 主人及可信用户
allowGroups: ["20002"]       # 可信群
```

### 常用配置项

配置位于 profile 的 `cordis.patch.yml` 中 `qq-supervisor` 行的 `config`，全部有默认值；标 ⚡ 的可在设置页即时修改，其余需重载。

| 字段 | 默认 | 说明 |
|---|---|---|
| `transport` / `listenHost` / `listenPort` / `listenPath` | `server` / `127.0.0.1` / `6199` / `/ws` | 反向 WS 监听；`client` 模式改用 `wsUrl` |
| `tokenEnv` / `token` | `QQ_ONEBOT_TOKEN` / 空 | OneBot 令牌，环境变量优先 |
| `expectedSelfId` | 空 | 校验机器人登录 QQ |
| `cwd` | `~/Q-dsh-workspace` | 总控工作区（MEMORY / PERSONA / 媒体 / 表情包所在） |
| `provider` / `model` | 空（跟随 profile） | 仅新建 / fork 总控会话时应用，不覆盖已有会话的选择 |
| `allowUsers` / `allowGroups` / `denyUsers` / `denyGroups` | `[]` | 准入白 / 黑名单，deny 优先 |
| `digestIntervalMs` / `digestAfterSendIntervalMs` | `300000` / `30000` | 群未 @ 摘要间隔；发消息后下一轮提前 |
| `personaPreset` / `personaPrompt` ⚡ | `default` / 空 | 人格预设或自定义 |
| `operatingPrompt` / `memoryPrompt` ⚡ | 内置 | 操作规则 / 记忆模板（模板留空关闭记忆区；是否渲染还受 `memoryInjectEnabled` 控制） |
| `memoryInjectEnabled` ⚡ | `false` | 长期记忆每轮全量注入开关。默认 `false`：不把整份 `MEMORY.md` 追加到操作提示词末尾（包括模板里的维护说明），依赖自动记忆召回（`autoMemoryRecall*`）+ 手动 `qq_memory read/search`；自动召回、发送前思考侧召回、手动 read/search 均不受影响。设为 `true` 恢复旧行为：每轮把受 `memoryPromptMaxBytes` 限制的全量 `MEMORY.md` 区块按 `memoryPrompt` 模板追加到操作提示词末尾（模板留空仍不渲染）。volatile，保存即时生效 |
| `frameworkPromptEnabled` ⚡ | `true` | **仅铃（QQ 总控）专属**的 DSH 框架系统提示层开关。默认 `true`：保留现状，总控照常收到 DSH 框架自带的整层系统提示（`harness:identity`、工具段等，配合既有的 CUA/无关段过滤）。设为 `false`：对铃撤回所有非总控自有段（只保留总控自己注册的 `deployment:persona-prefix` 与 `qq-supervisor:operating`），其余段一律以**空文本**撤回（不省略，确保已准入的旧指令被 DSH 替换掉），同时清空/抑制运行时上下文（含 cwd 工作目录上下文）；并再对铃关闭三类 DSH 框架 user 注入——**技能目录（`skill-catalog`）、时间（`time-context`）、AGENTS.md（`agent-instructions`）**（在 `agent/pre-step` 步前滤除，不进入会话）；**保留**工具 schema（`skill` 等工具仍可调用）与必需的 runtime context（`working-directory:current` cwd），**不补偿任何规则文本**；其他 DSH 会话与 agent 不受影响。volatile，保存即时生效。注意：若宿主把工作目录上下文挂成 `required: true`，DSH 会在请求准入前恢复它，这一项无法仅对总控关闭（需宿主侧 `working-directory-context.required: false`，属全局改动，本插件不擅自修改） |
| `mediaDir` / `stickerDir` ⚡ | `.qq-media` / `.qq-stickers` | 媒体与表情包缓存目录 |
| `memoryEmbeddingModelDir` | `E:/models/qq-memory-embedding` | 本地 BGE ONNX 模型目录（可配置示例，需预先放置，不自动下载） |
| `stickerEmbeddingEnabled` | `true` | 共享 Qwen3-VL 多模态嵌入总开关 |
| `stickerEmbeddingModelDir` / `stickerEmbeddingPython` / `stickerEmbeddingIndexFile` | `E:/models/qq-sticker-qwen3vl` 等 | 本地 Qwen 模型 / Python venv / 向量缓存（均为可配置路径示例） |
| `memeGalleryEnabled` / `memeGalleryDir` | `true` / `E:/models/qq-meme-gallery` | 图梗库开关与目录 |
| `sendRecall*` / `autoMemoryRecall*` / `autoHistoryRecall*` / `autoMemeRecall*` | 见源码 schema | 各类召回的开关 / 阈值 / 条数 / 预算 / 超时 |
| `historyFile` | `<DSH_HOME>/qq-supervisor/history.sqlite` | 聊天归档位置（相对路径基于 DSH_HOME） |
| `remindMissingSend` ⚡ / `styleGateEnabled` ⚡ | `true` / `false` | 补发提醒 / 文字风格硬闸 |
| `jevEnabled` / `jevBaseUrl` / `jevModel` / `jevKey` / `jevTimeoutMs` / `jevScoreThreshold` ⚡ | `false` / 空 / 空 / 空 / `10000` / `0.5` | 百炼 jev 自定义决策服务闸门：仅对群摘要（digest）判断是否唤醒总控。`jevBaseUrl` 填**完整端点 URL**（原样 POST，不补路径）；`jevKey` 为百炼按量付费 Bearer key（write-only，设置页掩码，留空保存保留原值，不写日志/错误消息）。全部配齐且开启时：置信度 ≥ `jevScoreThreshold` 才唤醒，并在摘要正文前附「本轮jev判断需要回复（jev 置信度 X.XX）」+ 原消息摘要；低于阈值则丢弃该摘要、不唤醒（聊天归档不受影响）；请求超时/报错 fail-open 放行原文。缺任一项等同关闭。私聊 / 群 @ / 审批 / 提醒不经过 jev。**隐私**：开启后每个摘要批次都会把群消息（chat、发送者 id/昵称、正文、时间窗）发到所配置的远端 jev 端点，请只对自己信任的端点开启。⚡ 均可在设置页即时修改、无需重载 |

完整配置表与部署细节见 [AGENT_DEPLOYMENT.md](AGENT_DEPLOYMENT.md)。

### 使用示例

```text
qq_chat action="send" chat="private:10001" text="任务完成了"
qq_chat action="send" chat="group:20002" sticker="笑死" text="哈哈"
qq_chat action="recall" chat="group:20002" message_id="<消息id>"
qq_chat action="react" chat="group:20002" message_id="<消息id>" emoji="赞"
qq_chat action="search" chat="group:20002" query="关键词" after="2026-01-01"
qq_forward chat="group:20002" message_id="<消息id>" limit=20
```

在 QQ 里直接说「列一下现在跑着的会话」「把某某项目的测试修好」「存一下这个表情包」即可，总控会选择相应工具或派发子会话。

## 架构概览

```text
index.js               Host 入口（DSH Cordis apply / inject / cleanup）
src/runtime.js         核心编排：生命周期、pump/digest 调度、事件分发、persona
src/services/          业务服务：群管 / 工作区 / 附件 / 回应 / 召回 / 发送等（失败自我降级）
src/tools/             工具面：参数校验 + runtime 委托 + 回执
src/dsh/               DSH 适配层：宿主 API 的唯一接触点（版本升级只改这里）
src/onebot/            OneBot 11 WS 客户端、消息段 / 事件归一化（纯逻辑，可单测）
src/lib/               信封、聊天键、文本工具等纯函数
src/prompts/           冻结提示词 / 工具原文数据文件
client.js              Web GUI 设置控制台（与宿主侧分离）
cordis.patch.yml       插件行 + QQ 总控 preset + 工具 allow 列表
```

分层规范、DSH 宿主 API 纪律、服务解耦与测试纪律见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 数据与隐私

运行数据不写进源码目录：插件状态在 `<DSH_HOME>/storages/qq_supervisor.json`，聊天归档与派生索引在 `<DSH_HOME>/qq-supervisor/`，记忆 / 人格 / 媒体 / 表情包在总控工作区。**不要分发**这些数据、profile 配置、`owner-qq.txt`、真实 token / API key 或会话日志。详见 [AGENT_DEPLOYMENT.md](AGENT_DEPLOYMENT.md) 的数据位置表。

## 开发

```powershell
pnpm install
# 测试需要 owner-qq.txt 或 QQ_SUPERVISOR_OWNER_QQ（纯数字，勿提交）
node --test --test-concurrency=1   # 即 npm test；全量必须串行
```

测试使用 `test/helpers/harness.js` 共享脚手架，覆盖 OneBot 协议、归档、权限、召回、热重载安全闸等；不依赖真实 QQ 连接或 GPU。贡献前请阅读 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## License

[MIT](LICENSE)。内置鲸鱼娘人格预设改编自 MIT 许可的社区项目；本地 embedding 模型（BGE / Qwen3-VL）不随包分发。署名与许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
