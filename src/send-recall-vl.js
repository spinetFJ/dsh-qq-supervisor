/**
 * Qwen3-VL text-side embedding adapter for pre-send memory recall.
 *
 * The worker and model are the same local multimodal worker used by
 * qq_sticker search. Sticker images still use the image path; this adapter
 * only requests text vectors through the text tower. The derived send-recall
 * indexes live beside the sticker vector cache and are separate from the
 * existing BGE memory/slang indexes.
 */

import path from 'node:path'

export const SEND_RECALL_DOCUMENT_PROMPT = "Represent the user's input."
export const SEND_RECALL_QUERY_PROMPT = 'Retrieve relevant long-term memory and group slang entries for the query.'
export const SEND_RECALL_EMBEDDING_MODEL_ID = 'Qwen3-VL-Embedding-2B/send-recall-v1'
export const SEND_RECALL_MEMORY_INDEX_NAME = 'send-recall-memory-vl-index.json'
export const SEND_RECALL_SLANG_INDEX_NAME = 'send-recall-slang-vl-index.json'

/**
 * The indexes are deliberately separate from memory-semantic-index.json and
 * slang-semantic-index.json (BGE/512). They may contain private memory text,
 * so by default they stay beside the sticker vector cache on the E drive
 * rather than introducing another copy under the DSH home on C.
 *
 * @param {string} stickerEmbeddingIndexFile
 */
export function sendRecallVlIndexPaths(stickerEmbeddingIndexFile) {
  const directory = path.dirname(path.resolve(stickerEmbeddingIndexFile))
  return {
    memoryIndexFile: path.join(directory, SEND_RECALL_MEMORY_INDEX_NAME),
    slangIndexFile: path.join(directory, SEND_RECALL_SLANG_INDEX_NAME),
  }
}

/**
 * Embedder-shaped adapter expected by MultiSourceMemorySearch:
 *   { meta: {id, dir, dtype, device, cacheDir}, embed(texts, {query}) }
 */
export class QwenTextEmbedder {
  /**
   * @param {{ worker: { embedTexts(texts: string[], options?: { prompt?: string }): Promise<number[][]> }, modelDir: string }} options
   */
  constructor({ worker, modelDir }) {
    this.worker = worker
    this.modelDir = path.resolve(modelDir)
    this.meta = {
      id: SEND_RECALL_EMBEDDING_MODEL_ID,
      dir: this.modelDir,
      dtype: 'bfloat16',
      device: 'auto',
      cacheDir: path.dirname(this.modelDir),
    }
  }

  /**
   * @param {string[]} texts
   * @param {{ query?: boolean }} [options]
   */
  async embed(texts, options = {}) {
    return await this.worker.embedTexts(texts, {
      prompt: options.query === true ? SEND_RECALL_QUERY_PROMPT : SEND_RECALL_DOCUMENT_PROMPT,
    })
  }
}
