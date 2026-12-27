/**
 * Browser half of @local/dsh-qq-supervisor.
 *
 * Registers one settings.section ("QQ 总控") where every prompt this plugin
 * injects can be edited: each persona slot (the four built-in presets and
 * Custom), the operating rules, and the memory template. The form uses the
 * official ConfigFormController (`configForms`) and only volatile Config
 * fields, so saving does not remount the QQ runtime.
 *
 * This file is intentionally a plain lazy-CJS client module: third-party
 * packages do not get DSH's TypeScript client build pipeline.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-qq-supervisor',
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

    const zh = {
      title: 'QQ 总控',
      description: '工作区、人格、总控操作规则、记忆模板和表情包缓存目录都在这里编辑。保存后从下一条模型消息起生效。',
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
    }

    const en = {
      title: 'QQ supervisor',
      description: 'Edit the workspace, persona, operating rules, memory template, and sticker cache directory here. Saving takes effect from the next model step.',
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
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: '20px', maxWidth: '760px', boxSizing: 'border-box' },
      header: { display: 'flex', flexDirection: 'column', gap: '6px' },
      heading: { margin: 0, fontSize: '20px', lineHeight: '28px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      description: { margin: 0, fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
      card: {
        display: 'flex', flexDirection: 'column', gap: '22px', padding: '20px', boxSizing: 'border-box',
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
        background: 'var(--dsw-alias-state-business-primary)', color: '#fff', fontSize: '14px', cursor: 'pointer',
      },
      disabled: { opacity: 0.45, cursor: 'default' },
      saved: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-success-primary)' },
      error: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)' },
      warning: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-warn-primary)' },
      note: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
    }

    function h(type, props, ...children) {
      return React.createElement(type, props, ...children)
    }

    function useFormSnapshot(form) {
      const subscribe = React.useCallback((listener) => form.subscribe(listener), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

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

    function PersonaSettingsCard(props) {
      const t = props.t
      const form = props.form
      const snapshot = useFormSnapshot(form)
      const state = snapshot !== null && typeof snapshot === 'object' ? snapshot : {}
      const value = state.value !== null && typeof state.value === 'object' ? state.value : {}
      const savedPreset = PRESET_OPTIONS.some(option => option.id === value.personaPreset) ? value.personaPreset : 'default'
      const savedTexts = {}
      for (const option of PRESET_OPTIONS) {
        savedTexts[option.id] = typeof value[option.field] === 'string' ? value[option.field] : ''
      }
      const savedOperating = typeof value.operatingPrompt === 'string' ? value.operatingPrompt : ''
      const savedMemory = typeof value.memoryPrompt === 'string' ? value.memoryPrompt : ''
      const savedStickerDir = typeof value.stickerDir === 'string' && value.stickerDir.length > 0 ? value.stickerDir : '.qq-stickers'
      const savedRemindMissingSend = value.remindMissingSend !== false

      const [preset, setPreset] = React.useState(savedPreset)
      const [texts, setTexts] = React.useState(() => Object.assign({}, savedTexts))
      const [operating, setOperating] = React.useState(savedOperating)
      const [memory, setMemory] = React.useState(savedMemory)
      const [stickerDir, setStickerDir] = React.useState(savedStickerDir)
      const [remindMissingSend, setRemindMissingSend] = React.useState(savedRemindMissingSend)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [error, setError] = React.useState('')
      const lastRevision = React.useRef(state.revision)

      React.useEffect(() => {
        if (lastRevision.current === state.revision) return
        lastRevision.current = state.revision
        setPreset(savedPreset)
        setTexts(Object.assign({}, savedTexts))
        setOperating(savedOperating)
        setMemory(savedMemory)
        setStickerDir(savedStickerDir)
        setRemindMissingSend(savedRemindMissingSend)
      }, [state.revision])

      const header = [
        h('h2', { key: 'title', style: styles.heading }, t('title')),
        h('p', { key: 'description', style: styles.description }, t('description')),
      ]

      if (state.status !== 'ready') {
        return h('div', { style: styles.root, 'data-qq-supervisor-settings': 'true' },
          h('div', { style: styles.header }, ...header),
          h('p', { style: styles.note }, t(state.status === 'unavailable' ? 'unavailable' : 'loading')))
      }

      const writable = state.writable === true
      const custom = preset === 'custom'
      const activeText = typeof texts[preset] === 'string' ? texts[preset] : ''
      const personaDirty = PRESET_OPTIONS.some(option => texts[option.id] !== savedTexts[option.id])
      const dirty = preset !== savedPreset || personaDirty || operating !== savedOperating
        || memory !== savedMemory || stickerDir !== savedStickerDir
        || remindMissingSend !== savedRemindMissingSend
      const emptyPreset = PRESET_OPTIONS.some(option => option.id !== 'custom'
        && texts[option.id] !== savedTexts[option.id]
        && texts[option.id].trim().length === 0)
      const emptyCustom = custom && activeText.trim().length === 0
      const emptyOperating = operating !== savedOperating && operating.trim().length === 0
      const emptyStickerDir = stickerDir.trim().length === 0
      const selected = PRESET_OPTIONS.find(option => option.id === preset) || PRESET_OPTIONS[0]
      const saveDisabled = !writable || busy || !dirty || emptyPreset || emptyCustom || emptyOperating || emptyStickerDir
      const canReset = writable && !busy && !dirty

      const clearNotice = () => {
        setNotice('')
        setError('')
      }
      const onPreset = (event) => {
        setPreset(event.target.value)
        clearNotice()
      }
      const onPrompt = (event) => {
        const next = event.target.value
        setTexts(current => Object.assign({}, current, { [preset]: next }))
        clearNotice()
      }
      const onOperating = (event) => {
        setOperating(event.target.value)
        clearNotice()
      }
      const onMemory = (event) => {
        setMemory(event.target.value)
        clearNotice()
      }
      const onStickerDir = (event) => {
        setStickerDir(event.target.value)
        clearNotice()
      }
      const onRemindMissingSend = (event) => {
        setRemindMissingSend(event.target.checked)
        clearNotice()
      }
      const onSave = async () => {
        if (saveDisabled) return
        setNotice('')
        setError('')
        setBusy(true)
        try {
          const ops = []
          if (preset !== savedPreset) ops.push({ op: 'set', path: ['personaPreset'], value: preset })
          for (const option of PRESET_OPTIONS) {
            if (texts[option.id] !== savedTexts[option.id]) {
              ops.push({ op: 'set', path: [option.field], value: texts[option.id] })
            }
          }
          if (operating !== savedOperating) ops.push({ op: 'set', path: ['operatingPrompt'], value: operating })
          if (memory !== savedMemory) ops.push({ op: 'set', path: ['memoryPrompt'], value: memory })
          if (stickerDir !== savedStickerDir) ops.push({ op: 'set', path: ['stickerDir'], value: stickerDir.trim() })
          if (remindMissingSend !== savedRemindMissingSend) ops.push({ op: 'set', path: ['remindMissingSend'], value: remindMissingSend })
          if (ops.length === 0) return
          const current = form.getSnapshot()
          const ok = await form.mutate(ops, current.revision)
          if (ok) setNotice('saved')
          else setError('saveFailed')
        } catch (saveError) {
          setError('saveFailed')
        } finally {
          setBusy(false)
        }
      }
      const onReset = async (field) => {
        if (!canReset) return
        setNotice('')
        setError('')
        setBusy(true)
        try {
          const ok = await form.unset(field)
          if (ok) setNotice('resetDone')
          else setError('saveFailed')
        } catch (resetError) {
          setError('saveFailed')
        } finally {
          setBusy(false)
        }
      }
      const resetButton = (field, label, key) => h('button', {
        key,
        type: 'button',
        onClick: () => onReset(field),
        disabled: !canReset,
        title: !canReset && writable && !busy ? t('resetBlocked') : undefined,
        style: Object.assign({}, styles.inlineAction, canReset ? null : styles.disabled),
      }, t(label))

      const personaSection = h('div', { key: 'persona', style: styles.section },
        h('h3', { style: styles.sectionHeading }, t('personaSection')),
        h('div', { style: styles.field },
          h('label', { htmlFor: 'qq-supervisor-persona-preset', style: styles.label }, t('presetLabel')),
          h('select', {
            id: 'qq-supervisor-persona-preset',
            value: preset,
            disabled: !writable || busy,
            onChange: onPreset,
            style: styles.select,
          }, ...PRESET_OPTIONS.map(option => h('option', { key: option.id, value: option.id }, t(option.label)))),
          h('p', { style: styles.hint }, t('presetHint')),
          h('p', { style: styles.hint }, t(selected.desc))),
        h('div', { style: styles.field },
          h('label', { htmlFor: 'qq-supervisor-persona-prompt', style: styles.label }, t('promptLabel')),
          h('textarea', {
            id: 'qq-supervisor-persona-prompt',
            value: activeText,
            rows: 10,
            disabled: !writable || busy,
            placeholder: t('promptPlaceholder'),
            onChange: onPrompt,
            style: styles.textarea,
            spellCheck: false,
          }),
          h('p', { style: styles.hint }, t('promptHint')),
          activeText.trim().length === 0 ? h('p', { style: styles.note }, t('promptEmpty')) : null,
          custom ? null : resetButton(selected.field, 'resetSlot', 'reset-persona')))

      const operatingSection = h('div', { key: 'operating', style: styles.section },
        h('h3', { style: styles.sectionHeading }, t('operatingSection')),
        h('textarea', {
          'aria-label': t('operatingSection'),
          value: operating,
          rows: 14,
          disabled: !writable || busy,
          onChange: onOperating,
          style: Object.assign({}, styles.textarea, styles.textareaTall),
          spellCheck: false,
        }),
        h('p', { style: styles.hint }, t('operatingHint')),
        operating.trim().length === 0 ? h('p', { style: styles.note }, t('operatingEmpty')) : null,
        resetButton('operatingPrompt', 'resetToDefault', 'reset-operating'))

      const memorySection = h('div', { key: 'memory', style: styles.section },
        h('h3', { style: styles.sectionHeading }, t('memorySection')),
        h('textarea', {
          'aria-label': t('memorySection'),
          value: memory,
          rows: 5,
          disabled: !writable || busy,
          onChange: onMemory,
          style: Object.assign({}, styles.textarea, styles.textareaShort),
          spellCheck: false,
        }),
        h('p', { style: styles.hint }, t('memoryHint')),
        resetButton('memoryPrompt', 'resetToDefault', 'reset-memory'))

      const stickerSection = h('div', { key: 'sticker', style: styles.section },
        h('h3', { style: styles.sectionHeading }, t('stickerSection')),
        h('div', { style: styles.field },
          h('label', { htmlFor: 'qq-supervisor-sticker-dir', style: styles.label }, t('stickerDirLabel')),
          h('input', {
            id: 'qq-supervisor-sticker-dir',
            type: 'text',
            value: stickerDir,
            disabled: !writable || busy,
            placeholder: '.qq-stickers',
            onChange: onStickerDir,
            style: styles.input,
            spellCheck: false,
          }),
          h('p', { style: styles.hint }, t('stickerDirHint')),
          emptyStickerDir ? h('p', { style: styles.note }, t('stickerDirEmpty')) : null,
          resetButton('stickerDir', 'resetToDefault', 'reset-sticker')))

      const remindSection = h('div', { key: 'remind', style: styles.section },
        h('h3', { style: styles.sectionHeading }, t('remindSection')),
        h('div', { style: styles.field },
          h('label', { htmlFor: 'qq-supervisor-remind-missing-send', style: styles.label },
            h('input', {
              id: 'qq-supervisor-remind-missing-send',
              type: 'checkbox',
              checked: remindMissingSend,
              disabled: !writable || busy,
              onChange: onRemindMissingSend,
              style: { marginRight: '8px' },
            }),
            t('remindLabel')),
          h('p', { style: styles.hint }, t('remindHint')),
          resetButton('remindMissingSend', 'resetToDefault', 'reset-remind')))

      const children = [
        h(WorkspaceEditor, { key: 'workspace-editor', t }),
        personaSection,
        operatingSection,
        memorySection,
        stickerSection,
        remindSection,
      ]

      children.push(h('div', { key: 'actions', style: styles.actions },
        h('button', {
          type: 'button',
          onClick: onSave,
          disabled: saveDisabled,
          style: Object.assign({}, styles.save, saveDisabled ? styles.disabled : null),
        }, busy ? t('saving') : t('save')),
        notice ? h('span', { key: 'notice', style: styles.saved }, t(notice)) : null,
        error ? h('span', { key: 'error', style: styles.error }, t(error)) : null))

      if (!writable) {
        children.push(h('p', { key: 'readonly', style: styles.warning }, t('readOnly')))
      }
      children.push(h('p', { key: 'mirror', style: styles.note }, t('mirrorNote')))

      return h('div', { style: styles.root, 'data-qq-supervisor-settings': 'true' },
        h('div', { style: styles.header }, ...header),
        h('div', { style: styles.card }, ...children))
    }

    const inject = ['slots', 'locale', 'configForms']

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'qq-supervisor-settings: dictionaries')
      const form = ctx.configForms.get(ENTRY_ID)
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'qq-supervisor',
        order: 60,
        label: () => t('title'),
        locale: NS,
        inject: () => ({ form }),
      }, PersonaSettingsCard))
    }

    module.exports = { name: 'qq-supervisor-settings', apply, inject }
    return module.exports
  },
})
