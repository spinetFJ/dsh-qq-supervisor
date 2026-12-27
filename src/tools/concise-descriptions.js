/**
 * Runtime-visible one-paragraph tool descriptions.
 *
 * Detailed parameters, failure/retry rules, and permission wording live in
 * qq_toolkit pages created from the frozen originals. Keeping the static
 * tool schema short removes the same long rules from every model step.
 */

const manual = name => `完整说明用 qq_toolkit path="tools/${name}"。`

export const CONCISE_TOOL_DESCRIPTIONS = {
  qq_chat: [
    'QQ 发送与聊天入口。日常直接 action="send"：chat 用信封里的 private:<QQ号> 或 group:<群号>，text 或 sticker；引用 reply_to=message_id，群 @ 用 at=["QQ号"]。',
    '发送风格硬闸默认关闭：普通文字没有单条字数上限，也不限制同聊天连续条数，直接发送即可；allow_long 仅为兼容保留、可省略。只有主人以后显式启用 styleGateEnabled 时，才会按当前 styleMaxChars/styleMaxConsecutiveText 生效。没拿到 confirmed/partial 不要声称已送达。',
    '含文字的 send 有思考侧记忆/群梗被动召回：在你思考后、它真正被受理前，插件自动用本步思考查现有 MEMORY.md+群梗索引；命中会把这次 qq_chat send 工具调用暂缓，不实际发送、不产生工具回执，并把命中作为单独的 <qq-send-memory-recall> 用户消息插到下一步之前。读完召回消息后只重发它列出的被暂缓调用；已 confirmed/partial 的不要重发。同一轮同一 chat 最多召回一次，之后该轮直接发送；同一轮同一 chat 已有 send 放行后，无思考的追发不再做 text 退回召回；新的一轮恢复。没有命中、检索异常或跳过时原样调用，回执只有 status/chat/messageIds/parts 等旧字段。',
    '其它动作：chats、recall、react、history、search、send_file、send_poke、accept_group_invite。react 用 chat+message_id+emoji 贴/撤表情回应（emoji 用爱心/赞等名或 id，set:false 撤）。search 默认 keyword；mode="semantic" 自然语言全归档语义召回，可选 min_similarity。回执 stickerCombo 记表情连发计数。recall 用 chat + message_id 撤回群聊/私聊消息：仅主人直连信封可用；总控自己的消息免管理员，私聊只能撤自己的消息，群聊撤别人的消息仍要总控是管理员/群主。',
    manual('qq_chat'),
  ].join(' '),
  qq_memory: `长期记忆 MEMORY.md 与独立群梗表：read/append 仅操作 MEMORY.md，append 只在末尾追加；replace 已移除，改已有条目用 edit/apply_patch；新梗一律用 slang_append 写群梗摘录.md（梗表），不要写进 MEMORY.md；MEMORY 只记人、偏好、约定、待办。slang_append 必填 text（完整 Markdown 表格行），追加后自动刷新梗索引并返回 chunks/fresh；search 默认同时查两源（source=all|memory|slang），reindex/status 管两源索引。自动召回会给合格梗条目最多 1 条优先配额（总 topK 不变，其余给 MEMORY）。何时记录与参数细节见 qq_toolkit path="memory/qq_memory"。${manual('qq_memory')}`,
  qq_persona: `读取/切换/改写人格提示词。${manual('qq_persona')}`,
  qq_media: `按 <qq-attachment> 的 id 下载或查看 QQ 图片/文件。${manual('qq_media')}`,
  qq_cd: `查看或切换当前总控会话的工作目录。${manual('qq_cd')}`,
  qq_workspace: `查看或新建独立工作区，不迁移当前总控。${manual('qq_workspace')}`,
  qq_sticker: `表情包缓存：search / list / save / remove。search 用本地多模态模型按画面或意思找图（只列候选，先 read_image，再决定是否发送；不自动代发）。${manual('qq_sticker')}`,
  qq_meme: `只读搜索当前聊天的旧梗图库：按文字/图片找以前见过的图与当时上下文；绝不跨聊天，不自动发图或代发表情。${manual('qq_meme')}`,
  qq_contacts: `只读查询好友、群和群成员列表。${manual('qq_contacts')}`,
  qq_avatar: `按 QQ 号或 name 获取头像。${manual('qq_avatar')}`,
  qq_group_admin: `主人专用群管理（只读/变更/审计）。recall 保留为群聊兼容别名并委托同一个撤回实现；群聊/私聊撤回优先用 qq_chat action="recall"。${manual('qq_group_admin')}`,
  qq_local_docs: `本地资料按需检索 search / refresh / status。${manual('qq_local_docs')}`,
  qq_forward: `读取并递归展开合并转发。${manual('qq_forward')}`,
  qq_image_search: `DeepSeek 图片搜索：以文搜图/以图搜图。${manual('qq_image_search')}`,
  dsh_sessions: `DSH 会话管理入口：list / presets / state / read / send / wait / create / cancel / rename / fork / select_model / compact / queue_edit 等。${manual('dsh_sessions')}`,
  dsh_status: `连接、运行中会话、待审批/提问、后台任务和定时任务总览。${manual('dsh_status')}`,
  dsh_approvals: `列出并处理 <dsh-approval> / <dsh-question> 通知。${manual('dsh_approvals')}`,
  dsh_settings: `查看/修改设置命名空间；plugin_manager 和 schedule_* 也有各自手册。${manual('dsh_settings')}`,
}

export function conciseToolDescription(name, fallback) {
  return CONCISE_TOOL_DESCRIPTIONS[name] ?? fallback
}
