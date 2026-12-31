/**
 * Auto-recall service: the per-wake automatic memory/history/meme recall
 * (settings clamps, bounded searches, timeout races and last-outcome status),
 * extracted verbatim from QQSupervisorRuntime. All shared state stays on the
 * runtime and is read dynamically through this.rt (config/domain/
 * historySemanticIndex/lastAuto* are replaced during the lifecycle; never
 * snapshot them). Cross-subsystem calls (memory store, meme gallery) go
 * through public runtime methods only.
 */

import { autoRecallQueriesForItem, formatAutoMemoryRecallBlock, parseAutoRecallMessages, selectAutoRecallHits } from '../memory-auto-recall.js'
import { formatAutoHistoryRecallBlock, selectAutoHistoryHits } from '../history-auto-recall.js'
import { extractMemeChatKeys, isMemeChatKey } from '../meme-gallery.js'
import { formatAutoMemeRecallBlock, selectMemeRecallHits } from '../meme-auto-recall.js'
import { clipUtf8 } from '../lib/text.js'

export class AutoRecallService {
  /** @param {any} runtime */
  constructor(runtime) {
    this.rt = runtime
  }

  autoMemoryRecallSettings() {
    const number = (value, fallback, min, max) => typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback
    return {
      enabled: this.rt.config.autoMemoryRecallEnabled !== false,
      topK: Math.trunc(number(this.rt.config.autoMemoryRecallTopK, 3, 1, 5)),
      minSimilarity: number(this.rt.config.autoMemoryRecallMinSimilarity, 0.55, 0.45, 0.95),
      minScore: number(this.rt.config.autoMemoryRecallMinScore, 0.5, 0.3, 0.95),
      maxChars: Math.trunc(number(this.rt.config.autoMemoryRecallMaxChars, 1600, 400, 4000)),
      timeoutMs: Math.trunc(number(this.rt.config.autoMemoryRecallTimeoutMs, 3000, 500, 15000)),
      slangEnabled: this.rt.config.autoMemoryRecallSlangEnabled !== false,
      slangTopK: Math.trunc(number(this.rt.config.autoMemoryRecallSlangTopK, 1, 1, 2)),
      slangMinSimilarity: number(this.rt.config.autoMemoryRecallSlangMinSimilarity, 0.45, 0.35, 0.95),
      slangMinScore: number(this.rt.config.autoMemoryRecallSlangMinScore, 0.5, 0.3, 0.95),
    }
  }

  autoHistoryRecallSettings() {
    const number = (value, fallback, min, max) => typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback
    const memory = this.autoMemoryRecallSettings()
    return {
      enabled: this.rt.config.historySemanticEnabled !== false && this.rt.config.autoHistoryRecallEnabled !== false,
      topK: Math.trunc(number(this.rt.config.autoHistoryRecallTopK, 2, 1, 5)),
      minSimilarity: number(this.rt.config.autoHistoryRecallMinSimilarity, 0.58, 0.45, 0.95),
      minScore: number(this.rt.config.autoHistoryRecallMinScore, 0.55, 0.3, 0.95),
      maxChars: Math.trunc(number(this.rt.config.autoHistoryRecallMaxChars, 1600, 400, 4000)),
      timeoutMs: memory.timeoutMs,
    }
  }

  autoMemeRecallSettings() {
    const number = (value, fallback, min, max) => typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback
    return {
      enabled: this.rt.config.memeGalleryEnabled !== false
        && this.rt.config.stickerEmbeddingEnabled !== false
        && this.rt.config.autoMemeRecallEnabled !== false,
      topK: Math.trunc(number(this.rt.config.autoMemeRecallTopK, 2, 1, 5)),
      maxChars: Math.trunc(number(this.rt.config.autoMemeRecallMaxChars, 1_600, 400, 4_000)),
      timeoutMs: Math.trunc(number(this.rt.config.autoMemeRecallTimeoutMs, 15_000, 200, 60_000)),
      imageMinScore: number(this.rt.config.autoMemeRecallImageMinScore, 0.78, 0, 1),
      textMinScore: number(this.rt.config.autoMemeRecallTextMinScore, 0.50, 0, 1),
    }
  }

  async #runAutoMemoryRecall(queries, settings) {
    const store = await this.rt.getMemorySearchStore()
    // Embeddings disabled (local off + API unavailable): skip silently.
    if (store === undefined) return { disabled: true, hits: [], rawTop: [], rebuilt: false, chunks: undefined, queryCount: queries.length }
    const all = []
    let rebuilt = false
    let chunks
    const sourceStats = {}
    const warnings = []
    const hasSources = typeof store.searchSources === 'function'
    // Keep a few extra candidates per query so the heading-level automatic
    // dedupe can still surface a different (e.g. newer/pending) section.
    const candidateTopK = Math.min(10, settings.topK * 2 + 2)
    for (const query of queries) {
      if (hasSources) {
        const result = await store.searchSources({
          query,
          topK: candidateTopK,
          mode: 'hybrid',
          source: settings.slangEnabled ? 'all' : 'memory',
          minSimilarities: {
            memory: settings.minSimilarity,
            slang: settings.slangMinSimilarity,
          },
        })
        for (const [kind, found] of Object.entries(result.bySource ?? {})) {
          all.push(...found.results)
          if (found.index?.rebuilt === true) rebuilt = true
          const stat = sourceStats[kind] ?? { chunks: 0, rebuilt: false }
          if (Number.isSafeInteger(found.index?.chunks)) stat.chunks = found.index.chunks
          if (found.index?.rebuilt === true) stat.rebuilt = true
          sourceStats[kind] = stat
        }
        if (Array.isArray(result.warnings)) warnings.push(...result.warnings)
      } else {
        const result = await store.search({
          query,
          topK: candidateTopK,
          minSimilarity: settings.minSimilarity,
          mode: 'hybrid',
        })
        all.push(...result.results)
        rebuilt = rebuilt || result.index?.rebuilt === true
        chunks = result.index?.chunks
      }
    }
    if (hasSources) chunks = sourceStats.memory?.chunks
    const hits = selectAutoRecallHits(all, {
      minSimilarity: settings.minSimilarity,
      minScore: settings.minScore,
      topK: settings.topK,
      ...(hasSources ? {
        slang: {
          enabled: settings.slangEnabled,
          maxSlots: settings.slangTopK,
          minSimilarity: settings.slangMinSimilarity,
          minScore: settings.slangMinScore,
        },
      } : {}),
    })
    const rawTop = [...all]
      .sort((left, right) => Number(right.score) - Number(left.score)
        || Number(right.similarity) - Number(left.similarity)
        || String(left.id ?? '').localeCompare(String(right.id ?? ''), 'en', { numeric: true }))
      .slice(0, 3)
    return {
      hits,
      rawTop,
      rebuilt,
      chunks,
      queryCount: queries.length,
      ...(Object.keys(sourceStats).length > 0 ? { sources: sourceStats } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  /**
   * Automatic, per-wake recall for one normal QQ item. Called only from the
   * inbox pump before sessionController.prompt. It returns nothing on a miss,
   * disabled state, timeout or any local-model/index failure, so dispatch never
   * blocks on this optional enhancement. The underlying search may finish after
   * a timeout and keep the local model/index warm for the next wake.
   *
   * Hits that the injected block actually included are registered on the
   * runtime (`markRecalledMemoryHits`) so the pre-send thought recall can
   * avoid re-injecting the same chunk later in this turn. Registration is
   * best-effort and never blocks or fails the prompt.
   *
   * @param {{ id?: string, kind?: string, interrupt?: boolean, text?: string }} item
   * @returns {Promise<string | undefined>}
   */
  async autoMemoryRecallForItem(item) {
    if (item?.kind !== 'digest' && !(item?.kind === 'immediate' && item?.interrupt === true)) return undefined
    const settings = this.autoMemoryRecallSettings()
    const startedAt = Date.now()
    const base = { at: startedAt, trigger: item.kind }
    if (!settings.enabled) {
      this.rt.lastAutoMemoryRecall = { ...base, outcome: 'disabled', queries: 0, durationMs: 0 }
      return undefined
    }
    const queries = autoRecallQueriesForItem(item)
    if (queries.length === 0) {
      this.rt.lastAutoMemoryRecall = {
        ...base,
        outcome: 'skipped',
        reason: 'no-substantive-query',
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }
    let timer
    try {
      const attempt = this.#runAutoMemoryRecall(queries, settings)
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), settings.timeoutMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        attempt.then(value => ({ value }), error => ({ error })),
        timeoutPromise,
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (outcome.timeout === true) {
        this.rt.lastAutoMemoryRecall = {
          ...base,
          outcome: 'timeout',
          queries: queries.length,
          durationMs: Date.now() - startedAt,
          timeoutMs: settings.timeoutMs,
        }
        this.rt.log('warn', `auto memory recall timed out after ${settings.timeoutMs}ms; prompt sent without recall (queries=${queries.length})`)
        return undefined
      }
      if (outcome.error !== undefined) throw outcome.error
      const result = outcome.value
      if (result.disabled === true) {
        this.rt.lastAutoMemoryRecall = {
          ...base,
          outcome: 'disabled',
          queries: queries.length,
          durationMs: Date.now() - startedAt,
        }
        return undefined
      }
      const topForStatus = (result.hits.length > 0 ? result.hits : result.rawTop).slice(0, 3).map(hit => ({
        title: hit.title,
        source: hit.source,
        lineStart: hit.lineStart,
        lineEnd: hit.lineEnd,
        similarity: hit.similarity,
        score: hit.score,
        ...(hit.term === undefined ? {} : { term: hit.term }),
        ...(hit.section === undefined ? {} : { section: hit.section }),
        ...(hit.exactTermMatch === true ? { exactTermMatch: true } : {}),
        ...(hit.dateHint === undefined ? {} : { dateHint: hit.dateHint }),
        ...(hit.statusHint === undefined ? {} : { statusHint: hit.statusHint }),
      }))
      const extra = {
        ...(result.sources === undefined ? {} : { sources: result.sources }),
        ...(result.warnings === undefined ? {} : { warnings: result.warnings }),
      }
      if (result.hits.length === 0) {
        this.rt.lastAutoMemoryRecall = {
          ...base,
          outcome: 'no-hit',
          queries: queries.length,
          returned: 0,
          durationMs: Date.now() - startedAt,
          ...(result.rebuilt ? { rebuilt: true } : {}),
          ...(result.chunks === undefined ? {} : { chunks: result.chunks }),
          ...extra,
          ...(topForStatus.length > 0 ? { top: topForStatus } : {}),
        }
        return undefined
      }
      const block = formatAutoMemoryRecallBlock(result.hits, {
        maxChars: settings.maxChars,
        memoryFile: this.rt.config.memoryFile ?? 'MEMORY.md',
      })
      if (block === undefined) {
        this.rt.lastAutoMemoryRecall = {
          ...base,
          outcome: 'budget',
          queries: queries.length,
          returned: result.hits.length,
          durationMs: Date.now() - startedAt,
          ...(result.rebuilt ? { rebuilt: true } : {}),
          ...(result.chunks === undefined ? {} : { chunks: result.chunks }),
          ...extra,
          top: topForStatus,
        }
        this.rt.log('warn', `auto memory recall found ${result.hits.length} hit(s) but none fit the ${settings.maxChars}-character budget; prompt sent without recall`)
        return undefined
      }
      this.rt.lastAutoMemoryRecall = {
        ...base,
        outcome: 'injected',
        queries: queries.length,
        returned: result.hits.length,
        injectedHits: block.includedCount,
        injectedChars: block.chars,
        durationMs: Date.now() - startedAt,
        ...(result.rebuilt ? { rebuilt: true } : {}),
        ...(result.chunks === undefined ? {} : { chunks: result.chunks }),
        ...extra,
        top: topForStatus,
      }
      try {
        const includedHits = Array.isArray(block.includedHits) ? block.includedHits : result.hits.slice(0, block.includedCount)
        this.rt.markRecalledMemoryHits?.(includedHits)
      } catch (error) {
        this.rt.log('warn', `auto memory recall key registration skipped: ${String(error?.message ?? error)}`)
      }
      this.rt.log('info', `auto memory recall injected: trigger=${item.kind} queries=${queries.length} hits=${block.includedCount}/${result.hits.length} chars=${block.chars} durationMs=${Date.now() - startedAt}`)
      return block.text
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer)
      this.rt.lastAutoMemoryRecall = {
        ...base,
        outcome: 'error',
        queries: queries.length,
        durationMs: Date.now() - startedAt,
        error: clipUtf8(String(error?.message ?? error), 300),
      }
      this.rt.log('warn', `auto memory recall skipped due to local error: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  async #runAutoHistoryRecall(queries, settings, index) {
    const all = []
    let indexSummary
    for (const query of queries) {
      const result = await index.search({
        query,
        topK: Math.min(20, settings.topK * 4 + 4),
        mode: 'hybrid',
        minSimilarity: settings.minSimilarity,
        minScore: settings.minScore,
      })
      all.push(...(result.results ?? []))
      indexSummary = result.index ?? indexSummary
    }
    const rawTop = [...all]
      .sort((left, right) => Number(right.score) - Number(left.score)
        || Number(right.similarity) - Number(left.similarity)
        || String(left.id ?? '').localeCompare(String(right.id ?? ''), 'en', { numeric: true }))
      .slice(0, 3)
    return {
      hits: selectAutoHistoryHits(all, {
        minSimilarity: settings.minSimilarity,
        minScore: settings.minScore,
        topK: settings.topK,
      }),
      rawTop,
      index: indexSummary,
      queryCount: queries.length,
    }
  }

  #autoHistoryTop(hits) {
    return hits.slice(0, 3).map(hit => ({
      chat: hit.chat ?? hit.chatKey,
      ...(hit.chatName === undefined ? {} : { chatName: hit.chatName }),
      messageId: hit.messageId,
      time: hit.time ?? hit.timeMs,
      ...(hit.timeIso === undefined ? {} : { timeIso: hit.timeIso }),
      senderId: hit.senderId,
      senderName: hit.senderName,
      ...(hit.isSelf === true ? { isSelf: true } : {}),
      similarity: hit.similarity,
      score: hit.score,
    }))
  }

  /**
   * Separate automatic recall over the local history semantic index. It has
   * its own bounds/status and fails open without affecting memory recall.
   * @param {{ id?: string, kind?: string, interrupt?: boolean, text?: string }} item
   */
  async autoHistoryRecallForItem(item) {
    if (item?.kind !== 'digest' && !(item?.kind === 'immediate' && item?.interrupt === true)) return undefined
    const settings = this.autoHistoryRecallSettings()
    const startedAt = Date.now()
    const base = { at: startedAt, trigger: item.kind }
    if (!settings.enabled) {
      this.rt.lastAutoHistoryRecall = { ...base, outcome: 'disabled', queries: 0, durationMs: 0 }
      return undefined
    }
    const index = this.rt.historySemanticIndex
    if (index === undefined) {
      this.rt.lastAutoHistoryRecall = {
        ...base,
        outcome: 'unavailable',
        reason: 'index-unavailable',
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }
    const queries = autoRecallQueriesForItem(item)
    if (queries.length === 0) {
      this.rt.lastAutoHistoryRecall = {
        ...base,
        outcome: 'skipped',
        reason: 'no-substantive-query',
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }
    let timer
    try {
      const attempt = this.#runAutoHistoryRecall(queries, settings, index)
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), settings.timeoutMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        attempt.then(value => ({ value }), error => ({ error })),
        timeoutPromise,
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (outcome.timeout === true) {
        this.rt.lastAutoHistoryRecall = {
          ...base,
          outcome: 'timeout',
          queries: queries.length,
          durationMs: Date.now() - startedAt,
          timeoutMs: settings.timeoutMs,
        }
        this.rt.log('warn', `auto history recall timed out after ${settings.timeoutMs}ms; prompt sent without history recall (queries=${queries.length})`)
        return undefined
      }
      if (outcome.error !== undefined) throw outcome.error
      const result = outcome.value
      const top = this.#autoHistoryTop(result.hits.length > 0 ? result.hits : result.rawTop)
      const indexExtra = result.index === undefined ? {} : { index: result.index }
      if (result.hits.length === 0) {
        this.rt.lastAutoHistoryRecall = {
          ...base,
          outcome: 'no-hit',
          queries: queries.length,
          returned: 0,
          durationMs: Date.now() - startedAt,
          ...indexExtra,
          ...(top.length > 0 ? { top } : {}),
        }
        return undefined
      }
      const block = formatAutoHistoryRecallBlock(result.hits, { maxChars: settings.maxChars })
      if (block === undefined) {
        this.rt.lastAutoHistoryRecall = {
          ...base,
          outcome: 'budget',
          queries: queries.length,
          returned: result.hits.length,
          durationMs: Date.now() - startedAt,
          ...indexExtra,
          top,
        }
        this.rt.log('warn', `auto history recall found ${result.hits.length} hit(s) but none fit the ${settings.maxChars}-character budget; prompt sent without history recall`)
        return undefined
      }
      this.rt.lastAutoHistoryRecall = {
        ...base,
        outcome: 'injected',
        queries: queries.length,
        returned: result.hits.length,
        injectedHits: block.includedCount,
        injectedChars: block.chars,
        durationMs: Date.now() - startedAt,
        ...indexExtra,
        top,
      }
      this.rt.log('info', `auto history recall injected: trigger=${item.kind} queries=${queries.length} hits=${block.includedCount}/${result.hits.length} chars=${block.chars} durationMs=${Date.now() - startedAt}`)
      return block.text
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer)
      this.rt.lastAutoHistoryRecall = {
        ...base,
        outcome: 'error',
        queries: queries.length,
        durationMs: Date.now() - startedAt,
        error: clipUtf8(String(error?.message ?? error), 300),
      }
      this.rt.log('warn', `auto history recall skipped due to local error: ${String(error?.message ?? error)}`)
      return undefined
    }
  }

  /**
   * Automatic, current-chat-only meme recall before an addressed QQ wakeup.
   * It searches with the current image(s) and/or the cleaned outgoing text;
   * no image or context from another chat is ever considered. Failures and
   * timeouts are silent (only a warning log) and leave the prompt unchanged.
   *
   * @param {{ kind?: string, interrupt?: boolean, chatKey?: string, messageId?: string,
   *   text?: string, memeText?: string, attachments?: any[] }} item
   */
  async autoMemeRecallForItem(item) {
    if (item?.kind !== 'immediate' || item?.interrupt !== true) return undefined
    const settings = this.autoMemeRecallSettings()
    const startedAt = Date.now()
    const base = { at: startedAt, trigger: item.kind }
    if (!settings.enabled) {
      this.rt.lastAutoMemeRecall = { ...base, outcome: 'disabled', queries: 0, durationMs: 0 }
      return undefined
    }
    let chatKey
    if (isMemeChatKey(item.chatKey)) {
      chatKey = item.chatKey
    } else {
      const keys = extractMemeChatKeys(item.text)
      if (keys.length === 1) chatKey = keys[0]
    }
    if (chatKey === undefined) {
      this.rt.lastAutoMemeRecall = {
        ...base,
        outcome: 'skipped',
        reason: 'no-single-chat',
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }

    const imagePaths = []
    const parsedMessages = parseAutoRecallMessages(item.text)
    const lastMessage = parsedMessages.length > 0 ? parsedMessages[parsedMessages.length - 1] : undefined
    for (const attachment of Array.isArray(item.attachments) ? item.attachments : []) {
      if (attachment?.kind !== 'image') continue
      let imagePath = typeof attachment.path === 'string' && attachment.path.length > 0 ? attachment.path : undefined
      if (imagePath === undefined && typeof attachment.id === 'string') {
        const row = this.rt.domain?.table?.('media')?.get(attachment.id)
        if (row?.kind === 'image' && row.chatKey === chatKey && row.status === 'downloaded'
          && typeof row.path === 'string' && row.path.length > 0) {
          imagePath = row.path
        }
      }
      if (imagePath !== undefined) imagePaths.push(imagePath)
    }
    const rawText = item.memeText ?? lastMessage?.text ?? ''
    const cleanedText = String(rawText)
      .replace(/\[(?:图片|语音|视频|动画表情|表情|文件[^\]\n]*|合并转发[^\]\n]*|红包[^\]\n]*|位置[^\]\n]*|名片[^\]\n]*|回复[^\]\n]*)\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    const replyExcerpt = lastMessage?.replyExcerpt ?? ''
    const textQuery = Array.from(`${cleanedText}${cleanedText.length > 0 && replyExcerpt.length > 0 ? '\n' : ''}${replyExcerpt}`).slice(0, 600).join('').trim()
    const queryCount = imagePaths.length + (textQuery.length > 0 ? 1 : 0)
    if (queryCount === 0) {
      this.rt.lastAutoMemeRecall = {
        ...base,
        outcome: 'skipped',
        reason: 'no-image-or-substantive-text',
        chatKey,
        queries: 0,
        durationMs: Date.now() - startedAt,
      }
      return undefined
    }

    let timer
    try {
      const gallery = this.rt.getMemeGallery()
      // Embeddings disabled (local off + API unavailable): skip silently.
      if (gallery === undefined) {
        this.rt.lastAutoMemeRecall = {
          ...base,
          outcome: 'disabled',
          chatKey,
          queries: queryCount,
          durationMs: Date.now() - startedAt,
        }
        return undefined
      }
      const attempt = (async () => {
        const hits = []
        for (const imagePath of imagePaths) {
          const result = await gallery.search({
            chatKey,
            imagePath,
            topK: settings.topK,
            minSimilarity: 0,
            minScore: settings.imageMinScore,
            ...(item.messageId === undefined ? {} : { excludeMessageId: item.messageId }),
          })
          hits.push(...result.hits)
        }
        if (textQuery.length > 0) {
          const result = await gallery.search({
            chatKey,
            query: textQuery,
            topK: settings.topK,
            minSimilarity: 0,
            minScore: settings.textMinScore,
            ...(item.messageId === undefined ? {} : { excludeMessageId: item.messageId }),
          })
          hits.push(...result.hits)
        }
        return selectMemeRecallHits(hits, { chatKey, topK: settings.topK })
      })()
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(() => resolve({ timeout: true }), settings.timeoutMs)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        attempt.then(value => ({ value }), error => ({ error })),
        timeoutPromise,
      ])
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      if (outcome.timeout === true) {
        this.rt.lastAutoMemeRecall = {
          ...base,
          outcome: 'timeout',
          chatKey,
          queries: queryCount,
          durationMs: Date.now() - startedAt,
          timeoutMs: settings.timeoutMs,
        }
        this.rt.log('warn', `auto meme recall timed out after ${settings.timeoutMs}ms; prompt sent without meme recall`)
        return undefined
      }
      if (outcome.error !== undefined) throw outcome.error
      const hits = outcome.value
      const top = hits.slice(0, 3).map(hit => ({
        chatKey: hit.chatKey,
        messageId: hit.messageId,
        path: hit.path,
        similarity: hit.similarity,
        seenCount: hit.seenCount,
      }))
      if (hits.length === 0) {
        this.rt.lastAutoMemeRecall = {
          ...base,
          outcome: 'no-hit',
          chatKey,
          queries: queryCount,
          returned: 0,
          durationMs: Date.now() - startedAt,
        }
        return undefined
      }
      const block = formatAutoMemeRecallBlock(hits, { chatKey, maxChars: settings.maxChars })
      if (block === undefined) {
        this.rt.lastAutoMemeRecall = {
          ...base,
          outcome: 'budget',
          chatKey,
          queries: queryCount,
          returned: hits.length,
          durationMs: Date.now() - startedAt,
          top,
        }
        this.rt.log('warn', `auto meme recall found ${hits.length} hit(s) but none fit the ${settings.maxChars}-character budget; prompt sent without meme recall`)
        return undefined
      }
      this.rt.lastAutoMemeRecall = {
        ...base,
        outcome: 'injected',
        chatKey,
        queries: queryCount,
        returned: hits.length,
        injectedHits: block.includedCount,
        injectedChars: block.chars,
        durationMs: Date.now() - startedAt,
        top,
      }
      this.rt.log('info', `auto meme recall injected: trigger=immediate queries=${queryCount} hits=${block.includedCount}/${hits.length} chars=${block.chars} durationMs=${Date.now() - startedAt}`)
      return block.text
    } catch (error) {
      if (timer !== undefined) clearTimeout(timer)
      this.rt.lastAutoMemeRecall = {
        ...base,
        outcome: 'error',
        chatKey,
        queries: queryCount,
        durationMs: Date.now() - startedAt,
        error: clipUtf8(String(error?.message ?? error), 300),
      }
      this.rt.log('warn', `auto meme recall skipped due to local error: ${String(error?.message ?? error)}`)
      return undefined
    }
  }
}
