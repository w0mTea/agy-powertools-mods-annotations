export const SUPPORTED_LANGUAGES = Object.freeze(['zh-CN', 'en']);

export function normalizeLangCode(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase().replaceAll('_', '-');
  if (!trimmed || trimmed === 'auto') return '';
  if (trimmed === 'zh' || trimmed.startsWith('zh-')) return 'zh-CN';
  if (trimmed === 'en' || trimmed.startsWith('en-')) return 'en';
  return '';
}

export function resolveLanguage({
  userLanguage = 'auto',
  hostLanguage = '',
  pageLanguage = '',
  systemLocale = ''
} = {}) {
  const manual = normalizeLangCode(userLanguage);
  if (manual) return manual;
  const host = normalizeLangCode(hostLanguage);
  if (host) return host;
  const page = normalizeLangCode(pageLanguage);
  if (page) return page;
  const sys = normalizeLangCode(systemLocale || Intl.DateTimeFormat().resolvedOptions().locale || '');
  if (sys) return sys;
  return 'en';
}

export const MESSAGES = Object.freeze({
  'zh-CN': {
    appTitle: '批注管理',
    drawerButton: '批注',
    currentSession: '当前会话',
    allSessions: '全部会话',
    searchPlaceholder: '搜索原文、批注、标签或会话标题…',
    sort: {
      by: '排序依据', createdAt: '添加时间', conversation: '对话顺序',
      direction: '排序方向', asc: '正序', desc: '倒序',
      oldest: '最早添加的在前', newest: '最近添加的在前',
      top: '从上到下', bottom: '从下到上'
    },
    allColors: '全部颜色',
    allTypes: '全部类型',
    typeHighlightOnly: '纯高亮',
    typeWithNote: '含批注',
    typeBookmark: '整条书签',
    typeIssues: '异常/冲突',
    allTags: '全部标签',
    emptyCurrent: '当前会话还没有高亮或批注。在 AI 回复、用户消息或展开后的思考原文中划词即可开始标记。',
    emptyAll: '暂无已保存的批注。',
    emptyFiltered: '没有符合当前筛选条件的批注。',
    noActiveConversation: '当前窗口未打开具体对话，可切换到「全部会话」浏览历史批注。',
    targetWindow: '目标窗口',
    selectWindowHint: '多窗口运行中，请选择跳转与引用目标窗口',
    statusConnected: '已连接本机页面',
    statusCdpOffline: 'CDP 调试端口未连接（离线管理可用，请确认已启用 Agy Powertools）',
    statusAuthError: 'Sidecar 鉴权失效，请重启 Antigravity 后重试',
    statusReadOnly: '检测到更高版本数据库，当前已切换为只读安全模式（仅浏览与导出）',
    statusCorrupt: '数据库文件损坏，已隔离到 corrupt/ 目录，请从 backups/ 或 JSON 备份恢复',
    statusRemoteSsh: '检测到远端 SSH 环境，已禁用本地 CDP 挂载；建议在本地桌面端安装使用',
    colors: {
      amber: '暖黄',
      emerald: '翠绿',
      sky: '天蓝',
      rose: '粉红',
      violet: '淡紫'
    },
    roles: {
      agent: 'AI 回复',
      user: '我',
      thinking: '思考'
    },
    states: {
      anchored: '已定位',
      pending: '点击加载原文',
      hidden: '已折叠/原文隐藏',
      ambiguous: '多处匹配',
      orphaned: '原文位置已变化',
      conflict: '区间冲突'
    },
    actions: {
      annotate: '批注',
      bookmark: '书签',
      bookmarkMessage: '收藏此回复',
      bookmarked: '已收藏',
      bookmarkEdit: '编辑书签备忘',
      copy: '复制',
      copyQuote: '复制原文',
      copyWithNote: '复制原文与批注',
      quoteToComposer: '引用到输入框',
      edit: '编辑',
      save: '保存',
      cancel: '取消',
      delete: '删除',
      undo: '撤销',
      close: '关闭',
      backToOverview: '返回概览',
      exportMd: '导出 Markdown',
      exportJson: '备份 JSON',
      importJson: '导入 JSON',
      settings: '设置',
      pillsToggle: '消息角标',
      jump: '定位原文',
      reanchor: '查看候选'
    },
    placeholders: {
      note: '写下你的私有批注…（Cmd/Ctrl+Enter 保存）',
      bookmarkNote: '记录针对整条回复的私有备忘…',
      tagInput: '添加标签，回车确认'
    },
    toasts: {
      sortSaveFailed: '未能保存排序偏好',
      copied: '已复制到剪贴板',
      quotedInserted: '已引用到当前输入框草稿',
      quotedFallback: '当前编辑器不可验证写入，已复制引用到剪贴板，请手动粘贴',
      deletedUndo: '已删除批注',
      restored: '已撤销删除',
      restoreConflict: '已恢复批注，但与现有高亮存在区间冲突',
      overlapSingle: '选区与已有高亮重叠，已为你打开该条编辑',
      overlapMulti: '选区跨越了多条已有高亮，请选择要编辑的条目',
      streamingBlocked: '当前回复正在流式生成中，请稍候输出稳定后再标记',
      jumpSuccess: '已定位到批注位置',
      jumpHiddenThinking: '目标位于折叠思考块中，已尝试展开定位',
      jumpTranslationHidden: '目标位于思考原文，请先切回原文显示后再定位',
      jumpNotFound: '暂未能定位到原文（消息可能已删除或尚未加载）',
      jumpPending: '历史消息尚未加载完成，请稍后重试',
      jumpAmbiguous: '找到多处相似文本，请确认目标位置',
      saved: '已保存',
      saveConflict: '该批注已在另一窗口更新，请刷新后合并修改',
      importDone: '导入完成',
      exportDone: '导出成功',
      readOnlyError: '当前处于只读安全模式，无法写入修改'
    },
    dialogs: {
      unsavedTitle: '有未保存的批注修改',
      unsavedKeep: '继续编辑',
      unsavedDiscard: '放弃修改',
      unsavedSave: '保存并关闭',
      importTitle: '导入 JSON 备份',
      importMerge: '合并导入（保留本地，跳过重复）',
      importReplace: '覆盖导入（仅替换备份声明的作用域）',
      importPreview: '预览导入影响',
      importConfirm: '确认导入',
      exportScopeAll: '全部会话',
      exportScopeCurrent: '当前会话',
      exportIncludeSettings: '同时备份个人设置'
    },
    settings: {
      title: '插件设置',
      language: '界面语言',
      langAuto: '自动跟随',
      langZh: '简体中文',
      langEn: 'English',
      triggerMode: '划词触发方式',
      triggerSelection: '划词自动弹出浮动条',
      triggerHotkey: '仅快捷键触发（零打扰）',
      defaultColor: '默认高亮色',
      contrast: '高亮强度',
      intensityNormal: '常规',
      intensityHigh: '高对比度',
      showPills: '在消息底部操作栏显示收藏/批注图标',
      hotkeys: '快捷键设置',
      hotkeyHighlight: '默认色高亮',
      hotkeyAnnotate: '高亮并批注',
      hotkeyDrawer: '开关快捷抽屉',
      hotkeyReset: '恢复默认快捷键',
      hotkeyClear: '清空'
    }
  },
  en: {
    appTitle: 'Annotations',
    drawerButton: 'Notes',
    currentSession: 'Current',
    allSessions: 'All Sessions',
    searchPlaceholder: 'Search quotes, notes, tags, or titles…',
    sort: {
      by: 'Sort by', createdAt: 'Date added', conversation: 'Chat order',
      direction: 'Sort direction', asc: 'Asc', desc: 'Desc',
      oldest: 'Oldest first', newest: 'Newest first',
      top: 'Top to bottom', bottom: 'Bottom to top'
    },
    allColors: 'All Colors',
    allTypes: 'All Types',
    typeHighlightOnly: 'Highlights',
    typeWithNote: 'With Notes',
    typeBookmark: 'Bookmarks',
    typeIssues: 'Issues',
    allTags: 'All Tags',
    emptyCurrent: 'No highlights or notes in this conversation yet. Select text in AI replies, user messages, or expanded thinking blocks to start.',
    emptyAll: 'No saved annotations yet.',
    emptyFiltered: 'No annotations match your current filters.',
    noActiveConversation: 'No active conversation in this window. Switch to "All Sessions" to browse saved notes.',
    targetWindow: 'Target Window',
    selectWindowHint: 'Multiple Antigravity windows detected. Choose the target window for jump & quote.',
    statusConnected: 'Connected to local page',
    statusCdpOffline: 'CDP port disconnected (offline management available; check Agy Powertools)',
    statusAuthError: 'Sidecar authentication failed. Please restart Antigravity.',
    statusReadOnly: 'Newer database schema detected. Opened in read-only safe mode (browse & export only).',
    statusCorrupt: 'Database corruption detected and quarantined to corrupt/. Restore from backups/ or JSON backup.',
    statusRemoteSsh: 'Remote SSH sidecar detected. Local CDP attachment is disabled; install on your local desktop.',
    colors: {
      amber: 'Amber',
      emerald: 'Emerald',
      sky: 'Sky',
      rose: 'Rose',
      violet: 'Violet'
    },
    roles: {
      agent: 'AI',
      user: 'You',
      thinking: 'Thinking'
    },
    states: {
      anchored: 'Anchored',
      pending: 'Click to load original',
      hidden: 'Collapsed / Hidden',
      ambiguous: 'Multiple matches',
      orphaned: 'Text changed',
      conflict: 'Overlap conflict'
    },
    actions: {
      annotate: 'Note',
      bookmark: 'Bookmark',
      bookmarkMessage: 'Bookmark message',
      bookmarked: 'Bookmarked',
      bookmarkEdit: 'Edit bookmark memo',
      copy: 'Copy',
      copyQuote: 'Copy quote',
      copyWithNote: 'Copy quote & note',
      quoteToComposer: 'Quote to input',
      edit: 'Edit',
      save: 'Save',
      cancel: 'Cancel',
      delete: 'Delete',
      undo: 'Undo',
      close: 'Close',
      backToOverview: 'Overview',
      exportMd: 'Export Markdown',
      exportJson: 'Backup JSON',
      importJson: 'Import JSON',
      settings: 'Settings',
      pillsToggle: 'Edge pills',
      jump: 'Jump to text',
      reanchor: 'Candidates'
    },
    placeholders: {
      note: 'Write a private note… (Cmd/Ctrl+Enter to save)',
      bookmarkNote: 'Write a private memo for this turn…',
      tagInput: 'Add tag, press Enter'
    },
    toasts: {
      sortSaveFailed: 'Could not save sort preferences',
      copied: 'Copied to clipboard',
      quotedInserted: 'Inserted quote into composer draft',
      quotedFallback: 'Composer write could not be verified. Copied quote to clipboard instead.',
      deletedUndo: 'Annotation deleted',
      restored: 'Delete undone',
      restoreConflict: 'Restored with an overlap conflict against a newer highlight',
      overlapSingle: 'Selection overlaps an existing highlight — opened it for editing',
      overlapMulti: 'Selection spans multiple highlights — pick one to edit',
      streamingBlocked: 'Reply is still streaming. Wait until it settles to annotate.',
      jumpSuccess: 'Scrolled to annotation',
      jumpHiddenThinking: 'Target is inside a collapsed thinking block — expanding',
      jumpTranslationHidden: 'Target is on original thinking text — switch back to original to locate',
      jumpNotFound: 'Could not locate original text (message deleted or not yet loaded)',
      jumpPending: 'Conversation history is still loading. Please try again shortly.',
      jumpAmbiguous: 'Multiple similar matches found — please confirm target',
      saved: 'Saved',
      saveConflict: 'Updated in another window — refresh before saving',
      importDone: 'Import complete',
      exportDone: 'Export complete',
      readOnlyError: 'Storage is in read-only safe mode'
    },
    dialogs: {
      unsavedTitle: 'Unsaved note changes',
      unsavedKeep: 'Keep editing',
      unsavedDiscard: 'Discard',
      unsavedSave: 'Save & close',
      importTitle: 'Import JSON Backup',
      importMerge: 'Merge (keep local, skip duplicates)',
      importReplace: 'Replace (only within declared backup scope)',
      importPreview: 'Preview import',
      importConfirm: 'Confirm import',
      exportScopeAll: 'All sessions',
      exportScopeCurrent: 'Current session',
      exportIncludeSettings: 'Include personal settings'
    },
    settings: {
      title: 'Settings',
      language: 'Language',
      langAuto: 'Auto',
      langZh: '简体中文',
      langEn: 'English',
      triggerMode: 'Selection trigger',
      triggerSelection: 'Show toolbar on text selection',
      triggerHotkey: 'Hotkey only (zero distraction)',
      defaultColor: 'Default highlight color',
      contrast: 'Highlight intensity',
      intensityNormal: 'Normal',
      intensityHigh: 'High contrast',
      showPills: 'Show bookmark/annotation icon in message action bar',
      hotkeys: 'Hotkeys',
      hotkeyHighlight: 'Highlight (default color)',
      hotkeyAnnotate: 'Highlight & annotate',
      hotkeyDrawer: 'Toggle quick drawer',
      hotkeyReset: 'Reset defaults',
      hotkeyClear: 'Clear'
    }
  }
});

export function getMessages(lang = 'en') {
  return MESSAGES[lang] || MESSAGES.en;
}
