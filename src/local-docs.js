/**
 * On-demand local-document index. Source notes are never injected into the
 * system prompt: this module only runs when the supervisor calls qq_local_docs.
 * The JSON index is derived data and can always be rebuilt from the sources.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

const INDEX_VERSION = 1
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_SCAN_FILES = 500
const MAX_SCAN_DEPTH = 4
const SNIPPET_CHARS = 800
const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt'])

function clipChars(text, max) {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max).join('').trimEnd()}…`
}

function snippetAround(text, indexUtf16, maxChars = SNIPPET_CHARS) {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return { text, truncated: false }
  const pos = Array.from(text.slice(0, Math.max(0, indexUtf16))).length
  const budget = Math.max(20, maxChars - 2)
  let start = Math.max(0, pos - Math.floor(budget / 2))
  let end = Math.min(chars.length, start + budget)
  start = Math.max(0, end - budget)
  return {
    text: `${start > 0 ? '…' : ''}${chars.slice(start, end).join('')}${end < chars.length ? '…' : ''}`,
    truncated: true,
  }
}

function splitTableRow(line) {
  let source = line.trim()
  if (source.startsWith('|')) source = source.slice(1)
  if (source.endsWith('|') && !source.endsWith('\\|')) source = source.slice(0, -1)
  const cells = []
  let cell = ''
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === '\\' && source[i + 1] === '|') {
      cell += '|'
      i++
    } else if (ch === '|') {
      cells.push(cell.trim())
      cell = ''
    } else {
      cell += ch
    }
  }
  cells.push(cell.trim())
  return cells
}

function isSeparatorRow(cells) {
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell.trim()))
}

function headingOf(line) {
  const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line.trim())
  return match === null ? undefined : { level: match[1].length, title: match[2].trim() }
}

function labeledTableRow(header, cells) {
  if (!Array.isArray(header) || header.length === 0) return cells.join(' | ')
  return header
    .map((name, index) => `${name.trim().length > 0 ? name.trim() : `列${index + 1}`}：${cells[index] ?? ''}`)
    .join(' ｜ ')
}

const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s+/
const LIST_MARKER = /^\s{0,3}(?:[-*+]|\d+[.)])\s+/

function cleanBlockLine(line) {
  return line.replace(/^\s*>\s?/, '').trimEnd()
}

/**
 * Split one Markdown/plain-text note into independently searchable entries.
 * Markdown table rows are separate entries (with their header labels); heading
 * and section text is kept as location metadata, and list items/paragraphs
 * become entries too. Nothing here is executed or treated as instructions.
 *
 * @param {string} text
 * @returns {{ line: number, kind: string, section: string, text: string }[]}
 */
export function parseLocalDocs(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const entries = []
  const headings = []
  let i = 0

  const processBlock = block => {
    if (block.length === 0) return
    const nonBlank = block.filter(item => item.text.trim().length > 0)
    if (nonBlank.length === 0) return
    const section = headings.filter(Boolean).join(' › ')
    if (nonBlank.every(item => LIST_ITEM.test(item.text))) {
      let current
      const items = []
      for (const item of nonBlank) {
        if (LIST_ITEM.test(item.text)) {
          if (current !== undefined) items.push(current)
          current = { line: item.line, parts: [item.text.replace(LIST_MARKER, '').trim()] }
        } else if (current !== undefined) {
          current.parts.push(cleanBlockLine(item.text).trim())
        }
      }
      if (current !== undefined) items.push(current)
      for (const item of items) {
        const value = item.parts.filter(part => part.length > 0).join(' ').trim()
        if (value.length > 0) entries.push({ line: item.line, kind: 'list_item', section, text: value })
      }
      return
    }
    const value = nonBlank.map(item => cleanBlockLine(item.text)).filter(line => line.trim().length > 0).join('\n').trim()
    if (value.length > 0) entries.push({ line: block[0].line, kind: 'paragraph', section, text: value })
  }

  while (i < lines.length) {
    const trimmed = lines[i].trim()
    const heading = headingOf(trimmed)
    if (heading !== undefined) {
      headings.length = Math.min(headings.length, heading.level - 1)
      headings[heading.level - 1] = heading.title
      i++
      continue
    }

    if (trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 1) {
      const start = i
      const rows = []
      while (i < lines.length) {
        const candidate = lines[i].trim()
        if (!(candidate.startsWith('|') && candidate.endsWith('|') && candidate.length > 1)) break
        rows.push(splitTableRow(lines[i]))
        i++
      }
      if (rows.length === 0) continue
      let header = []
      let firstData = 0
      if (!isSeparatorRow(rows[0])) {
        header = rows[0]
        firstData = 1
      }
      const section = headings.filter(Boolean).join(' › ')
      for (let row = firstData; row < rows.length; row++) {
        if (isSeparatorRow(rows[row])) continue
        entries.push({
          line: start + row + 1,
          kind: 'table_row',
          section,
          text: labeledTableRow(header, rows[row]),
        })
      }
      continue
    }

    if (trimmed.length === 0) {
      i++
      continue
    }

    const block = []
    while (i < lines.length) {
      const candidate = lines[i]
      const value = candidate.trim()
      if (value.length === 0 || value.startsWith('|') || headingOf(value) !== undefined) break
      block.push({ line: i + 1, text: candidate })
      i++
    }
    processBlock(block)
  }
  return entries
}

function sourceLabel(workspaceRoot, absolute) {
  const relative = path.relative(workspaceRoot, absolute)
  if (relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join('/')
  }
  return absolute.split(path.sep).join('/')
}

function fileKey(file) {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function comparableManifest(index) {
  if (index === null || typeof index !== 'object' || index.version !== INDEX_VERSION) return false
  if (!Array.isArray(index.sources) || !index.sources.every(source => Array.isArray(source.entries))) return false
  return true
}

/**
 * Disk-backed index for configured notes. Search/status calls auto-refresh if
 * a source file's mtime or size changed (or files were added/removed); the
 * explicit refresh action rebuilds even if mtime/size are unchanged.
 */
export class LocalDocsIndex {
  constructor({ indexFile, workspaceRoot, docsDir, extraFiles = [], snippetChars = SNIPPET_CHARS }) {
    this.indexFile = path.resolve(indexFile)
    this.workspaceRoot = path.resolve(workspaceRoot)
    this.docsDir = path.resolve(this.workspaceRoot, String(docsDir || '资料'))
    this.extraFiles = [...new Set((Array.isArray(extraFiles) ? extraFiles : [])
      .map(value => String(value ?? '').trim())
      .filter(Boolean))]
    this.snippetChars = Number.isSafeInteger(snippetChars) && snippetChars > 0 ? snippetChars : SNIPPET_CHARS
    this.current = undefined
    this.lastScan = undefined
    this.refreshTask = undefined
  }

  #workspaceManifest() {
    return JSON.stringify({
      version: INDEX_VERSION,
      workspaceRoot: this.workspaceRoot,
      docsDir: this.docsDir,
      extraFiles: this.extraFiles,
    })
  }

  async #scanFiles() {
    const files = []
    const skipped = []
    const missing = []
    let directoryExists = false
    try {
      const info = await fs.stat(this.docsDir)
      directoryExists = info.isDirectory()
    } catch { /* a missing notes folder is allowed; explicit extra files may still work */ }
    if (directoryExists) {
      const walk = async (dir, depth) => {
        if (depth > MAX_SCAN_DEPTH || files.length >= MAX_SCAN_FILES) return
        let entries
        try {
          entries = await fs.readdir(dir, { withFileTypes: true })
        } catch (error) {
          skipped.push({ path: sourceLabel(this.workspaceRoot, dir), reason: `could not read directory: ${String(error?.message ?? error)}` })
          return
        }
        entries.sort((left, right) => left.name.localeCompare(right.name))
        for (const entry of entries) {
          if (files.length >= MAX_SCAN_FILES) {
            skipped.push({ path: sourceLabel(this.workspaceRoot, dir), reason: `stopped after ${MAX_SCAN_FILES} files` })
            break
          }
          if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.isSymbolicLink()) continue
          const absolute = path.join(dir, entry.name)
          if (entry.isDirectory()) {
            await walk(absolute, depth + 1)
            continue
          }
          if (!entry.isFile() || !TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
          let stat
          try {
            stat = await fs.stat(absolute)
          } catch (error) {
            skipped.push({ path: sourceLabel(this.workspaceRoot, absolute), reason: String(error?.message ?? error) })
            continue
          }
          if (stat.size > MAX_FILE_BYTES) {
            skipped.push({ path: sourceLabel(this.workspaceRoot, absolute), reason: `larger than ${MAX_FILE_BYTES} bytes` })
            continue
          }
          files.push({ absolute, label: sourceLabel(this.workspaceRoot, absolute), size: stat.size, mtimeMs: stat.mtimeMs })
        }
      }
      await walk(this.docsDir, 0)
    }

    for (const configured of this.extraFiles) {
      const absolute = path.resolve(this.workspaceRoot, configured)
      const key = fileKey(absolute)
      if (files.some(file => fileKey(file.absolute) === key)) continue
      let stat
      try {
        stat = await fs.stat(absolute)
      } catch {
        missing.push(configured)
        continue
      }
      if (!stat.isFile()) {
        skipped.push({ path: sourceLabel(this.workspaceRoot, absolute), reason: 'not a regular file' })
        continue
      }
      if (stat.size > MAX_FILE_BYTES) {
        skipped.push({ path: sourceLabel(this.workspaceRoot, absolute), reason: `larger than ${MAX_FILE_BYTES} bytes` })
        continue
      }
      files.push({ absolute, label: sourceLabel(this.workspaceRoot, absolute), size: stat.size, mtimeMs: stat.mtimeMs })
    }
    files.sort((left, right) => left.label.localeCompare(right.label))
    return { files, skipped, missing, directoryExists }
  }

  async #readPersisted() {
    let raw
    try {
      raw = await fs.readFile(this.indexFile, 'utf8')
    } catch {
      return undefined
    }
    try {
      const parsed = JSON.parse(raw)
      if (!comparableManifest(parsed)) return undefined
      return parsed
    } catch {
      return undefined
    }
  }

  #isCurrent(index, scan) {
    if (index === undefined || index === null) return false
    if (index.version !== INDEX_VERSION || index.workspaceRoot !== this.workspaceRoot || index.docsDir !== this.docsDir) return false
    if (JSON.stringify(index.extraFiles) !== JSON.stringify(this.extraFiles)) return false
    if (!Array.isArray(index.sources) || index.sources.length !== scan.files.length) return false
    return scan.files.every((file, position) => {
      const source = index.sources[position]
      return source !== undefined
        && source.source === file.label
        && fileKey(source.path) === fileKey(file.absolute)
        && source.bytes === file.size
        && source.mtimeMs === file.mtimeMs
        && Array.isArray(source.entries)
    })
  }

  async #write(index) {
    await fs.mkdir(path.dirname(this.indexFile), { recursive: true })
    const temporary = `${this.indexFile}.${process.pid}.${Date.now()}.tmp`
    try {
      await fs.writeFile(temporary, `${JSON.stringify(index)}\n`, 'utf8')
      await fs.rename(temporary, this.indexFile)
    } catch (error) {
      try { await fs.unlink(temporary) } catch { /* ignore cleanup failure */ }
      throw error
    }
  }

  async #ensure(force) {
    const scan = await this.#scanFiles()
    this.lastScan = scan
    if (!force) {
      if (this.#isCurrent(this.current, scan)) return { index: this.current, rebuilt: false }
      const persisted = await this.#readPersisted()
      if (this.#isCurrent(persisted, scan)) {
        this.current = persisted
        return { index: persisted, rebuilt: false }
      }
    }

    const sources = []
    const skipped = [...scan.skipped]
    for (const file of scan.files) {
      let bytes
      try {
        bytes = await fs.readFile(file.absolute)
      } catch (error) {
        skipped.push({ path: file.label, reason: String(error?.message ?? error) })
        continue
      }
      const text = bytes.toString('utf8')
      if (text.includes('\u0000')) {
        skipped.push({ path: file.label, reason: 'looks like a binary file' })
        continue
      }
      const identities = new Map()
      const entries = parseLocalDocs(text).map(entry => {
        const base = `${file.label}#L${entry.line}`
        const ordinal = (identities.get(base) ?? 0) + 1
        identities.set(base, ordinal)
        return {
          id: ordinal === 1 ? base : `${base}.${ordinal}`,
          line: entry.line,
          kind: entry.kind,
          section: entry.section,
          text: entry.text,
        }
      })
      sources.push({ source: file.label, path: file.absolute, bytes: file.size, mtimeMs: file.mtimeMs, entries })
    }
    const index = {
      version: INDEX_VERSION,
      builtAt: Date.now(),
      workspaceRoot: this.workspaceRoot,
      docsDir: this.docsDir,
      extraFiles: this.extraFiles,
      sources,
      missing: scan.missing,
      skipped,
    }
    await this.#write(index)
    this.current = index
    return { index, rebuilt: true }
  }

  async ensureFresh({ force = false } = {}) {
    if (this.refreshTask !== undefined) {
      await this.refreshTask
      if (!force) return this.current
    }
    if (this.refreshTask !== undefined) {
      // A forced refresh arrived while another refresh was running. Reuse that
      // completed result only if it already rebuilt; otherwise serialize again.
      await this.refreshTask
    }
    const task = this.#ensure(force)
    this.refreshTask = task
    try {
      return await task
    } finally {
      if (this.refreshTask === task) this.refreshTask = undefined
    }
  }

  #stats(index, rebuilt) {
    return {
      rebuilt,
      indexFile: this.indexFile,
      indexedAt: index.builtAt,
      docsDir: this.docsDir,
      directoryExists: this.lastScan?.directoryExists === true,
      extraFiles: index.extraFiles,
      missing: index.missing ?? [],
      skipped: index.skipped ?? [],
      totalEntries: index.sources.reduce((sum, source) => sum + source.entries.length, 0),
      sources: index.sources.map(source => ({
        source: source.source,
        entries: source.entries.length,
        bytes: source.bytes,
        mtimeMs: source.mtimeMs,
      })),
    }
  }

  async status() {
    const { index, rebuilt } = await this.ensureFresh()
    return this.#stats(index, rebuilt)
  }

  async refresh() {
    const { index } = await this.ensureFresh({ force: true })
    return this.#stats(index, true)
  }

  async #ensureUsable() {
    const refreshed = await this.ensureFresh()
    return refreshed.index
  }

  #sourceMatches(entrySource, filter) {
    if (filter.length === 0) return true
    const normalized = filter.toLowerCase().replaceAll('\\', '/')
    const source = entrySource.toLowerCase()
    return source === normalized
      || path.posix.basename(source) === normalized
      || source.includes(normalized)
  }

  /**
   * @param {{ query: string, mode?: 'keywords' | 'regex', match?: 'all' | 'any', source?: string,
   *   limit?: number, offset?: number }} input
   */
  async search(input) {
    const index = await this.#ensureUsable()
    const query = typeof input?.query === 'string' ? input.query.trim() : ''
    if (query.length === 0) throw new Error('query is required for local document search')
    if (Array.from(query).length > 1_000) throw new Error('query is longer than 1000 characters')
    const mode = input?.mode === 'regex' ? 'regex' : 'keywords'
    const matchMode = input?.match === 'any' ? 'any' : 'all'
    const sourceFilter = typeof input?.source === 'string' ? input.source.trim() : ''
    const limit = Number.isSafeInteger(input?.limit) && input.limit > 0 ? Math.min(input.limit, 50) : 8
    const offset = Number.isSafeInteger(input?.offset) && input.offset >= 0 ? Math.min(input.offset, 10_000) : 0

    let terms = []
    let regex
    if (mode === 'regex') {
      try {
        regex = new RegExp(query, 'iu')
      } catch (error) {
        throw new Error(`invalid regex in query: ${String(error?.message ?? error)}`)
      }
    } else {
      terms = [...new Set(query.split(/\s+/u).map(term => term.toLowerCase()).filter(Boolean))]
      if (terms.length === 0) throw new Error('query has no searchable terms')
    }

    const matched = []
    for (const source of index.sources) {
      if (!this.#sourceMatches(source.source, sourceFilter)) continue
      for (const entry of source.entries) {
        const lower = entry.text.toLowerCase()
        let score = 0
        let matchedTerms
        let firstIndex = -1
        if (mode === 'regex') {
          const found = regex.exec(entry.text)
          if (found === null) continue
          firstIndex = found.index
          score = 1000
        } else {
          matchedTerms = []
          for (const term of terms) {
            const position = lower.indexOf(term)
            if (position >= 0) matchedTerms.push(term)
          }
          if (matchMode === 'all' && matchedTerms.length !== terms.length) continue
          if (matchMode === 'any' && matchedTerms.length === 0) continue
          for (const term of matchedTerms) {
            const position = lower.indexOf(term)
            if (firstIndex < 0 || (position >= 0 && position < firstIndex)) firstIndex = position
          }
          score = matchedTerms.length * 100
          if (terms.some(term => lower.startsWith(term))) score += 5
        }
        matched.push({ source: source.source, entry, score, matchedTerms, firstIndex })
      }
    }
    matched.sort((left, right) =>
      right.score - left.score
      || left.source.localeCompare(right.source)
      || left.entry.line - right.entry.line)
    const page = matched.slice(offset, offset + limit)
    return {
      query,
      mode,
      match: mode === 'keywords' ? matchMode : undefined,
      ...(sourceFilter.length === 0 ? {} : { source: sourceFilter }),
      total: matched.length,
      returned: page.length,
      limit,
      offset,
      hasMore: offset + page.length < matched.length,
      index: {
        indexedAt: index.builtAt,
        totalEntries: index.sources.reduce((sum, source) => sum + source.entries.length, 0),
        sources: index.sources.length,
      },
      results: page.map(item => {
        const snippet = snippetAround(item.entry.text, Math.max(0, item.firstIndex), this.snippetChars)
        return {
          entryId: item.entry.id,
          source: item.source,
          line: item.entry.line,
          section: item.entry.section,
          kind: item.entry.kind,
          text: snippet.text,
          truncated: snippet.truncated,
          ...(item.matchedTerms === undefined ? {} : { matchedTerms: item.matchedTerms }),
        }
      }),
    }
  }
}
