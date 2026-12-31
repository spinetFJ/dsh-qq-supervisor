/**
 * Direct DeepSeek Search API client for image search.
 *
 * DSH 0.3.0-rc.5's web_search bridge (dsh-tool-web -> ctx.web -> search
 * providers) only has a text-search vocabulary and never exposes image fields.
 * This module therefore calls the documented POST /v1/tools/search endpoint
 * directly, but asks DSH's ctx.deepseekAuth for the request authorization. It
 * never reads, stores, logs, or returns API keys or request headers.
 */

import { sniffImageType } from './media.js'

export const DEEPSEEK_IMAGE_SEARCH_PATH = '/v1/tools/search'
export const IMAGE_SEARCH_DEFAULT_COUNT = 5
export const IMAGE_SEARCH_MAX_COUNT = 20
export const IMAGE_SEARCH_TIMEOUT_MS = 30_000
export const IMAGE_SEARCH_MAX_QUERY_CHARS = 10_000
export const IMAGE_SEARCH_MAX_IMAGE_BYTES = 32 * 1024 * 1024
const MAX_IMAGE_URL_CHARS = 8_192
const MAX_RESPONSE_CHARS = 4 * 1024 * 1024

export class ImageSearchError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'ImageSearchError'
    this.code = code
    this.httpStatus = details.httpStatus
    this.retryable = details.retryable
    this.responseCode = details.responseCode
  }
}

function countChars(value) {
  return Array.from(value).length
}

function trimmedString(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text.length > 0 ? text : undefined
}

function requireMode(mode, hasImage) {
  const value = mode === undefined || mode === null ? undefined : mode
  if (value !== undefined && value !== 'text_to_image' && value !== 'image_to_image') {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'mode must be text_to_image or image_to_image')
  }
  if (value === undefined) return hasImage ? 'image_to_image' : 'text_to_image'
  if (value === 'text_to_image' && hasImage) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'text_to_image does not accept image_path/image_url; omit them or use image_to_image')
  }
  if (value === 'image_to_image' && !hasImage) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image_to_image requires image_path or image_url')
  }
  return value
}

/** @param {{ mode?: string | null, hasImage?: boolean }} input */
export function resolveImageSearchMode(input = {}) {
  return requireMode(input.mode, input.hasImage === true)
}

/** @param {unknown} value */
export function validateImageSearchRegion(value) {
  if (value === undefined || value === null) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'region must be an object with x_min/y_min/x_max/y_max')
  }
  const allowed = new Set(['x_min', 'y_min', 'x_max', 'y_max'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', `unknown region field: ${key}`)
  }
  const number = (key, fallback) => {
    const raw = value[key]
    if (raw === undefined) return fallback
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
      throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', `region.${key} must be a number in [0, 1]`)
    }
    return raw
  }
  const region = {
    x_min: number('x_min', 0),
    y_min: number('y_min', 0),
    x_max: number('x_max', 1),
    y_max: number('y_max', 1),
  }
  if (!(region.x_max > region.x_min)) throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'region must satisfy x_max > x_min')
  if (!(region.y_max > region.y_min)) throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'region must satisfy y_max > y_min')
  return region
}

function validateCount(value) {
  if (value === undefined || value === null) return IMAGE_SEARCH_DEFAULT_COUNT
  if (!Number.isSafeInteger(value) || value < 1 || value > IMAGE_SEARCH_MAX_COUNT) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', `count must be an integer from 1 to ${IMAGE_SEARCH_MAX_COUNT}`)
  }
  return value
}

function validateQuery(value, required) {
  if (value === undefined || value === null) {
    if (required) throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'query is required for text_to_image')
    return undefined
  }
  if (typeof value !== 'string') throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'query must be a string')
  const text = value.trim()
  if (text.length === 0) {
    if (required) throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'query must not be blank')
    return undefined
  }
  if (countChars(text) > IMAGE_SEARCH_MAX_QUERY_CHARS) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', `query must be at most ${IMAGE_SEARCH_MAX_QUERY_CHARS} Unicode characters`)
  }
  return text
}

function validateImageUrl(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image.url must be a non-empty HTTP(S) URL')
  }
  const text = value.trim()
  if (text.length > MAX_IMAGE_URL_CHARS) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', `image_url must be at most ${MAX_IMAGE_URL_CHARS} characters`)
  }
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image_url must be a valid HTTP(S) URL with a host')
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname.length === 0) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image_url must be an HTTP(S) URL with a host')
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image_url must not contain a username or password')
  }
  return text
}

function validateBase64(value) {
  if (typeof value !== 'string') throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image base64 is required')
  const text = value.trim()
  if (text.startsWith('data:') || /^data:/i.test(text)) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image_base64 must be plain Base64 without a data: prefix')
  }
  if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image_base64 is not valid standard Base64')
  }
  const bytes = Buffer.from(text, 'base64')
  if (bytes.length === 0) throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image file is empty')
  if (bytes.length > IMAGE_SEARCH_MAX_IMAGE_BYTES) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', `image must be at most ${IMAGE_SEARCH_MAX_IMAGE_BYTES} bytes (32 MiB)`)
  }
  if (sniffImageType(bytes) === undefined) {
    throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'image must be JPEG, PNG, GIF or WebP (detected from its bytes)')
  }
  return { base64: text, bytes }
}

/**
 * Validate arguments and build the exact JSON body for one Search API request.
 * At least one of imageBase64/imageUrl is required for image_to_image; both
 * are forbidden for text_to_image.
 *
 * @param {{ mode?: string, query?: string, count?: number, imageBase64?: string,
 *   imageUrl?: string, region?: unknown }} input
 */
export function buildImageSearchRequest(input = {}) {
  const hasBase64 = input.imageBase64 !== undefined && input.imageBase64 !== null
  const hasUrl = input.imageUrl !== undefined && input.imageUrl !== null
  if (hasBase64 && hasUrl) throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'provide only one of image_path/image_url')
  const type = requireMode(input.mode, hasBase64 || hasUrl)
  const count = validateCount(input.count)
  const region = validateImageSearchRegion(input.region)
  if (type === 'text_to_image') {
    if (region !== undefined) throw new ImageSearchError('IMAGE_SEARCH_INVALID_ARGUMENT', 'region is only supported with image_to_image')
    return {
      type,
      body: { type, query: validateQuery(input.query, true), count, need_content: false },
    }
  }
  const query = validateQuery(input.query, false)
  const image = {}
  if (hasUrl) image.url = validateImageUrl(input.imageUrl)
  else image.base64 = validateBase64(input.imageBase64).base64
  if (region !== undefined) image.region = region
  return {
    type,
    body: {
      type,
      ...(query === undefined ? {} : { query }),
      image,
      count,
      need_content: false,
    },
  }
}

function optionalString(value) {
  return typeof value === 'string' ? value : undefined
}

function optionalNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function invalidResponse() {
  return new ImageSearchError('DEEPSEEK_IMAGE_SEARCH_INVALID_RESPONSE', 'DeepSeek image search returned an invalid response body')
}

/**
 * Validate and normalize the documented image-search response, dropping
 * content[] (we always request need_content:false) and non-string fields.
 * Mapping is conservative: malformed result records fail rather than silently
 * presenting partial untrusted data.
 *
 * @param {unknown} payload
 * @param {'text_to_image' | 'image_to_image'} expectedType
 */
export function normalizeImageSearchResponse(payload, expectedType) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw invalidResponse()
  if (payload.type !== undefined && payload.type !== expectedType) throw invalidResponse()
  if (!Array.isArray(payload.results)) throw invalidResponse()
  const results = payload.results.map(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw invalidResponse()
    if (typeof item.url !== 'string' || item.url.length === 0) throw invalidResponse()
    if (item.image === null || typeof item.image !== 'object' || Array.isArray(item.image)) throw invalidResponse()
    const image = item.image
    return {
      title: optionalString(item.title) ?? '',
      pageUrl: item.url,
      ...(optionalString(item.summary) === undefined ? {} : { summary: item.summary }),
      ...(optionalString(item.snippet) === undefined ? {} : { snippet: item.snippet }),
      ...(typeof item.site_name === 'string' ? { siteName: item.site_name } : {}),
      ...(typeof item.date === 'string' ? { date: item.date } : {}),
      ...(optionalNumber(item.authority) === undefined ? {} : { authority: item.authority }),
      ...(optionalNumber(item.rerank_score) === undefined ? {} : { rerankScore: item.rerank_score }),
      image: {
        ...(optionalString(image.image_alt) === undefined ? {} : { alt: image.image_alt }),
        ...(optionalString(image.url) === undefined ? {} : { url: image.url }),
        ...(optionalString(image.thumbnail_url) === undefined ? {} : { thumbnailUrl: image.thumbnail_url }),
        ...(optionalString(image.originurl) === undefined ? {} : { originUrl: image.originurl }),
      },
    }
  })
  return { type: expectedType, results }
}

function errorDetail(payload) {
  if (payload === null || typeof payload !== 'object') return ''
  const value = payload.error !== null && typeof payload.error === 'object' ? payload.error.message : payload.error
  return typeof value === 'string' ? value : typeof payload.message === 'string' ? payload.message : ''
}

function clipText(value, max) {
  const chars = Array.from(String(value))
  return chars.length <= max ? String(value) : `${chars.slice(0, max - 1).join('')}…`
}

function httpFailureMessage(status, detail) {
  const suffix = detail.length > 0 ? `: ${clipText(detail, 700)}` : ''
  if (status === 400) {
    return `DeepSeek image search rejected the request (HTTP 400${suffix}). Check the query, image and region; do not retry an unchanged request.`
  }
  if (status === 401) return `DeepSeek image search authentication failed (HTTP 401${suffix}). The DeepSeek credential was rejected; do not retry unchanged.`
  if (status === 402) return `DeepSeek image search failed because the DeepSeek account has insufficient balance (HTTP 402${suffix}). Do not retry; recharge or fix billing.`
  if (status === 408) return `DeepSeek image search timed out at the API (HTTP 408${suffix}). The result is unknown; wait before retrying.`
  if (status === 413) return `DeepSeek image search request was too large (HTTP 413${suffix}). Use a smaller image or region; do not retry unchanged.`
  if (status === 429) return `DeepSeek image search is rate limited (HTTP 429${suffix}). Wait before retrying.`
  if (status === 503) return `DeepSeek image search preprocessing is busy (HTTP 503${suffix}). Wait before retrying.`
  if (status >= 500) return `DeepSeek image search had a server error (HTTP ${status}${suffix}). Wait before retrying.`
  return `DeepSeek image search failed (HTTP ${status}${suffix}).`
}

function isAbortError(error) {
  return error instanceof Error && error.name === 'AbortError'
}

function abortedSignal(signal) {
  return signal !== undefined && signal !== null && signal.aborted === true
}

/**
 * Perform one authorized image-search request. No automatic retries are made
 * (a successful non-empty result can incur Search API charges); HTTP failures
 * are reported with retryable/httpStatus metadata. The caller's signal,
 * a timeout, and authorization.revoked all abort the HTTP request.
 *
 * @param {{ deepseekAuth: any, route?: string | undefined,
 *   input?: Record<string, any>, signal?: AbortSignal,
 *   fetchImpl?: typeof fetch, timeoutMs?: number }} options
 */
export async function fetchDeepSeekImageSearch(options = {}) {
  const { deepseekAuth, route, signal } = options
  const { type, body } = buildImageSearchRequest(options.input ?? {})
  if (deepseekAuth === undefined || deepseekAuth === null || typeof deepseekAuth.authorize !== 'function') {
    throw new ImageSearchError(
      'DEEPSEEK_IMAGE_SEARCH_UNAVAILABLE',
      'DeepSeek image search is unavailable: this DSH profile has no deepseekAuth service to release DeepSeek credentials. No request was sent.',
    )
  }
  if (abortedSignal(signal)) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
  let authorization
  try {
    authorization = await deepseekAuth.authorize({
      consumer: 'qq-supervisor-image-search',
      accepts: ['account', 'api-key'],
      billing: 'auto',
      ...(typeof route === 'string' && route.length > 0 ? { route } : {}),
      destination: { path: DEEPSEEK_IMAGE_SEARCH_PATH },
    }, signal)
  } catch (error) {
    if (abortedSignal(signal)) throw signal.reason ?? error
    throw new ImageSearchError(
      'DEEPSEEK_IMAGE_SEARCH_AUTH_ERROR',
      `DeepSeek image search authorization failed: ${clipText(String(error?.message ?? error), 700)}`,
    )
  }
  if (authorization === undefined || authorization === null || typeof authorization.endpoint !== 'string') {
    throw new ImageSearchError(
      'DEEPSEEK_IMAGE_SEARCH_UNAVAILABLE',
      'DeepSeek image search is unavailable: no DeepSeek account or API key credential is configured for DSH. Sign in to DeepSeek or add a DeepSeek API key in DSH, then retry. No search request was sent.',
    )
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new ImageSearchError('DEEPSEEK_IMAGE_SEARCH_UNAVAILABLE', 'DeepSeek image search is unavailable: this runtime has no fetch implementation')
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : IMAGE_SEARCH_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signals = [timeoutSignal]
  if (signal !== undefined) signals.push(signal)
  if (authorization.revoked !== undefined && authorization.revoked !== null) signals.push(authorization.revoked)
  const requestSignal = signals.length === 1 ? timeoutSignal : AbortSignal.any(signals)
  const classifyAbort = error => {
    if (abortedSignal(signal)) return signal.reason ?? error ?? new DOMException('The operation was aborted', 'AbortError')
    if (abortedSignal(timeoutSignal)) {
      return new ImageSearchError('DEEPSEEK_IMAGE_SEARCH_TIMEOUT', `DeepSeek image search timed out after ${timeoutMs}ms; the request may or may not have completed. Wait before retrying.`)
    }
    if (abortedSignal(authorization.revoked)) {
      return new ImageSearchError('DEEPSEEK_IMAGE_SEARCH_AUTH_REVOKED', 'The DeepSeek credential was withdrawn while the image search was running. Sign in or check the credential, then retry later.')
    }
    if (isAbortError(error)) return new ImageSearchError('DEEPSEEK_IMAGE_SEARCH_ABORTED', 'DeepSeek image search was aborted')
    return undefined
  }
  let response
  try {
    response = await fetchImpl(authorization.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...authorization.headers,
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'dsh-qq-supervisor-image-search/0.1.4',
      },
      body: JSON.stringify(body),
      signal: requestSignal,
    })
  } catch (error) {
    const stopped = classifyAbort(error)
    if (stopped !== undefined) throw stopped
    throw new ImageSearchError('DEEPSEEK_IMAGE_SEARCH_NETWORK_ERROR', `DeepSeek image search request failed: ${clipText(String(error?.message ?? error), 700)}`)
  }
  let raw
  try {
    raw = await response.text()
  } catch (error) {
    const stopped = classifyAbort(error)
    if (stopped !== undefined) throw stopped
    throw new ImageSearchError('DEEPSEEK_IMAGE_SEARCH_NETWORK_ERROR', `DeepSeek image search response could not be read: ${clipText(String(error?.message ?? error), 700)}`)
  }
  if (raw.length > MAX_RESPONSE_CHARS) throw invalidResponse()
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    payload = undefined
  }
  if (response.ok !== true) {
    if (response.status === 401) {
      try { await authorization.reject?.() } catch { /* the auth failure is still the reported result */ }
    }
    const detail = errorDetail(payload)
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500
    throw new ImageSearchError('DEEPSEEK_IMAGE_SEARCH_HTTP_ERROR', httpFailureMessage(response.status, detail), {
      httpStatus: response.status,
      retryable,
      responseCode: payload?.error?.code,
    })
  }
  if (payload === undefined) throw invalidResponse()
  const normalized = normalizeImageSearchResponse(payload, type)
  return { ...normalized, count: body.count }
}
