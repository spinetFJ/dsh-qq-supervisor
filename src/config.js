/**
 * Plugin configuration schema and runtime defaults. Everything tunable lives
 * here rather than in module constants; the QQ bridge is meant to be adapted
 * without editing code.
 */

import os from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import { PERSONA_PRESET_IDS, PERSONA_PROMPT_FIELDS, presetTextById } from './personas.js'
import { DEFAULT_MEMORY_PROMPT, DEFAULT_OPERATING_PROMPT } from './prompt.js'
import { MEDIA_LIMITS_DEFAULT } from './media.js'
import { QQ_STYLE_MAX_CHARS, QQ_STYLE_MAX_CONSECUTIVE_TEXT } from './qq-style-gate.js'

const PERSONA_SETTING_VALUES = [...PERSONA_PRESET_IDS, 'custom']

export const DEFAULT_CONFIG = {
  transport: 'server',
  listenHost: '127.0.0.1',
  listenPort: 6199,
  listenPath: '/ws',
  wsUrl: '',
  tokenEnv: 'QQ_ONEBOT_TOKEN',
  token: '',
  expectedSelfId: '',
  cwd: '',
  memoryFile: 'MEMORY.md',
  slangFile: '群梗摘录.md',
  personaFile: 'PERSONA.md',
  personaPreset: 'default',
  personaPrompt: '',
  personaDefaultPrompt: presetTextById('default'),
  personaWhaleTsunderePrompt: presetTextById('whale-tsundere'),
  personaWhaleLivePrompt: presetTextById('whale-live'),
  personaWhaleMusumePrompt: presetTextById('whale-musume'),
  operatingPrompt: DEFAULT_OPERATING_PROMPT,
  memoryPrompt: DEFAULT_MEMORY_PROMPT,
  memoryInjectEnabled: false,
  frameworkPromptEnabled: true,
  provider: '',
  model: '',
  digestIntervalMs: 300_000,
  digestAfterSendIntervalMs: 30_000,
  digestMaxBytes: 60_000,
  pokeDebounceMs: 3_000,
  reactionSyncEnabled: true,
  fileSendMaxBytes: 100 * 1024 * 1024,
  fileSendTimeoutMs: 120_000,
  autoAcceptGroupInvites: true,
  remindMissingSend: true,
  localDocsDir: '资料',
  localDocsFiles: ['群梗摘录.md'],
  maxMessageChars: 1_800,
  styleGateEnabled: false,
  styleMaxChars: QQ_STYLE_MAX_CHARS,
  styleMaxConsecutiveText: QQ_STYLE_MAX_CONSECUTIVE_TEXT,
  memoryPromptMaxBytes: 8_192,
  memoryMaxBytes: 262_144,
  memoryEmbeddingModelDir: 'E:/models/qq-memory-embedding',
  localEmbeddingEnabled: true,
  apiEmbeddingEnabled: false,
  apiEmbeddingFormat: 'openai',
  apiEmbeddingBaseUrl: '',
  apiEmbeddingModel: '',
  apiEmbeddingKey: '',
  apiEmbeddingDimensions: 0,
  apiEmbeddingTimeoutMs: 30_000,
  apiEmbeddingBatchSize: 16,
  jevEnabled: false,
  jevBaseUrl: '',
  jevModel: '',
  jevKey: '',
  jevTimeoutMs: 10_000,
  jevScoreThreshold: 0.5,
  sendRecallTimeoutMs: 30_000,
  sendRecallMemoryReasoningMinSimilarity: 0.67,
  sendRecallMemoryTextMinSimilarity: 0.66,
  sendRecallSlangReasoningMinSimilarity: 0.66,
  sendRecallSlangTextMinSimilarity: 0.60,
  autoMemoryRecallEnabled: true,
  autoMemoryRecallTopK: 3,
  autoMemoryRecallMinSimilarity: 0.55,
  autoMemoryRecallMinScore: 0.5,
  autoMemoryRecallMaxChars: 1_600,
  autoMemoryRecallTimeoutMs: 3_000,
  autoMemoryRecallSlangEnabled: true,
  autoMemoryRecallSlangTopK: 1,
  autoMemoryRecallSlangMinSimilarity: 0.45,
  autoMemoryRecallSlangMinScore: 0.5,
  historySemanticEnabled: true,
  autoHistoryRecallEnabled: true,
  autoHistoryRecallTopK: 2,
  autoHistoryRecallMinSimilarity: 0.58,
  autoHistoryRecallMinScore: 0.55,
  autoHistoryRecallMaxChars: 1_600,
  personaPromptMaxBytes: 8_192,
  personaMaxBytes: 65_536,
  mediaDir: '.qq-media',
  mediaDownload: true,
  mediaDownloadAmbient: false,
  mediaMaxBytes: MEDIA_LIMITS_DEFAULT.maxBytes,
  mediaTimeoutMs: MEDIA_LIMITS_DEFAULT.timeoutMs,
  stickerDir: '.qq-stickers',
  stickerMaxBytes: 8 * 1024 * 1024,
  stickerMaxCount: 200,
  stickerEmbeddingEnabled: true,
  stickerEmbeddingModelDir: 'E:/models/qq-sticker-qwen3vl',
  stickerEmbeddingPython: 'E:/models/qq-sticker-vl/venv/Scripts/python.exe',
  stickerEmbeddingIndexFile: 'E:/models/qq-sticker-vl/sticker-index.json',
  memeGalleryEnabled: true,
  memeGalleryDir: 'E:/models/qq-meme-gallery',
  memeGalleryCaptureAmbient: true,
  autoMemeRecallEnabled: true,
  autoMemeRecallTopK: 2,
  autoMemeRecallMaxChars: 1_600,
  autoMemeRecallTimeoutMs: 15_000,
  autoMemeRecallImageMinScore: 0.78,
  autoMemeRecallTextMinScore: 0.50,
  historyMaxMessages: 200,
  historyFile: '',
  historyBackfill: true,
  sessionCompletionNotify: true,
  sessionCompletionQuietMs: 10_000,
  sessionCompletionSummaryChars: 600,
  actionTimeoutMs: 15_000,
  heartbeatIntervalMs: 30_000,
  heartbeatTimeoutMs: 90_000,
  reconnectMinMs: 1_000,
  reconnectMaxMs: 30_000,
  allowUsers: [],
  allowGroups: [],
  denyUsers: [],
  denyGroups: [],
}

export const Config = z.object({
  transport: z.string().default(DEFAULT_CONFIG.transport)
    .description('OneBot WebSocket direction: "server" accepts NapCat reverse WS connections, "client" dials wsUrl.'),
  listenHost: z.string().default(DEFAULT_CONFIG.listenHost).description('Bind host in server (reverse WS) mode.'),
  listenPort: z.number().step(1).min(1).max(65535).default(DEFAULT_CONFIG.listenPort)
    .description('Bind port in server (reverse WS) mode.'),
  listenPath: z.string().default(DEFAULT_CONFIG.listenPath).description('WebSocket path in server (reverse WS) mode.'),
  wsUrl: z.string().default(DEFAULT_CONFIG.wsUrl).description('Forward WebSocket URL in client mode.'),
  tokenEnv: z.string().default(DEFAULT_CONFIG.tokenEnv)
    .description('Environment variable holding the OneBot access token; empty or unset disables token checking.'),
  token: z.string().default(DEFAULT_CONFIG.token).description('Optional literal OneBot token; environment variable is preferred.'),
  expectedSelfId: z.string().default(DEFAULT_CONFIG.expectedSelfId)
    .description('Expected logged-in QQ number; empty accepts whatever get_login_info returns.'),
  cwd: z.string().default(DEFAULT_CONFIG.cwd)
    .description('Supervisor workspace and MEMORY.md directory; empty uses ~/Q-dsh-workspace.'),
  memoryFile: z.string().default(DEFAULT_CONFIG.memoryFile).volatile()
    .description('Long-term memory file name inside cwd. Volatile: a change re-resolves the memory path and reloads the prompt cache without reload.'),
  slangFile: z.string().default(DEFAULT_CONFIG.slangFile).volatile()
    .description('Separate group-slang Markdown table file (relative to the supervisor workspace, or absolute). Tables whose header includes 词条 and 含义 are indexed one row per chunk; blank disables the slang source. Volatile: applies without reload.'),
  personaFile: z.string().default(DEFAULT_CONFIG.personaFile).volatile()
    .description('Mirror/preview file name inside cwd; settings are the source of truth for the live persona. Volatile: a change re-resolves the mirror path and rewrites the mirror without reload.'),
  personaPreset: z.union(PERSONA_SETTING_VALUES).default(DEFAULT_CONFIG.personaPreset).volatile()
    .description('Live persona preset: a built-in whale-girl preset id, "default", or "custom" to use personaPrompt. Editable in the plugin settings.'),
  personaPrompt: z.string().default(DEFAULT_CONFIG.personaPrompt).volatile()
    .description('Live custom persona prompt, used when personaPreset is "custom". Editable in the plugin settings.'),
  personaDefaultPrompt: z.string().default(DEFAULT_CONFIG.personaDefaultPrompt).volatile()
    .description('Live text of the "default" persona preset. Editable in the plugin settings.'),
  personaWhaleTsunderePrompt: z.string().default(DEFAULT_CONFIG.personaWhaleTsunderePrompt).volatile()
    .description('Live text of the "whale-tsundere" persona preset. Editable in the plugin settings.'),
  personaWhaleLivePrompt: z.string().default(DEFAULT_CONFIG.personaWhaleLivePrompt).volatile()
    .description('Live text of the "whale-live" persona preset. Editable in the plugin settings.'),
  personaWhaleMusumePrompt: z.string().default(DEFAULT_CONFIG.personaWhaleMusumePrompt).volatile()
    .description('Live text of the "whale-musume" persona preset. Editable in the plugin settings.'),
  operatingPrompt: z.string().default(DEFAULT_CONFIG.operatingPrompt).volatile()
    .description('Live supervisor operating prompt, rendered after the persona. Editable in the plugin settings; blank falls back to the built-in default.'),
  memoryPrompt: z.string().default(DEFAULT_CONFIG.memoryPrompt).volatile()
    .description('Live memory-section template appended to the operating prompt when memoryInjectEnabled is true. {{memory}} marks where MEMORY.md goes; blank disables the section.'),
  memoryInjectEnabled: z.boolean().default(DEFAULT_CONFIG.memoryInjectEnabled).volatile()
    .description('Inject the full MEMORY.md block into the operating prompt on every model step. Default false (off): MEMORY.md is not injected every turn; the supervisor relies on automatic recall plus manual qq_memory read/search. Set true to restore the previous behavior: the whole block bounded by memoryPromptMaxBytes is appended each turn through the memoryPrompt template. Only the system-prompt injection is gated: automatic memory recall, thought-side send recall and manual qq_memory read/search keep working either way. Volatile: toggling applies without reload.'),
  frameworkPromptEnabled: z.boolean().default(DEFAULT_CONFIG.frameworkPromptEnabled).volatile()
    .description('Supervisor-only switch for the DSH framework system-prompt layer. Default true: the supervisor keeps the current behaviour and receives every DSH framework section. Set false to withdraw the whole framework layer from the QQ supervisor only: every section it does not own (its persona prefix and operating prompt) is emptied with empty text (so DSH supersedes previously admitted instructions), runtime contexts are suppressed and cleared (including the working-directory context), and the three DSH framework user injections (skill-catalog 技能目录, time-context 时间, agent-instructions AGENTS.md) are filtered out of the supervisor pre-step; tool schemas (skill 等仍可调用) and the required working-directory (cwd) runtime context are kept, and no compensating rule text is added. Other DSH sessions and agents are unaffected. Volatile: toggling applies from the next model step without reload.'),
  provider: z.string().default(DEFAULT_CONFIG.provider).volatile().description('Optional model provider for a freshly created or fork-migrated supervisor session. Existing supervisor sessions keep their current model across plugin reloads. Volatile: applies to future created/forked sessions without reload.'),
  model: z.string().default(DEFAULT_CONFIG.model).volatile().description('Optional model id for a freshly created or fork-migrated supervisor session. Existing supervisor sessions keep their current model across plugin reloads. Volatile: applies to future created/forked sessions without reload.'),
  digestIntervalMs: z.number().step(1).min(1_000).max(86_400_000).default(DEFAULT_CONFIG.digestIntervalMs).volatile()
    .description('How often buffered non-@ group messages are delivered as one digest. Volatile: a change re-arms the digest timer without reload.'),
  digestAfterSendIntervalMs: z.number().step(1).min(1_000).max(86_400_000).default(DEFAULT_CONFIG.digestAfterSendIntervalMs).volatile()
    .description('When a QQ send succeeds, bring the next buffered group digest forward to this interval. Only a shorter interval than digestIntervalMs has an effect; after that round the normal interval resumes unless another send succeeds. Volatile: applies without reload.'),
  digestMaxBytes: z.number().step(1).min(512).max(1_048_576).default(DEFAULT_CONFIG.digestMaxBytes).volatile()
    .description('Maximum UTF-8 bytes of one digest envelope; the rest waits for the next tick. Volatile: applies without reload.'),
  pokeDebounceMs: z.number().step(1).min(0).max(60_000).default(DEFAULT_CONFIG.pokeDebounceMs).volatile()
    .description('Coalesce repeated pokes from the same sender in the same chat within this window; 0 disables only the in-memory debounce (stable message-id deduplication remains). Volatile: applies without reload.'),
  reactionSyncEnabled: z.boolean().default(DEFAULT_CONFIG.reactionSyncEnabled).volatile()
    .description('On each addressed wake, refresh reactions for up to three recent messages (the first wake per chat checks up to ten; a replied-to message may add one) through get_msg; group reaction notices are still processed. Bounded local OneBot calls per wake, never a periodic scan. Volatile: applies without reload.'),
  fileSendMaxBytes: z.number().step(1).min(1_024).max(2_147_483_648).default(DEFAULT_CONFIG.fileSendMaxBytes).volatile()
    .description('Maximum size of a local file accepted by qq_chat send_file. Volatile: applies without reload.'),
  fileSendTimeoutMs: z.number().step(1).min(5_000).max(1_800_000).default(DEFAULT_CONFIG.fileSendTimeoutMs).volatile()
    .description('Timeout for qq_chat send_file upload RPCs. Uploads can take much longer than ordinary text messages. Volatile: applies without reload.'),
  autoAcceptGroupInvites: z.boolean().default(DEFAULT_CONFIG.autoAcceptGroupInvites).volatile()
    .description('When the owner forwards a qun.invite card in a private chat or an owner-only @ message, automatically accept it with set_group_add_request. Explicit owner-only qq_chat accept_group_invite remains available when disabled. Volatile: applies without reload.'),
  remindMissingSend: z.boolean().default(DEFAULT_CONFIG.remindMissingSend).volatile()
    .description('After a plugin-delivered QQ supervisor turn ends normally without any confirmed QQ send (qq_chat send/send_file/send_poke), queue at most one short system reminder prompt asking whether a QQ reply should be sent. The reminder turn never triggers another reminder. Does not affect other sessions or scheduled prompts. Volatile; can be switched off live in the QQ supervisor settings page.'),
  localDocsDir: z.string().default(DEFAULT_CONFIG.localDocsDir).volatile()
    .description('Directory (relative to the supervisor workspace, or absolute) indexed on demand by qq_local_docs. Markdown/text files are scanned; nothing here is injected into prompts. Volatile: applies without reload.'),
  localDocsFiles: z.array(z.string()).default(DEFAULT_CONFIG.localDocsFiles).volatile()
    .description('Extra individual files (relative to the supervisor workspace, or absolute) indexed on demand alongside localDocsDir. The default includes 群梗摘录.md in place. Volatile: applies without reload.'),
  maxMessageChars: z.number().step(1).min(100).max(10_000).default(DEFAULT_CONFIG.maxMessageChars).volatile()
    .description('Maximum code points per outgoing QQ message part. Volatile: applies without reload.'),
  styleGateEnabled: z.boolean().default(DEFAULT_CONFIG.styleGateEnabled).volatile()
    .description('QQ style hard gate (STYLE_TOO_LONG / STYLE_TOO_MANY). Default false: text length and consecutive-text limits are off, and allow_long is a compatibility no-op. Set true only to restore the optional limit gate. Volatile.'),
  styleMaxChars: z.number().step(1).min(20).max(200).default(DEFAULT_CONFIG.styleMaxChars).volatile()
    .description('Maximum counted characters per ordinary QQ text after exempting URLs and explicit file paths. Default 40; values are clamped to 20-200. Volatile: applies without reload.'),
  styleMaxConsecutiveText: z.number().step(1).min(1).max(10).default(DEFAULT_CONFIG.styleMaxConsecutiveText).volatile()
    .description('Maximum consecutive text sends in one QQ chat before STYLE_TOO_MANY. Default 3; values are clamped to 1-10. Pure stickers, send_file and allow_long do not waive it. Volatile: applies without reload.'),
  memoryPromptMaxBytes: z.number().step(1).min(256).max(262_144).default(DEFAULT_CONFIG.memoryPromptMaxBytes).volatile()
    .description('Maximum MEMORY.md bytes included in the supervisor prompt. Volatile: applies without reload.'),
  memoryMaxBytes: z.number().step(1).min(1_024).max(4_194_304).default(DEFAULT_CONFIG.memoryMaxBytes).volatile()
    .description('Maximum size in bytes of MEMORY.md accepted by memory tools and workspace edits. Volatile: settings changes apply without reload. This does not control the system-prompt memory section (memoryPromptMaxBytes/memoryPrompt) or automatic recall budgets.'),
  memoryEmbeddingModelDir: z.string().default(DEFAULT_CONFIG.memoryEmbeddingModelDir).volatile()
    .description('Local directory of the quantized ONNX embedding model shared by qq_memory semantic search and the chat-archive semantic index. Must already exist with config.json, tokenizer.json and onnx/model_quantized.onnx; nothing is downloaded at runtime and no cloud embedding is used. Relative paths resolve inside the supervisor workspace. The Transformers.js cache is placed at <parent>/cache/huggingface/transformers. Volatile: applies without reload.'),
  localEmbeddingEnabled: z.boolean().default(DEFAULT_CONFIG.localEmbeddingEnabled).volatile()
    .description('Master switch for the local embedding models (the BGE text tower and the local Qwen multimodal worker). Default true. When false, no local embedding model is loaded or used: memory/history semantic indexing and recall, send-recall and sticker/meme semantic search fall back to the remote embedding API when apiEmbeddingEnabled is fully configured, and otherwise are disabled (qq_memory search returns an explicit disabled error, automatic recall and send-recall skip silently, sticker/meme search return empty). When both localEmbeddingEnabled and apiEmbeddingEnabled are off, semantic search and recall are disabled entirely. Volatile: switching rebuilds the derived indexes without reload.'),
  apiEmbeddingEnabled: z.boolean().default(DEFAULT_CONFIG.apiEmbeddingEnabled).volatile()
    .description('Use a remote embedding API (OpenAI-compatible or DashScope) instead of local models for memory search, history semantics, send-recall and sticker/meme vectors. Requires format, baseUrl, model and key; incomplete configuration fails open to the local models when localEmbeddingEnabled is true, or disables semantic search/recall when localEmbeddingEnabled is false. Volatile: switching rebuilds the derived indexes without reload.'),
  apiEmbeddingFormat: z.union(['openai', 'dashscope']).default(DEFAULT_CONFIG.apiEmbeddingFormat).volatile()
    .description('Remote embedding wire format: "openai" (POST <baseUrl>/embeddings, OpenAI-compatible) or "dashscope" (DashScope multimodal text/image embedding). Volatile: applies without reload.'),
  apiEmbeddingBaseUrl: z.string().default(DEFAULT_CONFIG.apiEmbeddingBaseUrl).volatile()
    .description('Remote embedding base URL (absolute http/https URL, for example https://api.openai.com/v1 or a compatible proxy). Empty disables the API. The API key is never part of this URL. Volatile: applies without reload.'),
  apiEmbeddingModel: z.string().default(DEFAULT_CONFIG.apiEmbeddingModel).volatile()
    .description('Remote embedding model id (for example text-embedding-3-small or qwen3-vl-embedding). Empty disables the API. Changing it rebuilds derived indexes. Volatile: applies without reload.'),
  apiEmbeddingKey: z.string().default(DEFAULT_CONFIG.apiEmbeddingKey).volatile().role('secret')
    .description('API key for the remote embedding endpoint, sent only as an Authorization: Bearer header. Empty disables the API. Volatile: applies without reload; the settings view shows it masked.'),
  apiEmbeddingDimensions: z.number().step(1).min(0).max(4096).default(DEFAULT_CONFIG.apiEmbeddingDimensions).volatile()
    .description('Requested embedding dimensions; 0 uses the provider/model default. Changing it rebuilds derived indexes. Volatile: applies without reload.'),
  apiEmbeddingTimeoutMs: z.number().step(1).min(1_000).max(120_000).default(DEFAULT_CONFIG.apiEmbeddingTimeoutMs).volatile()
    .description('Timeout in milliseconds for one remote embedding request batch. Volatile: applies without reload.'),
  apiEmbeddingBatchSize: z.number().step(1).min(1).max(2_048).default(DEFAULT_CONFIG.apiEmbeddingBatchSize).volatile()
    .description('Maximum number of inputs sent in one remote embedding request. Volatile: applies without reload.'),
  jevEnabled: z.boolean().default(DEFAULT_CONFIG.jevEnabled).volatile()
    .description('Enable the Bailian jev custom decision gate for 5-minute group digests. When on and jevBaseUrl/jevModel/jevKey are all set, every digest item is scored by jev before waking the supervisor: score >= jevScoreThreshold wakes the LLM with the decision result prefixed to the digest; below it the digest item is dropped without waking (history archive is unaffected). When off or incomplete, digests behave as before. Immediate messages, reminders and approvals never go through jev. Volatile: applies without reload. Privacy: the gate sends this digest batch (chat ids, sender ids/names, message text, window) to the configured remote jev endpoint on every digest tick, so enable it only for endpoints you trust.'),
  jevBaseUrl: z.string().default(DEFAULT_CONFIG.jevBaseUrl).volatile()
    .description('Full jev decision endpoint URL (for example https://<region>.dashscope.aliyuncs.com/api/v1/services/.../systemone), used exactly as given: no path is appended or rewritten. Empty disables the gate. The API key is never part of this URL. Volatile: applies without reload.'),
  jevModel: z.string().default(DEFAULT_CONFIG.jevModel).volatile()
    .description('Model id sent in the jev request body (the "model" field). Empty disables the gate. Volatile: applies without reload.'),
  jevKey: z.string().default(DEFAULT_CONFIG.jevKey).volatile().role('secret')
    .description('Bailian API key for the jev decision endpoint, sent only as an Authorization: Bearer header. Write-only: the settings view masks it, an empty save keeps the stored value, and it is never logged or included in error messages. Empty disables the gate. Volatile: applies without reload.'),
  jevTimeoutMs: z.number().step(1).min(1_000).max(120_000).default(DEFAULT_CONFIG.jevTimeoutMs).volatile()
    .description('Timeout in milliseconds for one jev decision request (1000-120000, default 10000). On timeout or error the digest fails open: the original digest wakes the supervisor unchanged. Volatile: applies without reload.'),
  jevScoreThreshold: z.number().min(0).max(1).default(DEFAULT_CONFIG.jevScoreThreshold).volatile()
    .description('jev confidence threshold for waking the supervisor on a digest (0-1, default 0.5). A score >= threshold wakes; a lower score drops the digest item. Float values are kept as-is (no integer rounding). Volatile: applies without reload.'),
  sendRecallTimeoutMs: z.number().step(100).min(200).max(120_000).default(DEFAULT_CONFIG.sendRecallTimeoutMs).volatile()
    .description('Total wait budget for one pre-send thought-side memory recall (default 30000 ms; enough to wait through the shared sticker/VL model prewarm on the RTX 5060). Timeout/failure still fail open and let the original send through. Volatile: applies without reload.'),
  sendRecallMemoryReasoningMinSimilarity: z.number().min(0).max(1).default(DEFAULT_CONFIG.sendRecallMemoryReasoningMinSimilarity).volatile()
    .description('VL cosine threshold for MEMORY.md hits when the query comes from step reasoning (default 0.67, calibrated on the Qwen3-VL-Embedding-2B text side). Exact slang terms are still exempt. Volatile: applies without reload.'),
  sendRecallMemoryTextMinSimilarity: z.number().min(0).max(1).default(DEFAULT_CONFIG.sendRecallMemoryTextMinSimilarity).volatile()
    .description('VL cosine threshold for MEMORY.md hits when reasoning is unavailable and the outgoing text is queried (default 0.66). Volatile: applies without reload.'),
  sendRecallSlangReasoningMinSimilarity: z.number().min(0).max(1).default(DEFAULT_CONFIG.sendRecallSlangReasoningMinSimilarity).volatile()
    .description('VL cosine threshold for group-slang hits on the reasoning path (default 0.66; complete exact terms/aliases still pass without a threshold). Volatile: applies without reload.'),
  sendRecallSlangTextMinSimilarity: z.number().min(0).max(1).default(DEFAULT_CONFIG.sendRecallSlangTextMinSimilarity).volatile()
    .description('VL cosine threshold for group-slang hits on the outgoing-text fallback (default 0.60; exact terms/aliases still pass). Volatile: applies without reload.'),
  autoMemoryRecallEnabled: z.boolean().default(DEFAULT_CONFIG.autoMemoryRecallEnabled).volatile()
    .description('Automatically recall high-confidence local memory snippets into each normal QQ wake (immediate private/group-addressed messages and group digests). No recall is attempted for reminders, approvals, completion notices or tool turns. No hits means nothing is injected. Volatile; local-only and independent of manual qq_memory search.'),
  autoMemoryRecallTopK: z.number().step(1).min(1).max(5).default(DEFAULT_CONFIG.autoMemoryRecallTopK).volatile()
    .description('Maximum automatic-recall hits injected per normal QQ wake (default 3; separate from manual qq_memory search top_k). Volatile: applies without reload.'),
  autoMemoryRecallMinSimilarity: z.number().min(0.45).max(0.95).default(DEFAULT_CONFIG.autoMemoryRecallMinSimilarity).volatile()
    .description('Automatic recall semantic cosine floor. Must pass together with autoMemoryRecallMinScore; raise for stricter automatic injection, lower for more recall. Manual search default is separate (0.45). Volatile: applies without reload.'),
  autoMemoryRecallMinScore: z.number().min(0.3).max(0.95).default(DEFAULT_CONFIG.autoMemoryRecallMinScore).volatile()
    .description('Automatic recall hybrid-score floor (0.85*semantic + 0.15*keyword) for injection. Both this and autoMemoryRecallMinSimilarity must pass. Volatile: applies without reload.'),
  autoMemoryRecallMaxChars: z.number().step(1).min(400).max(4_000).default(DEFAULT_CONFIG.autoMemoryRecallMaxChars).volatile()
    .description('Total Unicode-character budget for the complete auto-recall block per wake, including marker/notes/metadata. Hits that do not fit are omitted; memory snippet text is never truncated. Volatile: applies without reload.'),
  autoMemoryRecallTimeoutMs: z.number().step(50).min(500).max(15_000).default(DEFAULT_CONFIG.autoMemoryRecallTimeoutMs).volatile()
    .description('Maximum time a normal QQ wake waits for automatic recall before the prompt is sent without it. Timeouts/unavailable models fail open and are logged; nothing blocks the reply. Volatile: applies without reload.'),
  autoMemoryRecallSlangEnabled: z.boolean().default(DEFAULT_CONFIG.autoMemoryRecallSlangEnabled).volatile()
    .description('Allow the separate group-slang source to join automatic recall. MEMORY.md recall is unaffected when this is off or the slang source fails.'),
  autoMemoryRecallSlangTopK: z.number().step(1).min(1).max(2).default(DEFAULT_CONFIG.autoMemoryRecallSlangTopK).volatile()
    .description('Preferred automatic-recall slots reserved for qualified slang hits (default 1, max 2). The total topK is unchanged and a valid slang hit is placed before memory hits. Volatile: applies without reload.'),
  autoMemoryRecallSlangMinSimilarity: z.number().min(0.35).max(0.95).default(DEFAULT_CONFIG.autoMemoryRecallSlangMinSimilarity).volatile()
    .description('Slang-only automatic-recall semantic cosine floor. Default 0.45 is lower than MEMORY.md but not a blanket large reduction; exact-term lexical boost still has to pass the hybrid score gate. Volatile: applies without reload.'),
  autoMemoryRecallSlangMinScore: z.number().min(0.3).max(0.95).default(DEFAULT_CONFIG.autoMemoryRecallSlangMinScore).volatile()
    .description('Slang-only automatic-recall hybrid-score floor (0.65*semantic + 0.35*lexical, exact term/alias earns full lexical) together with the slang semantic floor. Volatile: applies without reload.'),
  historySemanticEnabled: z.boolean().default(DEFAULT_CONFIG.historySemanticEnabled).volatile()
    .description('Build a separate local BGE semantic index over the full QQ history archive (all archived private/group and supervisor-sent messages). Existing rows are backfilled in the background; new archive inserts are encoded incrementally. The source archive and the MEMORY/slang indexes are not rewritten. Volatile: switching off stops the index live; switching on rebuilds/resumes it without reload.'),
  autoHistoryRecallEnabled: z.boolean().default(DEFAULT_CONFIG.autoHistoryRecallEnabled).volatile()
    .description('Automatically recall high-confidence old chat-archive messages into each normal QQ wake (immediate owner/group-addressed messages and group digests). No recall for reminders, approvals, completion notices or tool turns. Volatile; independent of automatic memory recall.'),
  autoHistoryRecallTopK: z.number().step(1).min(1).max(5).default(DEFAULT_CONFIG.autoHistoryRecallTopK).volatile()
    .description('Maximum chat-archive hits injected per normal QQ wake (default 2). Volatile: applies without reload.'),
  autoHistoryRecallMinSimilarity: z.number().min(0.45).max(0.95).default(DEFAULT_CONFIG.autoHistoryRecallMinSimilarity).volatile()
    .description('Automatic history recall semantic cosine floor. Must pass together with autoHistoryRecallMinScore. Volatile: applies without reload.'),
  autoHistoryRecallMinScore: z.number().min(0.3).max(0.95).default(DEFAULT_CONFIG.autoHistoryRecallMinScore).volatile()
    .description('Automatic history recall hybrid-score floor (0.85*semantic + 0.15*keyword) for injection. Both this and autoHistoryRecallMinSimilarity must pass. Volatile: applies without reload.'),
  autoHistoryRecallMaxChars: z.number().step(1).min(400).max(4_000).default(DEFAULT_CONFIG.autoHistoryRecallMaxChars).volatile()
    .description('Total Unicode-character budget for the separate auto history-recall block per wake, including marker/notes/metadata. Long hit text is clipped; hits that do not fit are omitted. Volatile: applies without reload.'),
  personaPromptMaxBytes: z.number().step(1).min(256).max(262_144).default(DEFAULT_CONFIG.personaPromptMaxBytes).volatile()
    .description('Maximum effective persona bytes rendered as the supervisor persona prefix. Volatile: applies without reload.'),
  personaMaxBytes: z.number().step(1).min(1_024).max(4_194_304).default(DEFAULT_CONFIG.personaMaxBytes).volatile()
    .description('Maximum effective persona size accepted by qq_persona edits and the mirror file. Volatile: applies without reload.'),
  mediaDir: z.string().default(DEFAULT_CONFIG.mediaDir)
    .description('Directory for downloaded QQ images and files, relative to cwd unless absolute.'),
  mediaDownload: z.boolean().default(DEFAULT_CONFIG.mediaDownload).volatile()
    .description('Enable downloading QQ image/file attachments (addressed messages are downloaded automatically). Volatile: applies without reload.'),
  mediaDownloadAmbient: z.boolean().default(DEFAULT_CONFIG.mediaDownloadAmbient).volatile()
    .description('Also pre-download attachments in un-addressed group messages; false keeps them pending for qq_media. Volatile: applies without reload.'),
  mediaMaxBytes: z.number().step(1).min(1_024).max(536_870_912).default(DEFAULT_CONFIG.mediaMaxBytes).volatile()
    .description('Maximum bytes accepted for one downloaded QQ attachment. Volatile: applies without reload.'),
  mediaTimeoutMs: z.number().step(1).min(1_000).max(300_000).default(DEFAULT_CONFIG.mediaTimeoutMs).volatile()
    .description('Timeout in milliseconds for one QQ attachment download. Volatile: applies without reload.'),
  stickerDir: z.string().default(DEFAULT_CONFIG.stickerDir).volatile()
    .description('Sticker cache directory, relative to the supervisor workspace unless absolute. Editable in the plugin settings; changing it moves existing stickers.'),
  stickerMaxBytes: z.number().step(1).min(1_024).max(134_217_728).default(DEFAULT_CONFIG.stickerMaxBytes).volatile()
    .description('Maximum bytes for one sticker in the cache and one sticker send. Volatile: applies without reload.'),
  stickerMaxCount: z.number().step(1).min(1).max(10_000).default(DEFAULT_CONFIG.stickerMaxCount).volatile()
    .description('Maximum number of stickers kept in the cache. Volatile: applies without reload.'),
  stickerEmbeddingEnabled: z.boolean().default(DEFAULT_CONFIG.stickerEmbeddingEnabled).volatile()
    .description('Enable the shared local multimodal Qwen worker: qq_sticker search, send recall, meme gallery indexing/recall and startup prewarm. Default true. Set false to avoid starting the Python/model worker and indexes entirely; qq_sticker list/save/remove and QQ sending are unchanged, automatic recall is silently skipped. Volatile: switching on starts the prewarm live; switching off gates new work without killing a running worker.'),
  stickerEmbeddingModelDir: z.string().default(DEFAULT_CONFIG.stickerEmbeddingModelDir).volatile()
    .description('Local Qwen3-VL-Embedding-2B model directory used only by qq_sticker search. It must contain the complete local checkpoint; the worker is offline and never downloads models. Relative paths resolve inside the supervisor workspace. Default is on the E drive, not under the DSH home. Volatile: applies without reload.'),
  stickerEmbeddingPython: z.string().default(DEFAULT_CONFIG.stickerEmbeddingPython).volatile()
    .description('Python interpreter for the local sticker embedding worker. The interpreter/venv, PyTorch/CUDA and model live outside DSH; qq_sticker list/save/remove still work if this path is unavailable. Relative paths resolve inside the supervisor workspace. Volatile: applies without reload.'),
  stickerEmbeddingIndexFile: z.string().default(DEFAULT_CONFIG.stickerEmbeddingIndexFile).volatile()
    .description('JSON vector cache for qq_sticker search. Default is E:/models/qq-sticker-vl/sticker-index.json so model/cache files stay off the C drive. Missing vectors are rebuilt from the current sticker directory on the next search; list/save/remove never depend on it. Volatile: applies without reload.'),
  memeGalleryEnabled: z.boolean().default(DEFAULT_CONFIG.memeGalleryEnabled).volatile()
    .description('Capture QQ image messages into the independent meme gallery and enable image/text meme recall and the qq_meme tool. Default true. Requires stickerEmbeddingEnabled and mediaDownload; never reuses the sticker cache or sticker index. Volatile: applies without reload.'),
  memeGalleryDir: z.string().default(DEFAULT_CONFIG.memeGalleryDir)
    .description('Independent meme gallery root: images/ plus gallery.json metadata and meme-vector-index.json vectors. Default E:/models/qq-meme-gallery keeps photos, metadata and indexes off C. Relative paths resolve inside the supervisor workspace. Requires plugin reload.'),
  memeGalleryCaptureAmbient: z.boolean().default(DEFAULT_CONFIG.memeGalleryCaptureAmbient).volatile()
    .description('Also download/index image messages from un-addressed group messages into the gallery. Only images are downloaded for this hook; mediaDownloadAmbient and qq_media behavior are unchanged. Failure only logs a warning. Volatile: applies without reload.'),
  autoMemeRecallEnabled: z.boolean().default(DEFAULT_CONFIG.autoMemeRecallEnabled).volatile()
    .description('Automatically recall previously seen meme images from the current chat on an addressed QQ wakeup, using image/image and text/image similarity. The block is reference-only; no image is ever sent automatically. Disabled or failed searches are silent. Volatile: applies without reload.'),
  autoMemeRecallTopK: z.number().step(1).min(1).max(5).default(DEFAULT_CONFIG.autoMemeRecallTopK).volatile()
    .description('Maximum distinct meme images injected by automatic meme recall (1-5). Volatile: applies without reload.'),
  autoMemeRecallMaxChars: z.number().step(1).min(400).max(4_000).default(DEFAULT_CONFIG.autoMemeRecallMaxChars).volatile()
    .description('Total character budget for the automatic meme-recall block; hits that do not fit are skipped. Volatile: applies without reload.'),
  autoMemeRecallTimeoutMs: z.number().step(100).min(200).max(60_000).default(DEFAULT_CONFIG.autoMemeRecallTimeoutMs).volatile()
    .description('Wait budget for automatic meme recall (default 15000 ms, enough for shared-worker startup/prewarm). Timeout/failure only logs and lets the normal prompt through. Volatile: applies without reload.'),
  autoMemeRecallImageMinScore: z.number().min(0).max(1).default(DEFAULT_CONFIG.autoMemeRecallImageMinScore).volatile()
    .description('Minimum ranking score for automatic meme recall on a received image (image cosine; default 0.78, tune from observed matched/unmatched pairs). Volatile: applies without reload.'),
  autoMemeRecallTextMinScore: z.number().min(0).max(1).default(DEFAULT_CONFIG.autoMemeRecallTextMinScore).volatile()
    .description('Minimum ranking score for automatic meme recall from message text (text-image cosine plus a small attachment-name match bonus; default 0.50). Volatile: applies without reload.'),
  historyMaxMessages: z.number().step(1).min(10).max(10_000).default(DEFAULT_CONFIG.historyMaxMessages).volatile()
    .description('Per-chat QQ message ledger size used by qq_chat history. Volatile: applies without reload.'),
  historyFile: z.string().default(DEFAULT_CONFIG.historyFile)
    .description('SQLite archive for accepted inbound QQ messages and successfully sent supervisor messages (isSelf=true). Empty uses <DSH_HOME>/qq-supervisor/history.sqlite; relative paths resolve inside DSH_HOME so workspace changes keep the archive.'),
  historyBackfill: z.boolean().default(DEFAULT_CONFIG.historyBackfill).volatile()
    .description('After OneBot connects, try a bounded background backfill of recent server-cached history for known chats. Failures never affect live persistence. Volatile: applies without reload.'),
  sessionCompletionNotify: z.boolean().default(DEFAULT_CONFIG.sessionCompletionNotify).volatile()
    .description('Wake the supervisor when an ordinary DSH session becomes idle after finishing work. Excludes the supervisor itself and all subagent sessions. Volatile: the notifier is reinstalled/removed live without reload.'),
  sessionCompletionQuietMs: z.number().step(1).min(1_000).max(600_000).default(DEFAULT_CONFIG.sessionCompletionQuietMs).volatile()
    .description('Coalescing window for ordinary-session idle notifications. Completions in one window are batched into one wakeup. Volatile: applies without reload.'),
  sessionCompletionSummaryChars: z.number().step(1).min(80).max(4_000).default(DEFAULT_CONFIG.sessionCompletionSummaryChars).volatile()
    .description('Maximum code points of the latest assistant reply preview included in a session-completion notice. Volatile: applies without reload.'),
  actionTimeoutMs: z.number().step(1).min(500).max(300_000).default(DEFAULT_CONFIG.actionTimeoutMs).volatile(),
  heartbeatIntervalMs: z.number().step(1).min(1_000).max(600_000).default(DEFAULT_CONFIG.heartbeatIntervalMs),
  heartbeatTimeoutMs: z.number().step(1).min(2_000).max(1_200_000).default(DEFAULT_CONFIG.heartbeatTimeoutMs),
  reconnectMinMs: z.number().step(1).min(50).max(600_000).default(DEFAULT_CONFIG.reconnectMinMs),
  reconnectMaxMs: z.number().step(1).min(100).max(3_600_000).default(DEFAULT_CONFIG.reconnectMaxMs),
  allowUsers: z.array(z.string()).default([]).volatile().description('If non-empty, only these QQ user ids may reach the supervisor. Volatile: applies without reload.'),
  allowGroups: z.array(z.string()).default([]).volatile().description('If non-empty, only these QQ group ids may reach the supervisor. Volatile: applies without reload.'),
  denyUsers: z.array(z.string()).default([]).volatile().description('QQ user ids that are always ignored. Volatile: applies without reload.'),
  denyGroups: z.array(z.string()).default([]).volatile().description('QQ group ids that are always ignored. Volatile: applies without reload.'),
})

/**
 * Normalize the validated config into immutable concrete values. Empty values
 * mean "use the default"; arrays become Sets of strings for fast checks.
 * @param {Record<string, any>} input
 */
export function resolveConfig(input) {
  const raw = input !== null && typeof input === 'object' ? input : {}
  const get = (key, fallback) => raw[key] === undefined || raw[key] === null ? fallback : raw[key]
  const defaults = DEFAULT_CONFIG
  const transport = get('transport', defaults.transport) === 'client' ? 'client' : 'server'
  const cwdInput = String(get('cwd', '') ?? '').trim()
  const cwd = cwdInput.length > 0 ? cwdInput : path.join(os.homedir(), 'Q-dsh-workspace')
  const memoryFile = path.basename(String(get('memoryFile', defaults.memoryFile) || defaults.memoryFile).trim() || defaults.memoryFile)
  const personaFile = path.basename(String(get('personaFile', defaults.personaFile) || defaults.personaFile).trim() || defaults.personaFile)
  const tokenEnv = String(get('tokenEnv', defaults.tokenEnv) ?? '').trim()
  const envToken = tokenEnv.length > 0 ? process.env[tokenEnv] : undefined
  const literalToken = String(get('token', '') ?? '').trim()
  const token = typeof envToken === 'string' && envToken.trim().length > 0 ? envToken.trim() : literalToken
  const list = value => new Set((Array.isArray(value) ? value : []).map(item => String(item).trim()).filter(Boolean))
  const dshHomeInput = String(process.env.DSH_HOME ?? '').trim()
  const dshHome = dshHomeInput.length > 0 ? path.resolve(dshHomeInput) : path.join(os.homedir(), '.dsh')
  const historyFileInput = String(get('historyFile', '') ?? '').trim()
  const historyFile = historyFileInput.length > 0
    ? (path.isAbsolute(historyFileInput) ? path.normalize(historyFileInput) : path.resolve(dshHome, historyFileInput))
    : path.join(dshHome, 'qq-supervisor', 'history.sqlite')

  const resolved = {
    transport,
    listenHost: String(get('listenHost', defaults.listenHost) || defaults.listenHost),
    listenPort: Number(get('listenPort', defaults.listenPort)),
    listenPath: String(get('listenPath', defaults.listenPath) || defaults.listenPath),
    wsUrl: String(get('wsUrl', defaults.wsUrl) ?? '').trim(),
    token: token.length > 0 ? token : undefined,
    tokenSource: tokenEnv.length > 0 && typeof envToken === 'string' && envToken.trim().length > 0
      ? `env:${tokenEnv}`
      : literalToken.length > 0 ? 'config' : 'none',
    expectedSelfId: String(get('expectedSelfId', '') ?? '').trim(),
    cwd,
    memoryFile,
    slangFile: String(get('slangFile', defaults.slangFile) ?? '').trim(),
    personaFile,
    provider: String(get('provider', '') ?? '').trim(),
    model: String(get('model', '') ?? '').trim(),
    digestIntervalMs: Number(get('digestIntervalMs', defaults.digestIntervalMs)),
    digestAfterSendIntervalMs: Number(get('digestAfterSendIntervalMs', defaults.digestAfterSendIntervalMs)),
    digestMaxBytes: Number(get('digestMaxBytes', defaults.digestMaxBytes)),
    pokeDebounceMs: Number(get('pokeDebounceMs', defaults.pokeDebounceMs)),
    reactionSyncEnabled: get('reactionSyncEnabled', defaults.reactionSyncEnabled) !== false,
    fileSendMaxBytes: Number(get('fileSendMaxBytes', defaults.fileSendMaxBytes)),
    fileSendTimeoutMs: Number(get('fileSendTimeoutMs', defaults.fileSendTimeoutMs)),
    autoAcceptGroupInvites: get('autoAcceptGroupInvites', defaults.autoAcceptGroupInvites) !== false,
    localDocsDir: String(get('localDocsDir', defaults.localDocsDir) ?? '').trim() || defaults.localDocsDir,
    localDocsFiles: (Array.isArray(get('localDocsFiles', defaults.localDocsFiles)) ? get('localDocsFiles', defaults.localDocsFiles) : defaults.localDocsFiles)
      .map(value => String(value ?? '').trim()).filter(Boolean),
    maxMessageChars: Number(get('maxMessageChars', defaults.maxMessageChars)),
    styleGateEnabled: get('styleGateEnabled', defaults.styleGateEnabled) === true,
    styleMaxChars: Number(get('styleMaxChars', defaults.styleMaxChars)),
    styleMaxConsecutiveText: Number(get('styleMaxConsecutiveText', defaults.styleMaxConsecutiveText)),
    memoryInjectEnabled: get('memoryInjectEnabled', defaults.memoryInjectEnabled) === true,
    frameworkPromptEnabled: get('frameworkPromptEnabled', defaults.frameworkPromptEnabled) !== false,
    memoryPromptMaxBytes: Number(get('memoryPromptMaxBytes', defaults.memoryPromptMaxBytes)),
    memoryMaxBytes: Number(get('memoryMaxBytes', defaults.memoryMaxBytes)),
    memoryEmbeddingModelDir: String(get('memoryEmbeddingModelDir', defaults.memoryEmbeddingModelDir) ?? '').trim() || defaults.memoryEmbeddingModelDir,
    localEmbeddingEnabled: get('localEmbeddingEnabled', defaults.localEmbeddingEnabled) !== false,
    apiEmbeddingEnabled: get('apiEmbeddingEnabled', defaults.apiEmbeddingEnabled) === true,
    apiEmbeddingFormat: get('apiEmbeddingFormat', defaults.apiEmbeddingFormat) === 'dashscope' ? 'dashscope' : 'openai',
    apiEmbeddingBaseUrl: String(get('apiEmbeddingBaseUrl', defaults.apiEmbeddingBaseUrl) ?? '').trim(),
    apiEmbeddingModel: String(get('apiEmbeddingModel', defaults.apiEmbeddingModel) ?? '').trim(),
    apiEmbeddingKey: String(get('apiEmbeddingKey', defaults.apiEmbeddingKey) ?? '').trim(),
    apiEmbeddingDimensions: Number(get('apiEmbeddingDimensions', defaults.apiEmbeddingDimensions)),
    apiEmbeddingTimeoutMs: Number(get('apiEmbeddingTimeoutMs', defaults.apiEmbeddingTimeoutMs)),
    apiEmbeddingBatchSize: Number(get('apiEmbeddingBatchSize', defaults.apiEmbeddingBatchSize)),
    jevEnabled: get('jevEnabled', defaults.jevEnabled) === true,
    jevBaseUrl: String(get('jevBaseUrl', defaults.jevBaseUrl) ?? '').trim(),
    jevModel: String(get('jevModel', defaults.jevModel) ?? '').trim(),
    jevKey: String(get('jevKey', defaults.jevKey) ?? '').trim(),
    jevTimeoutMs: Number(get('jevTimeoutMs', defaults.jevTimeoutMs)),
    jevScoreThreshold: Number(get('jevScoreThreshold', defaults.jevScoreThreshold)),
    sendRecallTimeoutMs: Number(get('sendRecallTimeoutMs', defaults.sendRecallTimeoutMs)),
    sendRecallMemoryReasoningMinSimilarity: Number(get('sendRecallMemoryReasoningMinSimilarity', defaults.sendRecallMemoryReasoningMinSimilarity)),
    sendRecallMemoryTextMinSimilarity: Number(get('sendRecallMemoryTextMinSimilarity', defaults.sendRecallMemoryTextMinSimilarity)),
    sendRecallSlangReasoningMinSimilarity: Number(get('sendRecallSlangReasoningMinSimilarity', defaults.sendRecallSlangReasoningMinSimilarity)),
    sendRecallSlangTextMinSimilarity: Number(get('sendRecallSlangTextMinSimilarity', defaults.sendRecallSlangTextMinSimilarity)),
    autoMemoryRecallEnabled: get('autoMemoryRecallEnabled', defaults.autoMemoryRecallEnabled) !== false,
    autoMemoryRecallTopK: Number(get('autoMemoryRecallTopK', defaults.autoMemoryRecallTopK)),
    autoMemoryRecallMinSimilarity: Number(get('autoMemoryRecallMinSimilarity', defaults.autoMemoryRecallMinSimilarity)),
    autoMemoryRecallMinScore: Number(get('autoMemoryRecallMinScore', defaults.autoMemoryRecallMinScore)),
    autoMemoryRecallMaxChars: Number(get('autoMemoryRecallMaxChars', defaults.autoMemoryRecallMaxChars)),
    autoMemoryRecallTimeoutMs: Number(get('autoMemoryRecallTimeoutMs', defaults.autoMemoryRecallTimeoutMs)),
    autoMemoryRecallSlangEnabled: get('autoMemoryRecallSlangEnabled', defaults.autoMemoryRecallSlangEnabled) !== false,
    autoMemoryRecallSlangTopK: Number(get('autoMemoryRecallSlangTopK', defaults.autoMemoryRecallSlangTopK)),
    autoMemoryRecallSlangMinSimilarity: Number(get('autoMemoryRecallSlangMinSimilarity', defaults.autoMemoryRecallSlangMinSimilarity)),
    autoMemoryRecallSlangMinScore: Number(get('autoMemoryRecallSlangMinScore', defaults.autoMemoryRecallSlangMinScore)),
    historySemanticEnabled: get('historySemanticEnabled', defaults.historySemanticEnabled) !== false,
    autoHistoryRecallEnabled: get('autoHistoryRecallEnabled', defaults.autoHistoryRecallEnabled) !== false,
    autoHistoryRecallTopK: Number(get('autoHistoryRecallTopK', defaults.autoHistoryRecallTopK)),
    autoHistoryRecallMinSimilarity: Number(get('autoHistoryRecallMinSimilarity', defaults.autoHistoryRecallMinSimilarity)),
    autoHistoryRecallMinScore: Number(get('autoHistoryRecallMinScore', defaults.autoHistoryRecallMinScore)),
    autoHistoryRecallMaxChars: Number(get('autoHistoryRecallMaxChars', defaults.autoHistoryRecallMaxChars)),
    personaPromptMaxBytes: Number(get('personaPromptMaxBytes', defaults.personaPromptMaxBytes)),
    personaMaxBytes: Number(get('personaMaxBytes', defaults.personaMaxBytes)),
    mediaDir: String(get('mediaDir', defaults.mediaDir) || defaults.mediaDir).trim() || defaults.mediaDir,
    mediaDownload: get('mediaDownload', defaults.mediaDownload) !== false,
    mediaDownloadAmbient: get('mediaDownloadAmbient', defaults.mediaDownloadAmbient) === true,
    mediaMaxBytes: Number(get('mediaMaxBytes', defaults.mediaMaxBytes)),
    mediaTimeoutMs: Number(get('mediaTimeoutMs', defaults.mediaTimeoutMs)),
    stickerMaxBytes: Number(get('stickerMaxBytes', defaults.stickerMaxBytes)),
    stickerMaxCount: Number(get('stickerMaxCount', defaults.stickerMaxCount)),
    stickerEmbeddingEnabled: get('stickerEmbeddingEnabled', defaults.stickerEmbeddingEnabled) !== false,
    stickerEmbeddingModelDir: String(get('stickerEmbeddingModelDir', defaults.stickerEmbeddingModelDir) ?? '').trim() || defaults.stickerEmbeddingModelDir,
    stickerEmbeddingPython: String(get('stickerEmbeddingPython', defaults.stickerEmbeddingPython) ?? '').trim() || defaults.stickerEmbeddingPython,
    stickerEmbeddingIndexFile: String(get('stickerEmbeddingIndexFile', defaults.stickerEmbeddingIndexFile) ?? '').trim() || defaults.stickerEmbeddingIndexFile,
    memeGalleryEnabled: get('memeGalleryEnabled', defaults.memeGalleryEnabled) !== false,
    memeGalleryDir: String(get('memeGalleryDir', defaults.memeGalleryDir) ?? '').trim() || defaults.memeGalleryDir,
    memeGalleryCaptureAmbient: get('memeGalleryCaptureAmbient', defaults.memeGalleryCaptureAmbient) !== false,
    autoMemeRecallEnabled: get('autoMemeRecallEnabled', defaults.autoMemeRecallEnabled) !== false,
    autoMemeRecallTopK: Number(get('autoMemeRecallTopK', defaults.autoMemeRecallTopK)),
    autoMemeRecallMaxChars: Number(get('autoMemeRecallMaxChars', defaults.autoMemeRecallMaxChars)),
    autoMemeRecallTimeoutMs: Number(get('autoMemeRecallTimeoutMs', defaults.autoMemeRecallTimeoutMs)),
    autoMemeRecallImageMinScore: Number(get('autoMemeRecallImageMinScore', defaults.autoMemeRecallImageMinScore)),
    autoMemeRecallTextMinScore: Number(get('autoMemeRecallTextMinScore', defaults.autoMemeRecallTextMinScore)),
    historyMaxMessages: Number(get('historyMaxMessages', defaults.historyMaxMessages)),
    historyFile,
    historyBackfill: get('historyBackfill', defaults.historyBackfill) !== false,
    sessionCompletionNotify: get('sessionCompletionNotify', defaults.sessionCompletionNotify) !== false,
    sessionCompletionQuietMs: Number(get('sessionCompletionQuietMs', defaults.sessionCompletionQuietMs)),
    sessionCompletionSummaryChars: Number(get('sessionCompletionSummaryChars', defaults.sessionCompletionSummaryChars)),
    actionTimeoutMs: Number(get('actionTimeoutMs', defaults.actionTimeoutMs)),
    heartbeatIntervalMs: Number(get('heartbeatIntervalMs', defaults.heartbeatIntervalMs)),
    heartbeatTimeoutMs: Number(get('heartbeatTimeoutMs', defaults.heartbeatTimeoutMs)),
    reconnectMinMs: Number(get('reconnectMinMs', defaults.reconnectMinMs)),
    reconnectMaxMs: Number(get('reconnectMaxMs', defaults.reconnectMaxMs)),
    allowUsers: list(get('allowUsers', [])),
    allowGroups: list(get('allowGroups', [])),
    denyUsers: list(get('denyUsers', [])),
    denyGroups: list(get('denyGroups', [])),
  }
  // Prompt fields are volatile Config fields: keep reading them through the
  // original Config references so Settings form saves take effect without
  // remounting the plugin. resolveConfig() is also called with plain objects
  // in tests, so accept either a Volatile holder or a plain value.
  const liveValue = key => {
    const holder = raw[key]
    return holder !== null && typeof holder === 'object' && typeof holder.get === 'function'
      ? holder.get()
      : holder
  }
  for (const key of [
    'personaPrompt',
    ...Object.values(PERSONA_PROMPT_FIELDS),
    'operatingPrompt',
    'memoryPrompt',
    'stickerDir',
  ]) {
    Object.defineProperty(resolved, key, {
      enumerable: true,
      get: () => {
        const value = liveValue(key)
        return typeof value === 'string' ? value : defaults[key]
      },
    })
  }
  Object.defineProperty(resolved, 'personaPreset', {
    enumerable: true,
    get: () => {
      const value = liveValue('personaPreset')
      return PERSONA_SETTING_VALUES.includes(value) ? value : defaults.personaPreset
    },
  })
  Object.defineProperty(resolved, 'remindMissingSend', {
    enumerable: true,
    get: () => liveValue('remindMissingSend') !== false,
  })
  Object.defineProperty(resolved, 'autoMemoryRecallEnabled', {
    enumerable: true,
    get: () => liveValue('autoMemoryRecallEnabled') !== false,
  })
  Object.defineProperty(resolved, 'autoMemoryRecallSlangEnabled', {
    enumerable: true,
    get: () => liveValue('autoMemoryRecallSlangEnabled') !== false,
  })
  Object.defineProperty(resolved, 'autoHistoryRecallEnabled', {
    enumerable: true,
    get: () => liveValue('autoHistoryRecallEnabled') !== false,
  })
  Object.defineProperty(resolved, 'memoryMaxBytes', {
    enumerable: true,
    get: () => {
      const value = Number(liveValue('memoryMaxBytes'))
      return Number.isFinite(value) ? Math.min(4_194_304, Math.max(1_024, Math.trunc(value))) : defaults.memoryMaxBytes
    },
  })
  Object.defineProperty(resolved, 'styleGateEnabled', {
    enumerable: true,
    get: () => liveValue('styleGateEnabled') === true,
  })
  Object.defineProperty(resolved, 'styleMaxChars', {
    enumerable: true,
    get: () => {
      const value = Number(liveValue('styleMaxChars'))
      return Number.isFinite(value) ? Math.min(200, Math.max(20, Math.trunc(value))) : defaults.styleMaxChars
    },
  })
  Object.defineProperty(resolved, 'styleMaxConsecutiveText', {
    enumerable: true,
    get: () => {
      const value = Number(liveValue('styleMaxConsecutiveText'))
      return Number.isFinite(value) ? Math.min(10, Math.max(1, Math.trunc(value))) : defaults.styleMaxConsecutiveText
    },
  })
  // Extended volatile surface. Every getter re-reads the live holder (or the
  // plain value in tests) and applies the same normalization as the eager
  // resolve above; defaults never change. Holder-backed integer settings
  // clamp + truncate like styleMaxChars and float thresholds clamp; explicit
  // plain values keep the eager path's pass-through semantics (tests rely on
  // out-of-schema values such as sessionCompletionSummaryChars: 8).
  const isHolder = key => raw[key] !== null && typeof raw[key] === 'object' && typeof raw[key].get === 'function'
  const liveInt = (key, min, max) => {
    Object.defineProperty(resolved, key, {
      enumerable: true,
      configurable: true,
      get: () => {
        const value = Number(liveValue(key))
        if (!Number.isFinite(value)) return defaults[key]
        const truncated = Math.trunc(value)
        return isHolder(key) ? Math.min(max, Math.max(min, truncated)) : truncated
      },
      // Plain-object configs stay assignable for existing callers/tests; the
      // assignment replaces the getter with a fixed concrete value.
      set: value => {
        Object.defineProperty(resolved, key, { enumerable: true, configurable: true, writable: true, value })
      },
    })
  }
  const liveFloat = (key, min, max) => {
    Object.defineProperty(resolved, key, {
      enumerable: true,
      configurable: true,
      get: () => {
        const value = Number(liveValue(key))
        if (!Number.isFinite(value)) return defaults[key]
        return isHolder(key) ? Math.min(max, Math.max(min, value)) : value
      },
      set: value => {
        Object.defineProperty(resolved, key, { enumerable: true, configurable: true, writable: true, value })
      },
    })
  }
  const liveBool = (key, strictTrue = false) => {
    Object.defineProperty(resolved, key, {
      enumerable: true,
      configurable: true,
      get: () => strictTrue ? liveValue(key) === true : liveValue(key) !== false,
      set: value => {
        Object.defineProperty(resolved, key, { enumerable: true, configurable: true, writable: true, value })
      },
    })
  }
  const liveTrimmedString = (key, fallbackToDefault = false) => {
    Object.defineProperty(resolved, key, {
      enumerable: true,
      configurable: true,
      get: () => {
        const value = liveValue(key)
        // Match the eager path: an absent/null setting uses the schema
        // default; only an explicitly configured blank stays blank.
        const text = String(value === undefined || value === null ? defaults[key] : value).trim()
        return fallbackToDefault && text.length === 0 ? defaults[key] : text
      },
      set: value => {
        Object.defineProperty(resolved, key, { enumerable: true, configurable: true, writable: true, value })
      },
    })
  }
  const liveBaseName = key => {
    Object.defineProperty(resolved, key, {
      enumerable: true,
      configurable: true,
      get: () => path.basename(String(liveValue(key) || defaults[key]).trim() || defaults[key]),
      set: value => {
        Object.defineProperty(resolved, key, { enumerable: true, configurable: true, writable: true, value })
      },
    })
  }
  for (const [key, min, max] of [
    ['digestIntervalMs', 1_000, 86_400_000],
    ['digestAfterSendIntervalMs', 1_000, 86_400_000],
    ['digestMaxBytes', 512, 1_048_576],
    ['pokeDebounceMs', 0, 60_000],
    ['maxMessageChars', 100, 10_000],
    ['fileSendMaxBytes', 1_024, 2_147_483_648],
    ['fileSendTimeoutMs', 5_000, 1_800_000],
    ['mediaMaxBytes', 1_024, 536_870_912],
    ['mediaTimeoutMs', 1_000, 300_000],
    ['stickerMaxBytes', 1_024, 134_217_728],
    ['stickerMaxCount', 1, 10_000],
    ['historyMaxMessages', 10, 10_000],
    ['sessionCompletionSummaryChars', 80, 4_000],
    ['sessionCompletionQuietMs', 1_000, 600_000],
    ['personaPromptMaxBytes', 256, 262_144],
    ['personaMaxBytes', 1_024, 4_194_304],
    ['memoryPromptMaxBytes', 256, 262_144],
    ['sendRecallTimeoutMs', 200, 120_000],
    ['autoMemoryRecallTopK', 1, 5],
    ['autoMemoryRecallMaxChars', 400, 4_000],
    ['autoMemoryRecallTimeoutMs', 500, 15_000],
    ['autoMemoryRecallSlangTopK', 1, 2],
    ['autoHistoryRecallTopK', 1, 5],
    ['autoHistoryRecallMaxChars', 400, 4_000],
    ['autoMemeRecallTopK', 1, 5],
    ['autoMemeRecallMaxChars', 400, 4_000],
    ['autoMemeRecallTimeoutMs', 200, 60_000],
    ['apiEmbeddingDimensions', 0, 4_096],
    ['apiEmbeddingTimeoutMs', 1_000, 120_000],
    ['apiEmbeddingBatchSize', 1, 2_048],
    ['jevTimeoutMs', 1_000, 120_000],
    ['actionTimeoutMs', 500, 300_000],
  ]) liveInt(key, min, max)
  for (const [key, min, max] of [
    ['autoMemoryRecallMinSimilarity', 0.45, 0.95],
    ['autoMemoryRecallMinScore', 0.3, 0.95],
    ['autoMemoryRecallSlangMinSimilarity', 0.35, 0.95],
    ['autoMemoryRecallSlangMinScore', 0.3, 0.95],
    ['autoHistoryRecallMinSimilarity', 0.45, 0.95],
    ['autoHistoryRecallMinScore', 0.3, 0.95],
    ['autoMemeRecallImageMinScore', 0, 1],
    ['autoMemeRecallTextMinScore', 0, 1],
    ['sendRecallMemoryReasoningMinSimilarity', 0, 1],
    ['sendRecallMemoryTextMinSimilarity', 0, 1],
    ['sendRecallSlangReasoningMinSimilarity', 0, 1],
    ['sendRecallSlangTextMinSimilarity', 0, 1],
    ['jevScoreThreshold', 0, 1],
  ]) liveFloat(key, min, max)
  for (const key of [
    'reactionSyncEnabled',
    'autoAcceptGroupInvites',
    'mediaDownload',
    'historyBackfill',
    'memeGalleryEnabled',
    'memeGalleryCaptureAmbient',
    'autoMemeRecallEnabled',
    'historySemanticEnabled',
    'stickerEmbeddingEnabled',
    'sessionCompletionNotify',
  ]) liveBool(key)
  liveBool('apiEmbeddingEnabled', true)
  liveBool('jevEnabled', true)
  liveBool('memoryInjectEnabled', true)
  liveBool('frameworkPromptEnabled')
  liveBool('localEmbeddingEnabled')
  liveBool('mediaDownloadAmbient', true)
  liveTrimmedString('localDocsDir', true)
  liveTrimmedString('slangFile')
  liveTrimmedString('memoryEmbeddingModelDir', true)
  liveTrimmedString('apiEmbeddingBaseUrl')
  liveTrimmedString('apiEmbeddingModel')
  liveTrimmedString('apiEmbeddingKey')
  liveTrimmedString('jevBaseUrl')
  liveTrimmedString('jevModel')
  liveTrimmedString('jevKey')
  Object.defineProperty(resolved, 'apiEmbeddingFormat', {
    enumerable: true,
    configurable: true,
    get: () => (liveValue('apiEmbeddingFormat') === 'dashscope' ? 'dashscope' : 'openai'),
    set: value => {
      Object.defineProperty(resolved, 'apiEmbeddingFormat', { enumerable: true, configurable: true, writable: true, value })
    },
  })
  liveTrimmedString('stickerEmbeddingModelDir', true)
  liveTrimmedString('stickerEmbeddingPython', true)
  liveTrimmedString('stickerEmbeddingIndexFile', true)
  liveTrimmedString('provider')
  liveTrimmedString('model')
  liveBaseName('memoryFile')
  liveBaseName('personaFile')
  Object.defineProperty(resolved, 'localDocsFiles', {
    enumerable: true,
    configurable: true,
    get: () => {
      const value = liveValue('localDocsFiles')
      return (Array.isArray(value) ? value : defaults.localDocsFiles)
        .map(item => String(item ?? '').trim()).filter(Boolean)
    },
    set: value => {
      Object.defineProperty(resolved, 'localDocsFiles', { enumerable: true, configurable: true, writable: true, value })
    },
  })
  // Access lists rebuild a fresh Set on every read so passesAccess keeps its
  // .has/.size interface while Settings edits apply without reload.
  for (const key of ['allowUsers', 'allowGroups', 'denyUsers', 'denyGroups']) {
    Object.defineProperty(resolved, key, {
      enumerable: true,
      configurable: true,
      get: () => list(liveValue(key)),
      set: value => {
        Object.defineProperty(resolved, key, { enumerable: true, configurable: true, writable: true, value })
      },
    })
  }
  return resolved
}

export function passesAccess(config, record) {
  const kind = record.chatKey.startsWith('group:') ? 'group' : 'private'
  const id = record.chatKey.slice(record.chatKey.indexOf(':') + 1)
  if (config.denyUsers.has(record.senderId)) return false
  if (kind === 'group' && config.denyGroups.has(id)) return false
  if (config.allowUsers.size > 0 && !config.allowUsers.has(record.senderId)) return false
  if (kind === 'group' && config.allowGroups.size > 0 && !config.allowGroups.has(id)) return false
  return true
}
