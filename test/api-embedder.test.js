import test from 'node:test'
import assert from 'node:assert/strict'

import { ApiEmbedder, apiEmbedderConfigKey } from '../src/api-embedder.js'

const API_KEY = 'sk-super-secret-test-key-1234567890'
const OPENAI_BASE = 'https://api.example.com/v1'
const DASH_BASE = 'https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding'

/** Deterministic fake fetch that records every request and answers per entry. */
function makeFetch({ order = 'reversed', dimensions = 3 } = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, init, body })
    const entries = entriesOf(body)
    const data = entries.map((_entry, index) => ({
      index,
      embedding: [index + 1.5, (index + 1) * 2.5, (index + 1) * 0.5].slice(0, dimensions),
    }))
    // Distinguish the two response envelopes from the request shape.
    const isDash = body?.input !== null && typeof body?.input === 'object' && Array.isArray(body.input.contents)
    // Reverse (or shuffle) the indexed entries so the adapter must restore
    // input order via each entry's `index`.
    const reordered = order === 'reversed' ? [...data].reverse() : order === 'shuffled' ? [...data].sort((a, b) => b.index - a.index) : data
    const payload = isDash
      ? { output: { embeddings: reordered } }
      : { data: reordered }
    return {
      ok: true,
      status: 200,
      async text() { return JSON.stringify(payload) },
    }
  }
  return { fetchImpl, calls }
}

/** Extract the entry list from an openai or dashscope request body. */
function entriesOf(body) {
  if (body && Array.isArray(body.data)) return body.data
  if (body && body.input && Array.isArray(body.input.contents)) return body.input.contents
  if (body && Array.isArray(body.input)) return body.input
  return []
}

function makeJsonResponse(status, payload) {
  return { ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(payload) } }
}

function makeRawResponse(status, text) {
  return { ok: status >= 200 && status < 300, status, async text() { return text } }
}

function neverResolvingFetch() {
  return (_url, init) => new Promise((_resolve, reject) => {
    const signal = init?.signal
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return }
    signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
  })
}

test('apiEmbedderConfigKey includes format, baseUrl, model and dimensions', () => {
  const key = apiEmbedderConfigKey({ format: 'openai', baseUrl: `${OPENAI_BASE}/`, model: 'text-embedding-3-small', dimensions: 512 })
  assert.match(key, /^api:openai:text-embedding-3-small@d512\|/)
  assert.match(key, /https:\/\/api\.example\.com\/v1$/)
  assert.notEqual(key, apiEmbedderConfigKey({ format: 'openai', baseUrl: OPENAI_BASE, model: 'text-embedding-3-large', dimensions: 512 }))
  assert.notEqual(key, apiEmbedderConfigKey({ format: 'openai', baseUrl: OPENAI_BASE, model: 'text-embedding-3-small', dimensions: 1024 }))
  assert.notEqual(key, apiEmbedderConfigKey({ format: 'dashscope', baseUrl: OPENAI_BASE, model: 'text-embedding-3-small', dimensions: 512 }))
  assert.notEqual(key, apiEmbedderConfigKey({ format: 'openai', baseUrl: 'https://other.example.com/v1', model: 'text-embedding-3-small', dimensions: 512 }))
})

test('meta.id reflects format+model+dimensions and changes with model/dimensions', () => {
  const base = { format: 'openai', baseUrl: OPENAI_BASE, model: 'text-embedding-3-small', apiKey: API_KEY, dimensions: 0 }
  const a = new ApiEmbedder(base)
  assert.deepEqual(a.meta, {
    id: 'api:openai:text-embedding-3-small@dauto',
    dir: OPENAI_BASE,
    dtype: 'api',
    device: 'api',
    cacheDir: undefined,
  })
  const withDims = new ApiEmbedder({ ...base, dimensions: 256 })
  assert.equal(withDims.meta.id, 'api:openai:text-embedding-3-small@d256')
  const otherModel = new ApiEmbedder({ ...base, model: 'text-embedding-3-large' })
  assert.equal(otherModel.meta.id, 'api:openai:text-embedding-3-large@dauto')
  const dash = new ApiEmbedder({ ...base, format: 'dashscope' })
  assert.equal(dash.meta.id, 'api:dashscope:text-embedding-3-small@dauto')
  assert.notEqual(a.meta.id, withDims.meta.id)
  assert.notEqual(a.meta.id, otherModel.meta.id)
  assert.notEqual(a.meta.id, dash.meta.id)
  // meta.dir is canonicalized (trailing slashes stripped).
  const slashy = new ApiEmbedder({ ...base, baseUrl: `${OPENAI_BASE}///` })
  assert.equal(slashy.meta.dir, OPENAI_BASE)
  assert.equal(new ApiEmbedder({ ...base, baseUrl: `${OPENAI_BASE}/embeddings` }).baseUrl, `${OPENAI_BASE}/embeddings`)
})

test('openai text: URL, auth header, body shape, dimensions passthrough, index reorder and length', async () => {
  const { fetchImpl, calls } = makeFetch({ order: 'reversed' })
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: `${OPENAI_BASE}/`, model: 'text-embedding-3-small', apiKey: API_KEY, dimensions: 512, fetchImpl })
  const vectors = await embedder.embed(['alpha', 'beta', 'gamma'])
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.url, `${OPENAI_BASE}/embeddings`)
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.headers.Authorization, `Bearer ${API_KEY}`)
  assert.equal(call.init.headers['Content-Type'], 'application/json')
  assert.equal(call.body.model, 'text-embedding-3-small')
  assert.deepEqual(call.body.input, ['alpha', 'beta', 'gamma'])
  assert.equal(call.body.encoding_format, 'float')
  assert.equal(call.body.dimensions, 512)
  assert.equal(vectors.length, 3)
  // Response was returned reversed by index; output must follow input order.
  assert.deepEqual(vectors[0], [1.5, 2.5, 0.5])
  assert.deepEqual(vectors[1], [2.5, 5, 1])
  assert.deepEqual(vectors[2], [3.5, 7.5, 1.5])
})

test('openai text: baseUrl already ending in /embeddings is used directly and dimensions omitted when 0', async () => {
  const { fetchImpl, calls } = makeFetch()
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: `${OPENAI_BASE}/embeddings`, model: 'm', apiKey: API_KEY, fetchImpl })
  await embedder.embed(['x'])
  assert.equal(calls[0].url, `${OPENAI_BASE}/embeddings`)
  assert.equal('dimensions' in calls[0].body, false)
})

test('openai text: index order is restored for a shuffled response', async () => {
  const { fetchImpl } = makeFetch({ order: 'shuffled' })
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY, fetchImpl })
  const vectors = await embedder.embed(['a', 'b', 'c'])
  assert.deepEqual(vectors, [[1.5, 2.5, 0.5], [2.5, 5, 1], [3.5, 7.5, 1.5]])
})

test('dashscope text: full endpoint not rewritten, contents shaped, dimension passthrough, index reorder', async () => {
  const { fetchImpl, calls } = makeFetch({ order: 'reversed' })
  const embedder = new ApiEmbedder({ format: 'dashscope', baseUrl: DASH_BASE, model: 'multimodal-embedding-v1', apiKey: API_KEY, dimensions: 1024, fetchImpl })
  const vectors = await embedder.embed(['first', 'second'])
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.url, DASH_BASE)
  assert.equal(call.init.headers.Authorization, `Bearer ${API_KEY}`)
  assert.deepEqual(call.body.model, 'multimodal-embedding-v1')
  assert.deepEqual(call.body.input, { contents: ['first', 'second'] })
  assert.deepEqual(call.body.parameters, { dimension: 1024, output_type: 'dense' })
  assert.equal(vectors.length, 2)
  assert.deepEqual(vectors[0], [1.5, 2.5, 0.5])
  assert.deepEqual(vectors[1], [2.5, 5, 1])
})

test('dashscope text with dimensions 0 omits dimension but keeps output_type', async () => {
  const { fetchImpl, calls } = makeFetch()
  const embedder = new ApiEmbedder({ format: 'dashscope', baseUrl: DASH_BASE, model: 'm', apiKey: API_KEY, fetchImpl })
  await embedder.embed(['only'])
  assert.deepEqual(calls[0].body.parameters, { output_type: 'dense' })
})

test('openai images: base64 data URIs with mime, order preserved, one request', async () => {
  const { fetchImpl, calls } = makeFetch({ order: 'reversed' })
  const bytes = { 'a.png': Buffer.from([1, 2, 3]), 'b.jpg': Buffer.from([4, 5]), 'c.webp': Buffer.from([6]) }
  const readFileImpl = async p => {
    const key = [...Object.keys(bytes)].find(name => p.endsWith(name))
    return bytes[key]
  }
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'jina-clip', apiKey: API_KEY, fetchImpl, readFileImpl })
  const items = [
    { id: 'img-1', path: 'a.png' },
    { id: 'img-2', path: 'b.jpg' },
    { id: 'img-3', path: 'c.webp' },
  ]
  const vectors = await embedder.embedImages(items)
  assert.equal(calls.length, 1)
  const sent = calls[0].body.input
  assert.deepEqual(sent, [
    { image: `data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}` },
    { image: `data:image/jpeg;base64,${Buffer.from([4, 5]).toString('base64')}` },
    { image: 'data:image/webp;base64,Bg==' },
  ])
  assert.equal(vectors.length, 3)
  assert.deepEqual(vectors[0], [1.5, 2.5, 0.5])
  assert.deepEqual(vectors[2], [3.5, 7.5, 1.5])
})

test('dashscope images: contents of image entries, same order', async () => {
  const { fetchImpl, calls } = makeFetch({ order: 'reversed' })
  const readFileImpl = async () => Buffer.from([9, 8, 7])
  const embedder = new ApiEmbedder({ format: 'dashscope', baseUrl: DASH_BASE, model: 'mm-v1', apiKey: API_KEY, fetchImpl, readFileImpl })
  const vectors = await embedder.embedImages([{ id: 'one', path: 'x.gif' }, { id: 'two', path: 'y.jpeg' }])
  assert.deepEqual(calls[0].body.input.contents, [
    { image: `data:image/gif;base64,${Buffer.from([9, 8, 7]).toString('base64')}` },
    { image: `data:image/jpeg;base64,${Buffer.from([9, 8, 7]).toString('base64')}` },
  ])
  assert.equal(vectors.length, 2)
  assert.deepEqual(vectors[0], [1.5, 2.5, 0.5])
  assert.deepEqual(vectors[1], [2.5, 5, 1])
})

test('embedTexts sends typed {text} entries; prompt prefixes only when provided', async () => {
  const { fetchImpl, calls } = makeFetch({ order: 'reversed' })
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'jina-clip', apiKey: API_KEY, fetchImpl, queryInstruction: 'QUERY:', documentInstruction: 'DOC:' })
  const withPrompt = await embedder.embedTexts(['sticker', 'meme'], { prompt: 'Recall: ' })
  assert.deepEqual(calls[0].body.input, [{ text: 'Recall: sticker' }, { text: 'Recall: meme' }])
  assert.equal(withPrompt.length, 2)
  const bare = await embedder.embedTexts(['plain'])
  assert.deepEqual(calls[1].body.input, [{ text: 'plain' }], 'no prompt means no instruction prefix')
  assert.equal(bare.length, 1)
})

test('embed applies query/document instructions only to matching mode', async () => {
  const { fetchImpl, calls } = makeFetch()
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY, fetchImpl, queryInstruction: 'Q: ', documentInstruction: 'D: ' })
  await embedder.embed(['ask'], { query: true })
  await embedder.embed(['doc'], { query: false })
  await embedder.embed(['doc2'])
  assert.deepEqual(calls[0].body.input, ['Q: ask'])
  assert.deepEqual(calls[1].body.input, ['D: doc'])
  assert.deepEqual(calls[2].body.input, ['D: doc2'])
})

test('batchSize splits requests, merges in order across batches', async () => {
  const batches = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    const entries = entriesOf(body)
    batches.push(entries)
    const data = entries.map((entry, index) => ({ index, embedding: [index + 1] }))
    return makeJsonResponse(200, { data: [...data].reverse() })
  }
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY, batchSize: 2, fetchImpl })
  const vectors = await embedder.embed(['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(batches, [['a', 'b'], ['c', 'd'], ['e']])
  assert.equal(vectors.length, 5)
  assert.deepEqual(vectors, [[1], [2], [1], [2], [1]])
})

test('401/403 → API_EMBEDDING_UNAUTHORIZED, 429 → RATE_LIMITED, 500 → FAILED; messages exclude apiKey', async () => {
  for (const [status, code] of [[401, 'API_EMBEDDING_UNAUTHORIZED'], [403, 'API_EMBEDDING_UNAUTHORIZED'], [429, 'API_EMBEDDING_RATE_LIMITED'], [500, 'API_EMBEDDING_FAILED']]) {
    const fetchImpl = async () => makeRawResponse(status, `error body containing ${API_KEY} and more text`)
    const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY, fetchImpl })
    await assert.rejects(embedder.embed(['x']), error => {
      assert.equal(error.code, code)
      assert.equal(error.message.includes(API_KEY), false)
      assert.equal(error.message.includes('super-secret'), false)
      return true
    })
  }
})

test('timeout: aborted signal while waiting → API_EMBEDDING_TIMEOUT', async () => {
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY, timeoutMs: 30, fetchImpl: neverResolvingFetch() })
  await assert.rejects(embedder.embed(['x']), error => {
    assert.equal(error.code, 'API_EMBEDDING_TIMEOUT')
    assert.equal(error.message.includes(API_KEY), false)
    return true
  })
})

test('network error message excludes apiKey', async () => {
  const fetchImpl = async () => { throw new Error(`connect failed with Bearer ${API_KEY}`) }
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY, fetchImpl })
  await assert.rejects(embedder.embed(['x']), error => {
    assert.equal(error.code, 'API_EMBEDDING_FAILED')
    assert.equal(error.message.includes(API_KEY), false)
    return true
  })
})

test('bad responses: missing data, count mismatch, empty vector, unparseable JSON → API_EMBEDDING_BAD_RESPONSE', async () => {
  const cases = [
    () => makeRawResponse(200, JSON.stringify({ data: [{ index: 0, embedding: [1] }] })), // count mismatch for 2 inputs
    () => makeRawResponse(200, JSON.stringify({ data: [{ index: 0, embedding: [1] }, { index: 1, embedding: [] }] })), // empty vector
    () => makeRawResponse(200, JSON.stringify({ output: {} })), // wrong envelope for openai
    () => makeRawResponse(200, 'not json at all'),
    () => makeRawResponse(200, JSON.stringify({ data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }] })), // duplicate index
  ]
  for (const mk of cases) {
    const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY, fetchImpl: async () => mk() })
    await assert.rejects(embedder.embed(['a', 'b']), error => {
      assert.equal(error.code, 'API_EMBEDDING_BAD_RESPONSE')
      return true
    })
  }
  // DashScope missing output.embeddings.
  const dash = new ApiEmbedder({ format: 'dashscope', baseUrl: DASH_BASE, model: 'm', apiKey: API_KEY, fetchImpl: async () => makeRawResponse(200, JSON.stringify({ output: {} })) })
  await assert.rejects(dash.embed(['a']), error => {
    assert.equal(error.code, 'API_EMBEDDING_BAD_RESPONSE')
    return true
  })
})

test('test guard: NODE_TEST_CONTEXT without fetchImpl refuses real network', async () => {
  const previous = process.env.NODE_TEST_CONTEXT
  process.env.NODE_TEST_CONTEXT = '1'
  try {
    const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY })
    await assert.rejects(embedder.embed(['x']), error => {
      assert.equal(error.code, 'API_EMBEDDING_FAILED')
      assert.match(error.message, /test mode/i)
      return true
    })
  } finally {
    if (previous === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = previous
  }
})

test('warmup and stop are no-ops', async () => {
  const { fetchImpl } = makeFetch()
  const embedder = new ApiEmbedder({ format: 'openai', baseUrl: OPENAI_BASE, model: 'm', apiKey: API_KEY, fetchImpl })
  await assert.doesNotReject(embedder.warmup())
  await assert.doesNotReject(embedder.stop())
})
