import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  buildImageSearchRequest,
  fetchDeepSeekImageSearch,
  ImageSearchError,
  normalizeImageSearchResponse,
} from '../src/image-search.js'
import { QQSupervisorRuntime } from '../src/runtime.js'
import { buildTools } from '../src/tools/index.js'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const ENDPOINT = 'https://api.deepseek.com/v1/tools/search'

function makeAuth({ endpoint = ENDPOINT, authorizeResult = true, onReject } = {}) {
  const calls = []
  const auth = {
    calls,
    async authorize(request, signal) {
      calls.push({ request, aborted: signal?.aborted === true })
      if (!authorizeResult) return undefined
      return {
        kind: 'api-key',
        endpoint,
        headers: { authorization: 'Bearer test-placeholder-token' },
        ...(onReject === undefined ? {} : { reject: onReject }),
      }
    },
  }
  return auth
}

function imagePayload(type = 'text_to_image') {
  return {
    type,
    results: [{
      image: {
        originurl: 'https://origin.example/red-panda.jpg',
        image_alt: 'Red panda on a branch',
        url: 'https://images.deepseek.example/red-panda.jpg',
        thumbnail_url: 'https://images.deepseek.example/red-panda-thumb.jpg',
      },
      rerank_score: 2.1,
      title: 'Red panda photo',
      url: 'https://example.com/red-panda',
      snippet: 'short snippet',
      summary: 'A red panda resting on a tree branch in a forest.',
      content: [],
      site_name: 'Example',
      site_icon: 'https://example.com/favicon.ico',
      date: '2026-12-25T08:00:00+08:00',
      authority: 3,
    }],
  }
}

function responseJson(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

test('text_to_image request is built correctly and uses DSH deepseekAuth without returning credentials', async () => {
  const auth = makeAuth()
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return responseJson(imagePayload('text_to_image'))
  }

  const result = await fetchDeepSeekImageSearch({
    deepseekAuth: auth,
    route: 'bailian-tokenplan',
    input: { mode: 'text_to_image', query: '  red panda  ', count: 3 },
    fetchImpl,
  })
  assert.equal(auth.calls.length, 1)
  assert.deepEqual(auth.calls[0].request, {
    consumer: 'qq-supervisor-image-search',
    accepts: ['account', 'api-key'],
    billing: 'auto',
    route: 'bailian-tokenplan',
    destination: { path: '/v1/tools/search' },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, ENDPOINT)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.headers.authorization, 'Bearer test-placeholder-token')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.match(calls[0].init.headers['user-agent'], /dsh-qq-supervisor-image-search/)
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    type: 'text_to_image',
    query: 'red panda',
    count: 3,
    need_content: false,
  })
  assert.equal(result.type, 'text_to_image')
  assert.equal(result.count, 3)
  assert.equal(result.results.length, 1)
  assert.equal(result.results[0].image.alt, 'Red panda on a branch')
  assert.equal(result.results[0].pageUrl, 'https://example.com/red-panda')
  assert.equal(result.results[0].image.url, 'https://images.deepseek.example/red-panda.jpg')
  assert.equal(result.results[0].image.originUrl, 'https://origin.example/red-panda.jpg')
  assert.equal(result.results[0].date, '2026-12-25T08:00:00+08:00')
  assert.equal(result.results[0].title, 'Red panda photo')
  assert.equal(JSON.stringify(result).includes('test-placeholder-token'), false)
  assert.equal(JSON.stringify(result).includes('authorization'), false)
})

test('image_to_image accepts plain base64, optional auxiliary query and relative region defaults', () => {
  const base = buildImageSearchRequest({
    mode: 'image_to_image',
    query: 'same style',
    count: 2,
    imageBase64: PNG.toString('base64'),
    region: { x_min: 0.1, x_max: 0.8, y_max: 0.9 },
  })
  assert.equal(base.type, 'image_to_image')
  assert.equal(base.body.type, 'image_to_image')
  assert.equal(base.body.query, 'same style')
  assert.equal(base.body.count, 2)
  assert.equal(base.body.need_content, false)
  assert.equal(base.body.image.base64, PNG.toString('base64'))
  assert.equal(base.body.image.url, undefined)
  assert.deepEqual(base.body.image.region, { x_min: 0.1, y_min: 0, x_max: 0.8, y_max: 0.9 })

  const noQuery = buildImageSearchRequest({
    mode: 'image_to_image',
    imageUrl: 'https://example.com/public-picture.png',
  })
  assert.equal('query' in noQuery.body, false)
  assert.equal(noQuery.body.image.url, 'https://example.com/public-picture.png')
  assert.equal('region' in noQuery.body.image, false)
  assert.equal('image_path' in noQuery.body, false)

  assert.equal(buildImageSearchRequest({ mode: 'image_to_image', imageUrl: 'https://example.com/a.jpg', query: '   ' }).body.query, undefined)
})

test('image search validates modes, images, URLs, regions, query length and count before any request', () => {
  const invalid = (fn, pattern) => assert.throws(fn, error => error instanceof ImageSearchError
    && error.code === 'IMAGE_SEARCH_INVALID_ARGUMENT' && pattern.test(error.message))
  invalid(() => buildImageSearchRequest({ mode: 'text_to_image', query: '  ' }), /query/)
  invalid(() => buildImageSearchRequest({ mode: 'text_to_image', query: 'cat', imageUrl: 'https://example.com/a.jpg' }), /does not accept image/)
  invalid(() => buildImageSearchRequest({ mode: 'text_to_image', query: 'cat', region: { x_min: 0.1 } }), /region is only/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', query: 'cat' }), /requires image_path or image_url/)
  invalid(() => buildImageSearchRequest({ query: 'cat', imageUrl: 'https://example.com/a.jpg', imageBase64: PNG.toString('base64') }), /only one of/)
  invalid(() => buildImageSearchRequest({}), /query/)
  invalid(() => buildImageSearchRequest({ query: 'x'.repeat(10_001) }), /10000/)
  invalid(() => buildImageSearchRequest({ query: 'cat', count: 0 }), /count/)
  invalid(() => buildImageSearchRequest({ query: 'cat', count: 21 }), /count/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageUrl: 'ftp://example.com/a.png' }), /HTTP\(S\)/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageUrl: 'https://user:pass@example.com/a.png' }), /username or password/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageUrl: `https://example.com/${'x'.repeat(8200)}` }), /8192/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageBase64: `data:image/png;base64,${PNG.toString('base64')}` }), /data:/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageBase64: 'not base64' }), /Base64/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageBase64: Buffer.from('text').toString('base64') }), /JPEG, PNG, GIF or WebP/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageBase64: PNG.toString('base64'), region: { x_min: 0.8, x_max: 0.2 } }), /x_max > x_min/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageBase64: PNG.toString('base64'), region: { y_min: 0.5, y_max: 0.5 } }), /y_max > y_min/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageBase64: PNG.toString('base64'), region: { x_min: -0.1 } }), /number in \[0, 1\]/)
  invalid(() => buildImageSearchRequest({ mode: 'image_to_image', imageBase64: PNG.toString('base64'), region: { width: 1 } }), /unknown region field/)
})

test('image search fails without a credential and reports HTTP errors without exposing auth headers or retrying', async () => {
  const noCredential = makeAuth({ authorizeResult: false })
  let called = false
  await assert.rejects(
    fetchDeepSeekImageSearch({
      deepseekAuth: noCredential,
      input: { query: 'cat', count: 1 },
      fetchImpl: async () => { called = true; return responseJson({ results: [] }) },
    }),
    error => error instanceof ImageSearchError && error.code === 'DEEPSEEK_IMAGE_SEARCH_UNAVAILABLE' && /No search request was sent/.test(error.message),
  )
  assert.equal(called, false)

  const secret = 'Bearer test-placeholder-token'
  const http = []
  const fetchImpl = async (url, init) => {
    http.push({ url, init })
    return responseJson({ error: { message: 'Content Exists Risk', type: 'invalid_request_error', code: 'invalid_request_error' } }, 400)
  }
  const rejected = []
  const auth = makeAuth({ onReject: async () => { rejected.push(true) } })
  await assert.rejects(
    fetchDeepSeekImageSearch({
      deepseekAuth: auth,
      input: { mode: 'image_to_image', imageUrl: 'https://example.com/a.png' },
      fetchImpl,
    }),
    error => error instanceof ImageSearchError
      && error.code === 'DEEPSEEK_IMAGE_SEARCH_HTTP_ERROR'
      && error.httpStatus === 400
      && error.retryable === false
      && /Content Exists Risk/.test(error.message)
      && /do not retry/.test(error.message)
      && !error.message.includes('test-placeholder-token'),
  )
  assert.equal(http.length, 1)
  assert.equal(http.some(call => call.init.headers?.authorization !== undefined && call.url !== ENDPOINT), false)
  assert.equal(http.filter(call => call.url === ENDPOINT).every(call => call.init.headers.authorization === secret), true)
  assert.equal(rejected.length, 0)

  const unauthorized = makeAuth({ onReject: async () => { rejected.push(true) } })
  await assert.rejects(
    fetchDeepSeekImageSearch({
      deepseekAuth: unauthorized,
      input: { query: 'cat' },
      fetchImpl: async () => responseJson({ error: { message: 'invalid key' } }, 401),
    }),
    error => error.httpStatus === 401 && !error.message.includes('test-placeholder-token'),
  )
  assert.equal(rejected.length, 1)

  let calls = 0
  await assert.rejects(
    fetchDeepSeekImageSearch({
      deepseekAuth: makeAuth(),
      input: { query: 'cat' },
      fetchImpl: async () => { calls += 1; return responseJson({ error: { message: 'busy' } }, 429) },
    }),
    error => error.httpStatus === 429 && error.retryable === true,
  )
  assert.equal(calls, 1)
  assert.throws(() => normalizeImageSearchResponse({ type: 'text', results: [] }, 'text_to_image'), error => error.code === 'DEEPSEEK_IMAGE_SEARCH_INVALID_RESPONSE')
})

function makeRuntime(dir, { auth, fetchImpl } = {}) {
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'deepseekAuth') return auth
      return undefined
    },
    on() { return () => {} },
  }
  const runtime = new QQSupervisorRuntime(ctx, { cwd: dir, mediaDownload: true })
  runtime.sessionId = 'supervisor-self'
  runtime.fetchImpl = fetchImpl
  return runtime
}

const agent = {
  id: 'supervisor-self',
  model: { current: () => ({ provider: 'bailian-tokenplan' }) },
  ctx: { get() { return undefined } },
}

test('runtime text_to_image returns summaries, sources and downloads result images locally', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-image-search-'))
  try {
    const calls = []
    const auth = makeAuth()
    const fetchImpl = async (url, init) => {
      calls.push({ url, init })
      if (url === ENDPOINT) {
        const payload = imagePayload('text_to_image')
        payload.results[0].image.url = 'https://images.deepseek.example/red-panda.jpg'
        payload.results[0].summary = '详'.repeat(700)
        return responseJson(payload)
      }
      if (url === 'https://images.deepseek.example/red-panda.jpg') {
        return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      return new Response('not found', { status: 404 })
    }
    const runtime = makeRuntime(dir, { auth, fetchImpl })
    const result = await runtime.imageSearch({
      mode: 'text_to_image',
      query: 'red panda',
      count: 1,
      agent,
      signal: new AbortController().signal,
    })
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'text_to_image')
    assert.equal(result.requestedCount, 1)
    assert.equal(result.returned, 1)
    const first = result.results[0]
    assert.equal(first.rank, 1)
    assert.equal(first.title, 'Red panda photo')
    assert.equal(first.source.url, 'https://example.com/red-panda')
    assert.equal(first.source.name, 'Example')
    assert.equal(first.source.authority, 3)
    assert.ok(Buffer.byteLength(first.summary, 'utf8') <= 1200)
    assert.equal(first.image.downloadStatus, 'downloaded')
    assert.equal(first.image.mime, 'image/png')
    assert.deepEqual(await fs.readFile(first.image.path), PNG)
    assert.equal(first.image.url, 'https://images.deepseek.example/red-panda.jpg')
    assert.equal(JSON.stringify(result).includes('test-placeholder-token'), false)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].url, ENDPOINT)
    assert.equal(calls[0].init.headers.authorization, 'Bearer test-placeholder-token')
    assert.equal(calls[1].url, 'https://images.deepseek.example/red-panda.jpg')
    assert.equal(calls[1].init.headers?.authorization, undefined, 'the Search API credential is never sent to result image hosts')
    assert.equal(auth.calls[0].request.route, 'bailian-tokenplan')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('runtime image_to_image reads a local image path, sends pure base64, and can skip downloads', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-image-search-local-'))
  try {
    await fs.writeFile(path.join(dir, 'tiny.png'), PNG)
    await fs.writeFile(path.join(dir, 'not-an-image.txt'), 'hello')
    let apiBody
    let imageDownloads = 0
    const fetchImpl = async (url, init) => {
      if (url === ENDPOINT) {
        apiBody = JSON.parse(init.body)
        return responseJson(imagePayload('image_to_image'))
      }
      imageDownloads += 1
      return new Response('not found', { status: 404 })
    }
    const runtime = makeRuntime(dir, { auth: makeAuth(), fetchImpl })
    const result = await runtime.imageSearch({
      mode: 'image_to_image',
      query: 'similar red panda photo',
      imagePath: 'tiny.png',
      region: { x_min: 0.1, x_max: 0.9 },
      count: 2,
      downloadImages: false,
      agent,
    })
    assert.equal(result.mode, 'image_to_image')
    assert.equal(result.downloadImages, false)
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].image.url, 'https://images.deepseek.example/red-panda.jpg')
    assert.equal(result.results[0].image.path, undefined)
    assert.equal(imageDownloads, 0)
    assert.equal(apiBody.type, 'image_to_image')
    assert.equal(apiBody.query, 'similar red panda photo')
    assert.equal(apiBody.image.base64, PNG.toString('base64'))
    assert.equal(apiBody.image.base64.startsWith('data:'), false)
    assert.deepEqual(apiBody.image.region, { x_min: 0.1, y_min: 0, x_max: 0.9, y_max: 1 })
    assert.equal(apiBody.need_content, false)

    await assert.rejects(
      runtime.imageSearch({ mode: 'image_to_image', imagePath: 'not-an-image.txt', agent }),
      /JPEG, PNG, GIF or WebP/,
    )
    await assert.rejects(
      runtime.imageSearch({ mode: 'image_to_image', imagePath: 'tiny.png', imageUrl: 'https://example.com/a.png', agent }),
      /only one of image_path or image_url/,
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('qq_image_search is registered for the supervisor only and its schema exposes both modes and region', async () => {
  const runtime = makeRuntime(os.tmpdir(), { auth: makeAuth(), fetchImpl: async () => responseJson(imagePayload()) })
  runtime.sessionId = 'supervisor-self'
  const tool = buildTools(runtime).find(candidate => candidate.name === 'qq_image_search')
  assert.ok(tool)
  assert.equal(tool.parameters.properties.mode.enum.includes('text_to_image'), true)
  assert.equal(tool.parameters.properties.mode.enum.includes('image_to_image'), true)
  assert.equal(tool.parameters.properties.region.type, 'object')
  assert.equal(tool.parameters.properties.count.type, 'integer')
  await assert.rejects(
    tool.execute({ query: 'cat' }, { agent: { id: 'other-session' }, signal: new AbortController().signal }),
    /available only to the QQ supervisor session/,
  )
  const result = await tool.execute(
    { query: 'red panda', count: 1 },
    { agent, signal: new AbortController().signal },
  )
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'text_to_image')
  assert.equal(result.returned, 1)
})
