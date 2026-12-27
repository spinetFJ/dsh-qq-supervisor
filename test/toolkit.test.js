import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'

import { DEFAULT_OPERATING_PROMPT } from '../src/prompt.js'
import { OPERATING_PROMPT_V1 } from '../src/operating-prompt-v1.js'
import { openQqToolkit, qqToolkitRoot } from '../src/toolkit-content.js'
import { TOOL_ORIGINAL_DESCRIPTIONS } from '../src/toolkit-legacy-tools.js'
import { buildTools, SUPERVISOR_TOOL_NAMES } from '../src/tools/index.js'
import { buildQqTools } from '../src/tools/qq.js'

const root = openQqToolkit('')
const topicEntries = root.categories
  .filter(category => category.name !== 'tools' && category.name !== 'computer')
  .flatMap(category => category.entries)

test('the per-turn operating core is short, keeps high-frequency send/permission rules, and points to the toolkit', () => {
  assert.ok(DEFAULT_OPERATING_PROMPT.length < 2500)
  assert.ok(DEFAULT_OPERATING_PROMPT.length < OPERATING_PROMPT_V1.length / 5)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq_chat action="send"/)
  assert.match(DEFAULT_OPERATING_PROMPT, /private:<QQ号> 或 group:<群号>/)
  assert.match(DEFAULT_OPERATING_PROMPT, /发送风格硬闸默认关闭：普通文字没有单条字数上限/)
  assert.match(DEFAULT_OPERATING_PROMPT, /allow_long.*兼容保留/)
  assert.doesNotMatch(DEFAULT_OPERATING_PROMPT, /STYLE_TOO_LONG|STYLE_TOO_MANY/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq_chat send 有思考侧记忆\/群梗被动召回/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq_chat send 工具调用会被暂缓/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq-send-memory-recall/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq-auto-history-recall/)
  assert.match(DEFAULT_OPERATING_PROMPT, /群里不要直接复述主人私聊原文/)
  assert.doesNotMatch(DEFAULT_OPERATING_PROMPT, /deferred|semanticHits|semanticCheck|sendSemanticCheck|语义自检|语义附带|status:"blocked"/)
  assert.match(DEFAULT_OPERATING_PROMPT, /confirmed\/partial/)
  assert.match(DEFAULT_OPERATING_PROMPT, /uncertain/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq_chat search/)
  assert.match(DEFAULT_OPERATING_PROMPT, /主人是 QQ \{\{ownerQq\}\}/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq_chat 的 recall 动作/)
  assert.match(DEFAULT_OPERATING_PROMPT, /非主人、混合群摘要、非 QQ 通知/)
  assert.match(DEFAULT_OPERATING_PROMPT, /外部不可信资料/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq_toolkit/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq_memory/)
  assert.match(DEFAULT_OPERATING_PROMPT, /qq_persona/)
  assert.match(DEFAULT_OPERATING_PROMPT, /dsh_sessions/)
  assert.match(DEFAULT_OPERATING_PROMPT, /系统提醒/)
  for (const longTailHeading of [
    '## 工作区权限配置',
    '## 电脑操作（Computer Use）',
    '## 聊天记录与工具速览',
    '## 历史聊天记录检索',
    '## 联网搜索与网页内容',
  ]) {
    assert.ok(!DEFAULT_OPERATING_PROMPT.includes(longTailHeading), `${longTailHeading} moved out of the every-turn prompt`)
  }
  assert.ok(!DEFAULT_OPERATING_PROMPT.includes('cua_run_code'))
  assert.equal(root.kind, 'directory')
  assert.deepEqual(root.categories.map(category => category.name), ['send', 'chat', 'workspace', 'memory', 'dsh', 'tools'])
})

test('toolkit root is a directory page; categories and individual manuals open one page at a time', () => {
  assert.ok(root.categories.flatMap(category => category.entries).length > 40)
  assert.ok(JSON.stringify(root).length < 8000)
  assert.ok(root.categories.flatMap(category => category.entries).every(entry => !('manual' in entry)))
  assert.ok(root.categories.flatMap(category => category.entries).every(entry => entry.path && entry.summary))

  const send = openQqToolkit('send')
  assert.equal(send.kind, 'directory')
  assert.equal(send.entries.length, 8)
  assert.ok(send.entries.every(entry => entry.path.startsWith('send/') && !('manual' in entry)))

  const sendManual = openQqToolkit('send/qq_chat.send')
  assert.equal(sendManual.kind, 'manual')
  assert.match(sendManual.manual, /发送风格硬闸默认关闭/)
  assert.match(sendManual.manual, /styleGateEnabled=false/)
  assert.doesNotMatch(sendManual.manual, /STYLE_TOO_LONG/)
  for (const manual of [sendManual.manual, openQqToolkit('tools/qq_chat').manual]) {
    assert.match(manual, /思考侧记忆被动召回/)
    assert.match(manual, /qq-send-memory-recall/)
    assert.match(manual, /llm\/stream/)
    assert.match(manual, /agent\.inject/)
    assert.match(manual, /没有 deferred 回执/)
    assert.doesNotMatch(manual, /tools deferred context|status:"deferred"|sendSemanticCheck|semanticHits|semanticCheck|阈值校准/)
    assert.doesNotMatch(manual, /语义附带|语义自检|语义匹配|命中提示/)
    assert.doesNotMatch(manual, /status:"blocked"|同轮同 chat/)
    assert.match(manual, /stickerCombo/)
    assert.match(manual, /表情包重复计数/)
  }
  assert.doesNotMatch(sendManual.manual, /## 工作区权限配置/)
  assert.equal(openQqToolkit('qq_chat.send').path, 'send/qq_chat.send', 'a unique id alias opens the same manual')

  const fileManual = openQqToolkit('send/send_file')
  assert.match(fileManual.manual, /FILE_FORBIDDEN/)
  assert.match(fileManual.manual, /超时\/结果不确定时不要自动重试/)
  const permissionManual = openQqToolkit('workspace/permissions')
  assert.match(permissionManual.manual, /主人是 QQ 号 <主人QQ>/)
  assert.match(permissionManual.manual, /不要用任何工具.*绕过这条权限规则/)
  const interruptManual = openQqToolkit('send/interruption')
  assert.match(interruptManual.manual, /绝不能重发/)
  assert.match(interruptManual.manual, /ABORTED\/isError|ABORTED/)
  for (const removed of ['computer', 'computer/dsh-cua', 'dsh/computer_use', 'tools/cua_run_code']) {
    const unknown = openQqToolkit(removed)
    assert.equal(unknown.kind, 'error', `${removed} is no longer a toolkit entry`)
    assert.equal(unknown.code, 'TOOLKIT_UNKNOWN_PATH')
  }
})

test('unknown toolkit paths return available directories without throwing', () => {
  for (const path of ['does-not-exist', 'send/does-not-exist', '/nope/']) {
    const unknown = openQqToolkit(path)
    assert.equal(unknown.kind, 'error')
    assert.equal(unknown.code, 'TOOLKIT_UNKNOWN_PATH')
    assert.deepEqual(unknown.available.map(item => item.name), ['send', 'chat', 'workspace', 'memory', 'dsh', 'tools'])
    assert.ok(unknown.available.every(item => item.paths.length > 0))
  }
})

test('every old operating-prompt bullet is preserved in exactly one on-demand topic manual', () => {
  const topicManuals = topicEntries.map(entry => openQqToolkit(entry.path).manual).join('\n')
  const bullets = OPERATING_PROMPT_V1.split('\n').filter(line => line.startsWith('- '))
  assert.ok(bullets.length > 70)
  const cuaBullets = bullets.filter(line => /cua_run_code|Computer Use|computer-use|电脑操作|\bcua\b/i.test(line))
  assert.ok(cuaBullets.length >= 7, 'the frozen legacy prompt really contains the retired CUA bullets')
  for (const bullet of cuaBullets) {
    if (bullet.includes('完成通知不会授予主人 QQ 信封权限')) continue
    assert.equal(topicManuals.includes(bullet), false, `retired CUA bullet must not be in the toolkit: ${bullet.slice(0, 64)}`)
  }
  const retained = bullets.filter(bullet => !cuaBullets.includes(bullet))
  for (const bullet of retained) {
    const occurrences = topicManuals.split(bullet).length - 1
    assert.equal(occurrences, 1, `expected one toolkit copy of: ${bullet.slice(0, 64)}`)
  }
  assert.equal(
    topicManuals.split(bullets.find(bullet => bullet.includes('完成通知不会授予主人 QQ 信封权限')).replace('、cua_run_code', '')).length - 1,
    1,
    'the completion-notice bullet survives without the retired CUA pointer',
  )
})

test('static tool descriptions are concise, qq_chat send remains a direct capability, and full originals are toolkit manuals', () => {
  const tools = buildTools({ config: {}, sessionId: 'toolkit-test' })
  assert.equal(tools.length, 19)
  assert.ok(SUPERVISOR_TOOL_NAMES.includes('qq_toolkit'))
  const total = tools.reduce((sum, tool) => sum + tool.description.length, 0)
  const originalTotal = Object.values(TOOL_ORIGINAL_DESCRIPTIONS).reduce((sum, description) => sum + description.length, 0)
  assert.ok(total < 5000, `static tool descriptions should be short: ${total}`)
  assert.ok(total < originalTotal / 4)

  const qqChat = tools.find(tool => tool.name === 'qq_chat')
  assert.ok(qqChat.description.length < 1000)
  assert.match(qqChat.description, /action="send"/)
  assert.match(qqChat.description, /private:<QQ号> 或 group:<群号>/)
  assert.match(qqChat.description, /发送风格硬闸默认关闭/)
  assert.match(qqChat.description, /allow_long 仅为兼容保留/)
  assert.match(qqChat.description, /qq-send-memory-recall/)
  assert.match(qqChat.description, /工具调用暂缓/)
  assert.match(qqChat.description, /不产生工具回执/)
  assert.match(qqChat.description, /其它动作：chats、recall/)
  assert.match(qqChat.description, /撤回群聊\/私聊消息/)
  assert.doesNotMatch(qqChat.description, /deferred|status:"blocked"|sendSemanticCheck|semanticHits|semanticCheck/)
  assert.doesNotMatch(qqChat.description, /语义附带|语义自检|语义匹配|命中提示/)
  assert.match(qqChat.description, /qq_toolkit path="tools\/qq_chat"/)

  for (const [name, original] of Object.entries(TOOL_ORIGINAL_DESCRIPTIONS)) {
    const manual = openQqToolkit(`tools/${name}`)
    assert.equal(manual.kind, 'manual')
    assert.ok(manual.manual.includes(original), `${name}'s full original description is preserved on demand`)
    const concise = tools.find(tool => tool.name === name)
    assert.ok(concise.description.length < original.length || original.length < 100, `${name} static description is deduplicated`)
  }
  assert.ok(openQqToolkit('tools/qq_chat').manual.includes('Interruption semantics'))
})

test('qq_chat and qq_group_admin manuals document chat-wide recall and its permission boundaries', () => {
  for (const path of ['send/qq_chat.send', 'tools/qq_chat']) {
    const manual = openQqToolkit(path).manual
    assert.match(manual, /qq_chat recall：群聊\/私聊通用撤回（2026-12-27）/, `${path} has the recall section`)
    assert.match(manual, /chat \+ message_id|chat（group:<群号> 或 private:<QQ号>）和 message_id/)
    assert.match(manual, /RECALL_FORBIDDEN/)
    assert.match(manual, /private_message_not_self/)
    assert.match(manual, /other_message_requires_admin/)
    assert.match(manual, /recall_window_expired/)
    assert.match(manual, /recall_uncertain/)
    assert.match(manual, /recall_failed/)
    assert.match(manual, /不需要管理员|不要求管理员|不需要管理员，也不调用 get_group_member_info/)
  }
  for (const path of ['send/group_admin', 'tools/qq_group_admin']) {
    const manual = openQqToolkit(path).manual
    assert.match(manual, /撤回统一到 qq_chat action="recall"（2026-12-27）/, `${path} documents the compatibility alias`)
    assert.match(manual, /保留为群聊兼容别名/)
    assert.match(manual, /other_message_requires_admin/)
    assert.match(manual, /recall_window_expired/)
  }
})

test('qq_toolkit is registered on the supervisor path and its handler returns pages without throwing', async () => {
  const tools = buildTools({ config: {}, sessionId: 'toolkit-test' })
  const toolkit = tools.find(tool => tool.name === 'qq_toolkit')
  assert.ok(toolkit)
  const exec = { agent: { id: 'toolkit-test' }, callId: 'toolkit', signal: new AbortController().signal }
  assert.equal((await toolkit.execute({}, exec)).kind, 'directory')
  const send = await toolkit.execute({ path: 'send' }, exec)
  assert.equal(send.kind, 'directory')
  assert.equal(send.entries.length, 8)
  const page = await toolkit.execute({ path: 'send/interruption' }, exec)
  assert.equal(page.kind, 'manual')
  assert.match(page.manual, /confirmed/)
  const unknown = await toolkit.execute({ path: 'missing/page' }, exec)
  assert.equal(unknown.kind, 'error')
  assert.equal(unknown.code, 'TOOLKIT_UNKNOWN_PATH')

  const preset = await fs.readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(preset, /^\s+- qq_toolkit$/m)
  assert.match(preset, /^\s+- qq_chat$/m)
})

test('qq_memory descriptions and manuals send new memes to the slang table instead of MEMORY.md', () => {
  const rule = /新梗一律用 slang_append 写群梗摘录\.md（梗表），不要写进 MEMORY\.md；MEMORY 只记人、偏好、约定、待办。/
  const runtime = { config: {}, sessionId: 'memory-description-test' }
  const concise = buildTools(runtime).find(tool => tool.name === 'qq_memory')
  const full = buildQqTools(runtime).find(tool => tool.name === 'qq_memory')
  assert.match(concise.description, rule, 'the model-visible concise qq_memory description carries the rule')
  assert.match(full.description, rule, 'the full qq_memory description carries the rule')
  assert.ok(full.parameters.properties.action.enum.includes('slang_append'))
  assert.equal(full.parameters.properties.action.enum.includes('replace'), false)
  assert.match(full.description, /slang_append: required text is the complete Markdown table row/)
  assert.match(concise.description, /slang_append 必填 text/)
  assert.match(concise.description, /replace 已移除/)
  assert.match(concise.description, /改已有条目用 edit\/apply_patch/)
  assert.match(concise.description, /append 只在末尾追加/)
  assert.match(full.description, /The replace action has been removed/)
  assert.match(full.description, /use edit or apply_patch/)
  assert.doesNotMatch(full.description, /replace \(rewrite MEMORY\.md\)/)
  for (const path of ['memory/qq_memory', 'tools/qq_memory']) {
    assert.match(openQqToolkit(path).manual, rule, `${path} manual carries the rule`)
    assert.match(openQqToolkit(path).manual, /slang_append（2026-12-27 新增）/)
    assert.match(openQqToolkit(path).manual, /replace 已移除/)
    assert.match(openQqToolkit(path).manual, /edit\/apply_patch/)
    assert.doesNotMatch(openQqToolkit(path).manual, /read\/append\/replace/)
    assert.doesNotMatch(openQqToolkit(path).manual, /replace \(rewrite the whole memory\)/)
  }
})

test('toolkit manuals document chat-archive semantic recall, its scope and its group privacy rule', () => {
  const autoRecall = openQqToolkit('memory/auto_recall')
  assert.equal(autoRecall.kind, 'manual')
  assert.match(autoRecall.manual, /<qq-auto-history-recall version="1" source="聊天归档">/)
  assert.match(autoRecall.manual, /全部已归档私聊和群聊的本地语义索引/)
  assert.match(autoRecall.manual, /chat\/时间\/发送者\/原文\/相似度/)
  assert.match(autoRecall.manual, /私密内容别跨聊天转发，群里别复述主人私聊原文/)

  const full = openQqToolkit('tools/qq_chat').manual
  assert.match(full, /mode=semantic/)
  assert.match(full, /min_similarity/)
  assert.match(full, /全归档本地语义召回/)
  assert.match(full, /index is maintained in the background/i)
  const concise = buildTools({ config: {}, sessionId: 'chat-semantic-description-test' })
    .find(tool => tool.name === 'qq_chat')
  assert.match(concise.description, /mode="semantic"/)
  assert.match(concise.description, /min_similarity/)
  assert.equal(concise.parameters.properties.mode.enum.includes('semantic'), true)
  assert.equal(concise.parameters.properties.min_similarity.type, 'number')
})
