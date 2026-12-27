import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { LocalDocsIndex, parseLocalDocs } from '../src/local-docs.js'
import { OWNER_QQ } from '../src/owner.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildLocalDocsTool } from '../src/tools/local-docs.js'

const OWNER_ENVELOPE = `<qq-message chat="private:${OWNER_QQ}" sender_id="${OWNER_QQ}" addressed="true">查一下群梗</qq-message>`
const OTHER_ENVELOPE = '<qq-message chat="private:20001" sender_id="20001" addressed="true">查一下群梗</qq-message>'
const OWNER_DIGEST = `<qq-digest count="1"><qq-message chat="group:900" sender_id="${OWNER_QQ}" addressed="false">摘要</qq-message></qq-digest>`
const NON_QQ_NOTICE = '<dsh-session-completions count="1">系统通知</dsh-session-completions>'

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-local-docs-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const NOTES = [
  '# 测试辞典',
  '',
  '这是开场白，不是表格。',
  '',
  '## 通用梗',
  '',
  '| 词条 | 含义 | 用法 |',
  '|---|---|---|',
  '| 牢 | 玩得难受 | 常用于自嘲 |',
  '| 塔塔开 | 开打 | 起哄 |',
  '| 中二 | CHUNITHM 音游 | 聊街机时用 |',
  '',
  '## 操作',
  '',
  '- 音游手台控制器，控制器相关的说明。',
  '- 另一种条目，也包含控制器。',
  '',
  '## 长段落',
  '',
  `${'甲'.repeat(1200)}极长关键词${'乙'.repeat(1200)}`,
  '',
].join('\n')

const ROOT_NOTE = [
  '# 群梗摘录',
  '',
  '| 词条 | 含义 |',
  '|---|---|',
  '| 控制器 | 街机手台设备 |',
  '',
].join('\n')

async function makeFixture(dir) {
  const workspace = path.join(dir, 'workspace')
  await fs.mkdir(path.join(workspace, '资料'), { recursive: true })
  await fs.mkdir(path.join(dir, 'state'), { recursive: true })
  await fs.writeFile(path.join(workspace, '资料', 'notes.md'), NOTES, 'utf8')
  await fs.writeFile(path.join(workspace, '群梗摘录.md'), ROOT_NOTE, 'utf8')
  const index = new LocalDocsIndex({
    indexFile: path.join(dir, 'state', 'local-docs-index.json'),
    workspaceRoot: workspace,
    docsDir: '资料',
    extraFiles: ['群梗摘录.md'],
  })
  return { workspace, index, indexFile: index.indexFile }
}

test('parseLocalDocs extracts table rows with headers, list items and paragraphs with line/section locations', () => {
  const entries = parseLocalDocs(NOTES)
  const table = entries.filter(entry => entry.kind === 'table_row')
  assert.equal(table.length, 3)
  assert.equal(table[0].section, '测试辞典 › 通用梗')
  assert.equal(table[0].line, 9)
  assert.match(table[0].text, /^词条：牢 ｜ 含义：玩得难受 ｜ 用法：常用于自嘲$/)
  assert.match(entries.find(entry => entry.kind === 'list_item' && entry.text.includes('音游手台')).text, /音游手台控制器/)
  assert.match(entries.find(entry => entry.kind === 'paragraph' && entry.text.includes('开场白')).text, /开场白/)
  const long = entries.find(entry => entry.text.includes('极长关键词'))
  assert.ok(long)
  assert.ok(Array.from(long.text).length > 2400)
})

test('local docs index persists, auto-refreshes on source changes, and searches with keywords/regex/source/limit', async () => {
  await withTempDir(async dir => {
    const { workspace, index, indexFile } = await makeFixture(dir)
    const initial = await index.status()
    assert.equal(initial.rebuilt, true)
    assert.equal(initial.sources.length, 2)
    assert.equal(initial.totalEntries > 6, true)
    assert.ok((await fs.stat(indexFile)).isFile(), 'index is written to disk')

    const all = await index.search({ query: '音游 控制器' })
    assert.equal(all.total, 1)
    assert.equal(all.results.length, 1)
    assert.equal(all.results[0].source, '资料/notes.md')
    assert.equal(all.results[0].kind, 'list_item')
    assert.match(all.results[0].text, /音游手台控制器/)
    assert.ok(all.results[0].entryId.startsWith(`资料/notes.md#L${all.results[0].line}`))
    assert.deepEqual(all.results[0].matchedTerms.sort(), ['控制器', '音游'].sort())

    const any = await index.search({ query: '音游 控制器', match: 'any' })
    assert.equal(any.total, 4)
    assert.equal(any.hasMore, false)

    const rootOnly = await index.search({ query: '控制器', source: '群梗摘录.md' })
    assert.equal(rootOnly.total, 1)
    assert.equal(rootOnly.results[0].source, '群梗摘录.md')
    assert.match(rootOnly.results[0].text, /词条：控制器/)

    const regex = await index.search({ query: '^词条：中二.*音游', mode: 'regex' })
    assert.equal(regex.total, 1)
    assert.match(regex.results[0].text, /CHUNITHM/)

    const page = await index.search({ query: '控制器', limit: 1, offset: 1 })
    assert.equal(page.total, 3)
    assert.equal(page.returned, 1)
    assert.equal(page.hasMore, true)
    const second = await index.search({ query: '控制器', limit: 1, offset: 2 })
    assert.equal(second.hasMore, false)

    const long = await index.search({ query: '极长关键词' })
    assert.equal(long.total, 1)
    assert.equal(long.results[0].truncated, true)
    assert.ok(Array.from(long.results[0].text).length <= 802)
    assert.match(long.results[0].text, /极长关键词/)
    await assert.rejects(index.search({ query: '[', mode: 'regex' }), /invalid regex/)

    const firstBuilt = (await index.status()).indexedAt
    await fs.appendFile(path.join(workspace, '资料', 'notes.md'), '\n## 更新\n\n只在更新后出现的词条。\n', 'utf8')
    await fs.writeFile(path.join(workspace, '资料', 'extra.txt'), '# 新文件\n\n新文件独有词条。\n', 'utf8')
    const afterEdit = await index.search({ query: '只在更新后出现' })
    assert.equal(afterEdit.total, 1)
    assert.match(afterEdit.results[0].section, /更新$/)
    assert.equal((await index.status()).indexedAt >= firstBuilt, true)
    const added = await index.search({ query: '新文件独有' })
    assert.equal(added.total, 1)
    assert.equal(added.results[0].source, '资料/extra.txt')

    const refreshed = await index.refresh()
    assert.equal(refreshed.rebuilt, true)
    assert.equal(refreshed.sources.length, 3)
    assert.ok(refreshed.indexedAt >= firstBuilt)
  })
})

test('qq_local_docs is registered, owner-only, supervisor-only, and never needs source text in prompts', async () => {
  await withTempDir(async dir => {
    const { workspace, indexFile } = await makeFixture(dir)
    const runtime = new QQSupervisorRuntime(
      { logger: { info() {}, warn() {}, error() {} } },
      {
        cwd: workspace,
        historyFile: path.join(dir, 'state', 'history.sqlite'),
        localDocsDir: '资料',
        localDocsFiles: ['群梗摘录.md'],
      },
    )
    runtime.sessionId = 'supervisor-self'
    const tool = buildLocalDocsTool(runtime)
    assert.equal(tool.name, 'qq_local_docs')
    const exec = { agent: { id: 'supervisor-self' }, signal: new AbortController().signal }

    for (const envelope of [OTHER_ENVELOPE, OWNER_DIGEST, NON_QQ_NOTICE, '']) {
      runtime.currentInboundText = envelope
      await assert.rejects(tool.execute({ action: 'search', query: '控制器' }, exec), error => error.code === 'LOCAL_DOCS_FORBIDDEN')
    }
    assert.equal((await fs.stat(indexFile).catch(() => undefined)), undefined, 'unauthorized calls do not even create an index')
    await assert.rejects(
      tool.execute({ action: 'status' }, { agent: { id: 'ordinary-session' }, signal: new AbortController().signal }),
      /available only to the QQ supervisor session/,
    )

    runtime.currentInboundText = OWNER_ENVELOPE
    const result = await tool.execute({ action: 'search', query: '中二', limit: 1 }, exec)
    assert.equal(result.ok, true)
    assert.equal(result.action, 'search')
    assert.equal(result.total, 1)
    assert.equal(result.results[0].source, '资料/notes.md')
    assert.equal(result.results[0].line > 0, true)
    assert.equal('content' in result.results[0], false)
    const status = await tool.execute({ action: 'status' }, exec)
    assert.equal(status.action, 'status')
    assert.equal(status.totalEntries > 6, true)
    assert.equal(status.sources.some(source => source.source === '群梗摘录.md'), true)
    const refreshed = await tool.execute({ action: 'refresh' }, exec)
    assert.equal(refreshed.rebuilt, true)
    const promptText = (await import('../src/prompt.js')).DEFAULT_OPERATING_PROMPT
    assert.match(promptText, /qq_local_docs/)
    assert.doesNotMatch(promptText, /控制器相关的说明|音游手台控制器，控制器/)
    assert.doesNotMatch(promptText, /甲{100}/)
    assert.ok(workspace)
  })
})
