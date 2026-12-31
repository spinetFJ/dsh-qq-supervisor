/**
 * Qwen3-VL text-side embedding adapter for pre-send memory recall.
 *
 * The worker and model are the same local multimodal worker used by
 * qq_sticker search. Sticker images still use the image path; this adapter
 * only requests text vectors through the text tower. The derived send-recall
 * indexes live beside the sticker vector cache and are separate from the
 * existing BGE memory/slang indexes. When the remote embedding API is
 * selected, `worker` is an ApiEmbedder duck-typed the same way (embedTexts
 * takes the same explicit prompt), and the index metadata comes from its
 * `meta` so switching provider or model rebuilds the derived index.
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
   * @param {{ worker: { embedTexts(texts: string[], options?: { prompt?: string }): Promise<number[][]>, meta?: any }, modelDir: string, modelId?: string }} options
   */
  constructor({ worker, modelDir, modelId }) {
    this.worker = worker
    const apiMeta = modelId !== undefined && worker?.meta !== undefined && typeof worker.meta === 'object' ? worker.meta : undefined
    this.modelDir = apiMeta !== undefined ? String(modelDir ?? '') : path.resolve(modelDir)
    this.meta = apiMeta !== undefined ? {
      id: modelId,
      dir: apiMeta.dir ?? this.modelDir,
      dtype: apiMeta.dtype ?? 'api',
      device: apiMeta.device ?? 'api',
      cacheDir: apiMeta.cacheDir,
    } : {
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
