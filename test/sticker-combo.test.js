import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { QQHistoryStore } from '../src/history.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { OWNER_QQ } from '../src/owner.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const CHAT_OWNER = `private:${OWNER_QQ}`
const CHAT_OTHER = 'private:20001'
const OWNER_ENVELOPE = `<qq-message chat="${CHAT_OWNER}" sender_id="${OWNER_QQ}" addressed="true">测试</qq-message>`

function makeFakeDomain() {
  const tables = new Map()
  const table = name => {
    if (!tables.has(name)) {
      const map = new Map()
      tables.set(name, {
        map,
        api: {
          get: key => map.get(key),
          put: async (key, value) => { map.set(key, value) },
          update: async (key, change) => {
            const next = change(map.get(key))
            map.set(key, next)
            return next
          },
          entries: () => map.entries(),
        },
      })
    }
    return tables.get(name).api
  }
  return { table, map: name => tables.get(name)?.map }
}

function makeClient() {
  const calls = []
  return {
    calls,
    selfId: '2723978730',
    selfName: '铃',
    ready: true,
    async call(action, params) {
      calls.push({ action, params })
      if (action === 'upload_private_file' || action === 'upload_group_file') {
        return { file_id: `file-${calls.length}`, message_id: `msg-${calls.length}` }
      }
      if (action === 'delete_msg') return {}
      return { message_id: `msg-${calls.length}` }
    },
  }
}

async function withStickerRuntime(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-sticker-combo-'))
  try {
    await fs.mkdir(path.join(dir, '.qq-stickers'), { recursive: true })
    await fs.writeFile(path.join(dir, '.qq-stickers', 'cat.png'), PNG)
    await fs.writeFile(path.join(dir, '.qq-stickers', 'cat-copy.png'), PNG)
    await fs.writeFile(path.join(dir, '.qq-stickers', 'dog.png'), Buffer.concat([PNG, Buffer.from('dog')]))
    const domain = makeFakeDomain()
    const client = makeClient()
    const runtime = new QQSupervisorRuntime(
      { logger: { info() {}, warn() {}, error() {} } },
      {
        cwd: dir,
        historyFile: path.join(dir, 'state', 'history.sqlite'),
        mediaDownload: false,
      },
    )
    runtime.sessionId = 'supervisor-test'
    runtime.client = client
    runtime.domain = domain
    await run({ dir, domain, client, runtime })
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('stickerCombo counts consecutive same-image sends per chat and replays cached receipts without incrementing', async () => {
  await withStickerRuntime(async ({ domain, runtime, client }) => {
    const cat = await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId: 'cat-1' })
    assert.equal(cat.status, 'confirmed')
    assert.equal(cat.stickerCombo, 1)

    const catAgain = await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId: 'cat-2' })
    assert.equal(catAgain.stickerCombo, 2)
    assert.equal(runtime.domain.table('sticker_combos').get(CHAT_OWNER).count, 2)

    const otherChat = await runtime.sendQQ({ chat: CHAT_OTHER, text: '', sticker: 'cat', callId: 'cat-other' })
    assert.equal(otherChat.stickerCombo, 1, 'another chat has its own streak')
    const otherChatAgain = await runtime.sendQQ({ chat: CHAT_OTHER, text: '', sticker: 'cat', callId: 'cat-other-2' })
    assert.equal(otherChatAgain.stickerCombo, 2)
    assert.equal(domain.map('sticker_combos').get(CHAT_OWNER).count, 2, 'other chat does not change this chat')

    const dog = await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'dog', callId: 'dog-1' })
    assert.equal(dog.stickerCombo, 1, 'a different image restarts at 1')
    const catAfterDog = await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId: 'cat-3' })
    assert.equal(catAfterDog.stickerCombo, 1)

    const copy = await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat-copy', callId: 'cat-copy-1' })
    assert.equal(copy.stickerCombo, 2, 'same bytes under another sticker name is the same image')

    const before = client.calls.length
    const cached = await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId: 'cat-2' })
    assert.equal(cached.cached, true)
    assert.equal(cached.stickerCombo, 2)
    assert.equal(client.calls.length, before, 'cached receipt replay sends nothing')
    assert.equal((await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId: 'cat-4' })).stickerCombo, 3)

    await runtime.sendQQ({ chat: CHAT_OWNER, text: '普通文字', callId: 'text-1' })
    const catAfterText = await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId: 'cat-5' })
    assert.equal(catAfterText.stickerCombo, 1, 'text breaks the previous streak')

    // A caption is text + sticker: it restarts at 1; the next pure same sticker continues at 2.
    const mixed = await runtime.sendQQ({ chat: CHAT_OWNER, text: '配字', sticker: 'cat', callId: 'cat-mixed-1' })
    assert.equal(mixed.stickerCombo, 1)
    const afterMixed = await runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId: 'cat-6' })
    assert.equal(afterMixed.stickerCombo, 2)
    const mixedAgain = await runtime.sendQQ({ chat: CHAT_OWNER, text: '又配字', sticker: 'cat', callId: 'cat-mixed-2' })
    assert.equal(mixedAgain.stickerCombo, 1, 'another text caption breaks the pure-sticker streak again')

    // A new runtime over the same persisted domain continues the count.
    const restarted = new QQSupervisorRuntime(
      { logger: { info() {}, warn() {}, error() {} } },
      { cwd: path.dirname(path.dirname(runtime.config.historyFile)), historyFile: runtime.config.historyFile, mediaDownload: false },
    )
    restarted.sessionId = 'supervisor-test'
    restarted.client = client
    restarted.domain = domain
    restarted.workspaceRoot = runtime.workspaceRoot
    restarted.stickerRoot = runtime.stickerRoot.bind(restarted)
    const resumed = await restarted.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId: 'cat-7' })
    assert.equal(resumed.stickerCombo, 2, 'the streak persists across runtime restart')
  })
})

test('successful text, poke, file and recall actions reset the chat streak without blocking those actions', async () => {
  await withStickerRuntime(async ({ dir, runtime, client }) => {
    runtime.currentInboundText = OWNER_ENVELOPE
    runtime.historyStore = new QQHistoryStore(runtime.config.historyFile).open()
    try {
      const sticker = callId => runtime.sendQQ({ chat: CHAT_OWNER, text: '', sticker: 'cat', callId })
      assert.equal((await sticker('a1')).stickerCombo, 1)
      assert.equal((await sticker('a2')).stickerCombo, 2)
      const text = await runtime.sendQQ({ chat: CHAT_OWNER, text: 'hello', callId: 'text' })
      assert.equal(text.status, 'confirmed')
      assert.equal(text.stickerCombo, 0, 'the first miss after a positive streak breaks to 0')
      assert.equal((await sticker('a3')).stickerCombo, 1)

      assert.equal((await sticker('a4')).stickerCombo, 2)
      const poke = await runtime.sendPoke({ chat: CHAT_OWNER })
      assert.equal(poke.status, 'confirmed')
      assert.equal(poke.stickerCombo, 0)
      assert.equal((await sticker('a5')).stickerCombo, 1)

      await fs.writeFile(path.join(dir, 'note.txt'), 'hello', 'utf8')
      assert.equal((await sticker('a6')).stickerCombo, 2)
      const file = await runtime.sendFile({ chat: CHAT_OWNER, file: 'note.txt', callId: 'file-1' })
      assert.equal(file.status, 'confirmed')
      assert.equal(file.stickerCombo, 0)
      assert.equal((await sticker('a7')).stickerCombo, 1)

      // Recall a verified bot-sent message in this chat.
      runtime.historyStore.insert({
        chatKey: CHAT_OWNER,
        messageId: 'recall-me',
        senderId: client.selfId,
        senderName: '铃',
        timeMs: Date.now(),
        text: 'to recall',
        addressed: true,
        isSelf: true,
      })
      assert.equal((await sticker('a8')).stickerCombo, 2)
      const recalled = await runtime.recallMessage({ chat: CHAT_OWNER, messageId: 'recall-me' })
      assert.equal(recalled.status, 'confirmed')
      assert.equal(recalled.stickerCombo, 0)
      assert.equal((await sticker('a9')).stickerCombo, 1)
      assert.equal(client.calls.some(call => call.action === 'delete_msg'), true)
    } finally {
      runtime.historyStore.close()
    }
  })
})

test('negative stickerCombo goes 0, -1, -2, resets to 1 on a sticker and persists across runtime restart', async () => {
  await withStickerRuntime(async ({ runtime, domain, client }) => {
    const chat = CHAT_OTHER
    const firstMiss = await runtime.sendQQ({ chat, text: 'no sticker 1', callId: 'neg-0' })
    assert.equal(firstMiss.stickerCombo, 0, 'a chat with no record starts at 0 on its first miss')
    const secondMiss = await runtime.sendQQ({ chat, text: 'no sticker 2', callId: 'neg-1' })
    assert.equal(secondMiss.stickerCombo, -1)
    const thirdMiss = await runtime.sendQQ({ chat, text: 'no sticker 3', callId: 'neg-2' })
    assert.equal(thirdMiss.stickerCombo, -2)
    assert.equal(domain.map('sticker_combos').get(chat).count, -2)

    const restarted = new QQSupervisorRuntime(
      { logger: { info() {}, warn() {}, error() {} } },
      { cwd: path.dirname(path.dirname(runtime.config.historyFile)), historyFile: runtime.config.historyFile, mediaDownload: false },
    )
    restarted.sessionId = 'supervisor-test'
    restarted.client = client
    restarted.domain = domain
    restarted.workspaceRoot = runtime.workspaceRoot
    restarted.stickerRoot = runtime.stickerRoot.bind(restarted)

    const fourthMiss = await restarted.sendQQ({ chat, text: 'no sticker 4', callId: 'neg-3' })
    assert.equal(fourthMiss.stickerCombo, -3, 'the negative streak persists across restart')
    const recovered = await restarted.sendQQ({ chat, text: '', sticker: 'cat', callId: 'neg-sticker-1' })
    assert.equal(recovered.stickerCombo, 1, 'any sticker resets a negative combo to positive 1')
    const positiveAgain = await restarted.sendQQ({ chat, text: '', sticker: 'cat', callId: 'neg-sticker-2' })
    assert.equal(positiveAgain.stickerCombo, 2, 'the same image then continues the positive combo')
    const broken = await restarted.sendQQ({ chat, text: 'break again', callId: 'neg-break' })
    assert.equal(broken.stickerCombo, 0, 'a new miss after positive resets to 0 before going negative')
    const negativeAgain = await restarted.sendQQ({ chat, text: 'miss again', callId: 'neg-next' })
    assert.equal(negativeAgain.stickerCombo, -1)
  })
})
