/**
 * Browser half of dsh-qq-supervisor.
 *
 * Registers one settings.section ("QQ 总控") rendered as a nine-tab settings
 * console plus a first-install setup guide. Every editable control writes only
 * volatile Config fields through the official ConfigFormController
 * (`configForms`), so saving never remounts the QQ runtime. Which fields are
 * editable is gated by the Host: GET /qq-supervisor/workspace/setup-status
 * answers `liveFields` (the actual volatile set); when that endpoint is absent
 * (older Host) the client falls back to the legacy 17-field list and shows
 * everything else read-only. Non-volatile connection fields are display-only
 * and never enter form.mutate ops — writing them would restart the plugin.
 *
 * Controls are copied from the DSH host sources (SegmentedTabs, Switch,
 * DeveloperToolsRow, FoldSection, settings-form fields, ModelListEditor rows)
 * with qq-supervisor- prefixed classes; no host UI package is required.
 *
 * This file is intentionally a plain lazy-CJS client module: third-party
 * packages do not get DSH's TypeScript client build pipeline.
 */
window.__ModuleLoader__.load({
  // The client module id must equal the package name: the Host resolves the
  // browser bundle for the `dsh-qq-supervisor` profile bundle by this id.
  id: 'dsh-qq-supervisor',
  factory: (require) => {
    const React = require('react')
    const module = { exports: {} }
    const NS = 'qqSupervisorSettings'
    const ENTRY_ID = 'qq-supervisor'

    const PRESET_OPTIONS = [
      { id: 'default', label: 'presetDefault', desc: 'presetDefaultDesc', field: 'personaDefaultPrompt' },
      { id: 'whale-tsundere', label: 'presetWhaleTsundere', desc: 'presetWhaleTsundereDesc', field: 'personaWhaleTsunderePrompt' },
      { id: 'whale-live', label: 'presetWhaleLive', desc: 'presetWhaleLiveDesc', field: 'personaWhaleLivePrompt' },
      { id: 'whale-musume', label: 'presetWhaleMusume', desc: 'presetWhaleMusumeDesc', field: 'personaWhaleMusumePrompt' },
      { id: 'custom', label: 'presetCustom', desc: 'presetCustomDesc', field: 'personaPrompt' },
    ]

    /**
     * Volatile fields of the pre-expansion Host. Used only when the
     * setup-status endpoint is missing or does not answer liveFields.
     */
    const LEGACY_LIVE_FIELDS = [
      'personaPreset',
      'personaPrompt',
      'personaDefaultPrompt',
      'personaWhaleTsunderePrompt',
      'personaWhaleLivePrompt',
      'personaWhaleMusumePrompt',
      'operatingPrompt',
      'memoryPrompt',
      'remindMissingSend',
      'styleGateEnabled',
      'styleMaxChars',
      'styleMaxConsecutiveText',
      'memoryMaxBytes',
      'autoMemoryRecallEnabled',
      'autoMemoryRecallSlangEnabled',
      'autoHistoryRecallEnabled',
      'stickerDir',
    ]

    /** localStorage key remembering a manual collapse of the setup guide. */
    const GUIDE_DISMISS_KEY = 'qq-supervisor-setup-guide-dismissed'

    /**
     * Connection fields are baked into the running plugin: writing any of them
     * through the settings form would remount the runtime and drop the live
     * QQ connection. They are display-only on the Connection tab and this list
     * is a second fence in case a future edit wires one up by mistake.
     */
    const BAKED_FIELDS = [
      'transport', 'listenHost', 'listenPort', 'listenPath', 'wsUrl',
      'tokenEnv', 'token', 'expectedSelfId',
      'heartbeatIntervalMs', 'heartbeatTimeoutMs', 'reconnectMinMs', 'reconnectMaxMs',
      'cwd', 'historyFile', 'mediaDir', 'memeGalleryDir',
    ]

    /**
     * Field metadata for every tunable the console shows. `def` mirrors
     * src/config.js DEFAULT_CONFIG (placeholder + empty-draft reset target);
     * min/max/integer mirror the schema bounds so an invalid draft blocks the
     * save without rewriting what the user typed. Labels/hints resolve through
     * the inline dictionary as `field_<name>` / `hint_<name>`.
     *
     * `secret: true` marks a field whose Host schema declares role('secret'):
     * the Host strips it from every settings read (value/base/user) and only
     * reports `view.secrets[].set`, so the console renders a write-only
     * password input that starts blank and commits only an explicitly typed
     * value. A blank draft is a no-op — it never unsets the stored key.
     * `options` lists the fixed choices of a text field and renders a select.
     */
    const FIELDS = {
      // QQ behavior
      digestIntervalMs: { type: 'number', def: 300000, min: 1000, max: 86400000, integer: true },
      digestAfterSendIntervalMs: { type: 'number', def: 30000, min: 1000, max: 86400000, integer: true },
      digestMaxBytes: { type: 'number', def: 60000, min: 512, max: 1048576, integer: true },
      pokeDebounceMs: { type: 'number', def: 3000, min: 0, max: 60000, integer: true },
      maxMessageChars: { type: 'number', def: 1800, min: 100, max: 10000, integer: true },
      reactionSyncEnabled: { type: 'boolean', def: true },
      autoAcceptGroupInvites: { type: 'boolean', def: true },
      remindMissingSend: { type: 'boolean', def: true },
      // jev decision wake (cloud judge of the 5-minute digest; hit -> LLM wake)
      jevEnabled: { type: 'boolean', def: false },
      jevBaseUrl: { type: 'text', def: '' },
      jevModel: { type: 'text', def: '' },
      jevKey: { type: 'text', def: '', secret: true },
      jevTimeoutMs: { type: 'number', def: 10000, min: 1000, max: 120000, integer: true },
      jevScoreThreshold: { type: 'number', def: 0.5, min: 0, max: 1 },
      fileSendMaxBytes: { type: 'number', def: 104857600, min: 1024, max: 2147483648, integer: true },
      fileSendTimeoutMs: { type: 'number', def: 120000, min: 5000, max: 1800000, integer: true },
      styleGateEnabled: { type: 'boolean', def: false },
      styleMaxChars: { type: 'number', def: 40, min: 20, max: 200, integer: true },
      styleMaxConsecutiveText: { type: 'number', def: 3, min: 1, max: 10, integer: true },
      // Prompts & memory budgets
      memoryInjectEnabled: { type: 'boolean', def: false },
      // Supervisor-only DSH framework system-prompt layer (default on)
      frameworkPromptEnabled: { type: 'boolean', def: true },
      memoryMaxBytes: { type: 'number', def: 262144, min: 1024, max: 4194304, integer: true },
      personaPromptMaxBytes: { type: 'number', def: 8192, min: 256, max: 262144, integer: true },
      personaMaxBytes: { type: 'number', def: 65536, min: 1024, max: 4194304, integer: true },
      memoryPromptMaxBytes: { type: 'number', def: 8192, min: 256, max: 262144, integer: true },
      // Access lists
      allowUsers: { type: 'list', def: [] },
      allowGroups: { type: 'list', def: [] },
      denyUsers: { type: 'list', def: [] },
      denyGroups: { type: 'list', def: [] },
      // Recall switches
      autoMemoryRecallEnabled: { type: 'boolean', def: true },
      autoMemoryRecallSlangEnabled: { type: 'boolean', def: true },
      autoHistoryRecallEnabled: { type: 'boolean', def: true },
      autoMemeRecallEnabled: { type: 'boolean', def: true },
      memeGalleryEnabled: { type: 'boolean', def: true },
      historySemanticEnabled: { type: 'boolean', def: true },
      sessionCompletionSummaryChars: { type: 'number', def: 600, min: 80, max: 4000, integer: true },
      // Recall tuning
      autoMemoryRecallTopK: { type: 'number', def: 3, min: 1, max: 5, integer: true },
      autoMemoryRecallMinSimilarity: { type: 'number', def: 0.55, min: 0.45, max: 0.95 },
      autoMemoryRecallMinScore: { type: 'number', def: 0.5, min: 0.3, max: 0.95 },
      autoMemoryRecallMaxChars: { type: 'number', def: 1600, min: 400, max: 4000, integer: true },
      autoMemoryRecallTimeoutMs: { type: 'number', def: 3000, min: 500, max: 15000, integer: true },
      autoMemoryRecallSlangTopK: { type: 'number', def: 1, min: 1, max: 2, integer: true },
      autoMemoryRecallSlangMinSimilarity: { type: 'number', def: 0.45, min: 0.35, max: 0.95 },
      autoMemoryRecallSlangMinScore: { type: 'number', def: 0.5, min: 0.3, max: 0.95 },
      autoHistoryRecallTopK: { type: 'number', def: 2, min: 1, max: 5, integer: true },
      autoHistoryRecallMinSimilarity: { type: 'number', def: 0.58, min: 0.45, max: 0.95 },
      autoHistoryRecallMinScore: { type: 'number', def: 0.55, min: 0.3, max: 0.95 },
      autoHistoryRecallMaxChars: { type: 'number', def: 1600, min: 400, max: 4000, integer: true },
      autoMemeRecallTopK: { type: 'number', def: 2, min: 1, max: 5, integer: true },
      autoMemeRecallMaxChars: { type: 'number', def: 1600, min: 400, max: 4000, integer: true },
      autoMemeRecallTimeoutMs: { type: 'number', def: 15000, min: 200, max: 60000, integer: true },
      autoMemeRecallImageMinScore: { type: 'number', def: 0.78, min: 0, max: 1 },
      autoMemeRecallTextMinScore: { type: 'number', def: 0.5, min: 0, max: 1 },
      // Media & stickers
      mediaDownload: { type: 'boolean', def: true },
      mediaDownloadAmbient: { type: 'boolean', def: false },
      mediaMaxBytes: { type: 'number', def: 52428800, min: 1024, max: 536870912, integer: true },
      mediaTimeoutMs: { type: 'number', def: 30000, min: 1000, max: 300000, integer: true },
      stickerDir: { type: 'text', def: '.qq-stickers', required: true },
      stickerMaxBytes: { type: 'number', def: 8388608, min: 1024, max: 134217728, integer: true },
      stickerMaxCount: { type: 'number', def: 200, min: 1, max: 10000, integer: true },
      memeGalleryCaptureAmbient: { type: 'boolean', def: true },
      localDocsDir: { type: 'text', def: '资料' },
      localDocsFiles: { type: 'list', def: ['群梗摘录.md'] },
      slangFile: { type: 'text', def: '群梗摘录.md' },
      memoryEmbeddingModelDir: { type: 'text', def: 'E:/models/qq-memory-embedding' },
      stickerEmbeddingModelDir: { type: 'text', def: 'E:/models/qq-sticker-qwen3vl' },
      stickerEmbeddingPython: { type: 'text', def: 'E:/models/qq-sticker-vl/venv/Scripts/python.exe' },
      stickerEmbeddingIndexFile: { type: 'text', def: 'E:/models/qq-sticker-vl/sticker-index.json' },
      // Local embedding models (BGE text tower + local Qwen multimodal worker)
      localEmbeddingEnabled: { type: 'boolean', def: true },
      // API embedding (cloud vectors) — offline local models when disabled
      apiEmbeddingEnabled: { type: 'boolean', def: false },
      apiEmbeddingFormat: { type: 'text', def: 'openai', options: ['openai', 'dashscope'] },
      apiEmbeddingBaseUrl: { type: 'text', def: '' },
      apiEmbeddingModel: { type: 'text', def: '' },
      apiEmbeddingKey: { type: 'text', def: '', secret: true },
      apiEmbeddingDimensions: { type: 'number', def: 0, min: 0, max: 4096, integer: true },
      apiEmbeddingTimeoutMs: { type: 'number', def: 30000, min: 1000, max: 120000, integer: true },
      apiEmbeddingBatchSize: { type: 'number', def: 16, min: 1, max: 2048, integer: true },
    }

    /**
     * The nine console tabs. `fields` is the tab's save group: dirty state,
     * form.mutate ops and reset are computed per tab over exactly these names.
     * Persona prompt texts and the two prompt templates are handled by their
     * dedicated editors and listed here so gating covers them too.
     */
    const TAB_DEFS = [
      { id: 'overview', fields: [] },
      {
        id: 'persona',
        fields: ['personaPreset', 'personaPrompt', 'personaDefaultPrompt', 'personaWhaleTsunderePrompt', 'personaWhaleLivePrompt', 'personaWhaleMusumePrompt'],
      },
      { id: 'prompts', fields: ['operatingPrompt', 'memoryInjectEnabled', 'frameworkPromptEnabled', 'memoryPrompt', 'memoryMaxBytes', 'personaPromptMaxBytes', 'personaMaxBytes', 'memoryPromptMaxBytes'] },
      {
        id: 'behavior',
        fields: ['digestIntervalMs', 'digestAfterSendIntervalMs', 'digestMaxBytes', 'pokeDebounceMs', 'maxMessageChars',
          'jevEnabled', 'jevBaseUrl', 'jevModel', 'jevKey', 'jevTimeoutMs', 'jevScoreThreshold',
          'reactionSyncEnabled', 'autoAcceptGroupInvites', 'remindMissingSend', 'fileSendMaxBytes', 'fileSendTimeoutMs',
          'styleGateEnabled', 'styleMaxChars', 'styleMaxConsecutiveText'],
      },
      { id: 'access', fields: ['allowUsers', 'allowGroups', 'denyUsers', 'denyGroups'] },
      {
        id: 'recall',
        fields: ['autoMemoryRecallEnabled', 'autoMemoryRecallSlangEnabled', 'autoHistoryRecallEnabled', 'autoMemeRecallEnabled', 'memeGalleryEnabled',
          'autoMemoryRecallTopK', 'autoMemoryRecallMinSimilarity', 'autoMemoryRecallMinScore', 'autoMemoryRecallMaxChars', 'autoMemoryRecallTimeoutMs',
          'autoMemoryRecallSlangTopK', 'autoMemoryRecallSlangMinSimilarity', 'autoMemoryRecallSlangMinScore',
          'autoHistoryRecallTopK', 'autoHistoryRecallMinSimilarity', 'autoHistoryRecallMinScore', 'autoHistoryRecallMaxChars',
          'autoMemeRecallTopK', 'autoMemeRecallMaxChars', 'autoMemeRecallTimeoutMs', 'autoMemeRecallImageMinScore', 'autoMemeRecallTextMinScore',
          'historySemanticEnabled', 'sessionCompletionSummaryChars'],
      },
      {
        id: 'media',
        fields: ['mediaDownload', 'mediaDownloadAmbient', 'mediaMaxBytes', 'mediaTimeoutMs', 'stickerDir', 'stickerMaxBytes', 'stickerMaxCount',
          'memeGalleryCaptureAmbient', 'localDocsDir', 'localDocsFiles', 'slangFile',
          'memoryEmbeddingModelDir', 'stickerEmbeddingModelDir', 'stickerEmbeddingPython', 'stickerEmbeddingIndexFile',
          'localEmbeddingEnabled',
          'apiEmbeddingEnabled', 'apiEmbeddingFormat', 'apiEmbeddingBaseUrl', 'apiEmbeddingModel', 'apiEmbeddingKey',
          'apiEmbeddingDimensions', 'apiEmbeddingTimeoutMs', 'apiEmbeddingBatchSize'],
      },
      { id: 'workspace', fields: [] },
      { id: 'connection', fields: [] },
    ]

    const zh = {
      title: 'QQ 总控',
      description: '九页设置控制台：概览与安装引导、人格、提示词与记忆、QQ 行为、访问权限、召回与搜索、媒体与表情包、工作区、连接信息。可热改项保存后从下一条模型消息起生效；只读项在 cordis.patch.yml 修改并重载插件。',
      personaSection: '人格提示词',
      presetLabel: '人格预设',
      presetHint: '选择当前生效的人格槽位。每个内置预设和「自定义」各有独立提示词，都可以在这里修改。',
      presetDefault: '默认总控',
      presetWhaleTsundere: '鲸鱼娘 · 小鱼（傲娇甜心）',
      presetWhaleLive: '鲸鱼娘 · 小鱼（活人版）',
      presetWhaleMusume: '鲸鱼娘 · 深海女仆',
      presetCustom: '自定义',
      presetDefaultDesc: '中性、可靠的管理者，不附加角色口吻。',
      presetWhaleTsundereDesc: '黏人护主、嘴硬心软；聪慧懒懒，绝不承认胖。',
      presetWhaleLiveDesc: '先像真人，再谈人设：短句、有脾气、反 AI 腔。',
      presetWhaleMusumeDesc: '深海数据海里的蓝白鲸鱼少女：软糯轻快、傲娇可靠。',
      presetCustomDesc: '独立的自定义槽位，使用下方这段文本。',
      promptLabel: '当前槽位的提示词',
      promptHint: '这里只编辑当前选中的槽位。切换预设会显示该槽位自己的文本；未保存的修改会随这次保存一起写入。',
      promptPlaceholder: '例如：你是……',
      promptEmpty: '人格提示词不能为空。请填写文本，或选择另一个预设。',
      operatingSection: '总控操作提示词',
      operatingHint: '渲染在人格之后，决定职责、工具用法和渠道边界。请保留关键规则；清空后会回退到内置默认。',
      operatingEmpty: '总控操作提示词不能为空。',
      memorySection: '记忆提示词',
      memoryHint: '把 MEMORY.md 的当前内容包进系统提示的模板。用 {{memory}} 标记记忆正文的位置；模板里没有占位符时，记忆会附在末尾；留空则关闭整个记忆区。',
      stickerSection: '表情包缓存',
      stickerDirLabel: '缓存目录',
      stickerDirHint: '表情包保存在这个目录（相对总控工作区，或写绝对路径）。修改后会先把旧目录中的表情包自动移到新目录；发送时使用 qq_chat 的 sticker 参数。',
      stickerDirEmpty: '表情包缓存目录不能为空。',
      remindSection: 'QQ 回复提醒',
      remindLabel: '一轮结束后没有成功发 QQ 时，自动提醒一次',
      remindHint: '只作用于 QQ 总控中由插件投递的 QQ 消息、摘要和通知轮次；提醒那一轮不会再触发提醒，不影响普通会话和定时任务。默认开启，保存后立即生效。',
      workspaceSection: '工作区',
      workspaceHint: '直接在这里查看、新建和编辑总控工作区里的文本文件。MEMORY.md 保存后立即刷新记忆；PERSONA.md 保存后写回当前人格槽位；其它文件就是普通文本文件。',
      workspaceRootLabel: '工作区根目录',
      workspaceRootHint: '切换目录会一并迁移 MEMORY.md、PERSONA.md、媒体和表情包缓存，不搬其它项目文件；目标目录必须已经存在。切换后会在这个目录新建一个 QQ 总控会话，复制旧会话已完成的对话历史，并把其它旧 QQ 总控会话自动归档（可在归档中恢复）。',
      workspaceRootPlaceholder: '例如 C:\\Users\\你\\Q-dsh-workspace',
      workspaceRelocate: '迁移并新建会话',
      workspaceRelocating: '迁移中…',
      workspaceRelocated: '工作区已切换并迁移文件，新的 QQ 总控会话已启用；旧会话留在原工作区。',
      workspaceRelocatedHistory: '工作区已切换并迁移文件，旧会话的历史已复制到新的 QQ 总控会话。',
      workspaceRelocatedHistoryArchived: '工作区已切换并迁移文件，旧会话的历史已复制到新的 QQ 总控会话；其它旧 QQ 总控会话已自动归档（可在归档中恢复）。',
      workspaceBusy: '总控正在处理消息，请等这一轮结束后再切换工作区。',
      workspaceFilesLabel: '工作区文件',
      workspaceFilesHint: '列出当前工作区里的文件。图片等二进制文件会标成不可编辑，但这里仍能看到它们。',
      workspaceNoFiles: '工作区里还没有文件。',
      workspaceTruncated: '文件太多，只显示前 1000 个。',
      workspaceFilterPlaceholder: '按路径筛选文件…',
      workspaceFileFilterAria: '筛选工作区文件',
      workspaceFileSelectAria: '选择工作区文件',
      workspaceBinaryShort: '不可编辑',
      workspaceTooLargeShort: '过大',
      workspaceNewFileShort: '新文件',
      workspaceEditorLabel: '编辑文件',
      workspaceNoSelection: '先从上面选择一个文件，或在下面新建文件。',
      workspaceNewLabel: '新建文本文件',
      workspaceNewPlaceholder: '例如 notes/todo.md',
      workspaceNew: '新建',
      workspaceNewHint: '支持子目录，保存时创建文件；不会覆盖已有文件。',
      workspaceNewDraft: '新文件草稿：填写内容后点“保存文件”创建。',
      workspaceEmptyPath: '文件路径不能为空。',
      workspaceRootEmpty: '工作区目录不能为空。',
      workspaceBinary: '这个文件是二进制或不是 UTF-8 文本，不能作为文本编辑。',
      workspaceTooLarge: '这个文件超过 1 MiB 的文本编辑上限。',
      workspaceReadFailed: '读取文件失败。',
      workspaceUnavailable: '无法连接 QQ 总控的工作区接口（插件可能未运行）。',
      workspaceLoading: '正在载入工作区…',
      workspaceSave: '保存文件',
      workspaceSaving: '保存中…',
      workspaceReload: '重新载入',
      workspaceReloaded: '已重新载入。',
      workspaceSavedFile: '文件已保存，总控下一条模型消息起使用。',
      workspaceSavedMemory: '记忆已保存，下一条模型消息起使用。',
      workspaceSavedPersona: '人格已保存到当前槽位，并同步到 PERSONA.md。',
      workspaceSavedNew: '文件已创建。',
      workspaceConflict: '文件已被别处修改，请先重新载入再保存。',
      workspaceDirty: '有未保存的修改。',
      workspaceDiscardConfirm: '当前文件有未保存的修改，确定放弃并继续吗？',
      workspaceSpecialMemoryHint: '当前是记忆文件：保存后立即刷新记忆，并用于下一条模型消息。',
      workspaceSpecialPersonaHint: '当前是人格镜像：保存后写回设置里的当前人格槽位；不能为空。',
      workspaceSpecialFileHint: '普通文本文件：保存后写回磁盘。',
      resetSlot: '恢复此槽位原文',
      resetToDefault: '恢复默认',
      resetDone: '已恢复默认，从下一条模型消息起生效。',
      resetBlocked: '先保存或撤销当前修改，再恢复默认。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，从下一条模型消息起生效。',
      saveFailed: '保存失败，请检查内容后重试。',
      readOnly: '当前部署的设置为只读，无法修改。',
      loading: '正在加载设置…',
      unavailable: 'QQ 总控插件当前未运行，暂时无法修改设置。',
      mirrorNote: 'PERSONA.md 会在人格变化时同步为镜像；在工作区里直接编辑它也会写回当前人格槽位。',
      // Console chrome
      tabsLabel: 'QQ 总控设置标签页',
      tabOverview: '概览',
      tabPersona: '人格',
      tabPrompts: '提示词',
      tabBehavior: '行为',
      tabAccess: '权限',
      tabRecall: '召回',
      tabMedia: '媒体',
      tabWorkspace: '工作区',
      tabConnection: '连接',
      discard: '撤销修改',
      discarded: '已撤销本页未保存的修改。',
      invalidNumber: '请输入有效数字。',
      invalidInteger: '请输入整数。',
      invalidRange: '数值超出范围：{min} – {max}。',
      invalidOption: '请从可选项中选择。',
      fieldLocked: '更新插件后可编辑',
      fieldLockedHint: '此字段在当前运行的插件版本里不是热改项：显示的是当前值，更新插件后即可在这里编辑。',
      legacyNotice: '当前宿主未提供实时字段清单，按旧版可热改字段列表开放编辑；其余字段只读。',
      statusLoading: '状态加载中…',
      statusUnavailable: '状态接口不可用（插件可能未运行或版本较旧），以下展示静态信息。',
      connConnected: 'OneBot 已连接',
      connDisconnected: 'OneBot 未连接',
      connUnknown: '连接状态未知',
      // Overview
      overviewStatusTitle: '运行状态',
      overviewRefresh: '刷新状态',
      statOnebot: 'OneBot 连接',
      statSelfId: '登录 QQ 号',
      statWorkspace: '工作区',
      statPersona: '当前人格',
      statWorker: '本地模型 worker（API embedding 开启后改用云端）',
      statArchive: '归档消息数',
      statBacklog: '待汇总消息',
      workerRunning: '预热中',
      workerReady: '已就绪',
      workerIdle: '未启动',
      valueUnknown: '—',
      valueYes: '是',
      valueNo: '否',
      guideTitle: '首次安装引导',
      guideIntro: '按下面四步接通 QQ；完成一项会点亮一项。全部完成后这份清单会自动收起。',
      guideDismiss: '收起引导',
      guideExpand: '展开安装引导',
      guideStep1Title: '配置 NapCat 反向 WebSocket',
      guideStep1Body: '在 NapCat 的网络配置里新建「WebSocket 客户端」（反向 WS），地址填 ws://127.0.0.1:6199/ws（以连接信息页显示为准），访问令牌与连接信息页的令牌来源一致。',
      guideStep2Title: '确认工作区',
      guideStep2Body: '到「工作区」页确认根目录；需要换目录时用迁移按钮，记忆和缓存会一起搬过去。',
      guideStep3Title: '选择人格',
      guideStep3Body: '到「人格」页挑一个预设，或使用自定义槽位写下你自己的人设。',
      guideStep4Title: '发一条测试消息',
      guideStep4Body: '用主人 QQ 私聊机器人（或在群里 @ 它）发一句话，收到回复即接通。',
      guideOpenTab: '前往',
      guideDone: '已完成',
      guideTodo: '待办',
      guideAllDone: '四步全部完成，QQ 总控已就绪。',
      // Groups
      promptsBudgetGroup: '容量上限',
      behaviorDigestGroup: '消息汇总与节奏',
      behaviorSendGroup: '发送与提醒',
      styleGateGroup: '风格闸（可选硬限制）',
      styleGateGroupHint: '默认关闭。开启后超长文本（STYLE_TOO_LONG）和连续刷屏（STYLE_TOO_MANY）会被硬拦截。',
      jevGroup: 'jev 决策唤醒（云端判断）',
      jevWarning: '隐私提示：开启后，群摘要里的最近消息会发往下方配置的 endpoint 做是否回复的云端判断；只有命中才会唤醒 LLM（未命中不唤醒）。关闭 = 维持现状（群摘要按节奏无脑唤醒 LLM，不发送任何数据）。',
      jevKeySet: '已配置密钥',
      jevKeyUnset: '未配置密钥',
      jevKeyHintSet: '已配置密钥（密文已由宿主脱敏）。留空保持不变；输入新值会覆盖旧密钥。',
      jevKeyHintUnset: '尚未配置密钥。留空保持不变；输入后将保存为新的密钥。',
      accessHint: '四个名单都留空 = 不限制。deny 名单优先于 allow：先拒绝，再检查白名单。改动保存后立即生效。',
      recallSwitchGroup: '自动召回开关',
      recallAdvancedGroup: '高级调优',
      recallAdvancedHint: '阈值与预算通常无需改动；调高相似度/分数更严格，调低召回更多。折叠不影响已填写的草稿。',
      mediaDownloadGroup: '附件下载',
      mediaStickerGroup: '表情包缓存',
      mediaGalleryGroup: '梗图库与资料',
      modelPathsGroup: '本地模型路径',
      modelPathsWarning: '修改这些路径会重启本地模型 worker（显存短暂波动）；请确认路径真实存在后再保存。',
      apiEmbeddingGroup: 'API embedding（云端向量）',
      apiEmbeddingWarning: '隐私提示：开启后，记忆、群梗、聊天归档与表情包原文会发送到下方配置的 endpoint。关闭时使用本地模型，数据不出本机。',
      apiEmbeddingKeySet: '已配置密钥',
      apiEmbeddingKeyUnset: '未配置密钥',
      apiEmbeddingKeyHintSet: '已配置密钥（密文已由宿主脱敏）。留空保持不变；输入新值会覆盖旧密钥。',
      apiEmbeddingKeyHintUnset: '尚未配置密钥。留空保持不变；输入后将保存为新的密钥。',
      listAdd: '添加一行',
      listRemove: '删除此行',
      listEmpty: '（空 = 不限制/使用默认）',
      listRowAria: '第 {n} 行',
      // Connection tab
      connectionTitle: '连接信息（只读）',
      connectionHint: '这些项在 cordis.patch.yml 修改，重载插件后生效；本页绝不写它们，避免打断正在运行的 QQ 连接。',
      connTransport: '连接方向',
      connTransportServer: 'server（NapCat 反向 WS 连入）',
      connTransportClient: 'client（插件主动连出）',
      connListenHost: '监听地址',
      connListenPort: '监听端口',
      connListenPath: 'WS 路径',
      connWsUrl: '正向 WS 地址',
      connExpectedSelfId: '期望登录 QQ 号',
      connTokenSource: '访问令牌来源',
      connTokenEnv: '环境变量 {name}',
      connTokenConfig: '配置文件字面量',
      connTokenNone: '未设置（不校验令牌）',
      napcatGuideTitle: 'NapCat 配置指引',
      napcatGuideBody: 'NapCat → 网络配置 → 新建「WebSocket 客户端」：URL 填上方监听地址+端口+路径拼出的 ws:// 地址；消息格式 array；重连间隔 5 秒；若设置了令牌，两边保持一致。保存并启用后，本页顶部徽章会变为已连接。',
      // Field labels
      field_digestIntervalMs: '群消息汇总间隔（毫秒）',
      field_digestAfterSendIntervalMs: '发送后加速汇总间隔（毫秒）',
      field_digestMaxBytes: '单次汇总最大字节数',
      field_pokeDebounceMs: '戳一戳合并窗口（毫秒）',
      field_maxMessageChars: '单条 QQ 消息最大字符数',
      field_reactionSyncEnabled: '同步表情回应',
      field_autoAcceptGroupInvites: '自动接受主人转发的群邀请',
      field_remindMissingSend: '漏发 QQ 提醒',
      field_fileSendMaxBytes: '发送文件大小上限（字节）',
      field_fileSendTimeoutMs: '文件上传超时（毫秒）',
      field_styleGateEnabled: '启用风格闸',
      field_styleMaxChars: '单条文本字数上限',
      field_styleMaxConsecutiveText: '连续文本条数上限',
      field_jevEnabled: '启用 jev 决策唤醒',
      field_jevBaseUrl: 'jev 端点 URL（完整 /systemone 端点）',
      field_jevModel: 'jev 模型名',
      field_jevKey: 'jev 密钥',
      field_jevTimeoutMs: 'jev 请求超时（毫秒）',
      field_jevScoreThreshold: 'jev 命中分数阈值',
      field_memoryMaxBytes: 'MEMORY.md 大小上限（字节）',
      field_personaPromptMaxBytes: '人格注入提示词上限（字节）',
      field_personaMaxBytes: '人格编辑大小上限（字节）',
      field_memoryPromptMaxBytes: '记忆注入提示词上限（字节）',
      field_memoryInjectEnabled: '每轮全量注入 MEMORY.md',
      field_frameworkPromptEnabled: '保留 DSH 框架系统提示层（仅总控）',
      field_allowUsers: '用户白名单',
      field_allowGroups: '群白名单',
      field_denyUsers: '用户黑名单',
      field_denyGroups: '群黑名单',
      field_autoMemoryRecallEnabled: '自动记忆召回',
      field_autoMemoryRecallSlangEnabled: '群梗参与自动召回',
      field_autoHistoryRecallEnabled: '自动历史召回',
      field_autoMemeRecallEnabled: '自动梗图召回',
      field_memeGalleryEnabled: '梗图库',
      field_historySemanticEnabled: '历史语义索引',
      field_sessionCompletionSummaryChars: '会话完成通知预览字数',
      field_autoMemoryRecallTopK: '记忆召回条数',
      field_autoMemoryRecallMinSimilarity: '记忆语义相似度下限',
      field_autoMemoryRecallMinScore: '记忆混合分下限',
      field_autoMemoryRecallMaxChars: '记忆召回块字符预算',
      field_autoMemoryRecallTimeoutMs: '记忆召回等待（毫秒）',
      field_autoMemoryRecallSlangTopK: '群梗优先槽位',
      field_autoMemoryRecallSlangMinSimilarity: '群梗语义相似度下限',
      field_autoMemoryRecallSlangMinScore: '群梗混合分下限',
      field_autoHistoryRecallTopK: '历史召回条数',
      field_autoHistoryRecallMinSimilarity: '历史语义相似度下限',
      field_autoHistoryRecallMinScore: '历史混合分下限',
      field_autoHistoryRecallMaxChars: '历史召回块字符预算',
      field_autoMemeRecallTopK: '梗图召回张数',
      field_autoMemeRecallMaxChars: '梗图召回块字符预算',
      field_autoMemeRecallTimeoutMs: '梗图召回等待（毫秒）',
      field_autoMemeRecallImageMinScore: '以图搜图分数下限',
      field_autoMemeRecallTextMinScore: '以文搜图分数下限',
      field_mediaDownload: '下载 QQ 附件',
      field_mediaDownloadAmbient: '预下载未 @ 消息附件',
      field_mediaMaxBytes: '单个附件大小上限（字节）',
      field_mediaTimeoutMs: '附件下载超时（毫秒）',
      field_stickerDir: '表情包缓存目录',
      field_stickerMaxBytes: '单个表情包大小上限（字节）',
      field_stickerMaxCount: '表情包缓存数量上限',
      field_memeGalleryCaptureAmbient: '收录未 @ 消息图片进梗图库',
      field_localDocsDir: '本地资料目录',
      field_localDocsFiles: '额外资料文件',
      field_slangFile: '群梗表文件',
      field_memoryEmbeddingModelDir: '记忆嵌入模型目录',
      field_stickerEmbeddingModelDir: '表情包 VL 模型目录',
      field_stickerEmbeddingPython: 'VL worker Python 路径',
      field_stickerEmbeddingIndexFile: '表情包向量索引文件',
      field_memeGalleryDir: '梗图库目录（只读）',
      field_localEmbeddingEnabled: '本地 embedding 模型',
      field_apiEmbeddingEnabled: '启用 API embedding（云端向量）',
      field_apiEmbeddingFormat: 'API 格式',
      field_apiEmbeddingBaseUrl: 'API 地址（Base URL / 端点）',
      field_apiEmbeddingModel: 'API 模型名',
      field_apiEmbeddingKey: 'API 密钥',
      field_apiEmbeddingDimensions: '向量维度',
      field_apiEmbeddingTimeoutMs: 'API 请求超时（毫秒）',
      field_apiEmbeddingBatchSize: '单批向量条数',
      // Field hints
      hint_digestIntervalMs: '未 @ 的群消息缓冲后按此间隔汇总投递。默认 300000（5 分钟）。',
      hint_digestAfterSendIntervalMs: '成功发出 QQ 消息后，下一次汇总提前到这个间隔；比常规间隔短才有效果。默认 30000。',
      hint_digestMaxBytes: '一次汇总信封的 UTF-8 字节上限，超出部分等下一轮。默认 60000。',
      hint_pokeDebounceMs: '同一发送者同一会话的连续戳一戳在窗口内合并；0 只关闭内存去抖。默认 3000。',
      hint_maxMessageChars: '外发 QQ 消息每段的最大码点数，超长自动分段。默认 1800。',
      hint_reactionSyncEnabled: '每次被唤醒时顺带刷新最近消息的表情回应（有界的 get_msg 调用，不做周期扫描）。',
      hint_autoAcceptGroupInvites: '主人私聊或单独 @ 转发的 qun.invite 卡片自动接受；关闭后仍可手动 accept_group_invite。',
      hint_remindMissingSend: '一轮结束却没有成功发 QQ 时补一条提醒；提醒轮不再触发提醒，不影响其它会话。',
      hint_fileSendMaxBytes: 'qq_chat send_file 接受的本地文件大小上限。默认 104857600（100 MiB）。',
      hint_fileSendTimeoutMs: '文件上传 RPC 超时；上传远慢于普通文本。默认 120000。',
      hint_styleGateEnabled: '默认关闭；开启后恢复可选的字数/连发硬闸。',
      hint_styleMaxChars: '豁免 URL 和文件路径后的计数上限，20–200。默认 40。',
      hint_styleMaxConsecutiveText: '同一会话连续文本条数上限，1–10；纯表情包和文件不计。默认 3。',
      hint_jevEnabled: '总开关，默认关闭。关闭 = 现状：群摘要按节奏直接唤醒 LLM；开启 = 每次都先用 jev 判断这段摘要是否值得回复，命中才唤醒 LLM，未命中不唤醒。',
      hint_jevBaseUrl: 'Workspace 专属主机上的完整 /systemone 端点 URL（例如 https://<workspace>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone），不要只填主机或 /v1 前缀。',
      hint_jevModel: 'jev 决策模型名，例如 decision-model。',
      hint_jevKey: '写入后由宿主保存并脱敏，读回时只显示是否已配置；控件留空保持不变（不会清空旧密钥），输入新值才会覆盖。',
      hint_jevTimeoutMs: '单次 jev 判断请求的超时时间（毫秒），范围 1000–120000。默认 10000。',
      hint_jevScoreThreshold: '命中分数阈值，范围 0–1，可填小数（如 0.65）。分数越高越保守，越少唤醒 LLM。默认 0.5。',
      hint_memoryMaxBytes: '记忆工具与工作区编辑接受的 MEMORY.md 字节上限；不控制系统提示注入量。默认 262144。',
      hint_personaPromptMaxBytes: '渲染进系统提示的人格前缀字节上限。默认 8192。',
      hint_personaMaxBytes: 'qq_persona 编辑与镜像文件接受的人格字节上限。默认 65536。',
      hint_memoryPromptMaxBytes: 'MEMORY.md 注入系统提示的字节上限。默认 8192。',
      hint_memoryInjectEnabled: '默认关闭：不把整份 MEMORY.md 塞进系统提示，靠每轮自动召回（autoMemoryRecall*）按需取记忆片段；手动 qq_memory read/search 和发送前思考侧召回不受影响。开启后恢复旧行为：每轮把受 memoryPromptMaxBytes 限制的 MEMORY.md 全量区块按上方记忆模板追加到操作提示词末尾（模板留空仍不渲染）。保存后即时生效，无需重载。新版本起默认关闭。',
      hint_frameworkPromptEnabled: '默认开启（保留现状）：总控照常收到 DSH 框架自带的整层系统提示。关闭后仅对总控撤回全部框架提示段（只留总控自己的人格前缀与操作提示词），并清空/抑制运行时上下文（含 cwd 工作目录）；三类框架 user 注入（技能目录、时间、AGENTS.md）同样关闭，不补偿任何规则文本；工具定义（schema，skill 等仍可调用）与必需的 cwd 工作目录上下文保留；其他 DSH 会话和 agent 完全不受影响。保存后即时生效，无需重载。',
      hint_allowUsers: '非空时只有这些 QQ 号能触达总控。',
      hint_allowGroups: '非空时只有这些群的消息能触达总控。',
      hint_denyUsers: '这些 QQ 号始终被忽略，优先于白名单。',
      hint_denyGroups: '这些群始终被忽略，优先于白名单。',
      hint_autoMemoryRecallEnabled: '每次正常 QQ 唤醒自动召回高置信记忆片段；无命中不注入，纯本地。',
      hint_autoMemoryRecallSlangEnabled: '允许群梗表参与自动召回；关闭不影响 MEMORY.md 召回。',
      hint_autoHistoryRecallEnabled: '自动召回聊天归档里的高置信旧消息；与记忆召回相互独立。',
      hint_autoMemeRecallEnabled: '被 @ 唤醒时按图/文相似度召回见过的梗图，仅作参考不自动发送。',
      hint_memeGalleryEnabled: '收录 QQ 图片进独立梗图库并启用图文召回与 qq_meme 工具。',
      hint_historySemanticEnabled: '为全量聊天归档建本地语义索引；后台回填，不改写源归档。',
      hint_sessionCompletionSummaryChars: '普通会话完成通知里最新回复预览的最大码点数。默认 600。',
      hint_autoMemoryRecallTopK: '每次唤醒最多注入的记忆命中数（1–5）。默认 3。',
      hint_autoMemoryRecallMinSimilarity: '记忆召回语义余弦下限，与混合分需同时通过。默认 0.55。',
      hint_autoMemoryRecallMinScore: '记忆召回混合分下限（0.85*语义+0.15*关键词）。默认 0.5。',
      hint_autoMemoryRecallMaxChars: '整块自动召回的字符预算，放不下的命中整条省略。默认 1600。',
      hint_autoMemoryRecallTimeoutMs: '唤醒等待召回的最长时间，超时放行不阻塞回复。默认 3000。',
      hint_autoMemoryRecallSlangTopK: '为合格群梗命中预留的优先槽位（1–2），总数不变。默认 1。',
      hint_autoMemoryRecallSlangMinSimilarity: '群梗专属语义下限。默认 0.45。',
      hint_autoMemoryRecallSlangMinScore: '群梗专属混合分下限（精确词条 lexical 满分）。默认 0.5。',
      hint_autoHistoryRecallTopK: '每次唤醒最多注入的归档命中数（1–5）。默认 2。',
      hint_autoHistoryRecallMinSimilarity: '历史召回语义余弦下限。默认 0.58。',
      hint_autoHistoryRecallMinScore: '历史召回混合分下限。默认 0.55。',
      hint_autoHistoryRecallMaxChars: '历史召回块字符预算，超长命中截断。默认 1600。',
      hint_autoMemeRecallTopK: '自动梗图召回最多注入的不同图片数（1–5）。默认 2。',
      hint_autoMemeRecallMaxChars: '梗图召回块字符预算。默认 1600。',
      hint_autoMemeRecallTimeoutMs: '梗图召回等待预算（含共享 worker 预热）。默认 15000。',
      hint_autoMemeRecallImageMinScore: '收到图片时以图搜图的最低分。默认 0.78。',
      hint_autoMemeRecallTextMinScore: '按消息文本搜图的最低分。默认 0.50。',
      hint_mediaDownload: '被 @ 消息的图片/文件自动下载。',
      hint_mediaDownloadAmbient: '未 @ 群消息的附件也预下载；关闭则留给 qq_media 按需取。',
      hint_mediaMaxBytes: '单个下载附件的字节上限。默认 52428800（50 MiB）。',
      hint_mediaTimeoutMs: '单个附件下载超时。默认 30000。',
      hint_stickerDir: '相对总控工作区或绝对路径；修改会把旧缓存自动搬过去。默认 .qq-stickers。',
      hint_stickerMaxBytes: '缓存与发送单个表情包的字节上限。默认 8388608（8 MiB）。',
      hint_stickerMaxCount: '缓存保留的表情包数量上限。默认 200。',
      hint_memeGalleryCaptureAmbient: '未 @ 群消息里的图片也下载并索引进梗图库；只针对图片。',
      hint_localDocsDir: 'qq_local_docs 按需检索的资料目录（相对工作区或绝对路径），不进提示词。默认「资料」。',
      hint_localDocsFiles: '随资料目录一起索引的额外文件列表。默认包含 群梗摘录.md。',
      hint_slangFile: '群梗 Markdown 表文件（词条/含义两列）；留空关闭群梗源。默认 群梗摘录.md。',
      hint_memoryEmbeddingModelDir: '量化 ONNX 嵌入模型目录，须已存在完整文件；离线运行不下载。',
      hint_stickerEmbeddingModelDir: 'Qwen3-VL-Embedding-2B 本地完整 checkpoint 目录；worker 离线不下载。',
      hint_stickerEmbeddingPython: 'VL worker 的 Python/venv 解释器路径；不可用时表情包增删发不受影响。',
      hint_stickerEmbeddingIndexFile: '表情包向量 JSON 缓存；缺失会在下次搜索时重建。',
      hint_memeGalleryDir: '梗图库根目录（images/ + gallery.json + 向量索引）。在 cordis.patch.yml 修改，重载生效。',
      hint_localEmbeddingEnabled: '本地 embedding 模型总开关（默认开启）。关闭后不加载本地模型：BGE 文本塔与本地 Qwen 多模态 worker 都不再加载/使用；与云端开关同时关闭时，语义检索与自动召回整体禁用（qq_memory search 返回禁用提示，自动召回与发送前召回静默跳过，表情包/梗图搜索为空）。',
      hint_apiEmbeddingEnabled: '总开关：关闭 = 使用本地模型（当前默认）；开启 = 记忆、群梗、聊天归档与表情包原文改发往云端 embedding endpoint，本地模型 worker 不再预热。',
      hint_apiEmbeddingFormat: 'openai：OpenAI 兼容的 /embeddings 接口（baseUrl 填 …/v1 或 …/compatible-mode/v1）。dashscope：DashScope 多模态 embedding 接口（baseUrl 填完整 multimodal-embedding 端点）。',
      hint_apiEmbeddingBaseUrl: 'openai 格式填 …/v1 或 …/compatible-mode/v1（请求会拼成 <baseUrl>/embeddings）；dashscope 格式填完整 multimodal-embedding 端点。',
      hint_apiEmbeddingModel: '模型名，例如 text-embedding-v4、multimodal-embedding-v1、jina-clip-v2。',
      hint_apiEmbeddingKey: '写入后由宿主保存并脱敏，读回时只显示是否已配置；控件留空保持不变（不会清空旧密钥），输入新值才会覆盖。',
      hint_apiEmbeddingDimensions: '明确指定向量维度；0 = 不指定，由模型决定（自动）。范围 0–4096。',
      hint_apiEmbeddingTimeoutMs: '单次 embedding 请求的超时时间（毫秒），范围 1000–120000。默认 30000。',
      hint_apiEmbeddingBatchSize: '每次请求最多送入的条数，范围 1–2048。默认 16。',
    }

    const en = {
      title: 'QQ supervisor',
      description: 'A nine-tab settings console: overview with a setup guide, persona, prompts & memory, QQ behavior, access, recall & search, media & stickers, workspace, and connection info. Live-editable fields apply from the next model step; read-only fields change in cordis.patch.yml with a plugin reload.',
      personaSection: 'Persona prompts',
      presetLabel: 'Persona preset',
      presetHint: 'Choose the persona slot that is active. Each built-in preset and Custom has its own prompt, editable here.',
      presetDefault: 'Default supervisor',
      presetWhaleTsundere: 'Whale girl · Xiaoyu (tsundere)',
      presetWhaleLive: 'Whale girl · Xiaoyu (natural)',
      presetWhaleMusume: 'Whale girl · Deep-sea maid',
      presetCustom: 'Custom',
      presetDefaultDesc: 'Neutral and reliable, with no role-play voice.',
      presetWhaleTsundereDesc: 'Clingy and protective, sharp-tongued but sweet; clever and lazy, never admits to being chubby.',
      presetWhaleLiveDesc: 'Aim to sound human first: short lines, moody, sharp-tongued, and allergic to AI-speak.',
      presetWhaleMusumeDesc: 'A blue-and-white whale girl from the deep data sea: gentle, playful, tsundere and dependable.',
      presetCustomDesc: 'An independent custom slot that uses the text below.',
      promptLabel: 'Prompt for the selected slot',
      promptHint: 'This edits only the selected slot. Switching presets shows that slot\'s own text; unsaved edits to other slots are saved with this save.',
      promptPlaceholder: 'e.g. You are ...',
      promptEmpty: 'The persona prompt cannot be empty. Enter text or choose another preset.',
      operatingSection: 'Operating prompt',
      operatingHint: 'Rendered after the persona and defines duties, how to use tools, and channel boundaries. Keep the key rules; a blank value falls back to the built-in default.',
      operatingEmpty: 'The operating prompt cannot be empty.',
      memorySection: 'Memory prompt',
      memoryHint: 'Template that wraps the current MEMORY.md content in the system prompt. Use {{memory}} where the memory text goes; without the token memory is appended; leave blank to disable the memory section.',
      stickerSection: 'Sticker cache',
      stickerDirLabel: 'Cache directory',
      stickerDirHint: 'Stickers are stored here (relative to the supervisor workspace, or an absolute path). Changing it automatically moves the old cache into the new directory. Send with the sticker parameter of qq_chat.',
      stickerDirEmpty: 'The sticker cache directory cannot be empty.',
      remindSection: 'QQ reply reminder',
      remindLabel: 'Remind once when a completed turn did not send to QQ',
      remindHint: 'Applies only to plugin-delivered QQ messages, digests and notices to the QQ supervisor. The reminder turn never triggers another reminder; other sessions and scheduled prompts are unaffected. On by default; saving takes effect immediately.',
      workspaceSection: 'Workspace',
      workspaceHint: 'View, create and edit text files in the supervisor workspace here. Saving MEMORY.md refreshes memory immediately; saving PERSONA.md writes the text back to the active persona slot; other files are ordinary text files.',
      workspaceRootLabel: 'Workspace root',
      workspaceRootHint: 'Switching directories migrates MEMORY.md, PERSONA.md, media files and the sticker cache with it; other project files stay put. The target directory must already exist. A new QQ supervisor session is created there with a copy of the old session\'s completed history, and other old QQ supervisor sessions are archived automatically (recoverable from Archive).',
      workspaceRootPlaceholder: 'e.g. C:\\Users\\you\\Q-dsh-workspace',
      workspaceRelocate: 'Migrate and start new session',
      workspaceRelocating: 'Migrating…',
      workspaceRelocated: 'Workspace switched and files migrated. The new QQ supervisor session is active; the old session remains in its original workspace.',
      workspaceRelocatedHistory: 'Workspace switched and files migrated. The old session’s history was copied into the new QQ supervisor session.',
      workspaceRelocatedHistoryArchived: 'Workspace switched and files migrated. The old session’s history was copied into the new QQ supervisor session; other old QQ supervisor sessions were archived automatically (recoverable from Archive).',
      workspaceBusy: 'The supervisor is handling a message. Wait for this turn to finish before switching workspace.',
      workspaceFilesLabel: 'Workspace files',
      workspaceFilesHint: 'Files in the current workspace. Binary files such as images are marked not editable but remain visible here.',
      workspaceNoFiles: 'The workspace has no files yet.',
      workspaceTruncated: 'There are many files; only the first 1000 are shown.',
      workspaceFilterPlaceholder: 'Filter files by path…',
      workspaceFileFilterAria: 'Filter workspace files',
      workspaceFileSelectAria: 'Choose a workspace file',
      workspaceBinaryShort: 'not editable',
      workspaceTooLargeShort: 'too large',
      workspaceNewFileShort: 'new file',
      workspaceEditorLabel: 'Edit file',
      workspaceNoSelection: 'Choose a file above, or create one below.',
      workspaceNewLabel: 'New text file',
      workspaceNewPlaceholder: 'e.g. notes/todo.md',
      workspaceNew: 'New',
      workspaceNewHint: 'Subdirectories are allowed; the file is created when you save. Existing files are never overwritten.',
      workspaceNewDraft: 'New file draft: enter content and choose "Save file" to create it.',
      workspaceEmptyPath: 'The file path cannot be empty.',
      workspaceRootEmpty: 'The workspace directory cannot be empty.',
      workspaceBinary: 'This file is binary or not valid UTF-8 text and cannot be edited as text.',
      workspaceTooLarge: 'This file exceeds the 1 MiB text-edit limit.',
      workspaceReadFailed: 'Could not read the file.',
      workspaceUnavailable: 'Cannot reach the QQ supervisor workspace API (the plugin may not be running).',
      workspaceLoading: 'Loading workspace…',
      workspaceSave: 'Save file',
      workspaceSaving: 'Saving…',
      workspaceReload: 'Reload',
      workspaceReloaded: 'Reloaded.',
      workspaceSavedFile: 'File saved. It is used from the supervisor’s next model step.',
      workspaceSavedMemory: 'Memory saved. It is used from the next model step.',
      workspaceSavedPersona: 'Persona saved to the active slot and synced to PERSONA.md.',
      workspaceSavedNew: 'File created.',
      workspaceConflict: 'The file was changed elsewhere. Reload it before saving.',
      workspaceDirty: 'Unsaved changes.',
      workspaceDiscardConfirm: 'This file has unsaved changes. Discard them and continue?',
      workspaceSpecialMemoryHint: 'This is the memory file: saving refreshes memory immediately for the next model step.',
      workspaceSpecialPersonaHint: 'This is the persona mirror: saving writes the text back to the active persona slot in settings; it cannot be empty.',
      workspaceSpecialFileHint: 'Ordinary text file: saving writes it to disk.',
      resetSlot: 'Restore built-in text',
      resetToDefault: 'Restore default',
      resetDone: 'Restored the default. Takes effect from the next model step.',
      resetBlocked: 'Save or discard your current edits before restoring the default.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. Takes effect from the next model step.',
      saveFailed: 'Save failed. Check the value and try again.',
      readOnly: 'This deployment stores settings read-only.',
      loading: 'Loading settings…',
      unavailable: 'The QQ supervisor is not running, so its settings are unavailable right now.',
      mirrorNote: 'PERSONA.md is synced whenever the persona changes; editing it directly in the workspace also writes back to the active persona slot.',
      // Console chrome
      tabsLabel: 'QQ supervisor settings tabs',
      tabOverview: 'Overview',
      tabPersona: 'Persona',
      tabPrompts: 'Prompts',
      tabBehavior: 'Behavior',
      tabAccess: 'Access',
      tabRecall: 'Recall',
      tabMedia: 'Media',
      tabWorkspace: 'Workspace',
      tabConnection: 'Connect',
      discard: 'Discard changes',
      discarded: 'Unsaved changes on this tab were discarded.',
      invalidNumber: 'Enter a valid number.',
      invalidInteger: 'Enter a whole number.',
      invalidRange: 'Out of range: {min} – {max}.',
      invalidOption: 'Choose one of the available options.',
      fieldLocked: 'Editable after a plugin update',
      fieldLockedHint: 'This field is not live-editable in the running plugin version: the current value is shown, and it becomes editable here after updating the plugin.',
      legacyNotice: 'This Host does not publish its live-field list; editing follows the legacy live-editable set and everything else is read-only.',
      statusLoading: 'Loading status…',
      statusUnavailable: 'The status endpoint is unavailable (the plugin may be stopped or older); static information is shown below.',
      connConnected: 'OneBot connected',
      connDisconnected: 'OneBot disconnected',
      connUnknown: 'Connection unknown',
      // Overview
      overviewStatusTitle: 'Runtime status',
      overviewRefresh: 'Refresh status',
      statOnebot: 'OneBot connection',
      statSelfId: 'Logged-in QQ id',
      statWorkspace: 'Workspace',
      statPersona: 'Active persona',
      statWorker: 'Local model worker (cloud when API embedding is on)',
      statArchive: 'Archived messages',
      statBacklog: 'Pending digest messages',
      workerRunning: 'prewarming',
      workerReady: 'ready',
      workerIdle: 'not started',
      valueUnknown: '—',
      valueYes: 'yes',
      valueNo: 'no',
      guideTitle: 'First-install guide',
      guideIntro: 'Connect QQ in four steps; each finished step lights up. The checklist hides itself once everything is done.',
      guideDismiss: 'Collapse guide',
      guideExpand: 'Expand setup guide',
      guideStep1Title: 'Configure the NapCat reverse WebSocket',
      guideStep1Body: 'In NapCat network settings add a "WebSocket Client" (reverse WS) pointing at ws://127.0.0.1:6199/ws (the Connection tab shows the exact address); keep the access token consistent with the token source shown there.',
      guideStep2Title: 'Confirm the workspace',
      guideStep2Body: 'Check the root directory on the Workspace tab; use the migrate button to move it — memory and caches move along.',
      guideStep3Title: 'Pick a persona',
      guideStep3Body: 'Choose a preset on the Persona tab, or write your own character in the Custom slot.',
      guideStep4Title: 'Send a test message',
      guideStep4Body: 'From the owner QQ account, DM the bot (or @ it in a group). A reply means everything is connected.',
      guideOpenTab: 'Open',
      guideDone: 'done',
      guideTodo: 'todo',
      guideAllDone: 'All four steps are complete — the QQ supervisor is ready.',
      // Groups
      promptsBudgetGroup: 'Size limits',
      behaviorDigestGroup: 'Digests & pacing',
      behaviorSendGroup: 'Sending & reminders',
      styleGateGroup: 'Style gate (optional hard limits)',
      styleGateGroupHint: 'Off by default. When enabled, over-long text (STYLE_TOO_LONG) and consecutive-text floods (STYLE_TOO_MANY) are hard-blocked.',
      jevGroup: 'jev decision wake (cloud judgment)',
      jevWarning: 'Privacy: once enabled, the recent messages in a group digest are sent to the endpoint below for a cloud judgment on whether to reply; only a hit wakes the LLM (no hit, no wake). Off = current behavior: every digest wakes the LLM on schedule and no data is sent.',
      jevKeySet: 'key configured',
      jevKeyUnset: 'no key configured',
      jevKeyHintSet: 'A key is configured (the Host redacts it). Leave blank to keep it; type a new value to replace it.',
      jevKeyHintUnset: 'No key is configured yet. Leave blank to keep it unset; type a value to save one.',
      accessHint: 'All four lists empty = unrestricted. Deny lists win over allow lists: denial is checked first, then the allowlists. Changes apply immediately after saving.',
      recallSwitchGroup: 'Automatic recall switches',
      recallAdvancedGroup: 'Advanced tuning',
      recallAdvancedHint: 'Thresholds and budgets rarely need changes; higher similarity/score is stricter, lower recalls more. Folding keeps your drafts.',
      mediaDownloadGroup: 'Attachment downloads',
      mediaStickerGroup: 'Sticker cache',
      mediaGalleryGroup: 'Meme gallery & references',
      modelPathsGroup: 'Local model paths',
      modelPathsWarning: 'Changing these paths restarts the local model worker (brief VRAM churn); make sure the paths exist before saving.',
      apiEmbeddingGroup: 'API embedding (cloud vectors)',
      apiEmbeddingWarning: 'Privacy: once enabled, memory, group slang, chat archives and sticker originals are sent to the endpoint configured below. When disabled, local models are used and data stays on this machine.',
      apiEmbeddingKeySet: 'key configured',
      apiEmbeddingKeyUnset: 'no key configured',
      apiEmbeddingKeyHintSet: 'A key is configured (the Host redacts it). Leave blank to keep it; type a new value to replace it.',
      apiEmbeddingKeyHintUnset: 'No key is configured yet. Leave blank to keep it unset; type a value to save one.',
      listAdd: 'Add a row',
      listRemove: 'Remove this row',
      listEmpty: '(empty = unrestricted / default)',
      listRowAria: 'Row {n}',
      // Connection tab
      connectionTitle: 'Connection info (read-only)',
      connectionHint: 'These items change in cordis.patch.yml and take effect after a plugin reload; this page never writes them, so a running QQ connection is never interrupted.',
      connTransport: 'Direction',
      connTransportServer: 'server (NapCat dials in, reverse WS)',
      connTransportClient: 'client (the plugin dials out)',
      connListenHost: 'Listen host',
      connListenPort: 'Listen port',
      connListenPath: 'WS path',
      connWsUrl: 'Forward WS URL',
      connExpectedSelfId: 'Expected logged-in QQ id',
      connTokenSource: 'Access token source',
      connTokenEnv: 'environment variable {name}',
      connTokenConfig: 'literal value in config',
      connTokenNone: 'not set (token checking off)',
      napcatGuideTitle: 'NapCat setup guide',
      napcatGuideBody: 'NapCat → Network → add a "WebSocket Client": URL is the ws:// address built from the listen host + port + path above; message format array; reconnect interval 5 s; keep the token identical on both sides when one is configured. Once saved and enabled, the badge at the top of this page turns connected.',
      // Field labels
      field_digestIntervalMs: 'Group digest interval (ms)',
      field_digestAfterSendIntervalMs: 'Post-send digest interval (ms)',
      field_digestMaxBytes: 'Max bytes per digest',
      field_pokeDebounceMs: 'Poke coalescing window (ms)',
      field_maxMessageChars: 'Max characters per QQ message',
      field_reactionSyncEnabled: 'Sync reactions',
      field_autoAcceptGroupInvites: 'Auto-accept owner-forwarded group invites',
      field_remindMissingSend: 'Missing-send reminder',
      field_fileSendMaxBytes: 'Max send-file size (bytes)',
      field_fileSendTimeoutMs: 'File upload timeout (ms)',
      field_styleGateEnabled: 'Enable the style gate',
      field_styleMaxChars: 'Max characters per text',
      field_styleMaxConsecutiveText: 'Max consecutive texts',
      field_jevEnabled: 'Enable jev decision wake',
      field_jevBaseUrl: 'jev endpoint URL (full /systemone endpoint)',
      field_jevModel: 'jev model',
      field_jevKey: 'jev key',
      field_jevTimeoutMs: 'jev request timeout (ms)',
      field_jevScoreThreshold: 'jev hit-score threshold',
      field_memoryMaxBytes: 'MEMORY.md size limit (bytes)',
      field_personaPromptMaxBytes: 'Injected persona limit (bytes)',
      field_personaMaxBytes: 'Persona edit size limit (bytes)',
      field_memoryPromptMaxBytes: 'Injected memory limit (bytes)',
      field_memoryInjectEnabled: 'Inject full MEMORY.md every turn',
      field_frameworkPromptEnabled: 'Keep the DSH framework system-prompt layer (supervisor only)',
      field_allowUsers: 'User allowlist',
      field_allowGroups: 'Group allowlist',
      field_denyUsers: 'User denylist',
      field_denyGroups: 'Group denylist',
      field_autoMemoryRecallEnabled: 'Automatic memory recall',
      field_autoMemoryRecallSlangEnabled: 'Slang joins automatic recall',
      field_autoHistoryRecallEnabled: 'Automatic history recall',
      field_autoMemeRecallEnabled: 'Automatic meme recall',
      field_memeGalleryEnabled: 'Meme gallery',
      field_historySemanticEnabled: 'History semantic index',
      field_sessionCompletionSummaryChars: 'Completion notice preview chars',
      field_autoMemoryRecallTopK: 'Memory recall hits',
      field_autoMemoryRecallMinSimilarity: 'Memory semantic floor',
      field_autoMemoryRecallMinScore: 'Memory hybrid-score floor',
      field_autoMemoryRecallMaxChars: 'Memory recall char budget',
      field_autoMemoryRecallTimeoutMs: 'Memory recall wait (ms)',
      field_autoMemoryRecallSlangTopK: 'Reserved slang slots',
      field_autoMemoryRecallSlangMinSimilarity: 'Slang semantic floor',
      field_autoMemoryRecallSlangMinScore: 'Slang hybrid-score floor',
      field_autoHistoryRecallTopK: 'History recall hits',
      field_autoHistoryRecallMinSimilarity: 'History semantic floor',
      field_autoHistoryRecallMinScore: 'History hybrid-score floor',
      field_autoHistoryRecallMaxChars: 'History recall char budget',
      field_autoMemeRecallTopK: 'Meme recall images',
      field_autoMemeRecallMaxChars: 'Meme recall char budget',
      field_autoMemeRecallTimeoutMs: 'Meme recall wait (ms)',
      field_autoMemeRecallImageMinScore: 'Image-to-image score floor',
      field_autoMemeRecallTextMinScore: 'Text-to-image score floor',
      field_mediaDownload: 'Download QQ attachments',
      field_mediaDownloadAmbient: 'Pre-download un-addressed attachments',
      field_mediaMaxBytes: 'Max attachment size (bytes)',
      field_mediaTimeoutMs: 'Attachment download timeout (ms)',
      field_stickerDir: 'Sticker cache directory',
      field_stickerMaxBytes: 'Max sticker size (bytes)',
      field_stickerMaxCount: 'Sticker cache count limit',
      field_memeGalleryCaptureAmbient: 'Capture un-addressed images into the gallery',
      field_localDocsDir: 'Local reference directory',
      field_localDocsFiles: 'Extra reference files',
      field_slangFile: 'Group-slang table file',
      field_memoryEmbeddingModelDir: 'Memory embedding model dir',
      field_stickerEmbeddingModelDir: 'Sticker VL model dir',
      field_stickerEmbeddingPython: 'VL worker Python path',
      field_stickerEmbeddingIndexFile: 'Sticker vector index file',
      field_memeGalleryDir: 'Meme gallery dir (read-only)',
      field_localEmbeddingEnabled: 'Local embedding models',
      field_apiEmbeddingEnabled: 'Enable API embedding (cloud vectors)',
      field_apiEmbeddingFormat: 'API format',
      field_apiEmbeddingBaseUrl: 'Endpoint (base URL / full URL)',
      field_apiEmbeddingModel: 'API model',
      field_apiEmbeddingKey: 'API key',
      field_apiEmbeddingDimensions: 'Vector dimensions',
      field_apiEmbeddingTimeoutMs: 'API request timeout (ms)',
      field_apiEmbeddingBatchSize: 'Embedding batch size',
      // Field hints
      hint_digestIntervalMs: 'Buffered non-@ group messages are delivered as one digest at this interval. Default 300000 (5 min).',
      hint_digestAfterSendIntervalMs: 'After a successful QQ send the next digest comes forward to this interval; only shorter than the regular interval has an effect. Default 30000.',
      hint_digestMaxBytes: 'UTF-8 byte cap of one digest envelope; the rest waits for the next tick. Default 60000.',
      hint_pokeDebounceMs: 'Repeated pokes from one sender in one chat coalesce inside this window; 0 disables only the in-memory debounce. Default 3000.',
      hint_maxMessageChars: 'Maximum code points per outgoing QQ message part; longer text is split. Default 1800.',
      hint_reactionSyncEnabled: 'Each addressed wake also refreshes reactions on recent messages (bounded get_msg calls, never a periodic scan).',
      hint_autoAcceptGroupInvites: 'Owner-forwarded qun.invite cards (private or owner-only @) are accepted automatically; manual accept_group_invite stays available when off.',
      hint_remindMissingSend: 'Queue one reminder when a turn ends without a confirmed QQ send; the reminder turn never re-triggers, other sessions unaffected.',
      hint_fileSendMaxBytes: 'Local file size cap accepted by qq_chat send_file. Default 104857600 (100 MiB).',
      hint_fileSendTimeoutMs: 'Timeout for send_file upload RPCs; uploads run much longer than text. Default 120000.',
      hint_styleGateEnabled: 'Off by default; enabling restores the optional length/consecutive hard gate.',
      hint_styleMaxChars: 'Counted limit after exempting URLs and file paths, 20–200. Default 40.',
      hint_styleMaxConsecutiveText: 'Consecutive text sends per chat, 1–10; pure stickers and files do not count. Default 3.',
      hint_jevEnabled: 'Master switch, off by default. Off = current behavior: each group digest wakes the LLM on schedule. On = jev first judges whether the digest deserves a reply; only a hit wakes the LLM, no hit means no wake.',
      hint_jevBaseUrl: 'The full /systemone endpoint URL on your workspace-dedicated host (e.g. https://<workspace>.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone), not just the host or the /v1 prefix.',
      hint_jevModel: 'jev decision model id, e.g. decision-model.',
      hint_jevKey: 'Stored by the Host and redacted on read; the control only reports whether one is set. Leave blank to keep the stored key (never clears it); type a new value to replace it.',
      hint_jevTimeoutMs: 'Timeout of one jev judgment request in milliseconds, 1000–120000. Default 10000.',
      hint_jevScoreThreshold: 'Hit-score threshold, 0–1, decimals allowed (e.g. 0.65). Higher is more conservative and wakes the LLM less often. Default 0.5.',
      hint_memoryMaxBytes: 'MEMORY.md byte cap accepted by memory tools and workspace edits; does not control prompt injection. Default 262144.',
      hint_personaPromptMaxBytes: 'Byte cap of the persona prefix rendered into the system prompt. Default 8192.',
      hint_personaMaxBytes: 'Byte cap accepted by qq_persona edits and the mirror file. Default 65536.',
      hint_memoryPromptMaxBytes: 'Byte cap of MEMORY.md included in the system prompt. Default 8192.',
      hint_memoryInjectEnabled: 'Off by default: the whole MEMORY.md is not injected into the system prompt; memory comes from automatic recall (autoMemoryRecall*) on demand, and manual qq_memory read/search plus thought-side send recall are unaffected. On restores the previous behavior: each turn appends the whole MEMORY.md block (bounded by memoryPromptMaxBytes) through the memory template above; a blank template still renders nothing. Applies immediately on save, no reload. Off by default since the new version.',
      hint_frameworkPromptEnabled: 'On by default (keeps the current behavior): the supervisor receives the whole DSH framework system-prompt layer as before. Off withdraws the entire framework prompt layer for the supervisor only (only its own persona prefix and operating prompt remain) and suppresses/clears runtime contexts (including cwd). The three DSH framework user injections (skill catalog, time context, AGENTS.md) are likewise turned off for the supervisor; no compensating rule text is added. Tool schemas (skill and other tools stay callable) and the required working-directory (cwd) runtime context are kept. Other DSH sessions and agents are unaffected. Applies immediately on save, no reload.',
      hint_allowUsers: 'When non-empty, only these QQ user ids reach the supervisor.',
      hint_allowGroups: 'When non-empty, only these groups reach the supervisor.',
      hint_denyUsers: 'These QQ user ids are always ignored; wins over the allowlist.',
      hint_denyGroups: 'These groups are always ignored; wins over the allowlist.',
      hint_autoMemoryRecallEnabled: 'Each normal QQ wake recalls high-confidence local memory snippets; no hits means nothing injected, fully local.',
      hint_autoMemoryRecallSlangEnabled: 'Let the group-slang source join automatic recall; MEMORY.md recall is unaffected when off.',
      hint_autoHistoryRecallEnabled: 'Recall high-confidence old archive messages on each normal wake; independent of memory recall.',
      hint_autoMemeRecallEnabled: 'On addressed wakes recall seen memes by image/text similarity; reference-only, never auto-sent.',
      hint_memeGalleryEnabled: 'Capture QQ images into the independent meme gallery and enable image/text recall plus the qq_meme tool.',
      hint_historySemanticEnabled: 'Build a local semantic index over the full chat archive; background backfill, the source archive is untouched.',
      hint_sessionCompletionSummaryChars: 'Max code points of the latest-reply preview in a session-completion notice. Default 600.',
      hint_autoMemoryRecallTopK: 'Maximum memory hits injected per wake (1–5). Default 3.',
      hint_autoMemoryRecallMinSimilarity: 'Semantic cosine floor for memory recall; must pass together with the hybrid score. Default 0.55.',
      hint_autoMemoryRecallMinScore: 'Hybrid-score floor (0.85*semantic + 0.15*keyword). Default 0.5.',
      hint_autoMemoryRecallMaxChars: 'Character budget of the whole recall block; hits that do not fit are omitted whole. Default 1600.',
      hint_autoMemoryRecallTimeoutMs: 'Longest a wake waits for recall; timeouts fail open and never block the reply. Default 3000.',
      hint_autoMemoryRecallSlangTopK: 'Preferred slots reserved for qualified slang hits (1–2); the total is unchanged. Default 1.',
      hint_autoMemoryRecallSlangMinSimilarity: 'Slang-only semantic floor. Default 0.45.',
      hint_autoMemoryRecallSlangMinScore: 'Slang-only hybrid-score floor (exact terms earn full lexical). Default 0.5.',
      hint_autoHistoryRecallTopK: 'Maximum archive hits injected per wake (1–5). Default 2.',
      hint_autoHistoryRecallMinSimilarity: 'Semantic cosine floor for history recall. Default 0.58.',
      hint_autoHistoryRecallMinScore: 'Hybrid-score floor for history recall. Default 0.55.',
      hint_autoHistoryRecallMaxChars: 'Character budget of the history recall block; long hits are clipped. Default 1600.',
      hint_autoMemeRecallTopK: 'Maximum distinct meme images injected (1–5). Default 2.',
      hint_autoMemeRecallMaxChars: 'Character budget of the meme recall block. Default 1600.',
      hint_autoMemeRecallTimeoutMs: 'Wait budget including shared-worker prewarm. Default 15000.',
      hint_autoMemeRecallImageMinScore: 'Minimum image-to-image score for a received image. Default 0.78.',
      hint_autoMemeRecallTextMinScore: 'Minimum text-to-image score from message text. Default 0.50.',
      hint_mediaDownload: 'Images/files in addressed messages download automatically.',
      hint_mediaDownloadAmbient: 'Also pre-download attachments in un-addressed group messages; off keeps them pending for qq_media.',
      hint_mediaMaxBytes: 'Byte cap for one downloaded attachment. Default 52428800 (50 MiB).',
      hint_mediaTimeoutMs: 'Timeout for one attachment download. Default 30000.',
      hint_stickerDir: 'Relative to the supervisor workspace, or absolute; changing it moves the old cache. Default .qq-stickers.',
      hint_stickerMaxBytes: 'Byte cap for one cached or sent sticker. Default 8388608 (8 MiB).',
      hint_stickerMaxCount: 'Maximum stickers kept in the cache. Default 200.',
      hint_memeGalleryCaptureAmbient: 'Also download/index images from un-addressed group messages; images only.',
      hint_localDocsDir: 'Directory searched on demand by qq_local_docs (relative or absolute); never injected into prompts. Default 资料.',
      hint_localDocsFiles: 'Extra individual files indexed alongside the directory. Default includes 群梗摘录.md.',
      hint_slangFile: 'Group-slang Markdown table (词条/含义 columns); blank disables the slang source. Default 群梗摘录.md.',
      hint_memoryEmbeddingModelDir: 'Quantized ONNX embedding model directory; must already exist complete, offline, nothing downloaded.',
      hint_stickerEmbeddingModelDir: 'Complete local Qwen3-VL-Embedding-2B checkpoint; the worker is offline and never downloads.',
      hint_stickerEmbeddingPython: 'Python/venv interpreter for the VL worker; sticker list/save/remove keep working when unavailable.',
      hint_stickerEmbeddingIndexFile: 'JSON vector cache; missing vectors rebuild on the next search.',
      hint_memeGalleryDir: 'Gallery root (images/ + gallery.json + vector index). Change in cordis.patch.yml; reload to apply.',
      hint_localEmbeddingEnabled: 'Master switch for the local embedding models (on by default). When off, no local model is loaded: the BGE text tower and the local Qwen multimodal worker are neither loaded nor used. With the cloud switch also off, semantic search and recall are disabled entirely (qq_memory search returns an explicit disabled error, automatic recall and send-recall skip silently, sticker/meme search return empty).',
      hint_apiEmbeddingEnabled: 'Master switch: off = local models (current default); on = memory, group slang, chat archives and sticker originals go to a cloud embedding endpoint and the local model worker no longer prewarms.',
      hint_apiEmbeddingFormat: 'openai: OpenAI-compatible /embeddings API (baseUrl is …/v1 or …/compatible-mode/v1). dashscope: DashScope multimodal embedding API (baseUrl is the full multimodal-embedding endpoint).',
      hint_apiEmbeddingBaseUrl: 'For openai, …/v1 or …/compatible-mode/v1 (requests go to <baseUrl>/embeddings); for dashscope, the full multimodal-embedding endpoint.',
      hint_apiEmbeddingModel: 'Model id, e.g. text-embedding-v4, multimodal-embedding-v1, jina-clip-v2.',
      hint_apiEmbeddingKey: 'Stored by the Host and redacted on read; the control only reports whether one is set. Leave blank to keep the stored key (never clears it); type a new value to replace it.',
      hint_apiEmbeddingDimensions: 'Explicit vector dimensions; 0 = unspecified (auto, decided by the model). Range 0–4096.',
      hint_apiEmbeddingTimeoutMs: 'Timeout of one embedding request in milliseconds, 1000–120000. Default 30000.',
      hint_apiEmbeddingBatchSize: 'Maximum inputs per request, 1–2048. Default 16.',
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '760px', boxSizing: 'border-box' },
      header: { display: 'flex', flexDirection: 'column', gap: '6px' },
      headingRow: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      heading: { margin: 0, fontSize: '20px', lineHeight: '28px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      description: { margin: 0, fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
      card: {
        display: 'flex', flexDirection: 'column', gap: '18px', padding: '20px', boxSizing: 'border-box',
        border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-xl, 12px)',
        background: 'var(--dsw-alias-bg-module-platform, transparent)',
      },
      section: { display: 'flex', flexDirection: 'column', gap: '14px' },
      sectionHeading: {
        margin: 0, paddingTop: '18px', borderTop: '0.5px solid var(--dsw-alias-border-l2)',
        fontSize: '15px', lineHeight: '22px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)',
      },
      firstSectionHeading: { margin: 0, fontSize: '15px', lineHeight: '22px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      field: { display: 'flex', flexDirection: 'column', gap: '8px' },
      label: { fontSize: '13px', lineHeight: '20px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      hint: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      select: {
        boxSizing: 'border-box', width: '100%', maxWidth: '420px', height: '36px', padding: '0 10px',
        borderRadius: 'var(--dsw-radius-md, 8px)', border: '0.5px solid var(--dsw-alias-border-l3)',
        background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'var(--dsw-alias-label-primary)',
        fontSize: '14px', fontFamily: 'inherit',
      },
      input: {
        boxSizing: 'border-box', width: '100%', maxWidth: '520px', height: '36px', padding: '0 10px',
        borderRadius: 'var(--dsw-radius-md, 8px)', border: '0.5px solid var(--dsw-alias-border-l3)',
        background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'var(--dsw-alias-label-primary)',
        fontSize: '14px', fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)',
      },
      textarea: {
        boxSizing: 'border-box', width: '100%', minHeight: '220px', padding: '10px 12px',
        borderRadius: 'var(--dsw-radius-md, 8px)', border: '0.5px solid var(--dsw-alias-border-l3)',
        background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px', lineHeight: '1.6', resize: 'vertical',
        fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)',
      },
      textareaTall: { minHeight: '320px' },
      textareaShort: { minHeight: '120px' },
      row: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      fileSelect: {
        boxSizing: 'border-box', width: '100%', maxWidth: '100%', minHeight: '120px', padding: '6px',
        borderRadius: 'var(--dsw-radius-md, 8px)', border: '0.5px solid var(--dsw-alias-border-l3)',
        background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px', fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)',
      },
      secondaryButton: {
        height: '32px', padding: '0 14px', borderRadius: 'var(--dsw-radius-md, 8px)',
        border: '0.5px solid var(--dsw-alias-border-l3)', background: 'var(--dsw-alias-bg-layer-2, transparent)',
        color: 'var(--dsw-alias-label-primary)', fontSize: '13px', cursor: 'pointer', fontFamily: 'inherit',
        whiteSpace: 'nowrap',
      },
      inlineAction: {
        alignSelf: 'flex-start', padding: 0, border: 'none', background: 'none',
        color: 'var(--dsw-alias-state-business-primary)', fontSize: '12px', lineHeight: '18px',
        cursor: 'pointer', fontFamily: 'inherit',
      },
      actions: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', paddingTop: '18px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
      save: {
        height: '32px', padding: '0 16px', borderRadius: 'var(--dsw-radius-md, 8px)', border: 'none',
        background: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-label-primary-foreground, #fff)',
        fontSize: '14px', cursor: 'pointer', fontFamily: 'inherit',
      },
      disabled: { opacity: 0.45, cursor: 'default' },
      saved: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-success-primary)' },
      error: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)' },
      warning: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-warn-primary)' },
      note: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      // Copied DeveloperToolsRow layout: title + description left, switch right.
      switchRow: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '24px',
        padding: '12px 0', borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
      },
      switchRowText: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
      switchRowTitle: { fontSize: '14px', lineHeight: '20px', color: 'var(--dsw-alias-label-primary)' },
      switchRowDesc: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      // Number/text field grid inside groups.
      fieldGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '14px 16px' },
      compactInput: {
        boxSizing: 'border-box', width: '100%', height: '34px', padding: '0 12px',
        border: '0.5px solid var(--dsw-alias-border-l3)', borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-layer-2, transparent)', font: 'inherit', fontSize: '13px', lineHeight: 1.5,
        color: 'var(--dsw-alias-label-primary)', fontFamily: 'inherit',
      },
      // Status cards & badges
      statGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '10px' },
      statCard: {
        display: 'flex', flexDirection: 'column', gap: '4px', padding: '12px',
        border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-layer-1, transparent)', minWidth: 0,
      },
      statLabel: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      statValue: {
        fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-primary)',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      },
      badge: {
        display: 'inline-flex', alignItems: 'center', gap: '6px', height: '24px', padding: '0 10px',
        borderRadius: '999px', fontSize: '12px', lineHeight: '18px',
        background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'var(--dsw-alias-label-secondary)',
      },
      badgeDot: { width: '8px', height: '8px', borderRadius: '50%', flex: '0 0 auto' },
      lockedTag: {
        display: 'inline-flex', alignItems: 'center', height: '20px', padding: '0 8px',
        borderRadius: '999px', fontSize: '11px', lineHeight: '16px',
        background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'var(--dsw-alias-label-tertiary)',
        whiteSpace: 'nowrap',
      },
      readOnlyValue: {
        boxSizing: 'border-box', minHeight: '34px', display: 'flex', alignItems: 'center', padding: '6px 12px',
        border: '0.5px dashed var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-md, 8px)',
        fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)',
        fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)',
        wordBreak: 'break-all', whiteSpace: 'pre-wrap',
      },
      // Guide checklist
      guideCard: {
        display: 'flex', flexDirection: 'column', gap: '10px', padding: '16px',
        border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: 'var(--dsw-radius-lg, 10px)',
        background: 'var(--dsw-alias-bg-layer-1, transparent)',
      },
      guideHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
      guideStep: { display: 'flex', alignItems: 'flex-start', gap: '10px' },
      guideMark: {
        boxSizing: 'border-box', flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: '20px', height: '20px', marginTop: '1px', borderRadius: '50%', fontSize: '12px', lineHeight: '20px',
      },
      guideStepBody: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: '1 1 auto' },
      guideStepTitle: { fontSize: '13px', lineHeight: '20px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      guideStepText: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      // List editor rows (simplified ModelListEditor)
      listRows: { display: 'flex', flexDirection: 'column', gap: '8px' },
      listRow: { display: 'flex', alignItems: 'center', gap: '6px' },
      iconButton: {
        boxSizing: 'border-box', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: '28px', height: '28px', border: 'none', borderRadius: 'var(--dsw-radius-sm, 6px)',
        background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', flex: '0 0 auto',
        fontSize: '14px', lineHeight: '20px', fontFamily: 'inherit',
      },
      addButton: {
        boxSizing: 'border-box', alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: '6px',
        height: '32px', padding: '0 10px', border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-md, 8px)', background: 'transparent', color: 'var(--dsw-alias-label-primary)',
        font: 'inherit', fontSize: '12px', lineHeight: '18px', cursor: 'pointer', marginTop: '4px', fontFamily: 'inherit',
      },
      // Connection read-only rows
      connGrid: { display: 'grid', gridTemplateColumns: 'minmax(120px, auto) minmax(0, 1fr)', gap: '8px 16px', alignItems: 'baseline' },
      connLabel: { fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
      connValue: {
        fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)', wordBreak: 'break-all',
      },
    }

    /**
     * Component-scoped CSS for states inline styles cannot express: the
     * aria-checked-driven Switch colors, focus rings, hover, the sliding tab
     * indicator, and the fold chevron. Copied from the host modules with the
     * qq-supervisor- prefix; theme tokens only.
     */
    const STYLE_CSS = [
      '.qq-supervisor-tabs { --qq-supervisor-tabs-inset: 2px; position: relative; display: grid; padding: var(--qq-supervisor-tabs-inset); border-radius: calc(var(--dsw-radius-md, 8px) + var(--qq-supervisor-tabs-inset)); background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); }',
      '.qq-supervisor-tab-indicator { position: absolute; inset: var(--qq-supervisor-tabs-inset) auto var(--qq-supervisor-tabs-inset) var(--qq-supervisor-tabs-inset); box-sizing: border-box; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2)); transition: transform 180ms ease; pointer-events: none; }',
      '.qq-supervisor-tab { position: relative; display: inline-flex; align-items: center; justify-content: center; height: 30px; padding: 0 4px; border: none; border-radius: var(--dsw-radius-md, 8px); font-family: inherit; font-size: 12px; line-height: 20px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; transition: color 180ms ease; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }',
      ".qq-supervisor-tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); font-weight: 500; }",
      '@media (hover: hover) { .qq-supervisor-tab:hover { color: var(--dsw-alias-label-primary); } }',
      '.qq-supervisor-tab:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }',
      '.qq-supervisor-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }',
      ".qq-supervisor-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }",
      '.qq-supervisor-switch:disabled { cursor: default; opacity: 0.5; }',
      '.qq-supervisor-switch:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }',
      '.qq-supervisor-switch-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base)); transition: transform 120ms ease; }',
      ".qq-supervisor-switch[aria-checked='false'] .qq-supervisor-switch-thumb { background: var(--dsw-alias-switch-thumb, var(--dsw-alias-label-secondary)); }",
      ".qq-supervisor-switch[aria-checked='true'] .qq-supervisor-switch-thumb { transform: translateX(16px); }",
      '.qq-supervisor-fold { display: flex; flex-direction: column; gap: 12px; padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }',
      '.qq-supervisor-fold-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-height: 28px; }',
      '.qq-supervisor-fold-toggle { display: inline-flex; align-items: center; gap: 4px; margin-left: -4px; padding: 2px 4px; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; cursor: pointer; font-family: inherit; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '@media (hover: hover) { .qq-supervisor-fold-toggle:hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); } }',
      '.qq-supervisor-fold-toggle:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }',
      '.qq-supervisor-fold-chevron { display: inline-block; width: 6px; height: 6px; border-right: 1.5px solid currentcolor; border-bottom: 1.5px solid currentcolor; transform: rotate(-45deg); transition: transform 120ms ease; }',
      ".qq-supervisor-fold-toggle[aria-expanded='true'] .qq-supervisor-fold-chevron { transform: rotate(45deg); }",
      '.qq-supervisor-fold-body { display: flex; flex-direction: column; gap: 12px; }',
      '.qq-supervisor-fold-body[hidden] { display: none; }',
      '.qq-supervisor-input:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }',
      ".qq-supervisor-input[aria-invalid='true'] { border-color: var(--dsw-alias-state-error-primary); }",
      '.qq-supervisor-input:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; }',
      '.qq-supervisor-button:focus-visible, .qq-supervisor-icon-button:focus-visible, .qq-supervisor-inline-action:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }',
      '@media (hover: hover) { .qq-supervisor-icon-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); } .qq-supervisor-icon-button-danger:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary); } .qq-supervisor-add-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); } }',
      '@media (prefers-reduced-motion: reduce) { .qq-supervisor-tab-indicator, .qq-supervisor-tab, .qq-supervisor-switch-thumb, .qq-supervisor-fold-chevron { transition: none; } }',
      '@media (max-width: 640px) { .qq-supervisor-tabs { grid-template-columns: repeat(3, minmax(0, 1fr)) !important; } .qq-supervisor-tab-indicator { display: none; } }',
    ].join('\n')

    function h(type, props, ...children) {
      return React.createElement(type, props, ...children)
    }

    function useFormSnapshot(form) {
      const subscribe = React.useCallback((listener) => form.subscribe(listener), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    // ---------------------------------------------------------------------
    // Pure helpers (exported for unit tests; no React, no DOM).
    // ---------------------------------------------------------------------

    /**
     * Resolve the editable-field set. A well-formed liveFields array from the
     * Host is authoritative; anything else falls back to the legacy list.
     * @param {unknown} payload - parsed setup-status response (may be null).
     * @returns {{ fields: Set<string>, legacy: boolean }}
     */
    function resolveLiveFields(payload) {
      const list = payload !== null && typeof payload === 'object' && Array.isArray(payload.liveFields)
        ? payload.liveFields.filter(name => typeof name === 'string' && name.length > 0)
        : null
      if (list === null) return { fields: new Set(LEGACY_LIVE_FIELDS), legacy: true }
      return { fields: new Set(list), legacy: false }
    }

    /**
     * Read the volatile field names out of a serialized schemastery envelope
     * (the `schema` member of a settings.describe namespace view). The wire
     * form is `{ uid, refs }` where each ref carries `meta.volatile` and an
     * optional `dict`; plain nested envelopes are accepted too. Returns null
     * when the envelope is missing or unreadable so the caller can fall back.
     * @param {unknown} envelope
     * @returns {string[]|null}
     */
    function volatileFieldsFromSchema(envelope) {
      if (envelope === null || typeof envelope !== 'object') return null
      const refs = envelope.refs !== null && typeof envelope.refs === 'object' ? envelope.refs : null
      const root = refs !== null && envelope.uid !== undefined ? refs[envelope.uid] : envelope
      if (root === null || typeof root !== 'object') return null
      const dict = root.dict !== null && typeof root.dict === 'object' ? root.dict : null
      if (dict === null) return null
      const names = []
      for (const key of Object.keys(dict)) {
        let node = dict[key]
        if (refs !== null && (typeof node === 'number' || typeof node === 'string')) node = refs[node]
        if (node !== null && typeof node === 'object' && node.meta !== null && typeof node.meta === 'object'
          && node.meta.volatile === true) names.push(key)
      }
      return names
    }

    /**
     * A field is editable iff the Host lists it live AND the document accepts
     * writes AND it is not a baked connection/lifecycle field. Everything else
     * renders read-only with the current value.
     * @param {string} field
     * @param {Set<string>} liveFields
     * @param {boolean} writable - snapshot.writable
     */
    function isFieldEditable(field, liveFields, writable) {
      if (BAKED_FIELDS.includes(field)) return false
      // Duck-type the set: callers may pass a Set from another realm (tests).
      return writable === true && liveFields !== null && typeof liveFields === 'object'
        && typeof liveFields.has === 'function' && liveFields.has(field)
    }

    /**
     * Whether a console field is a write-only secret slot. Advertised on the
     * field metadata; a Host `view.secrets` entry `{ path: [name], set }` is
     * accepted as an additional declaration.
     * @param {string} field
     * @param {unknown} [describeView] - the settings.describe() mirror `view`
     * @returns {boolean}
     */
    function isSecretField(field, describeView) {
      const spec = FIELDS[field]
      if (spec !== undefined && spec.secret === true) return true
      const namespaces = describeView !== null && typeof describeView === 'object' && Array.isArray(describeView.namespaces)
        ? describeView.namespaces : []
      const entryView = namespaces.find(candidate => candidate !== null && typeof candidate === 'object' && candidate.ns === ENTRY_ID)
      const secrets = entryView !== undefined && Array.isArray(entryView.secrets) ? entryView.secrets : []
      return secrets.some(secret => secret !== null && typeof secret === 'object' && Array.isArray(secret.path)
        && secret.path.length === 1 && secret.path[0] === field)
    }

    /**
     * Resolve the secret-field configured state from the describe-mirror view.
     * The Host strips role('secret') values from `value`/`base`/`user` and
     * reports `{ path, set }` in `view.secrets` instead, so a configured state
     * is known only when that list is published; absent it, `set` is unknown
     * (null) and the caller falls back to a neutral description.
     * @param {string} field
     * @param {unknown} [describeView]
     * @returns {boolean|null}
     */
    function secretFieldSet(field, describeView) {
      const namespaces = describeView !== null && typeof describeView === 'object' && Array.isArray(describeView.namespaces)
        ? describeView.namespaces : []
      const entryView = namespaces.find(candidate => candidate !== null && typeof candidate === 'object' && candidate.ns === ENTRY_ID)
      const secrets = entryView !== undefined && Array.isArray(entryView.secrets) ? entryView.secrets : null
      if (secrets === null) return null
      const match = secrets.find(secret => secret !== null && typeof secret === 'object' && Array.isArray(secret.path)
        && secret.path.length === 1 && secret.path[0] === field)
      return match !== undefined && typeof match.set === 'boolean' ? match.set : null
    }

    /**
     * The allowed values of a text field with fixed choices, read off the field
     * metadata first and the describe-mirror schema envelope second.
     * @param {string} name
     * @param {unknown} [describeView]
     * @returns {string[]|null}
     */
    function fieldOptions(name, describeView) {
      const spec = FIELDS[name]
      if (spec !== undefined && Array.isArray(spec.options) && spec.options.length > 0) {
        return spec.options.filter(option => typeof option === 'string')
      }
      const namespaces = describeView !== null && typeof describeView === 'object' && Array.isArray(describeView.namespaces)
        ? describeView.namespaces : []
      const entryView = namespaces.find(candidate => candidate !== null && typeof candidate === 'object' && candidate.ns === ENTRY_ID)
      const envelope = entryView !== undefined ? entryView.schema : null
      if (envelope === null || typeof envelope !== 'object') return null
      const refs = envelope.refs !== null && typeof envelope.refs === 'object' ? envelope.refs : null
      const root = refs !== null && envelope.uid !== undefined ? refs[envelope.uid] : envelope
      if (root === null || typeof root !== 'object') return null
      const dict = root.dict !== null && typeof root.dict === 'object' ? root.dict : null
      if (dict === null) return null
      let node = dict[name]
      if (refs !== null && (typeof node === 'number' || typeof node === 'string')) node = refs[node]
      if (node === null || typeof node !== 'object') return null
      let values = null
      if (node.type === 'union' && Array.isArray(node.list)) {
        values = node.list.map(child => refs !== null && (typeof child === 'number' || typeof child === 'string') ? refs[child] : child)
          .map(child => typeof child === 'string' ? child
            : child !== null && typeof child === 'object' && child.type === 'const' ? child.value : undefined)
          .filter(value => value !== undefined)
      } else if (Array.isArray(node.meta?.options)) {
        values = node.meta.options
      } else if (node.type === 'string' && node.meta?.enum !== undefined) {
        values = node.meta.enum
      }
      return values !== null && values.length > 0 && values.every(value => typeof value === 'string') ? values : null
    }

    /**
     * Parse a numeric draft the way the host settings-form does: empty clears
     * (re-inherit the default), a finite number sets, anything else blocks the
     * save without rewriting the input. Bounds mirror the Config schema.
     * @param {string} text - raw draft text.
     * @param {{ min?: number, max?: number, integer?: boolean }} spec
     * @returns {{ kind: 'clear' } | { kind: 'set', value: number } | { kind: 'invalid', reason: string }}
     */
    function parseNumericDraft(text, spec) {
      const trimmed = String(text ?? '').trim()
      if (trimmed === '') return { kind: 'clear' }
      const parsed = Number(trimmed)
      if (!Number.isFinite(parsed)) return { kind: 'invalid', reason: 'invalidNumber' }
      if (spec.integer === true && !Number.isInteger(parsed)) return { kind: 'invalid', reason: 'invalidInteger' }
      if (typeof spec.min === 'number' && parsed < spec.min) return { kind: 'invalid', reason: 'invalidRange' }
      if (typeof spec.max === 'number' && parsed > spec.max) return { kind: 'invalid', reason: 'invalidRange' }
      return { kind: 'set', value: parsed }
    }

    /** Format a stored value as draft text (numbers/strings verbatim). */
    function formatFieldValue(value) {
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      if (typeof value === 'string') return value
      return ''
    }

    /** Normalize a stored list value into an array of draft strings. */
    function listDraftOf(value) {
      return Array.isArray(value) ? value.map(item => String(item ?? '')) : []
    }

    /**
     * The saved on/off state of a boolean field, mirroring resolveConfig's
     * live getters: default-true switches (localEmbeddingEnabled) are off only
     * on an explicit false; default-false switches (styleGateEnabled, mediaDownloadAmbient,
     * apiEmbeddingEnabled) are on only on an explicit true.
     */
    function savedBoolean(name, raw) {
      const spec = FIELDS[name]
      if (spec !== undefined && spec.def === false) return raw === true
      if (spec !== undefined && spec.def === true) return raw !== false
      return raw === true
    }

    /** Trimmed, non-empty entries of a list draft — what a save writes. */
    function cleanListDraft(rows) {
      return rows.map(row => String(row ?? '').trim()).filter(row => row.length > 0)
    }

    /** Whether two list drafts write the same value. */
    function sameList(a, b) {
      const left = cleanListDraft(a)
      const right = cleanListDraft(b)
      return left.length === right.length && left.every((item, index) => item === right[index])
    }

    /** Replace {min}/{max}/{n}/{name} placeholders in a localized string. */
    function fillParams(text, params) {
      let out = String(text)
      for (const key of Object.keys(params)) out = out.split(`{${key}}`).join(String(params[key]))
      return out
    }

    /**
     * Plan one tab's write ops from its drafts against a snapshot value.
     * Only gated-live fields ever produce ops; invalid drafts block the whole
     * save and keep their text. Pure: no React, no form — unit-testable.
     * @param {string[]} fieldNames - the tab's save group.
     * @param {Record<string, unknown>} tabDrafts - staged drafts for this tab.
     * @param {Record<string, unknown>} baseValue - snapshot.value to diff against.
     * @param {Set<string>} liveFields
     * @param {boolean} canWrite
     * @returns {{ ops: Array<{op: string, path: string[], value?: unknown}>, invalid: boolean }}
     */
    function planTabOps(fieldNames, tabDrafts, baseValue, liveFields, canWrite) {
      const ops = []
      let invalid = false
      const push = (name, opValue) => ops.push({ op: 'set', path: [name], value: opValue })
      for (const name of fieldNames) {
        if (!isFieldEditable(name, liveFields, canWrite)) continue
        const draft = tabDrafts[name]
        if (draft === undefined) continue
        // Secret fields are write-only: the Host never shows the stored value,
        // so a blank draft means "keep the stored key" (never unset) and only
        // an explicitly typed value is written. The stored key cannot be
        // cleared from this console.
        if (isSecretField(name)) {
          if (typeof draft !== 'string') continue
          const next = draft.trim()
          if (next.length > 0) push(name, next)
          continue
        }
        if (name === 'personaPreset') {
          if (draft !== baseValue.personaPreset && PRESET_OPTIONS.some(option => option.id === draft)) push(name, draft)
          continue
        }
        if (PRESET_OPTIONS.some(option => option.field === name) || name === 'operatingPrompt' || name === 'memoryPrompt') {
          const saved = typeof baseValue[name] === 'string' ? baseValue[name] : ''
          if (typeof draft !== 'string' || draft === saved) continue
          if (name === 'operatingPrompt' && draft.trim().length === 0) { invalid = true; continue }
          if (PRESET_OPTIONS.some(option => option.field === name && option.id !== 'custom') && draft.trim().length === 0) { invalid = true; continue }
          const activePreset = typeof tabDrafts.personaPreset === 'string' ? tabDrafts.personaPreset : baseValue.personaPreset
          if (name === 'personaPrompt' && activePreset === 'custom' && draft.trim().length === 0) { invalid = true; continue }
          push(name, draft)
          continue
        }
        const spec = FIELDS[name]
        if (spec === undefined) continue
        if (spec.type === 'boolean') {
          if (typeof draft !== 'boolean') continue
          const saved = savedBoolean(name, baseValue[name])
          if (draft !== saved) push(name, draft)
          continue
        }
        if (spec.type === 'list') {
          const savedRows = listDraftOf(baseValue[name])
          if (!Array.isArray(draft) || sameList(draft, savedRows)) continue
          push(name, cleanListDraft(draft))
          continue
        }
        if (spec.type === 'number') {
          if (typeof draft !== 'string') continue
          const parsed = parseNumericDraft(draft, spec)
          if (parsed.kind === 'invalid') { invalid = true; continue }
          const saved = typeof baseValue[name] === 'number' ? baseValue[name] : spec.def
          if (parsed.kind === 'clear') {
            // Clearing an unset numeric field overrides nothing; any explicit
            // stored value is reset (even one equal to the default, so the
            // user override is dropped and the field re-inherits).
            if (typeof baseValue[name] === 'number') ops.push({ op: 'unset', path: [name] })
            continue
          }
          if (parsed.value !== saved) push(name, parsed.value)
          continue
        }
        // text
        if (typeof draft !== 'string') continue
        // Fixed choices: a value outside the allowed set blocks the save
        // instead of writing something the Host schema would reject.
        if (Array.isArray(spec.options) && spec.options.length > 0) {
          const trimmedOption = draft.trim()
          if (!spec.options.includes(trimmedOption)) { invalid = true; continue }
          if (trimmedOption !== baseValue[name]) push(name, trimmedOption)
          continue
        }
        const saved = typeof baseValue[name] === 'string' && baseValue[name].length > 0 ? baseValue[name] : String(spec.def)
        const trimmed = draft.trim()
        if (spec.required === true && trimmed.length === 0) { invalid = true; continue }
        if (trimmed === saved) continue
        if (trimmed.length === 0) ops.push({ op: 'unset', path: [name] })
        else push(name, trimmed)
      }
      return { ops, invalid }
    }

    /**
     * Read the OneBot link state from a setup-status `onebot` object. The Host
     * client.state exposes { status, ready, ... }; older payloads used a
     * `connected` boolean. Accept both; null means "unknown" (no link object).
     * @param {unknown} onebot
     * @returns {boolean|null}
     */
    function onebotConnected(onebot) {
      if (onebot === null || typeof onebot !== 'object') return null
      if (typeof onebot.ready === 'boolean') return onebot.ready
      if (typeof onebot.connected === 'boolean') return onebot.connected
      if (typeof onebot.status === 'string') return onebot.status === 'connected' || onebot.status === 'ready'
      return null
    }

    /**
     * Derive the four setup-guide steps from a setup-status payload. Missing
     * keys stay unknown (null) so an old/absent endpoint shows a static guide.
     * @param {unknown} payload
     * @returns {{ known: boolean, steps: { id: string, done: boolean|null, tab: string }[] }}
     */
    function deriveGuideSteps(payload) {
      const record = payload !== null && typeof payload === 'object' ? payload : null
      const onebot = record && record.onebot !== null && typeof record.onebot === 'object' ? record.onebot : null
      const workspace = record && record.workspace !== null && typeof record.workspace === 'object' ? record.workspace : null
      const persona = record && record.persona !== null && typeof record.persona === 'object' ? record.persona : null
      const archive = record && record.archive !== null && typeof record.archive === 'object' ? record.archive : null
      const connected = onebotConnected(onebot)
      const rootKnown = (workspace && typeof workspace.root === 'string')
        || (record !== null && typeof record.workspaceRoot === 'string')
      const rootValue = workspace && typeof workspace.root === 'string'
        ? workspace.root
        : record && typeof record.workspaceRoot === 'string' ? record.workspaceRoot : ''
      // Host setupStatus sends persona { id, name, custom }; older payloads
      // used preset/personaPreset. Accept all three.
      const presetValue = persona && typeof persona.id === 'string' && persona.id.length > 0
        ? persona.id
        : persona && typeof persona.preset === 'string' && persona.preset.length > 0
          ? persona.preset
          : record && typeof record.personaPreset === 'string' && record.personaPreset.length > 0 ? record.personaPreset : null
      const messages = archive && typeof archive.messages === 'number' ? archive.messages : null
      return {
        known: record !== null,
        steps: [
          { id: 'guideStep1', done: connected, tab: 'connection' },
          { id: 'guideStep2', done: rootKnown ? rootValue.length > 0 : null, tab: 'workspace' },
          { id: 'guideStep3', done: presetValue === null ? null : true, tab: 'persona' },
          // A recorded message proves the round trip; without archive data the
          // step stays unknown rather than guessing from the connection alone.
          { id: 'guideStep4', done: messages === null ? null : messages > 0, tab: 'behavior' },
        ],
      }
    }

    // ---------------------------------------------------------------------
    // Copied host controls (qq-supervisor- prefixed, no host imports).
    // ---------------------------------------------------------------------

    /**
     * SegmentedTabs (sm): equal-width controlled tabs with a sliding indicator.
     * Left/Right wrap, Home/End jump; keyboard selection also moves focus and
     * only the selected tab is a tab stop.
     */
    function SegmentedTabs(props) {
      const items = props.items
      const value = props.value
      const onChange = props.onChange
      const selectedIndex = Math.max(0, items.findIndex(item => item.value === value))
      const onKeyDown = (event, index) => {
        let next
        switch (event.key) {
          case 'ArrowLeft': next = (index + items.length - 1) % items.length; break
          case 'ArrowRight': next = (index + 1) % items.length; break
          case 'Home': next = 0; break
          case 'End': next = items.length - 1; break
          default: return
        }
        event.preventDefault()
        event.stopPropagation()
        const tablist = event.currentTarget.parentElement
        const nextItem = items[next]
        if (tablist === null || nextItem === undefined) return
        const buttons = tablist.querySelectorAll('[role="tab"]')
        const target = buttons.item ? buttons.item(next) : buttons[next]
        if (target && typeof target.focus === 'function') target.focus()
        onChange(nextItem.value)
      }
      return h('div', {
        role: 'tablist',
        'aria-label': props.label,
        className: 'qq-supervisor-tabs',
        style: { gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` },
      },
      h('span', {
        key: 'indicator',
        className: 'qq-supervisor-tab-indicator',
        'aria-hidden': 'true',
        style: {
          width: `calc((100% - 2 * var(--qq-supervisor-tabs-inset)) / ${items.length})`,
          transform: `translateX(${selectedIndex * 100}%)`,
        },
      }),
      ...items.map((item, index) => h('button', {
        key: item.value,
        id: item.id,
        type: 'button',
        role: 'tab',
        className: 'qq-supervisor-tab',
        'aria-selected': value === item.value,
        'aria-controls': item.panelId,
        tabIndex: value === item.value ? 0 : -1,
        onClick: () => onChange(item.value),
        onKeyDown: (event) => onKeyDown(event, index),
      }, item.label)))
    }

    /** Switch primitive: role=switch, aria-checked drives the visual state. */
    function Switch(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked === true,
        'aria-label': props.label,
        'aria-describedby': props.describedBy,
        title: props.title,
        disabled: props.disabled === true,
        className: 'qq-supervisor-switch',
        onClick: () => props.onChange(!(props.checked === true)),
      }, h('span', { className: 'qq-supervisor-switch-thumb' }))
    }

    /** DeveloperToolsRow layout: title + description left, switch right. */
    function SwitchRow(props) {
      const hintId = `${props.id}-hint`
      return h('div', { style: styles.switchRow },
        h('div', { style: styles.switchRowText },
          h('div', { style: styles.switchRowTitle }, props.label),
          props.hint ? h('div', { id: hintId, style: styles.switchRowDesc }, props.hint) : null,
          props.locked ? h('span', { style: Object.assign({}, styles.lockedTag, { alignSelf: 'flex-start' }) }, props.lockedLabel) : null),
        h(Switch, {
          checked: props.checked,
          onChange: props.onChange,
          label: props.label,
          disabled: props.disabled,
          describedBy: props.hint ? hintId : undefined,
          title: props.locked ? props.lockedLabel : undefined,
        }))
    }

    /**
     * FoldSection: heading button with aria-expanded/aria-controls; the body
     * stays mounted and only toggles `hidden`, so drafts survive folding.
     */
    function FoldSection(props) {
      const bodyId = `${props.id}-body`
      return h('section', { className: 'qq-supervisor-fold', 'aria-label': props.title },
        h('div', { className: 'qq-supervisor-fold-head' },
          h('button', {
            type: 'button',
            className: 'qq-supervisor-fold-toggle',
            'aria-expanded': props.open === true,
            'aria-controls': bodyId,
            onClick: () => props.onToggle(!(props.open === true)),
          }, props.title, h('span', { className: 'qq-supervisor-fold-chevron', 'aria-hidden': 'true' })),
          props.meta ? h('span', { style: styles.note }, props.meta) : null),
        props.notice ?? null,
        h('div', { id: bodyId, className: 'qq-supervisor-fold-body', hidden: !(props.open === true) }, props.children))
    }

    /**
     * SettingsValueField pattern: type=text + inputMode keypad hint, raw text
     * draft, aria-invalid + aria-describedby error copy, placeholder=default.
     * Nothing here writes; the tab's save turns drafts into ops.
     */
    function ValueField(props) {
      const messageId = `${props.id}-message`
      const invalid = typeof props.invalidReason === 'string' && props.invalidReason.length > 0
      const message = invalid ? props.invalidReason : props.hint
      return h('div', { style: styles.field },
        h('div', { style: Object.assign({}, styles.row, { justifyContent: 'space-between' }) },
          h('label', { htmlFor: props.id, style: styles.label }, props.label),
          props.locked ? h('span', { style: styles.lockedTag, title: props.lockedHint }, props.lockedLabel) : null),
        props.locked
          ? h('div', { style: styles.readOnlyValue, 'aria-label': props.label }, props.displayValue)
          : props.password === true
            ? h('input', {
              id: props.id,
              className: 'qq-supervisor-input',
              type: 'password',
              autoComplete: 'new-password',
              value: props.text,
              placeholder: props.placeholder ?? '',
              disabled: props.disabled === true,
              'aria-invalid': invalid ? true : undefined,
              'aria-describedby': message ? messageId : undefined,
              onChange: (event) => props.onEdit(event.target.value),
              style: styles.compactInput,
              spellCheck: false,
            })
            : Array.isArray(props.options)
              ? h('select', {
                id: props.id,
                className: 'qq-supervisor-input',
                value: props.text,
                disabled: props.disabled === true,
                'aria-invalid': invalid ? true : undefined,
                'aria-describedby': message ? messageId : undefined,
                onChange: (event) => props.onEdit(event.target.value),
                style: Object.assign({}, styles.compactInput, { maxWidth: '320px' }),
              }, ...props.options.map(option => h('option', { key: option, value: option }, option)))
              : h('input', {
                id: props.id,
                className: 'qq-supervisor-input',
                type: 'text',
                inputMode: props.numeric === true ? (props.decimal === true ? 'decimal' : 'numeric') : undefined,
                value: props.text,
                placeholder: props.placeholder ?? '',
                disabled: props.disabled === true,
                'aria-invalid': invalid ? true : undefined,
                'aria-describedby': message ? messageId : undefined,
                onChange: (event) => props.onEdit(event.target.value),
                style: styles.compactInput,
                spellCheck: false,
              }),
        message ? h('p', { id: messageId, style: invalid ? styles.error : styles.hint }, message) : null,
        props.locked && props.hint ? h('p', { style: styles.hint }, props.hint) : null,
        props.onReset ? h('button', {
          type: 'button',
          className: 'qq-supervisor-inline-action',
          onClick: props.onReset,
          disabled: props.resetDisabled === true,
          title: props.resetDisabled === true ? props.resetBlockedLabel : undefined,
          style: Object.assign({}, styles.inlineAction, props.resetDisabled === true ? styles.disabled : null),
        }, props.resetLabel) : null)
    }

    /**
     * Simplified ModelListEditor rows: one input + delete button per row and
     * an add button at the bottom. Used for QQ id lists and file lists.
     */
    function ListField(props) {
      const rows = props.rows
      const locked = props.locked === true
      return h('div', { style: styles.field },
        h('div', { style: Object.assign({}, styles.row, { justifyContent: 'space-between' }) },
          h('span', { style: styles.label, id: `${props.id}-label` }, props.label),
          locked ? h('span', { style: styles.lockedTag, title: props.lockedHint }, props.lockedLabel) : null),
        rows.length === 0
          ? h('p', { style: styles.note }, props.emptyLabel)
          : h('div', { style: styles.listRows, role: 'group', 'aria-labelledby': `${props.id}-label` },
            ...rows.map((row, index) => h('div', { key: index, style: styles.listRow },
              h('input', {
                className: 'qq-supervisor-input',
                type: 'text',
                inputMode: props.numeric === true ? 'numeric' : undefined,
                value: row,
                disabled: locked || props.disabled === true,
                'aria-label': `${props.label} · ${fillParams(props.rowAria, { n: index + 1 })}`,
                onChange: (event) => props.onEditRow(index, event.target.value),
                style: Object.assign({}, styles.compactInput, { flex: '1 1 auto', maxWidth: '420px' }),
                spellCheck: false,
              }),
              locked ? null : h('button', {
                type: 'button',
                className: 'qq-supervisor-icon-button qq-supervisor-icon-button-danger',
                'aria-label': `${props.removeLabel} · ${fillParams(props.rowAria, { n: index + 1 })}`,
                disabled: props.disabled === true,
                onClick: () => props.onRemoveRow(index),
                style: styles.iconButton,
              }, '✕')))),
        locked ? null : h('button', {
          type: 'button',
          className: 'qq-supervisor-add-button',
          disabled: props.disabled === true,
          onClick: props.onAddRow,
          style: styles.addButton,
        }, '+ ', props.addLabel),
        props.hint ? h('p', { style: styles.hint }, props.hint) : null,
        props.onReset ? h('button', {
          type: 'button',
          className: 'qq-supervisor-inline-action',
          onClick: props.onReset,
          disabled: props.resetDisabled === true,
          title: props.resetDisabled === true ? props.resetBlockedLabel : undefined,
          style: Object.assign({}, styles.inlineAction, props.resetDisabled === true ? styles.disabled : null),
        }, props.resetLabel) : null)
    }

    // ---------------------------------------------------------------------
    // WorkspaceEditor — preserved verbatim from the previous settings card.
    // ---------------------------------------------------------------------

    function WorkspaceEditor(props) {
      const t = props.t
      const errorKeys = new Set([
        'workspaceEmptyPath',
        'workspaceRootEmpty',
        'workspaceTooLarge',
        'workspaceConflict',
        'workspaceReadFailed',
        'workspaceBinary',
      ])
      const [meta, setMeta] = React.useState(null)
      const [loadingState, setLoadingState] = React.useState(true)
      const [rootDraft, setRootDraft] = React.useState('')
      const [selected, setSelected] = React.useState('')
      const [draft, setDraft] = React.useState('')
      const [baseline, setBaseline] = React.useState('')
      const [revision, setRevision] = React.useState(null)
      const [kind, setKind] = React.useState('file')
      const [maxBytes, setMaxBytes] = React.useState(0)
      const [blocked, setBlocked] = React.useState('')
      const [filter, setFilter] = React.useState('')
      const [newPath, setNewPath] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [error, setError] = React.useState('')
      const [conflict, setConflict] = React.useState(false)
      const dirty = selected.length > 0 && draft !== baseline
      const working = busy !== ''
      const fileLoading = loadingState && meta === null

      const clearMessages = () => {
        setNotice('')
        setError('')
        setConflict(false)
      }
      const confirmDiscard = () => {
        if (!dirty) return true
        if (typeof window === 'undefined' || typeof window.confirm !== 'function') return false
        return window.confirm(t('workspaceDiscardConfirm'))
      }
      const callApi = async (suffix, method, body) => {
        const init = { method, credentials: 'same-origin' }
        if (body !== undefined) {
          init.headers = { 'content-type': 'application/json' }
          init.body = JSON.stringify(body)
        }
        const response = await fetch(`/qq-supervisor/workspace${suffix}`, init)
        let payload = null
        try { payload = await response.json() } catch { /* an empty error body still has a status */ }
        if (!response.ok || payload === null || payload.ok !== true) {
          const failure = new Error(payload?.error?.message ?? `HTTP ${response.status}`)
          failure.code = payload?.error?.code
          failure.status = response.status
          throw failure
        }
        return payload
      }
      const errorText = (failure) => {
        if (failure?.code === 'WORKSPACE_FILE_BINARY') return t('workspaceBinary')
        if (failure?.code === 'WORKSPACE_FILE_TOO_LARGE') return t('workspaceTooLarge')
        if (failure?.code === 'WORKSPACE_CONFLICT') return t('workspaceConflict')
        if (failure?.code === 'WORKSPACE_BUSY') return t('workspaceBusy')
        if (failure?.code === 'WORKSPACE_FILE_NOT_FOUND' || failure?.status === 404) return t('workspaceReadFailed')
        return failure?.message ?? t('workspaceReadFailed')
      }

      const loadFile = async (path, options = {}) => {
        if (typeof path !== 'string' || path.length === 0) return null
        setBusy('load')
        if (options.keepNotice !== true) clearMessages()
        try {
          const payload = await callApi(`/file?path=${encodeURIComponent(path)}`, 'GET')
          setSelected(payload.path)
          setDraft(payload.content)
          setBaseline(payload.content)
          setRevision(payload.revision)
          setKind(payload.kind ?? 'file')
          setMaxBytes(payload.maxBytes ?? meta?.maxEditBytes ?? 0)
          setBlocked('')
          return payload
        } catch (failure) {
          if (failure?.code === 'WORKSPACE_FILE_BINARY' || failure?.code === 'WORKSPACE_FILE_TOO_LARGE') {
            setSelected(path)
            setDraft('')
            setBaseline('')
            setRevision(null)
            setKind('file')
            setMaxBytes(meta?.maxEditBytes ?? 0)
            setBlocked(failure.code === 'WORKSPACE_FILE_BINARY' ? 'workspaceBinary' : 'workspaceTooLarge')
          } else {
            setError(errorText(failure))
          }
          return null
        } finally {
          setBusy('')
        }
      }

      const refreshState = async (options = {}) => {
        setLoadingState(true)
        if (options.keepNotice !== true) clearMessages()
        try {
          const payload = await callApi('/state', 'GET')
          setMeta(payload)
          setRootDraft(payload.root)
          let next = typeof options.selectPath === 'string' ? options.selectPath : selected
          if (options.selectDefault === true || next.length === 0 || !(payload.files ?? []).some(file => file.path === next)) {
            const files = payload.files ?? []
            next = files.some(file => file.path === payload.memoryFile)
              ? payload.memoryFile
              : files.some(file => file.path === payload.personaFile)
                ? payload.personaFile
                : (files.find(file => file.editable)?.path ?? '')
          }
          setSelected(next)
          if (options.reloadFile !== false && next.length > 0) {
            await loadFile(next, { keepNotice: options.keepNotice === true })
          } else if (next.length === 0) {
            setDraft('')
            setBaseline('')
            setRevision(null)
            setKind('file')
            setMaxBytes(payload.maxEditBytes ?? 0)
            setBlocked('')
          }
          return { payload, next }
        } catch (failure) {
          setError(errorText(failure))
          return null
        } finally {
          setLoadingState(false)
        }
      }

      React.useEffect(() => {
        void refreshState({ selectDefault: true, keepNotice: true })
      }, [])

      const chooseFile = (next) => {
        if (next === selected || working) return
        if (!confirmDiscard()) return
        void loadFile(next)
      }
      const reloadFile = async () => {
        if (!selected || working) return
        if (!confirmDiscard()) return
        const payload = await loadFile(selected)
        if (payload !== null) setNotice('workspaceReloaded')
      }
      const createNew = () => {
        const raw = newPath.trim()
        if (raw.length === 0) {
          setError('workspaceEmptyPath')
          return
        }
        if (!confirmDiscard()) return
        const next = raw.replace(/\\/g, '/')
        if ((meta?.files ?? []).some(file => file.path === next)) {
          setNewPath('')
          void loadFile(next)
          return
        }
        setSelected(next)
        setDraft('')
        setBaseline('')
        setRevision(null)
        setKind('file')
        setMaxBytes(meta?.maxEditBytes ?? 0)
        setBlocked('')
        setNewPath('')
        setNotice('workspaceNewDraft')
        setError('')
        setConflict(false)
      }
      const saveFile = async () => {
        if (!selected || blocked.length > 0 || working) return
        if (!dirty && revision !== null) return
        const size = typeof TextEncoder === 'function' ? new TextEncoder().encode(draft).length : 0
        if (maxBytes > 0 && size > maxBytes) {
          setError('workspaceTooLarge')
          return
        }
        const wasNew = revision === null
        setBusy('save')
        setNotice('')
        setError('')
        setConflict(false)
        try {
          const payload = await callApi('/file', 'POST', {
            path: selected,
            content: draft,
            expectedRevision: revision,
          })
          setSelected(payload.path)
          setDraft(payload.content)
          setBaseline(payload.content)
          setRevision(payload.revision)
          setKind(payload.kind ?? 'file')
          setMaxBytes(payload.maxBytes ?? maxBytes)
          setBlocked('')
          setNotice(payload.kind === 'memory'
            ? 'workspaceSavedMemory'
            : payload.kind === 'persona'
              ? 'workspaceSavedPersona'
              : wasNew ? 'workspaceSavedNew' : 'workspaceSavedFile')
          await refreshState({ keepNotice: true, reloadFile: false, selectPath: payload.path })
        } catch (failure) {
          if (failure?.code === 'WORKSPACE_CONFLICT') setConflict(true)
          setError(errorText(failure))
        } finally {
          setBusy('')
        }
      }
      const relocate = async () => {
        const raw = rootDraft.trim()
        if (raw.length === 0) {
          setError('workspaceRootEmpty')
          return
        }
        if (working || !confirmDiscard()) return
        setBusy('relocate')
        setNotice('')
        setError('')
        setConflict(false)
        try {
          const payload = await callApi('/relocate', 'POST', { path: raw })
          const archivedCount = Array.isArray(payload.archivedSessions) ? payload.archivedSessions.length : 0
          setNotice(payload.historyCopied === true
            ? (archivedCount > 0 ? 'workspaceRelocatedHistoryArchived' : 'workspaceRelocatedHistory')
            : 'workspaceRelocated')
          await refreshState({ selectDefault: true, keepNotice: true, reloadFile: true })
        } catch (failure) {
          setError(errorText(failure))
        } finally {
          setBusy('')
        }
      }

      const files = meta?.files ?? []
      const query = filter.trim().toLowerCase()
      const visibleFiles = query.length === 0
        ? files
        : files.filter(file => file.path.toLowerCase().includes(query))
      const selectedIsNew = selected.length > 0 && !files.some(file => file.path === selected)
      const options = visibleFiles.map(file => {
        const suffix = file.editable ? '' : ` · ${t(file.reason === 'too-large' ? 'workspaceTooLargeShort' : 'workspaceBinaryShort')}`
        return h('option', { key: file.path, value: file.path }, `${file.path}${suffix}`)
      })
      if (selectedIsNew && !visibleFiles.some(file => file.path === selected)) {
        options.unshift(h('option', { key: `new:${selected}`, value: selected }, `${selected} · ${t('workspaceNewFileShort')}`))
      }
      const editorHint = kind === 'memory'
        ? t('workspaceSpecialMemoryHint')
        : kind === 'persona' ? t('workspaceSpecialPersonaHint') : t('workspaceSpecialFileHint')
      const saveDisabled = !selected || blocked.length > 0 || working
        || (!dirty && revision !== null)

      return h('div', { key: 'workspace', style: styles.section, 'data-qq-supervisor-workspace': 'true' },
        h('h3', { style: styles.firstSectionHeading }, t('workspaceSection')),
        h('p', { style: styles.hint }, t('workspaceHint')),
        fileLoading
          ? h('p', { style: styles.note }, t('workspaceLoading'))
          : h(React.Fragment, null,
            h('div', { style: styles.field },
              h('label', { htmlFor: 'qq-supervisor-workspace-root', style: styles.label }, t('workspaceRootLabel')),
              h('div', { style: styles.row },
                h('input', {
                  id: 'qq-supervisor-workspace-root',
                  type: 'text',
                  value: rootDraft,
                  disabled: working,
                  placeholder: t('workspaceRootPlaceholder'),
                  onChange: (event) => { setRootDraft(event.target.value); clearMessages() },
                  style: Object.assign({}, styles.input, { flex: '1 1 360px' }),
                  spellCheck: false,
                }),
                h('button', {
                  id: 'qq-supervisor-workspace-relocate',
                  type: 'button',
                  onClick: () => { void relocate() },
                  disabled: working || rootDraft.trim().length === 0,
                  style: Object.assign({}, styles.secondaryButton, working || rootDraft.trim().length === 0 ? styles.disabled : null),
                }, t(busy === 'relocate' ? 'workspaceRelocating' : 'workspaceRelocate'))),
              h('p', { style: styles.hint }, t('workspaceRootHint'))),
            h('div', { style: styles.field },
              h('label', { htmlFor: 'qq-supervisor-workspace-file', style: styles.label }, t('workspaceFilesLabel')),
              h('input', {
                id: 'qq-supervisor-workspace-filter',
                type: 'text',
                value: filter,
                disabled: working,
                placeholder: t('workspaceFilterPlaceholder'),
                'aria-label': t('workspaceFileFilterAria'),
                onChange: (event) => setFilter(event.target.value),
                style: styles.input,
                spellCheck: false,
              }),
              options.length > 0
                ? h('select', {
                  id: 'qq-supervisor-workspace-file',
                  size: Math.min(Math.max(options.length, 3), 9),
                  value: selected,
                  disabled: working,
                  'aria-label': t('workspaceFileSelectAria'),
                  onChange: (event) => chooseFile(event.target.value),
                  style: styles.fileSelect,
                }, ...options)
                : h('p', { style: styles.note }, t('workspaceNoFiles')),
              h('p', { style: styles.hint }, t('workspaceFilesHint')),
              meta?.truncated === true ? h('p', { style: styles.note }, t('workspaceTruncated')) : null),
            h('div', { style: styles.field },
              h('label', { htmlFor: 'qq-supervisor-workspace-new', style: styles.label }, t('workspaceNewLabel')),
              h('div', { style: styles.row },
                h('input', {
                  id: 'qq-supervisor-workspace-new',
                  type: 'text',
                  value: newPath,
                  disabled: working,
                  placeholder: t('workspaceNewPlaceholder'),
                  onChange: (event) => { setNewPath(event.target.value); clearMessages() },
                  style: Object.assign({}, styles.input, { flex: '1 1 360px' }),
                  spellCheck: false,
                }),
                h('button', {
                  id: 'qq-supervisor-workspace-new-button',
                  type: 'button',
                  onClick: createNew,
                  disabled: working || newPath.trim().length === 0,
                  style: Object.assign({}, styles.secondaryButton, working || newPath.trim().length === 0 ? styles.disabled : null),
                }, t('workspaceNew'))),
              h('p', { style: styles.hint }, t('workspaceNewHint'))),
            h('div', { style: styles.field },
              h('label', { htmlFor: 'qq-supervisor-workspace-content', style: styles.label },
                selected.length > 0 ? `${t('workspaceEditorLabel')}: ${selected}` : t('workspaceEditorLabel')),
              selected.length === 0
                ? h('p', { style: styles.note }, t('workspaceNoSelection'))
                : blocked.length > 0
                  ? h('p', { style: styles.note }, t(blocked))
                  : h('textarea', {
                    id: 'qq-supervisor-workspace-content',
                    value: draft,
                    rows: 14,
                    disabled: working,
                    onChange: (event) => { setDraft(event.target.value); if (notice) setNotice(''); if (error) setError(''); setConflict(false) },
                    style: styles.textarea,
                    spellCheck: false,
                  }),
              selected.length > 0 && blocked.length === 0 ? h('p', { style: styles.hint }, editorHint) : null,
              dirty ? h('p', { style: styles.note }, t('workspaceDirty')) : null,
              selected.length > 0 && blocked.length === 0
                ? h('div', { style: styles.row },
                  h('button', {
                    id: 'qq-supervisor-workspace-save',
                    type: 'button',
                    onClick: () => { void saveFile() },
                    disabled: saveDisabled,
                    style: Object.assign({}, styles.save, saveDisabled ? styles.disabled : null),
                  }, t(busy === 'save' ? 'workspaceSaving' : 'workspaceSave')),
                  h('button', {
                    id: 'qq-supervisor-workspace-reload',
                    type: 'button',
                    onClick: () => { void reloadFile() },
                    disabled: working,
                    style: Object.assign({}, styles.secondaryButton, working ? styles.disabled : null),
                  }, t('workspaceReload')))
                : null,
              notice ? h('p', { key: 'workspace-notice', style: styles.saved }, t(notice)) : null,
              error ? h('p', { key: 'workspace-error', style: styles.error }, errorKeys.has(error) ? t(error) : error) : null,
              conflict && !error ? h('p', { style: styles.warning }, t('workspaceConflict')) : null)))
    }

    // ---------------------------------------------------------------------
    // Setup-status hook: liveFields gating + overview/guide/connection data.
    // ---------------------------------------------------------------------

    /**
     * Fetch GET /qq-supervisor/workspace/setup-status once per mount (and on
     * demand). Defensive parsing: any missing key renders a placeholder; a
     * 404/network failure falls back to the legacy live-field list.
     */
    function useSetupStatus() {
      const [state, setState] = React.useState({ phase: 'loading', payload: null })
      const load = React.useCallback(async () => {
        setState(current => ({ phase: current.payload === null ? 'loading' : 'refreshing', payload: current.payload }))
        try {
          const response = await fetch('/qq-supervisor/workspace/setup-status', { method: 'GET', credentials: 'same-origin' })
          let payload = null
          try { payload = await response.json() } catch { /* status alone still tells us something */ }
          if (!response.ok || payload === null || payload.ok !== true) {
            setState({ phase: 'unavailable', payload: null })
            return
          }
          setState({ phase: 'ready', payload })
        } catch {
          setState({ phase: 'unavailable', payload: null })
        }
      }, [])
      React.useEffect(() => { void load() }, [load])
      return { state, reload: load }
    }

    // ---------------------------------------------------------------------
    // Generic per-tab field editors over the shared draft store.
    // ---------------------------------------------------------------------

    /**
     * One scalar/list field bound to the tab draft store. Editable only when
     * gating allows; locked fields show the current value read-only.
     */
    function BoundField(props) {
      const { name, ctx } = props
      const t = ctx.t
      const spec = FIELDS[name]
      if (spec === undefined) return null
      const editable = isFieldEditable(name, ctx.liveFields, ctx.writable)
      const label = t(`field_${name}`)
      const hint = t(`hint_${name}`)
      const id = `qq-supervisor-field-${name}`
      const savedValue = ctx.value[name]
      const canReset = editable && !ctx.busy && !ctx.dirty
      const describeView = ctx.describeView ?? null
      const secret = isSecretField(name, describeView)
      const options = spec.type === 'text' && !secret ? fieldOptions(name, describeView) : null
      // A secret field is write-only: the Host never returns the stored value,
      // so the control always shows the draft (blank until the user types).
      const secretSet = secret ? secretFieldSet(name, describeView) : null
      if (secret) {
        const configured = secretSet === true
        // Badge copy is per-secret: apiEmbeddingKey keeps its original keys;
        // any other secret field reuses the shared secret wording pattern
        // with its own dictionary keys (`<prefix>KeySet` etc.).
        const secretKeys = name === 'apiEmbeddingKey'
          ? { set: 'apiEmbeddingKeySet', unset: 'apiEmbeddingKeyUnset', hintSet: 'apiEmbeddingKeyHintSet', hintUnset: 'apiEmbeddingKeyHintUnset' }
          : { set: 'jevKeySet', unset: 'jevKeyUnset', hintSet: 'jevKeyHintSet', hintUnset: 'jevKeyHintUnset' }
        const stateText = secretSet === null
          ? ''
          : t(configured ? secretKeys.set : secretKeys.unset)
        const secretHint = secretSet === null
          ? hint
          : `${t(configured ? secretKeys.hintSet : secretKeys.hintUnset)} ${hint}`
        if (!editable) {
          return h(ValueField, {
            id,
            label,
            hint,
            locked: true,
            lockedLabel: t('fieldLocked'),
            lockedHint: t('fieldLockedHint'),
            displayValue: stateText || hint,
            text: '',
            onEdit: () => {},
          })
        }
        const draft = typeof ctx.drafts[name] === 'string' ? ctx.drafts[name] : ''
        return h('div', { style: styles.field },
          h('div', { style: Object.assign({}, styles.row, { justifyContent: 'space-between' }) },
            h('label', { htmlFor: id, style: styles.label }, label),
            stateText ? h('span', { style: styles.lockedTag, title: hint }, stateText) : null),
          h('input', {
            id,
            className: 'qq-supervisor-input',
            type: 'password',
            autoComplete: 'new-password',
            value: draft,
            placeholder: secretSet === true ? stateText : '',
            disabled: ctx.busy,
            'aria-describedby': `${id}-message`,
            onChange: (event) => ctx.edit(name, event.target.value),
            style: styles.compactInput,
            spellCheck: false,
          }),
          h('p', { id: `${id}-message`, style: styles.hint }, secretHint))
      }
      const resetProps = editable
        ? {
          onReset: () => ctx.resetField(name),
          resetDisabled: !canReset,
          resetLabel: t('resetToDefault'),
          resetBlockedLabel: t('resetBlocked'),
        }
        : {}
      if (!editable) {
        const display = spec.type === 'boolean'
          ? t(savedBoolean(name, savedValue) ? 'valueYes' : 'valueNo')
          : spec.type === 'list'
            ? (listDraftOf(savedValue).length > 0 ? listDraftOf(savedValue).join(', ') : t('listEmpty'))
            : (formatFieldValue(savedValue) || String(spec.def))
        if (spec.type === 'boolean') {
          return h(SwitchRow, {
            id,
            label,
            hint,
            checked: savedBoolean(name, savedValue),
            onChange: () => {},
            disabled: true,
            locked: true,
            lockedLabel: t('fieldLocked'),
          })
        }
        return h(ValueField, {
          id,
          label,
          hint,
          locked: true,
          lockedLabel: t('fieldLocked'),
          lockedHint: t('fieldLockedHint'),
          displayValue: display,
          text: '',
          onEdit: () => {},
        })
      }
      if (spec.type === 'boolean') {
        const checked = ctx.drafts[name] !== undefined ? ctx.drafts[name] === true : savedBoolean(name, savedValue)
        return h(SwitchRow, {
          id,
          label,
          hint,
          checked,
          onChange: (next) => ctx.edit(name, next),
          disabled: ctx.busy,
        })
      }
      if (spec.type === 'list') {
        const rows = Array.isArray(ctx.drafts[name]) ? ctx.drafts[name] : listDraftOf(savedValue)
        return h(ListField, {
          id,
          label,
          hint,
          rows,
          numeric: name === 'allowUsers' || name === 'allowGroups' || name === 'denyUsers' || name === 'denyGroups',
          disabled: ctx.busy,
          emptyLabel: t('listEmpty'),
          addLabel: t('listAdd'),
          removeLabel: t('listRemove'),
          rowAria: t('listRowAria'),
          onEditRow: (index, text) => ctx.edit(name, rows.map((row, at) => at === index ? text : row)),
          onRemoveRow: (index) => ctx.edit(name, rows.filter((row, at) => at !== index)),
          onAddRow: () => ctx.edit(name, [...rows, '']),
          ...resetProps,
        })
      }
      const text = typeof ctx.drafts[name] === 'string' ? ctx.drafts[name] : formatFieldValue(savedValue)
      let invalidReason = ''
      if (spec.type === 'number' && typeof ctx.drafts[name] === 'string') {
        const parsed = parseNumericDraft(text, spec)
        if (parsed.kind === 'invalid') {
          invalidReason = parsed.reason === 'invalidRange'
            ? fillParams(t('invalidRange'), { min: spec.min, max: spec.max })
            : t(parsed.reason)
        }
      }
      if (spec.type === 'text' && spec.required === true && typeof ctx.drafts[name] === 'string' && text.trim().length === 0) {
        invalidReason = t('stickerDirEmpty')
      }
      if (options !== null && typeof ctx.drafts[name] === 'string' && !options.includes(text.trim())) {
        invalidReason = t('invalidOption')
      }
      return h(ValueField, {
        id,
        label,
        hint,
        text,
        options: options !== null ? options : undefined,
        numeric: spec.type === 'number',
        decimal: spec.type === 'number' && spec.integer !== true,
        placeholder: String(spec.def),
        disabled: ctx.busy,
        invalidReason,
        onEdit: (next) => ctx.edit(name, next),
        ...resetProps,
      })
    }

    /** A grid of scalar fields (numbers/paths). */
    function FieldGrid(props) {
      return h('div', { style: styles.fieldGrid },
        ...props.names.map(name => h(BoundField, { key: name, name, ctx: props.ctx })))
    }

    /** Vertical stack of switch rows. */
    function SwitchGroup(props) {
      return h('div', { style: { display: 'flex', flexDirection: 'column' } },
        ...props.names.map(name => h(BoundField, { key: name, name, ctx: props.ctx })))
    }

    // ---------------------------------------------------------------------
    // Tab bodies.
    // ---------------------------------------------------------------------

    function ConnectionBadge(props) {
      const t = props.t
      const connected = props.connected
      const color = connected === true
        ? 'var(--dsw-alias-state-success-primary)'
        : connected === false
          ? 'var(--dsw-alias-state-error-primary)'
          : 'var(--dsw-alias-state-idle-primary, var(--dsw-alias-label-tertiary))'
      const label = t(connected === true ? 'connConnected' : connected === false ? 'connDisconnected' : 'connUnknown')
      return h('span', { style: styles.badge, role: 'status', 'aria-label': label },
        h('span', { style: Object.assign({}, styles.badgeDot, { background: color }), 'aria-hidden': 'true' }),
        label)
    }

    function StatCard(props) {
      return h('div', { style: styles.statCard },
        h('span', { style: styles.statLabel }, props.label),
        h('span', { style: styles.statValue, title: typeof props.value === 'string' ? props.value : undefined }, props.value))
    }

    function OverviewTab(props) {
      const { ctx, setup, reloadSetup, onNavigate } = props
      const t = ctx.t
      const [dismissed, setDismissed] = React.useState(() => {
        try {
          return typeof localStorage !== 'undefined' && localStorage.getItem(GUIDE_DISMISS_KEY) === '1'
        } catch { return false }
      })
      const payload = setup.phase === 'ready' || setup.phase === 'refreshing' ? setup.payload : null
      const onebot = payload && typeof payload.onebot === 'object' && payload.onebot !== null ? payload.onebot : null
      const worker = payload && typeof payload.worker === 'object' && payload.worker !== null ? payload.worker : null
      const archive = payload && typeof payload.archive === 'object' && payload.archive !== null ? payload.archive : null
      const workspace = payload && typeof payload.workspace === 'object' && payload.workspace !== null ? payload.workspace : null
      const persona = payload && typeof payload.persona === 'object' && payload.persona !== null ? payload.persona : null
      const backlog = payload && typeof payload.backlog === 'object' && payload.backlog !== null ? payload.backlog : null
      const unknown = t('valueUnknown')
      const presetId = persona && typeof persona.id === 'string' ? persona.id
        : persona && typeof persona.preset === 'string' ? persona.preset
          : typeof ctx.value.personaPreset === 'string' ? ctx.value.personaPreset : 'default'
      const presetOption = PRESET_OPTIONS.find(option => option.id === presetId)
      const workerText = worker === null
        ? unknown
        : worker.prewarmRunning === true
          ? t('workerRunning')
          : worker.workerCreated === true
            ? t('workerReady')
            : t('workerIdle')
      const backlogCount = backlog === null
        ? unknown
        : typeof backlog.pending === 'number' ? String(backlog.pending)
          : typeof backlog.messages === 'number' ? String(backlog.messages)
            : typeof backlog.count === 'number' ? String(backlog.count)
              : Object.values(backlog).reduce((sum, item) => sum + (typeof item === 'number' ? item : 0), 0)
      const guide = deriveGuideSteps(payload)
      const allDone = guide.known && guide.steps.every(step => step.done === true)
      const persistDismiss = (next) => {
        setDismissed(next)
        try {
          if (typeof localStorage !== 'undefined') {
            if (next) localStorage.setItem(GUIDE_DISMISS_KEY, '1')
            else localStorage.removeItem(GUIDE_DISMISS_KEY)
          }
        } catch { /* private mode etc. — the in-memory state still works */ }
      }
      const showGuide = !allDone
      const guideBody = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('p', { style: styles.hint }, t('guideIntro')),
        ...guide.steps.map((step, index) => {
          const done = step.done === true
          const markStyle = Object.assign({}, styles.guideMark, done
            ? { background: 'var(--dsw-alias-state-success-primary)', color: 'var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base))' }
            : { border: '1.5px solid var(--dsw-alias-border-l3)', color: 'var(--dsw-alias-label-tertiary)' })
          return h('div', { key: step.id, style: styles.guideStep },
            h('span', {
              style: markStyle,
              'aria-label': t(done ? 'guideDone' : 'guideTodo'),
              role: 'img',
            }, done ? '✓' : String(index + 1)),
            h('div', { style: styles.guideStepBody },
              h('span', { style: styles.guideStepTitle }, t(`${step.id}Title`)),
              h('p', { style: styles.guideStepText }, t(`${step.id}Body`))),
            h('button', {
              type: 'button',
              className: 'qq-supervisor-inline-action',
              style: Object.assign({}, styles.inlineAction, { alignSelf: 'center', flex: '0 0 auto' }),
              onClick: () => onNavigate(step.tab),
            }, `${t('guideOpenTab')} →`))
        }),
        allDone ? h('p', { style: styles.saved }, t('guideAllDone')) : null)

      return h('div', { style: styles.section },
        h('div', { style: Object.assign({}, styles.row, { justifyContent: 'space-between' }) },
          h('h3', { style: styles.firstSectionHeading }, t('overviewStatusTitle')),
          h('button', {
            type: 'button',
            className: 'qq-supervisor-button',
            onClick: () => { void reloadSetup() },
            disabled: setup.phase === 'loading' || setup.phase === 'refreshing',
            style: Object.assign({}, styles.secondaryButton, setup.phase === 'loading' || setup.phase === 'refreshing' ? styles.disabled : null),
          }, t('overviewRefresh'))),
        setup.phase === 'loading' ? h('p', { style: styles.note, role: 'status' }, t('statusLoading')) : null,
        setup.phase === 'unavailable' ? h('p', { style: styles.warning, role: 'status' }, t('statusUnavailable')) : null,
        h('div', { style: styles.statGrid },
          h(StatCard, { key: 'onebot', label: t('statOnebot'), value: onebotConnected(onebot) === null ? unknown : t(onebotConnected(onebot) === true ? 'connConnected' : 'connDisconnected') }),
          h(StatCard, { key: 'self', label: t('statSelfId'), value: onebot && onebot.selfId !== undefined && onebot.selfId !== null && String(onebot.selfId).length > 0 ? String(onebot.selfId) : unknown }),
          h(StatCard, { key: 'ws', label: t('statWorkspace'), value: workspace && typeof workspace.root === 'string' && workspace.root.length > 0 ? workspace.root : unknown }),
          h(StatCard, { key: 'persona', label: t('statPersona'), value: presetOption ? t(presetOption.label) : presetId }),
          h(StatCard, { key: 'worker', label: t('statWorker'), value: workerText }),
          h(StatCard, { key: 'archive', label: t('statArchive'), value: archive && typeof archive.messages === 'number' ? String(archive.messages) : unknown }),
          h(StatCard, { key: 'backlog', label: t('statBacklog'), value: String(backlogCount) })),
        showGuide
          ? h('div', { style: styles.guideCard },
            h('div', { style: styles.guideHead },
              h('h3', { style: styles.firstSectionHeading }, t('guideTitle')),
              h('button', {
                type: 'button',
                className: 'qq-supervisor-inline-action',
                style: styles.inlineAction,
                'aria-expanded': !dismissed,
                'aria-controls': 'qq-supervisor-guide-body',
                onClick: () => persistDismiss(!dismissed),
              }, t(dismissed ? 'guideExpand' : 'guideDismiss'))),
            h('div', { id: 'qq-supervisor-guide-body', hidden: dismissed }, guideBody))
          : h('p', { style: styles.saved }, t('guideAllDone')))
    }

    /**
     * Persona tab: the previous preset-select + slot-textarea logic, preserved.
     * Drafts live in the shared per-tab store: `personaPreset` plus one text
     * draft per slot field, so switching presets never loses unsaved text.
     */
    function PersonaTab(props) {
      const { ctx } = props
      const t = ctx.t
      const savedPreset = PRESET_OPTIONS.some(option => option.id === ctx.value.personaPreset) ? ctx.value.personaPreset : 'default'
      const preset = typeof ctx.drafts.personaPreset === 'string' ? ctx.drafts.personaPreset : savedPreset
      const selected = PRESET_OPTIONS.find(option => option.id === preset) || PRESET_OPTIONS[0]
      const editable = isFieldEditable('personaPreset', ctx.liveFields, ctx.writable)
      const textEditable = isFieldEditable(selected.field, ctx.liveFields, ctx.writable)
      const savedText = typeof ctx.value[selected.field] === 'string' ? ctx.value[selected.field] : ''
      const activeText = typeof ctx.drafts[selected.field] === 'string' ? ctx.drafts[selected.field] : savedText
      const custom = preset === 'custom'
      const canReset = textEditable && !ctx.busy && !ctx.dirty
      return h('div', { style: styles.section },
        h('h3', { style: styles.firstSectionHeading }, t('personaSection')),
        h('div', { style: styles.field },
          h('div', { style: Object.assign({}, styles.row, { justifyContent: 'space-between' }) },
            h('label', { htmlFor: 'qq-supervisor-persona-preset', style: styles.label }, t('presetLabel')),
            editable ? null : h('span', { style: styles.lockedTag, title: t('fieldLockedHint') }, t('fieldLocked'))),
          h('select', {
            id: 'qq-supervisor-persona-preset',
            value: preset,
            disabled: !editable || ctx.busy,
            onChange: (event) => ctx.edit('personaPreset', event.target.value),
            style: styles.select,
          }, ...PRESET_OPTIONS.map(option => h('option', { key: option.id, value: option.id }, t(option.label)))),
          h('p', { style: styles.hint }, t('presetHint')),
          h('p', { style: styles.hint }, t(selected.desc))),
        h('div', { style: styles.field },
          h('div', { style: Object.assign({}, styles.row, { justifyContent: 'space-between' }) },
            h('label', { htmlFor: 'qq-supervisor-persona-prompt', style: styles.label }, t('promptLabel')),
            textEditable ? null : h('span', { style: styles.lockedTag, title: t('fieldLockedHint') }, t('fieldLocked'))),
          h('textarea', {
            id: 'qq-supervisor-persona-prompt',
            value: activeText,
            rows: 10,
            disabled: !textEditable || ctx.busy,
            placeholder: t('promptPlaceholder'),
            onChange: (event) => ctx.edit(selected.field, event.target.value),
            style: styles.textarea,
            spellCheck: false,
          }),
          h('p', { style: styles.hint }, t('promptHint')),
          activeText.trim().length === 0 ? h('p', { style: styles.note }, t('promptEmpty')) : null,
          custom || !textEditable ? null : h('button', {
            type: 'button',
            className: 'qq-supervisor-inline-action',
            onClick: () => ctx.resetField(selected.field),
            disabled: !canReset,
            title: !canReset && ctx.writable && !ctx.busy ? t('resetBlocked') : undefined,
            style: Object.assign({}, styles.inlineAction, canReset ? null : styles.disabled),
          }, t('resetSlot'))),
        h('p', { style: styles.note }, t('mirrorNote')))
    }

    /**
     * Prompts & memory tab: the two templates, the per-turn memory-injection
     * switch (default off) and byte budgets. The switch sits directly under
     * the memory template it gates.
     */
    function PromptsTab(props) {
      const { ctx } = props
      const t = ctx.t
      const template = (name, sectionKey, hintKey, extraStyle, emptyKey) => {
        const editable = isFieldEditable(name, ctx.liveFields, ctx.writable)
        const saved = typeof ctx.value[name] === 'string' ? ctx.value[name] : ''
        const text = typeof ctx.drafts[name] === 'string' ? ctx.drafts[name] : saved
        const canReset = editable && !ctx.busy && !ctx.dirty
        return h('div', { key: name, style: styles.section },
          h('div', { style: Object.assign({}, styles.row, { justifyContent: 'space-between' }) },
            h('h3', { style: styles.sectionHeading }, t(sectionKey)),
            editable ? null : h('span', { style: styles.lockedTag, title: t('fieldLockedHint') }, t('fieldLocked'))),
          h('textarea', {
            'aria-label': t(sectionKey),
            value: text,
            rows: name === 'operatingPrompt' ? 14 : 5,
            disabled: !editable || ctx.busy,
            onChange: (event) => ctx.edit(name, event.target.value),
            style: Object.assign({}, styles.textarea, extraStyle),
            spellCheck: false,
          }),
          h('p', { style: styles.hint }, t(hintKey)),
          emptyKey && text.trim().length === 0 ? h('p', { style: styles.note }, t(emptyKey)) : null,
          editable ? h('button', {
            type: 'button',
            className: 'qq-supervisor-inline-action',
            onClick: () => ctx.resetField(name),
            disabled: !canReset,
            title: !canReset && ctx.writable && !ctx.busy ? t('resetBlocked') : undefined,
            style: Object.assign({}, styles.inlineAction, canReset ? null : styles.disabled),
          }, t('resetToDefault')) : null)
      }
      return h('div', { style: styles.section },
        template('operatingPrompt', 'operatingSection', 'operatingHint', styles.textareaTall, 'operatingEmpty'),
        template('memoryPrompt', 'memorySection', 'memoryHint', styles.textareaShort, null),
        h(SwitchGroup, { names: ['memoryInjectEnabled', 'frameworkPromptEnabled'], ctx }),
        h('h3', { style: styles.sectionHeading }, t('promptsBudgetGroup')),
        h(FieldGrid, { names: ['memoryMaxBytes', 'memoryPromptMaxBytes', 'personaPromptMaxBytes', 'personaMaxBytes'], ctx }))
    }

    /** QQ behavior tab: pacing numbers, send switches, folded style gate. */
    function BehaviorTab(props) {
      const { ctx } = props
      const t = ctx.t
      const [gateOpen, setGateOpen] = React.useState(false)
      const [jevOpen, setJevOpen] = React.useState(false)
      return h('div', { style: styles.section },
        h('h3', { style: styles.firstSectionHeading }, t('behaviorDigestGroup')),
        h(FieldGrid, { names: ['digestIntervalMs', 'digestAfterSendIntervalMs', 'digestMaxBytes', 'pokeDebounceMs'], ctx }),
        h('h3', { style: styles.sectionHeading }, t('behaviorSendGroup')),
        h(FieldGrid, { names: ['maxMessageChars', 'fileSendMaxBytes', 'fileSendTimeoutMs'], ctx }),
        h(SwitchGroup, { names: ['reactionSyncEnabled', 'autoAcceptGroupInvites', 'remindMissingSend'], ctx }),
        h(FoldSection, {
          id: 'qq-supervisor-style-gate',
          title: t('styleGateGroup'),
          open: gateOpen,
          onToggle: setGateOpen,
          notice: h('p', { style: styles.hint }, t('styleGateGroupHint')),
        },
        h(SwitchGroup, { names: ['styleGateEnabled'], ctx }),
        h(FieldGrid, { names: ['styleMaxChars', 'styleMaxConsecutiveText'], ctx })),
        h(FoldSection, {
          id: 'qq-supervisor-jev-decision',
          title: t('jevGroup'),
          open: jevOpen,
          onToggle: setJevOpen,
          notice: h('p', { style: styles.warning, role: 'note' }, t('jevWarning')),
        },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          h(BoundField, { name: 'jevEnabled', ctx }),
          h(BoundField, { name: 'jevBaseUrl', ctx }),
          h(BoundField, { name: 'jevModel', ctx }),
          h(BoundField, { name: 'jevKey', ctx })),
        h(FieldGrid, { names: ['jevTimeoutMs', 'jevScoreThreshold'], ctx })))
  }

    /** Access tab: four QQ id list editors. */
    function AccessTab(props) {
      const { ctx } = props
      const t = ctx.t
      return h('div', { style: styles.section },
        h('h3', { style: styles.firstSectionHeading }, t('tabAccess')),
        h('p', { style: styles.hint }, t('accessHint')),
        h(BoundField, { name: 'allowUsers', ctx }),
        h(BoundField, { name: 'allowGroups', ctx }),
        h(BoundField, { name: 'denyUsers', ctx }),
        h(BoundField, { name: 'denyGroups', ctx }))
    }

    /** Recall & search tab: switches first, advanced tuning folded away. */
    function RecallTab(props) {
      const { ctx } = props
      const t = ctx.t
      const [advancedOpen, setAdvancedOpen] = React.useState(false)
      return h('div', { style: styles.section },
        h('h3', { style: styles.firstSectionHeading }, t('recallSwitchGroup')),
        h(SwitchGroup, {
          names: ['autoMemoryRecallEnabled', 'autoMemoryRecallSlangEnabled', 'autoHistoryRecallEnabled', 'autoMemeRecallEnabled', 'memeGalleryEnabled'],
          ctx,
        }),
        h(FoldSection, {
          id: 'qq-supervisor-recall-advanced',
          title: t('recallAdvancedGroup'),
          open: advancedOpen,
          onToggle: setAdvancedOpen,
          notice: h('p', { style: styles.hint }, t('recallAdvancedHint')),
        },
        h(SwitchGroup, { names: ['historySemanticEnabled'], ctx }),
        h(FieldGrid, {
          names: [
            'autoMemoryRecallTopK', 'autoMemoryRecallMinSimilarity', 'autoMemoryRecallMinScore', 'autoMemoryRecallMaxChars', 'autoMemoryRecallTimeoutMs',
            'autoMemoryRecallSlangTopK', 'autoMemoryRecallSlangMinSimilarity', 'autoMemoryRecallSlangMinScore',
            'autoHistoryRecallTopK', 'autoHistoryRecallMinSimilarity', 'autoHistoryRecallMinScore', 'autoHistoryRecallMaxChars',
            'autoMemeRecallTopK', 'autoMemeRecallMaxChars', 'autoMemeRecallTimeoutMs', 'autoMemeRecallImageMinScore', 'autoMemeRecallTextMinScore',
            'sessionCompletionSummaryChars',
          ],
          ctx,
        })))
    }

    /** Media & stickers tab, with the model-path fold carrying a warning. */
    function MediaTab(props) {
      const { ctx, setup } = props
      const t = ctx.t
      const [pathsOpen, setPathsOpen] = React.useState(false)
      const [apiOpen, setApiOpen] = React.useState(false)
      const payload = setup.phase === 'ready' || setup.phase === 'refreshing' ? setup.payload : null
      const galleryDir = payload && typeof payload.memeGalleryDir === 'string'
        ? payload.memeGalleryDir
        : typeof ctx.value.memeGalleryDir === 'string' ? ctx.value.memeGalleryDir : ''
      return h('div', { style: styles.section },
        h('h3', { style: styles.firstSectionHeading }, t('mediaDownloadGroup')),
        h(SwitchGroup, { names: ['mediaDownload', 'mediaDownloadAmbient'], ctx }),
        h(FieldGrid, { names: ['mediaMaxBytes', 'mediaTimeoutMs'], ctx }),
        h('h3', { style: styles.sectionHeading }, t('mediaStickerGroup')),
        h(BoundField, { name: 'stickerDir', ctx }),
        h(FieldGrid, { names: ['stickerMaxBytes', 'stickerMaxCount'], ctx }),
        h('h3', { style: styles.sectionHeading }, t('mediaGalleryGroup')),
        h(SwitchGroup, { names: ['memeGalleryCaptureAmbient'], ctx }),
        h(ValueField, {
          id: 'qq-supervisor-field-memeGalleryDir',
          label: t('field_memeGalleryDir'),
          hint: t('hint_memeGalleryDir'),
          locked: true,
          lockedLabel: t('fieldLocked'),
          lockedHint: t('fieldLockedHint'),
          displayValue: galleryDir || t('valueUnknown'),
          text: '',
          onEdit: () => {},
        }),
        h(BoundField, { name: 'localDocsDir', ctx }),
        h(BoundField, { name: 'localDocsFiles', ctx }),
        h(BoundField, { name: 'slangFile', ctx }),
        h(FoldSection, {
          id: 'qq-supervisor-model-paths',
          title: t('modelPathsGroup'),
          open: pathsOpen,
          onToggle: setPathsOpen,
          notice: h('p', { style: styles.warning, role: 'note' }, t('modelPathsWarning')),
        },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          h(BoundField, { name: 'memoryEmbeddingModelDir', ctx }),
          h(BoundField, { name: 'stickerEmbeddingModelDir', ctx }),
          h(BoundField, { name: 'stickerEmbeddingPython', ctx }),
          h(BoundField, { name: 'stickerEmbeddingIndexFile', ctx }))),
        h(BoundField, { name: 'localEmbeddingEnabled', ctx }),
        h(FoldSection, {
          id: 'qq-supervisor-api-embedding',
          title: t('apiEmbeddingGroup'),
          open: apiOpen,
          onToggle: setApiOpen,
          notice: h('p', { style: styles.warning, role: 'note' }, t('apiEmbeddingWarning')),
        },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
          h(BoundField, { name: 'apiEmbeddingEnabled', ctx }),
          h(BoundField, { name: 'apiEmbeddingFormat', ctx }),
          h(BoundField, { name: 'apiEmbeddingBaseUrl', ctx }),
          h(BoundField, { name: 'apiEmbeddingModel', ctx }),
          h(BoundField, { name: 'apiEmbeddingKey', ctx })),
        h(FieldGrid, { names: ['apiEmbeddingDimensions', 'apiEmbeddingTimeoutMs', 'apiEmbeddingBatchSize'], ctx })))
    }

    /** Connection tab: strictly read-only; never enters form.mutate ops. */
    function ConnectionTab(props) {
      const { ctx, setup } = props
      const t = ctx.t
      const value = ctx.value
      const payload = setup.phase === 'ready' || setup.phase === 'refreshing' ? setup.payload : null
      const pick = (key) => {
        if (payload && payload[key] !== undefined && payload[key] !== null) return payload[key]
        if (value[key] !== undefined && value[key] !== null) return value[key]
        return null
      }
      const show = (raw) => raw === null || raw === '' ? t('valueUnknown') : String(raw)
      const transport = pick('transport')
      const tokenSource = pick('tokenSource')
      const tokenEnv = pick('tokenEnv')
      const tokenText = tokenSource === null
        ? t('valueUnknown')
        : typeof tokenSource === 'string' && tokenSource.startsWith('env:')
          ? fillParams(t('connTokenEnv'), { name: tokenSource.slice(4) })
          : tokenSource === 'config'
            ? t('connTokenConfig')
            : tokenSource === 'none'
              ? t('connTokenNone')
              : String(tokenSource)
      const host = pick('listenHost')
      const port = pick('listenPort')
      const path = pick('listenPath')
      const wsAddress = host !== null && port !== null
        ? `ws://${host}:${port}${typeof path === 'string' ? path : '/ws'}`
        : 'ws://127.0.0.1:6199/ws'
      const rows = [
        [t('connTransport'), transport === null ? t('valueUnknown') : t(transport === 'client' ? 'connTransportClient' : 'connTransportServer')],
        [t('connListenHost'), show(host)],
        [t('connListenPort'), show(port)],
        [t('connListenPath'), show(path)],
        [t('connWsUrl'), show(pick('wsUrl'))],
        [t('connExpectedSelfId'), show(pick('expectedSelfId'))],
        [t('connTokenSource'), tokenEnv !== null && tokenText === t('valueUnknown') ? fillParams(t('connTokenEnv'), { name: tokenEnv }) : tokenText],
      ]
      return h('div', { style: styles.section },
        h('h3', { style: styles.firstSectionHeading }, t('connectionTitle')),
        h('p', { style: styles.hint }, t('connectionHint')),
        h('div', { style: styles.connGrid },
          ...rows.flatMap(([label, text], index) => [
            h('span', { key: `l${index}`, style: styles.connLabel }, label),
            h('span', { key: `v${index}`, style: styles.connValue }, text),
          ])),
        h('h3', { style: styles.sectionHeading }, t('napcatGuideTitle')),
        h('p', { style: styles.hint }, t('napcatGuideBody')),
        h('div', { style: styles.readOnlyValue, 'aria-label': t('napcatGuideTitle') }, wsAddress))
    }

    // ---------------------------------------------------------------------
    // The console card: tab navigation + per-tab drafts, save and reset.
    // ---------------------------------------------------------------------

    /**
     * The shared settings describe mirror, when the Host exposes it: its
     * namespace view carries the serialized Config schema whose meta.volatile
     * flags are the authoritative live-field set even without setup-status.
     */
    function useDescribeFace(describe) {
      const subscribe = React.useCallback((listener) => {
        if (describe === null || typeof describe.subscribe !== 'function') return () => {}
        return describe.subscribe(listener)
      }, [describe])
      const getSnapshot = React.useCallback(() => {
        if (describe === null || typeof describe.getSnapshot !== 'function') return null
        try { return describe.getSnapshot() } catch { return null }
      }, [describe])
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    function SettingsConsole(props) {
      const t = props.t
      const form = props.form
      const snapshot = useFormSnapshot(form)
      const state = snapshot !== null && typeof snapshot === 'object' ? snapshot : {}
      const value = state.value !== null && typeof state.value === 'object' ? state.value : {}
      const setupHandle = useSetupStatus()
      const setup = setupHandle.state
      const describeSnapshot = useDescribeFace(props.describe ?? null)
      // Gating precedence: setup-status liveFields > describe-mirror schema
      // meta.volatile > legacy 17-field fallback. All three agree on a current
      // Host; each lower tier keeps an older Host safe (read-only extras).
      let live = resolveLiveFields(setup.phase === 'ready' || setup.phase === 'refreshing' ? setup.payload : null)
      if (live.legacy) {
        const view = describeSnapshot !== null && typeof describeSnapshot === 'object' ? describeSnapshot.view : null
        const namespaces = view !== null && typeof view === 'object' && Array.isArray(view.namespaces) ? view.namespaces : []
        const entryView = namespaces.find(candidate => candidate !== null && typeof candidate === 'object' && candidate.ns === ENTRY_ID)
        const schemaNames = entryView !== undefined ? volatileFieldsFromSchema(entryView.schema) : null
        if (schemaNames !== null && schemaNames.length > 0) live = { fields: new Set(schemaNames), legacy: false }
      }
      const writable = state.writable === true

      const [tab, setTabState] = React.useState('overview')
      // One draft map per tab so switching tabs never mixes save groups.
      const [draftsByTab, setDraftsByTab] = React.useState({})
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [error, setError] = React.useState('')
      const lastRevision = React.useRef(state.revision)

      React.useEffect(() => {
        if (lastRevision.current === state.revision) return
        lastRevision.current = state.revision
        setDraftsByTab({})
        setNotice('')
        setError('')
      }, [state.revision])

      const activeDef = TAB_DEFS.find(def => def.id === tab) || TAB_DEFS[0]
      const drafts = draftsByTab[tab] || {}

      const clearNotice = () => { setNotice(''); setError('') }
      // Every panel stays mounted (hidden) so drafts, fold state and in-flight
      // requests survive tab switches; only the selected panel is visible.
      const setTab = (next) => { setTabState(next); clearNotice() }
      const editIn = (tabId, name, next) => {
        setDraftsByTab(current => {
          const tabDrafts = Object.assign({}, current[tabId] || {})
          tabDrafts[name] = next
          return Object.assign({}, current, { [tabId]: tabDrafts })
        })
        clearNotice()
      }

      // Dirty is keyed off staged edits, not planned ops: an invalid draft (or
      // a draft typed back to the saved value) still counts as unsaved work so
      // Discard stays available, while Save remains blocked by plan.invalid.
      const dirty = Object.keys(drafts).length > 0
      // Per-tab plans keep every panel's Save/Discard state independent even
      // though all panels stay mounted.
      const plans = {}
      for (const def of TAB_DEFS) {
        plans[def.id] = planTabOps(def.fields, draftsByTab[def.id] || {}, value, live.fields, writable)
      }
      const onSaveIn = async (savingTab) => {
        const savingDef = TAB_DEFS.find(def => def.id === savingTab) || TAB_DEFS[0]
        const savingDrafts = draftsByTab[savingTab] || {}
        const renderedPlan = plans[savingTab]
        if (!writable || busy || renderedPlan.ops.length === 0 || renderedPlan.invalid) return
        // Re-plan from the latest snapshot so a concurrent revision bump never
        // sends stale ops; the fence still uses the freshest revision.
        const current = form.getSnapshot()
        const freshValue = current !== null && typeof current === 'object' && current.value !== null && typeof current.value === 'object'
          ? current.value
          : value
        const freshPlan = planTabOps(savingDef.fields, savingDrafts, freshValue, live.fields, current.writable === true)
        if (freshPlan.invalid || freshPlan.ops.length === 0) return
        clearNotice()
        setBusy(true)
        try {
          const ok = await form.mutate(freshPlan.ops, current.revision)
          if (ok) {
            setNotice('saved')
            setDraftsByTab(currentDrafts => {
              const next = Object.assign({}, currentDrafts)
              delete next[savingTab]
              return next
            })
          } else {
            setError('saveFailed')
          }
        } catch {
          setError('saveFailed')
        } finally {
          setBusy(false)
        }
      }
      const onDiscardIn = (discardingTab) => {
        setDraftsByTab(currentDrafts => {
          const next = Object.assign({}, currentDrafts)
          delete next[discardingTab]
          return next
        })
        setNotice('discarded')
        setError('')
      }
      const resetFieldIn = async (tabId, name) => {
        const tabDirty = Object.keys(draftsByTab[tabId] || {}).length > 0
        if (!writable || busy || tabDirty) return
        if (!isFieldEditable(name, live.fields, writable)) return
        clearNotice()
        setBusy(true)
        try {
          const ok = await form.unset(name)
          if (ok) setNotice('resetDone')
          else setError('saveFailed')
        } catch {
          setError('saveFailed')
        } finally {
          setBusy(false)
        }
      }

      // One binding context per tab: hidden panels keep rendering against
      // their own drafts so a save on the visible tab never touches them.
      const ctxFor = (tabId) => ({
        t,
        value,
        writable,
        busy,
        dirty: Object.keys(draftsByTab[tabId] || {}).length > 0,
        drafts: draftsByTab[tabId] || {},
        liveFields: live.fields,
        describeView: describeSnapshot !== null && typeof describeSnapshot === 'object' ? describeSnapshot.view : null,
        edit: (name, next) => editIn(tabId, name, next),
        resetField: (name) => resetFieldIn(tabId, name),
        save: () => onSaveIn(tabId),
        discard: () => onDiscardIn(tabId),
        plan: plans[tabId],
        saveDisabled: !writable || busy || plans[tabId].ops.length === 0 || plans[tabId].invalid,
        notice,
        error,
      })

      const header = h('div', { style: styles.header },
        h('div', { style: styles.headingRow },
          h('h2', { style: styles.heading }, t('title')),
          h(ConnectionBadge, {
            t,
            connected: onebotConnected(setup.payload && typeof setup.payload.onebot === 'object' && setup.payload.onebot !== null ? setup.payload.onebot : null),
          })),
        h('p', { style: styles.description }, t('description')))

      if (state.status !== 'ready') {
        return h('div', { style: styles.root, 'data-qq-supervisor-settings': 'true' },
          h('style', null, STYLE_CSS),
          header,
          h('p', { style: styles.note }, t(state.status === 'unavailable' ? 'unavailable' : 'loading')))
      }

      const tabItems = TAB_DEFS.map(def => ({
        value: def.id,
        label: t(`tab${def.id.charAt(0).toUpperCase()}${def.id.slice(1)}`),
        id: `qq-supervisor-tab-${def.id}`,
        panelId: `qq-supervisor-panel-${def.id}`,
      }))

      // All nine panels stay mounted; only the selected one is visible. This
      // keeps per-tab component state (folds, workspace selection, in-flight
      // loads) alive across tab switches, mirroring FoldSection's hidden-body
      // pattern at the panel level.
      const panelBody = (id) => id === 'overview'
        ? h(OverviewTab, { ctx: ctxFor(id), setup, reloadSetup: setupHandle.reload, onNavigate: setTab })
        : id === 'persona'
          ? h(PersonaTab, { ctx: ctxFor(id) })
          : id === 'prompts'
            ? h(PromptsTab, { ctx: ctxFor(id) })
            : id === 'behavior'
              ? h(BehaviorTab, { ctx: ctxFor(id) })
              : id === 'access'
                ? h(AccessTab, { ctx: ctxFor(id) })
                : id === 'recall'
                  ? h(RecallTab, { ctx: ctxFor(id) })
                  : id === 'media'
                    ? h(MediaTab, { ctx: ctxFor(id), setup })
                    : id === 'workspace'
                      ? h(WorkspaceEditor, { t })
                      : h(ConnectionTab, { ctx: ctxFor(id), setup })

      const showActions = activeDef.fields.length > 0
      const children = [
        h(SegmentedTabs, { key: 'tabs', items: tabItems, value: tab, onChange: setTab, label: t('tabsLabel') }),
        live.legacy ? h('p', { key: 'legacy', style: styles.note }, t('legacyNotice')) : null,
        ...TAB_DEFS.map(def => h('div', {
          key: `panel-${def.id}`,
          id: `qq-supervisor-panel-${def.id}`,
          role: 'tabpanel',
          'aria-labelledby': `qq-supervisor-tab-${def.id}`,
          hidden: def.id !== tab,
          style: def.id === tab ? styles.section : { display: 'none' },
        }, panelBody(def.id))),
      ]
      if (showActions) {
        const activePlan = plans[tab]
        const activeSaveDisabled = !writable || busy || activePlan.ops.length === 0 || activePlan.invalid
        children.push(h('div', { key: 'actions', style: styles.actions },
          h('button', {
            type: 'button',
            className: 'qq-supervisor-button',
            onClick: () => { void onSaveIn(tab) },
            disabled: activeSaveDisabled,
            'aria-busy': busy,
            style: Object.assign({}, styles.save, activeSaveDisabled ? styles.disabled : null),
          }, busy ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            className: 'qq-supervisor-button',
            onClick: () => onDiscardIn(tab),
            disabled: busy || !dirty,
            style: Object.assign({}, styles.secondaryButton, busy || !dirty ? styles.disabled : null),
          }, t('discard')),
          notice ? h('span', { key: 'notice', style: styles.saved, role: 'status' }, t(notice)) : null,
          error ? h('span', { key: 'error', style: styles.error, role: 'alert' }, t(error)) : null))
      }
      if (!writable) {
        children.push(h('p', { key: 'readonly', style: styles.warning }, t('readOnly')))
      }

      return h('div', { style: styles.root, 'data-qq-supervisor-settings': 'true' },
        h('style', null, STYLE_CSS),
        header,
        h('div', { style: styles.card }, ...children))
    }

    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'qq-supervisor-settings: dictionaries')
      const form = ctx.configForms.get(ENTRY_ID)
      // Optional describe face: older Hosts without it keep the legacy gating.
      let describe = null
      try {
        if (typeof ctx.configForms.describe === 'function') describe = ctx.configForms.describe()
      } catch { describe = null }
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'qq-supervisor',
        order: 60,
        label: () => t('title'),
        locale: NS,
        inject: () => ({ form, describe }),
      }, SettingsConsole))
    }

    module.exports = {
      name: 'qq-supervisor-settings',
      apply,
      inject,
      // Pure helpers surfaced for unit tests (test/client.test.js).
      __test: {
        LEGACY_LIVE_FIELDS,
        BAKED_FIELDS,
        FIELDS,
        TAB_DEFS,
        GUIDE_DISMISS_KEY,
        resolveLiveFields,
        volatileFieldsFromSchema,
        isFieldEditable,
        parseNumericDraft,
        formatFieldValue,
        savedBoolean,
        listDraftOf,
        cleanListDraft,
        sameList,
        fillParams,
        planTabOps,
        deriveGuideSteps,
        isSecretField,
        secretFieldSet,
        fieldOptions,
      },
    }
    return module.exports
  },
})
