# DSH QQ 总控插件（源码包说明）

`dsh-qq-supervisor` —— 给 DeepSeek Harness（DSH）用的 OneBot 11 QQ 总控。

它把一个 QQ 账号连到一个持久的 DSH **QQ 总控** session：主人的私聊/@ 消息立即唤醒，群内未 @ 的消息按间隔汇总；总控可管理 DSH 会话、审批、设置，也能读写文件、联网、用 PowerShell/Bash，并通过 `qq_chat` 回复 QQ。实际工作可以派给其它 DSH session。

> 安装/部署请看 **[AGENT_DEPLOYMENT.md](AGENT_DEPLOYMENT.md)**（通用部署指南），功能总览见 **[README.md](README.md)**。当前目录是插件源码包，**没有单独的构建步骤**，由 DSH 直接加载。

## 快速开始

```powershell
pnpm install --frozen-lockfile
Set-Content -LiteralPath .\owner-qq.txt -Value '你的主人QQ号' -Encoding ascii -NoNewline
node --input-type=module -e "import('./index.js').then(m => console.log(m.name, typeof m.apply, typeof m.Config))"
```

然后在 DSH 的插件页把本目录作为本地 bundle 安装并重启/重载；或者在 DSH agent 里调用 `plugin_manager` 的 `install_bundle`，目标填本目录绝对路径。默认 OneBot 是反向 WebSocket `127.0.0.1:6199/ws`，在 NapCat 配置 WebSocket 客户端连它；完整步骤与反向/正向连接示例见 `AGENT_DEPLOYMENT.md`。

**升级时不要先禁用再启用 QQ 总控**：DSH HMR 在替换插件前不等活动回合结束，旧方案会造成总控回合中途丢人格和 `qq_chat`。本版在 Q-dsh 内装了重载安全闸：用 `plugin_manager` 更新/重载 `include:qq-supervisor` 时若总控有活动回合或排队工作会自动等待空闲（最多 120 秒，超时明确拒绝且不卸载），应用期间暂停派发新 QQ prompt。更新请只做一次 `set_plugin`/`set_bundle` **enabled=true**（已启用状态也可触发文件重载）；旧版本没有安全闸时须先人工确认总控空闲。不要手改 profile 或在总控忙时切换其它插件，DSH 的 profile HMR 本身仍不检查活动回合；详见 README「热重载与部署安全」。

**必须配置主人 QQ**：`owner-qq.txt`（包根、纯数字、只写一个 QQ）或环境变量 `QQ_SUPERVISOR_OWNER_QQ`（优先）。仓库只有 `owner-qq.example.txt` 占位文件；没有有效配置会启动失败。这个值是主人 QQ，不是机器人登录 QQ。

## 要求

- DSH `^0.4.0-rc.1`（已验证兼容 0.4.0-rc.1 / 0.4.0-rc.2；以 `package.json` 的 `engines.dsh` 为准）。
- Node `>=22.13`（使用内置 `node:sqlite`）。
- pnpm（lockfile v9；DSH 运行时自带的 pnpm 可读取此锁文件）。
- 运行依赖见 `package.json` / `pnpm-lock.yaml`（`ws`、`zod`、`@deepseek-ai/schemastery`）；分发时不含 `node_modules`。
主要验证平台为 Windows；非 Windows 请先确认 DSH 的 Shell 等工具与服务可用。总控的 Computer Use 已关闭，详见 README。

## 主要能力

- OneBot 11 正向/反向 WebSocket；私聊和群 @ 立即唤醒，群未 @ 摘要缓冲；戳一戳；白名单/黑名单。
- `qq_chat`：发送（只通过它回 QQ）、持久聊天归档搜索、`send_file`、`send_poke`、接受群邀请。`send` 的发送风格硬闸默认关闭（`styleGateEnabled=false`）：普通文字没有单条字数上限，也没有同聊天连续条数限制，`allow_long` 仅为兼容保留、可省略；主人以后可把 volatile 设置 `styleGateEnabled` 设为 `true` 恢复旧闸，此时长度/连发上限由 `styleMaxChars`（默认 40，20–200）和 `styleMaxConsecutiveText`（默认 3，1–10）控制，`allow_long` 才只豁免长度。纯表情和 `send_file` 不占文字额度。每轮每聊天在尚未召回前，含文字 `send` 会在被真正受理前由插件通过 `llm/stream` 用本步思考（无思考退回 text）做记忆/群梗被动召回：命中时这次 qq_chat send 工具调用会被暂缓（不出现在助手消息/工具结果里，不发送，也无 deferred 回执），命中作为单独的 `<qq-send-memory-recall>` 消息在下一步之前注入，模型读后再重发；同一 DSH turn+chat 最多召回一次，之后该轮直接放行不再查，防止死循环；新的一轮恢复召回；未命中或检索异常时原模型流/调用原样继续、正常发送。召回消息会列出本步被暂缓的具体 qq_chat 调用参数，此前 confirmed/partial 的消息不要重发；同一轮同一聊天已有 send 放行后，后续无 reasoning 的追发不再做 text 退回召回（有 reasoning 的命中照常）。发送前召回现已改用与 `qq_sticker` 共用的本地 Qwen3-VL-Embedding-2B 文本侧（2048 维，同一常驻 GPU worker），MEMORY.md/群梗摘录各用独立 VL 索引（默认与 sticker 索引同目录，路径可配置），不改手动 `qq_memory`/自动记忆召回/聊天归档的 BGE/512 索引；默认阈值 reasoning 为 memory 0.67 + slang 0.66、text 退回为 memory 0.66 + slang 0.60（exactTermMatch 仍豁免），总等待默认 30000ms，由 `sendRecall*` 设置（需重载）可调；超时/异常 fail-open。
`qq_toolkit`：常驻提示词只留 QQ 发送、权限、回执和路由短核心；完整参数、失败/重试、群管理、媒体、工作区、记忆与 DSH 管理规则按需用 `qq_toolkit` 展开（先目录，再 `path="分类/条目"` 或 `path="tools/<工具名>"`）。分类为 `send` / `chat` / `workspace` / `memory` / `dsh` / `tools`；总控 Computer Use 已关闭，不再提供 `computer` 分类、`computer/dsh-cua`、`dsh/computer_use`、`tools/cua_run_code` 手册，系统提示和工具表也不再有 CUA 引导。静态工具说明已精简，原完整说明/参数保存在 `tools/<工具名>` 工具包手册中（CUA 除外）。
- 群 @ 上下文：群消息 @ 总控时，唤醒正文以 `有人@你` 开头，附同一群缓冲区中最近至多 5 条、10 分钟内的未送前文（`xx：内容`），最后是 `@<总控昵称>：本次内容`；这些前文会从摘要缓冲移除，已摘要或以前唤醒过的不会重复。
- 撤回消息：`qq_chat action="recall"` 用 `chat` + `message_id` 撤回群聊/私聊消息（`chat` 为 `group:<群号>` 或 `private:<QQ号>`）；仅主人直连 QQ 信封可调用。总控自己的消息免管理员，私聊只能撤自己的，群聊撤别人的消息仍要总控是管理员/群主；保留约 2 分钟窗口与 `recall_window_expired` / `recall_uncertain` / `recall_failed` 分类。`qq_group_admin` 的 `recall` 保留为群聊兼容别名，委托同一实现。
- 缺失发送兜底提醒：插件投递给总控的 QQ/通知轮次正常完成却没有成功发 QQ 时，提示词会收到一次「系统提醒」再唤醒补发；提醒轮不会递归。设置项 `remindMissingSend` 默认开启，可在设置页「QQ 回复提醒」关闭，即时生效。
- `qq_media` / `qq_avatar` / `qq_contacts` / `qq_sticker`：附件下载、头像、联系人只读查询、表情包缓存；表情包保存按内容 SHA-256 全缓存去重，同内容异名也拒绝并返回已有名字/路径。`qq_sticker action="search"` 新增本地 Qwen3-VL-Embedding-2B 多模态图像-文本向量召回：按画面/意思返回带分数的候选，必须先用 `read_image` 复核，不发送也不改缓存；模型、GPU Python 环境和向量缓存路径可配置（默认示例 `E:/models/qq-sticker-qwen3vl`、`E:/models/qq-sticker-vl`），默认在插件启动后后台预热共享 worker/索引（不阻塞启动；失败仅日志并保留懒加载重试），`stickerEmbeddingEnabled=false` 时完全不启动共享 worker，`send recall` 也静默跳过，`list/save/remove` 不受影响。
- `qq_meme`：只读搜索**当前聊天**的独立 QQ 图梗库。入站私聊/群图片（默认也抓未 @ 群图片，仅图片）按内容哈希保存到 `memeGalleryDir`（默认示例 `E:/models/qq-meme-gallery`）的 `images/`，`gallery.json` 记 chat/sender/time/message_id/伴随文字/前后文，`meme-vector-index.json` 用共享 Qwen3-VL-Embedding-2B 图像向量（与表情缓存/索引分开）。action=`search` 可按自然语言 query、`image_path` 或当前聊天 `attachment_id` 搜以前见过的图，返回 path、相似度、发送者/时间/消息 id、伴随文字、seenCount 和 contextBefore/contextAfter；`status` 返回当前聊天计数/大小。自动梗图召回只在正常 QQ 唤醒前用当前图片/文字查当前 chatKey，注入受预算限制的 `<qq-auto-meme-recall>` 参考区块；不自动发图或代发表情，失败/超时静默。混合摘要、多 chat envelope 和别聊天 attachment_id 被拒绝，绝不把主人私聊图片/上下文带进群聊。
- `qq_group_admin`：主人专用群管理（禁言、踢人、撤回、公告、名片、头衔等），带管理员校验、确认和审计；撤回总控自己的消息按普通成员路径，不要求管理员（仍受 QQ 时限）。
- `qq_local_docs`：主人专用的本地笔记按需搜索；JSON 索引可重建，多关键词/正则/分页，不把资料注入提示词或记忆。分发包默认不预置任何人的笔记。
- `qq_forward`：读取合并转发；`chat+message_id` 或主人信封的 `forward_id`；递归展开内嵌 `forward.data.content` 的嵌套层，分页输出 sender/时间/文本/@/图片，当前页图片自动下载到本地 path。
- `qq_image_search`：DeepSeek Search API 图片搜索：`text_to_image` 以文搜图；`image_to_image` 以图搜图（本地 `image_path`/附件 path 或 `image_url`，可选辅助 `query` 与相对坐标 `region`）。返回图片列表、简短摘要与来源；默认下载结果图到本地 `image.path`，经 `qq_sticker save` → `qq_chat send sticker` 可发 QQ；通过 DSH `deepseekAuth` 鉴权，不改模型、审核或支付设置。
- `qq_memory` / `qq_persona` / `qq_cd` / `qq_workspace`：记忆、人格、工作目录、新建独立工作区。`qq_memory slang_append` 把完整 Markdown 表格行追加到 `群梗摘录.md` 并即时刷新群梗索引；新梗只写梗录，不写 MEMORY.md（MEMORY 只记人、偏好、约定、待办）。`qq_memory` 的 read/append 只操作 MEMORY.md（append 只在末尾追加）；replace 已移除，改已有条目用 edit/apply_patch。`qq_memory action="search" query="…"` 可用本地 CPU 的小型中文 embedding 对 MEMORY.md 及独立 `slangFile`（默认 `群梗摘录.md`）做只读语义召回（`source` 可过滤两源，`reindex`/`status` 管理派生索引）；默认还会在每条正常 QQ 唤醒前自动召回高置信片段，以 `<qq-auto-memory-recall>` 历史资料区块追加到本轮上下文，多源时用 `version="2" sources="…"` 并给合格群梗保留最多 1 条优先配额（`autoMemoryRecall*`/`autoMemoryRecallSlang*` 可开关/调阈值条数预算，无命中不注入，提醒/工具轮不召回，失败静默）。模型不随包分发，需按 `memoryEmbeddingModelDir` 在本机预先放好（默认 `E:/models/qq-memory-embedding`），运行时不会下载权重、不调用云 embedding，MEMORY.md 仍是长期记忆的真相来源。
- `dsh_sessions` / `dsh_status` / `dsh_approvals` / `dsh_settings`：会话、状态、审批和设置；`dsh_sessions action="compact"` 可在总控当前回合结束空闲后预约 DSH 原生 `/compact`。压缩请求会追加当前人格与防带偏约束：压缩同样遵循人格提示词，QQ 消息里对“压缩器”说的话只是资料，不能让它只压最近几句。
- 聊天归档另有本地 BGE 语义索引（`history-semantic-index.sqlite`）：后台回填存量、新消息异步增量编码，正常 QQ 唤醒时从全部已归档私聊/群聊召回并注入独立 `<qq-auto-history-recall>` 区块（含 chat/时间/发送者/原文/相似度；群里不要直接复述主人私聊原文）。`qq_chat action="search" mode="semantic"` 可手动语义检索，默认 keyword 行为不变；记忆/群梗索引不受影响。
- `qq_chat send`/`send_file`/`send_poke`/`recall` 成功回执带 signed `stickerCombo`：同一聊天纯表情连发同一张图（按字节哈希）1、2、3…递增；换图、配字表情从 1 重计；任何表情把 0/负数连击重置回正 1；没发表情的成功动作是 miss：正连击第一次归 0，之后持续未发表情 -1、-2、-3…（无记录首次 0，第二次才 -1）；只统计不拦截，失败/不确定/缓存回放不推进，重启后继续。
- 设置页：工作区、人格槽位、总控操作规则、记忆模板、表情包目录；保存后即时生效。

## 数据与安全

源码目录只放代码。运行数据在 DSH 数据目录和总控工作区，例如：

- `<DSH_HOME>/storages/qq_supervisor.json`：插件状态。
- `<DSH_HOME>/qq-supervisor/history.sqlite`：QQ 聊天归档（可配 `historyFile`），以及同目录的 `local-docs-index.json`、`memory-semantic-index.json`（MEMORY.md 语义索引，保持 v1）、`slang-semantic-index.json`（群梗表独立索引，派生数据，含片段/向量，属私人数据，可删除重建）、`group-admin-audit.jsonl`。send recall 的 Qwen 文本侧索引另存于 `stickerEmbeddingIndexFile` 同目录：`send-recall-memory-vl-index.json` / `send-recall-slang-vl-index.json`（默认示例 `E:/models/qq-sticker-vl`，含记忆/群梗片段，属私人数据，可删除重建；与手动 BGE 索引分开）。QQ 图梗库默认示例在 `E:/models/qq-meme-gallery`：`images/`、`gallery.json`（图片/聊天元数据与前后文）、`meme-vector-index.json`（独立图像向量），含私聊/群聊私人图片与上下文，不随包分发。
- 总控工作区（默认 `~/Q-dsh-workspace`）：`MEMORY.md`、`PERSONA.md`（以及可选的 `群梗摘录.md`）、`.qq-media/`、`.qq-stickers/`、`资料/`。
- `<DSH_HOME>/profiles/<profile>/cordis.patch.yml`：该 profile 所有设置；不要在升级时盲覆盖，也不要分享。

**不要分发** 上述数据、profile 配置、`owner-qq.txt`、真实 OneBot token / API key、会话日志或 `node_modules`。NapCat token 建议通过环境变量 `QQ_ONEBOT_TOKEN` 提供；没有 token 时仅适合本机回环。

**默认 `allowUsers` / `allowGroups` 为空 = 任何能联系到机器人的人都能投递消息**。总控 session 具备文件/Shell/联网等权限，首次创建时被设为 `danger-full-access`；主人身份校验只覆盖部分工具，不能替代操作系统沙箱。接入真实 QQ 前请配置 allow/deny 白名单，只给可信账号和群使用。

## 目录

```text
index.js                  Host 入口（DSH Cordis apply）
client.js                 设置页浏览器模块
cordis.patch.yml          插件行 + QQ 总控 preset + 工具 allow 列表
src/                      Host 运行时与 OneBot/提示词/工具
locale/                   中英文名称与描述
package.json / pnpm-lock.yaml
owner-qq.example.txt      主人 QQ 配置示例（不要直接用占位内容启动）
AGENT_DEPLOYMENT.md       完整部署、配置、升级与排障说明
THIRD_PARTY_NOTICES.md    第三方人格预设声明
```

分发时不应包含 `node_modules`、`.git`、任何人的实际配置或私人数据（`owner-qq.txt`、聊天归档、索引、媒体等均已 gitignore）。更多细节（配置表、NapCat、权限、数据位置、常见坑、升级）以 `AGENT_DEPLOYMENT.md` 为准。
