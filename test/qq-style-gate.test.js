import test from 'node:test'
import assert from 'node:assert/strict'

import {
  assertQqStyleSendAllowed,
  countQqStyleChars,
  QQ_STYLE_MAX_CHARS,
  QQ_STYLE_MAX_CONSECUTIVE_TEXT,
  QQ_STYLE_TOO_LONG,
  QQ_STYLE_TOO_MANY,
  QqStyleGateError,
  styleAccountableText,
} from '../src/qq-style-gate.js'

test('style length counts CJK, letters, digits and punctuation and ignores whitespace padding', () => {
  assert.equal(QQ_STYLE_MAX_CHARS, 40)
  assert.equal(QQ_STYLE_MAX_CONSECUTIVE_TEXT, 3)
  assert.equal(countQqStyleChars('啊'.repeat(40)), 40)
  assert.equal(countQqStyleChars('a'.repeat(40)), 40)
  assert.equal(countQqStyleChars('中文，abc123！'), 10)
  assert.equal(countQqStyleChars(' 啊 \n 啊 '), 2)
  assert.equal(countQqStyleChars('😀'.repeat(41)), 41)
  assert.equal(countQqStyleChars('   '), 0)
})

test('style length exempts HTTP(S) URLs and explicit file paths while counting the prose around them', () => {
  const url = `https://example.com/${'a'.repeat(100)}?x=1#long`
  assert.equal(countQqStyleChars(`看 ${url} 这个`), 3)
  assert.equal(countQqStyleChars(`看${url}这个`), 3)
  assert.equal(countQqStyleChars(`看 ${url} ${'啊'.repeat(41)} 这个`), 44)
  assert.equal(countQqStyleChars(`https://example.com/${'啊'.repeat(41)}`), 41)
  assert.equal(countQqStyleChars('https://example.com/' + 'a'.repeat(100)), 0)

  const win = '文件在 E:\\code\\Q-dsh\\src\\runtime.js 里面'
  assert.equal(countQqStyleChars(win), 5)
  assert.equal(countQqStyleChars(`看 ${'a'.repeat(41)} E:\\models\\qq-memory-embedding 这个`), 44)
  assert.equal(countQqStyleChars('"C:\\Program Files\\Q-dsh\\config.js"'), 0)
  assert.equal(countQqStyleChars('看 ./src/runtime.js 和 资料/群梗摘录.md'), 2)
  assert.equal(countQqStyleChars('接口 /v1/tools/search 的说明'), 5)
  assert.equal(countQqStyleChars('日期 2026/12/26 不变'), 14, 'a date-like slash token is not a file path')
})

test('style length rejects 41 accountable characters, accepts 40, and accepts a long explicit opt-in', () => {
  const atLimit = '啊'.repeat(40)
  const allowed = assertQqStyleSendAllowed({ text: atLimit })
  assert.equal(allowed.chars, 40)
  assert.equal(allowed.allowLong, false)
  assert.throws(
    () => assertQqStyleSendAllowed({ text: '啊'.repeat(41) }),
    error => error instanceof QqStyleGateError
      && error.code === QQ_STYLE_TOO_LONG
      && error.status === 'rejected'
      && /STYLE_TOO_LONG/.test(error.message)
      && /41 字/.test(error.message)
      && /最多 3 条短句/.test(error.message),
  )
  assert.equal(assertQqStyleSendAllowed({ text: '啊'.repeat(41), allowLong: true }).allowLong, true)
  assert.equal(assertQqStyleSendAllowed({ text: '' }).chars, 0)
  assert.equal(assertQqStyleSendAllowed({ text: '', priorTextCount: 3 }).chars, 0)
})

test('style consecutive cap rejects the fourth text but not pure stickers, and allow_long does not waive it', () => {
  for (const priorTextCount of [0, 1, 2]) {
    assert.equal(assertQqStyleSendAllowed({ text: '短句', priorTextCount }).priorTextCount, priorTextCount)
  }
  assert.throws(
    () => assertQqStyleSendAllowed({ text: '第四条', priorTextCount: 3 }),
    error => error instanceof QqStyleGateError
      && error.code === QQ_STYLE_TOO_MANY
      && /STYLE_TOO_MANY/.test(error.message)
      && /先收嘴等对方回复/.test(error.message)
      && /纯表情包可以单独发/.test(error.message),
  )
  assert.throws(
    () => assertQqStyleSendAllowed({ text: '啊'.repeat(41), allowLong: true, priorTextCount: 3 }),
    error => error.code === QQ_STYLE_TOO_MANY,
  )
  assert.equal(assertQqStyleSendAllowed({ text: '', priorTextCount: 99 }).chars, 0)
})

test('URL/path masking leaves only non-exempt prose and never turns ordinary prose into an exemption', () => {
  assert.equal(styleAccountableText(' 看 https://example.com/abc 这个 '), '看这个')
  assert.equal(countQqStyleChars('这是一个普通句子 / 不是文件路径 / 仍然计数'), 20)
})

test('explicit style limits replace the defaults and flow into both error messages', () => {
  assert.equal(assertQqStyleSendAllowed({ text: '五个字', maxChars: 3, maxConsecutiveText: 4 }).chars, 3)
  assert.throws(
    () => assertQqStyleSendAllowed({ text: '超过上限', maxChars: 3, maxConsecutiveText: 5 }),
    error => error instanceof QqStyleGateError
      && error.code === QQ_STYLE_TOO_LONG
      && /超过 3 字上限/.test(error.message)
      && /最多 5 条短句/.test(error.message),
  )
  assert.throws(
    () => assertQqStyleSendAllowed({ text: '短句', priorTextCount: 2, maxChars: 20, maxConsecutiveText: 2 }),
    error => error.code === QQ_STYLE_TOO_MANY && /连续发了 2 条文字/.test(error.message),
  )
  assert.equal(
    assertQqStyleSendAllowed({ text: '五个字', allowLong: true, priorTextCount: 1, maxChars: 3, maxConsecutiveText: 2 }).allowLong,
    true,
  )
})
