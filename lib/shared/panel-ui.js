// Shared safe-DOM management panel UI used by BOTH the native Aux Pane and in-page quick drawer.
// Strictly uses safe DOM APIs (createElement / textContent) to satisfy agy-powertools companion security rules.
(function (globalScope) {
  function el(doc, tag, props = {}, ...children) {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = String(v);
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) node.style[sk] = sv;
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        node.appendChild(doc.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    }
    return node;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatShortTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function compareAdded(a, b) {
    return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  }

  const roleOrder = { user: 0, thinking: 1, agent: 2 };

  function conversationPosition(item, positions) {
    const message = item.anchor.message;
    const live = positions?.[item.id];
    // Older offline records only have per-role indices. Approximate alternating turns.
    const index = live?.[0] ?? message.conversationIndex ?? message.stepIndex ??
      (message.messageIndex * 2 + (message.role === 'user' ? 0 : 1));
    return [
      index,
      roleOrder[message.role],
      live?.[1] ?? message.blockIndex ?? 0,
      live?.[2] ?? item.anchor.startOffset ?? -1
    ];
  }

  function comparePosition(a, b, positions) {
    const left = conversationPosition(a, positions);
    const right = conversationPosition(b, positions);
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2] ||
      left[3] - right[3] || compareAdded(a, b);
  }

  function createAnnotationsPanel({
    doc = globalScope.document,
    root,
    mode = 'aux', // 'aux' | 'drawer'
    transport,
    messagesByLang,
    colorIds = ['amber', 'emerald', 'sky', 'rose', 'violet'],
    anchorStatesMap = null,
    onClose = null
  }) {
    const state = {
      scopeTab: 'current', // 'current' | 'all'
      search: '',
      colorFilter: '',
      typeFilter: 'all', // 'all' | 'highlight-only' | 'with-note' | 'bookmark' | 'issues'
      tagFilter: '',
      sortBy: 'createdAt',
      sortDirection: 'desc',
      selectedWindowId: '',
      showSettings: false,
      showExportImport: false,
      editingId: '',
      editingDraft: null, // { color, note, tags, dirty }
      collapsedConvs: new Set(),
      toast: null, // { text, undoId?, timer? }
      importPreview: null,
      importMode: 'merge',
      importRawJson: '',
      exportScope: 'all',
      exportIncludeSettings: false,
      snapshot: {
        storageMode: 'read-write',
        revision: 0,
        resolvedLanguage: 'zh-CN',
        cdpStatus: { state: 'DISCOVERING', remoteSsh: false },
        windows: [],
        defaultWindowId: '',
        conversations: [],
        settings: null,
        items: []
      }
    };

    const container = el(doc, 'div', {
      className: `ptmod-annotations-panel ptmod-annotations-panel--${mode}`,
      translate: 'no',
      'data-ptmod-annotations-ignore': 'true',
      role: 'region',
      'aria-label': 'Annotations'
    });
    clearChildren(root);
    root.appendChild(container);

    function t() {
      const lang = state.snapshot.resolvedLanguage || 'zh-CN';
      return (messagesByLang && (messagesByLang[lang] || messagesByLang.en)) || {};
    }

    function showToast(text, { undoId = '', durationMs = 3500 } = {}) {
      if (state.toast?.timer) clearTimeout(state.toast.timer);
      const timer = setTimeout(() => {
        state.toast = null;
        renderToast();
      }, durationMs);
      state.toast = { text, undoId, timer };
      renderToast();
    }

    function getActiveWindow() {
      const windows = state.snapshot.windows || [];
      if (state.selectedWindowId) {
        const hit = windows.find(w => w.windowId === state.selectedWindowId);
        if (hit) return hit;
      }
      if (state.snapshot.defaultWindowId) {
        const def = windows.find(w => w.windowId === state.snapshot.defaultWindowId);
        if (def) return def;
      }
      return windows[0] || null;
    }

    function getAnchorState(item) {
      if (!anchorStatesMap) return 'anchored';
      return anchorStatesMap.get(item.id) || 'anchored';
    }

    function computeFilteredItems() {
      const all = state.snapshot.items || [];
      const activeWin = getActiveWindow();
      const needle = state.search.trim().toLowerCase();
      const convTitleMap = new Map(
        (state.snapshot.conversations || []).map(c => [`${c.scopeId}::${c.conversationId}`, c.title || c.conversationId])
      );

      return all.filter(item => {
        if (state.scopeTab === 'current') {
          if (!activeWin?.conversationId) return false;
          if (item.conversationId !== activeWin.conversationId) return false;
          if (activeWin.scopeId && item.scopeId !== activeWin.scopeId) return false;
        }
        if (state.colorFilter && item.color !== state.colorFilter) return false;
        if (state.tagFilter && !(item.tags || []).includes(state.tagFilter)) return false;
        if (state.typeFilter === 'highlight-only') {
          if (item.kind !== 'highlight' || (item.note || '').trim() !== '') return false;
        } else if (state.typeFilter === 'with-note') {
          if ((item.note || '').trim() === '') return false;
        } else if (state.typeFilter === 'bookmark') {
          if (item.kind !== 'bookmark') return false;
        } else if (state.typeFilter === 'issues') {
          const st = getAnchorState(item);
          if (!['ambiguous', 'orphaned', 'conflict'].includes(st)) return false;
        }
        if (needle) {
          const title = convTitleMap.get(`${item.scopeId}::${item.conversationId}`) || '';
          const excerpt = item.anchor?.type === 'text' ? item.anchor.quote : (item.anchor?.excerpt || '');
          const hay = `${title}\n${excerpt}\n${item.note || ''}\n${(item.tags || []).join(' ')}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });
    }

    async function changeSort(key, value) {
      if (state[key] === value) return;
      state[key] = value;
      render();
      if (state.snapshot.storageMode !== 'read-write') return;
      try {
        const res = await transport.updateSettings({ [key]: value });
        if (!res?.ok) showToast(t().toasts.sortSaveFailed);
      } catch {
        showToast(t().toasts.sortSaveFailed);
      }
    }

    function renderSortControls() {
      const labels = t().sort;
      const byTime = state.sortBy === 'createdAt';
      function option(key, value, text, title) {
        const selected = state[key] === value;
        return el(doc, 'button', {
          type: 'button',
          className: `ptmod-annotations-chip${selected ? ' is-active' : ''}`,
          'aria-pressed': String(selected),
          text, title,
          onClick: () => changeSort(key, value)
        });
      }
      return el(doc, 'div', { className: 'ptmod-annotations-filter-row ptmod-annotations-sort' },
        el(doc, 'div', { className: 'ptmod-annotations-row', role: 'group', 'aria-label': labels.by },
          option('sortBy', 'createdAt', labels.createdAt),
          option('sortBy', 'conversation', labels.conversation)
        ),
        el(doc, 'div', { className: 'ptmod-annotations-row', role: 'group', 'aria-label': labels.direction },
          option('sortDirection', 'asc', `↑ ${labels.asc}`, byTime ? labels.oldest : labels.top),
          option('sortDirection', 'desc', `↓ ${labels.desc}`, byTime ? labels.newest : labels.bottom)
        )
      );
    }

    function collectAllTags() {
      const counts = new Map();
      for (const item of state.snapshot.items || []) {
        for (const tag of item.tags || []) {
          counts.set(tag, (counts.get(tag) || 0) + 1);
        }
      }
      return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
    }

    async function copyToClipboard(text) {
      const msg = t();
      try {
        if (globalScope.navigator?.clipboard?.writeText) {
          await globalScope.navigator.clipboard.writeText(text);
        } else {
          const ta = doc.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          doc.body.appendChild(ta);
          ta.select();
          doc.execCommand('copy');
          ta.remove();
        }
        showToast(msg.toasts?.copied || 'Copied');
        return true;
      } catch {
        return false;
      }
    }

    async function handleDelete(item) {
      const msg = t();
      try {
        const res = await transport.deleteAnnotation(item.id, { expectedItemVersion: item.itemVersion });
        if (!res?.ok) {
          showToast(res?.error?.message || msg.toasts?.readOnlyError || 'Delete failed');
          return;
        }
        if (state.editingId === item.id) {
          state.editingId = '';
          state.editingDraft = null;
        }
        showToast(msg.toasts?.deletedUndo || 'Deleted', { undoId: item.id, durationMs: 8000 });
      } catch (err) {
        showToast(err?.message || 'Delete failed');
      }
    }

    async function handleUndo(id) {
      const msg = t();
      try {
        const res = await transport.restoreAnnotation(id);
        if (!res?.ok) {
          showToast(res?.error?.message || 'Undo failed');
          return;
        }
        const conflicts = res.result?.conflictIds || [];
        showToast(conflicts.length > 0 ? (msg.toasts?.restoreConflict || 'Restored with conflict') : (msg.toasts?.restored || 'Restored'));
      } catch (err) {
        showToast(err?.message || 'Undo failed');
      }
    }

    async function handleSaveEdit(item) {
      const msg = t();
      if (!state.editingDraft) return;
      try {
        const res = await transport.updateAnnotation(
          item.id,
          {
            color: state.editingDraft.color,
            note: state.editingDraft.note,
            tags: state.editingDraft.tags
          },
          { expectedItemVersion: item.itemVersion }
        );
        if (!res?.ok) {
          if (res?.error?.code === 'REVISION_CONFLICT') {
            showToast(msg.toasts?.saveConflict || 'Conflict detected');
          } else {
            showToast(res?.error?.message || 'Save failed');
          }
          return;
        }
        state.editingId = '';
        state.editingDraft = null;
        showToast(msg.toasts?.saved || 'Saved', { durationMs: 1800 });
        render();
      } catch (err) {
        showToast(err?.message || 'Save failed');
      }
    }

    async function handleJump(item) {
      const msg = t();
      const activeWin = getActiveWindow();
      try {
        const res = await transport.requestJump({
          targetWindowId: activeWin?.windowId || '',
          scopeId: item.scopeId,
          conversationId: item.conversationId,
          annotationId: item.id
        });
        if (!res?.ok) {
          showToast(res?.error?.message || msg.toasts?.jumpNotFound || 'Jump failed');
        }
      } catch (err) {
        showToast(err?.message || 'Jump failed');
      }
    }

    async function handleQuote(item) {
      const msg = t();
      const activeWin = getActiveWindow();
      const quoteText = item.anchor?.type === 'text' ? item.anchor.quote : (item.anchor?.excerpt || '');
      const formatted = item.note?.trim()
        ? `> ${quoteText.replace(/\n/g, '\n> ')}\n\n${item.note.trim()}`
        : `> ${quoteText.replace(/\n/g, '\n> ')}`;

      try {
        const res = await transport.requestQuote({
          targetWindowId: activeWin?.windowId || '',
          expectedConversationId: activeWin?.conversationId || '',
          annotationId: item.id,
          text: formatted
        });
        const status = res?.result?.status;
        if (res?.ok && status === 'inserted') {
          showToast(msg.toasts?.quotedInserted || 'Inserted');
        } else {
          await copyToClipboard(formatted);
          showToast(msg.toasts?.quotedFallback || 'Copied to clipboard');
        }
      } catch {
        await copyToClipboard(formatted);
        showToast(msg.toasts?.quotedFallback || 'Copied to clipboard');
      }
    }

    function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = doc.createElement('a');
      a.href = url;
      a.download = filename;
      doc.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function renderStatusBanner() {
      const msg = t();
      const { storageMode, cdpStatus } = state.snapshot;
      let level = '';
      let text = '';

      if (storageMode === 'corrupt') {
        level = 'error';
        text = msg.statusCorrupt;
      } else if (storageMode === 'read-only-future') {
        level = 'warn';
        text = msg.statusReadOnly;
      } else if (cdpStatus?.authError) {
        level = 'error';
        text = msg.statusAuthError;
      } else if (cdpStatus?.remoteSsh) {
        level = 'warn';
        text = msg.statusRemoteSsh;
      } else if (mode === 'aux' && cdpStatus?.state !== 'READY') {
        level = 'info';
        text = msg.statusCdpOffline;
      }
      if (!text) return null;
      return el(doc, 'div', { className: `ptmod-annotations-banner ptmod-annotations-banner--${level}`, text });
    }

    function renderWindowSelector() {
      if (mode !== 'aux') return null;
      const windows = state.snapshot.windows || [];
      if (windows.length <= 1) return null;
      const msg = t();
      const activeWin = getActiveWindow();

      const select = el(
        doc,
        'select',
        {
          className: 'ptmod-annotations-select',
          'aria-label': msg.targetWindow,
          onChange: e => {
            state.selectedWindowId = e.target.value;
            render();
          }
        },
        windows.map((w, idx) =>
          el(doc, 'option', {
            value: w.windowId,
            selected: w.windowId === activeWin?.windowId,
            text: `#${idx + 1} ${w.conversationTitle || w.conversationId || w.scopeId}${w.focused ? ' ★' : ''}`
          })
        )
      );

      return el(
        doc,
        'div',
        { className: 'ptmod-annotations-window-bar' },
        el(doc, 'span', { className: 'ptmod-annotations-label', text: msg.targetWindow }),
        select
      );
    }

    function renderSettingsPane() {
      if (!state.showSettings || !state.snapshot.settings) return null;
      const msg = t();
      const s = state.snapshot.settings;
      const readOnly = state.snapshot.storageMode !== 'read-write';

      async function patchSetting(patch) {
        const res = await transport.updateSettings(patch);
        if (!res?.ok) showToast(res?.error?.message || 'Settings update failed');
      }

      return el(
        doc,
        'div',
        { className: 'ptmod-annotations-subpane' },
        el(doc, 'div', { className: 'ptmod-annotations-subpane-title', text: msg.settings?.title }),
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-field' },
          el(doc, 'label', { text: msg.settings?.language }),
          el(
            doc,
            'select',
            {
              className: 'ptmod-annotations-select',
              disabled: readOnly,
              onChange: e => patchSetting({ language: e.target.value })
            },
            el(doc, 'option', { value: 'auto', selected: s.language === 'auto', text: msg.settings?.langAuto }),
            el(doc, 'option', { value: 'zh-CN', selected: s.language === 'zh-CN', text: msg.settings?.langZh }),
            el(doc, 'option', { value: 'en', selected: s.language === 'en', text: msg.settings?.langEn })
          )
        ),
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-field' },
          el(doc, 'label', { text: msg.settings?.triggerMode }),
          el(
            doc,
            'select',
            {
              className: 'ptmod-annotations-select',
              disabled: readOnly,
              onChange: e => patchSetting({ triggerMode: e.target.value })
            },
            el(doc, 'option', { value: 'selection', selected: s.triggerMode === 'selection', text: msg.settings?.triggerSelection }),
            el(doc, 'option', { value: 'hotkey', selected: s.triggerMode === 'hotkey', text: msg.settings?.triggerHotkey })
          )
        ),
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-field' },
          el(doc, 'label', { text: msg.settings?.contrast }),
          el(
            doc,
            'select',
            {
              className: 'ptmod-annotations-select',
              disabled: readOnly,
              onChange: e => patchSetting({ highlightIntensity: e.target.value, highContrast: e.target.value === 'high' })
            },
            el(doc, 'option', { value: 'normal', selected: s.highlightIntensity !== 'high', text: msg.settings?.intensityNormal }),
            el(doc, 'option', { value: 'high', selected: s.highlightIntensity === 'high', text: msg.settings?.intensityHigh })
          )
        ),
        el(
          doc,
          'label',
          { className: 'ptmod-annotations-checkbox' },
          el(doc, 'input', {
            type: 'checkbox',
            checked: Boolean(s.showSummaryPillsByDefault),
            disabled: readOnly,
            onChange: e => patchSetting({ showSummaryPillsByDefault: Boolean(e.target.checked) })
          }),
          el(doc, 'span', { text: msg.settings?.showPills })
        ),
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-hotkeys' },
          el(doc, 'div', { className: 'ptmod-annotations-label', text: msg.settings?.hotkeys }),
          ...['highlight', 'annotate', 'toggleDrawer'].map(key => {
            const labelKey =
              key === 'highlight' ? 'hotkeyHighlight' : key === 'annotate' ? 'hotkeyAnnotate' : 'hotkeyDrawer';
            const input = el(doc, 'input', {
              type: 'text',
              className: 'ptmod-annotations-input ptmod-annotations-input--sm',
              value: s.hotkeys?.[key] || '',
              placeholder: 'Ctrl+Shift+H',
              disabled: readOnly,
              onKeyDown: e => {
                if (e.key === 'Tab' || e.key === 'Escape') return;
                e.preventDefault();
                e.stopPropagation();
                if (e.key === 'Backspace' || e.key === 'Delete') {
                  patchSetting({ hotkeys: { [key]: null } });
                  return;
                }
                const mods = [];
                if (e.ctrlKey) mods.push('Ctrl');
                if (e.altKey) mods.push('Alt');
                if (e.shiftKey) mods.push('Shift');
                if (e.metaKey) mods.push('Meta');
                const code = e.code || '';
                let mainKey = '';
                if (/^Key([A-Z])$/.test(code)) mainKey = code.slice(3);
                else if (/^Digit([0-9])$/.test(code)) mainKey = code.slice(5);
                else if (/^F([1-9]|1[0-2])$/.test(code)) mainKey = code;
                if (mods.length >= 1 && mainKey) {
                  patchSetting({ hotkeys: { [key]: `${mods.join('+')}+${mainKey}` } });
                }
              }
            });
            return el(
              doc,
              'div',
              { className: 'ptmod-annotations-hotkey-row' },
              el(doc, 'span', { text: msg.settings?.[labelKey] || key }),
              input,
              el(doc, 'button', {
                type: 'button',
                className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
                disabled: readOnly,
                text: msg.settings?.hotkeyClear,
                onClick: () => patchSetting({ hotkeys: { [key]: null } })
              })
            );
          })
        )
      );
    }

    function renderExportImportPane() {
      if (!state.showExportImport) return null;
      const msg = t();
      const activeWin = getActiveWindow();
      const readOnly = state.snapshot.storageMode !== 'read-write';
      const canJsonBackup = mode === 'aux' && typeof transport.exportJson === 'function';

      async function doExportMarkdown() {
        const currentOnly = state.exportScope === 'current' && activeWin?.conversationId;
        const res = await transport.exportMarkdown({
          scopeId: currentOnly ? activeWin.scopeId : '',
          conversationId: currentOnly ? activeWin.conversationId : ''
        });
        if (res?.ok && typeof res.result?.markdown === 'string') {
          downloadTextFile(
            currentOnly ? `annotations-${activeWin.conversationId.slice(0, 8)}.md` : 'annotations-all.md',
            res.result.markdown,
            'text/markdown;charset=utf-8'
          );
          showToast(msg.toasts?.exportDone || 'Exported');
        }
      }

      async function doExportJson() {
        const currentOnly = state.exportScope === 'current' && activeWin?.conversationId;
        const res = await transport.exportJson({
          scope: currentOnly ? 'conversation' : 'all',
          scopeId: currentOnly ? activeWin.scopeId : 'local',
          conversationId: currentOnly ? activeWin.conversationId : '',
          includeSettings: state.exportIncludeSettings
        });
        if (res?.ok && res.result?.backup) {
          downloadTextFile(
            currentOnly ? `annotations-backup-${activeWin.conversationId.slice(0, 8)}.json` : 'annotations-backup.json',
            JSON.stringify(res.result.backup, null, 2),
            'application/json;charset=utf-8'
          );
          showToast(msg.toasts?.exportDone || 'Exported');
        }
      }

      async function doImport(dryRun) {
        if (!state.importRawJson) return;
        const res = await transport.importJson(state.importRawJson, { mode: state.importMode, dryRun });
        if (!res?.ok) {
          showToast(res?.error?.message || 'Import failed');
          return;
        }
        if (dryRun) {
          state.importPreview = res.result;
          render();
        } else {
          state.importPreview = null;
          state.importRawJson = '';
          showToast(`${msg.toasts?.importDone || 'Imported'} (+${res.result?.imported ?? 0})`);
          render();
        }
      }

      const children = [
        el(doc, 'div', { className: 'ptmod-annotations-subpane-title', text: `${msg.actions?.exportMd} / ${msg.actions?.importJson}` }),
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-row' },
          el(
            doc,
            'select',
            {
              className: 'ptmod-annotations-select',
              onChange: e => { state.exportScope = e.target.value; }
            },
            el(doc, 'option', { value: 'all', selected: state.exportScope === 'all', text: msg.dialogs?.exportScopeAll }),
            el(doc, 'option', {
              value: 'current',
              selected: state.exportScope === 'current',
              disabled: !activeWin?.conversationId,
              text: msg.dialogs?.exportScopeCurrent
            })
          ),
          el(doc, 'button', {
            type: 'button',
            className: 'ptmod-annotations-btn',
            text: msg.actions?.exportMd,
            onClick: doExportMarkdown
          })
        )
      ];

      if (canJsonBackup) {
        children.push(
          el(
            doc,
            'div',
            { className: 'ptmod-annotations-row' },
            el(
              doc,
              'label',
              { className: 'ptmod-annotations-checkbox' },
              el(doc, 'input', {
                type: 'checkbox',
                checked: state.exportIncludeSettings,
                onChange: e => { state.exportIncludeSettings = Boolean(e.target.checked); }
              }),
              el(doc, 'span', { text: msg.dialogs?.exportIncludeSettings })
            ),
            el(doc, 'button', {
              type: 'button',
              className: 'ptmod-annotations-btn',
              text: msg.actions?.exportJson,
              onClick: doExportJson
            })
          ),
          el(
            doc,
            'div',
            { className: 'ptmod-annotations-import-box' },
            el(
              doc,
              'select',
              {
                className: 'ptmod-annotations-select',
                disabled: readOnly,
                onChange: e => { state.importMode = e.target.value; state.importPreview = null; render(); }
              },
              el(doc, 'option', { value: 'merge', selected: state.importMode === 'merge', text: msg.dialogs?.importMerge }),
              el(doc, 'option', { value: 'replace', selected: state.importMode === 'replace', text: msg.dialogs?.importReplace })
            ),
            el(doc, 'input', {
              type: 'file',
              accept: '.json,application/json',
              disabled: readOnly,
              onChange: async e => {
                const file = e.target.files?.[0];
                if (!file) return;
                state.importRawJson = await file.text();
                state.importPreview = null;
                await doImport(true);
              }
            }),
            state.importPreview
              ? el(
                  doc,
                  'div',
                  { className: 'ptmod-annotations-preview' },
                  el(doc, 'div', {
                    text: `+${state.importPreview.imported} / skip ${state.importPreview.skippedCount} / conflicts ${state.importPreview.conflicts?.length || 0}`
                  }),
                  el(doc, 'button', {
                    type: 'button',
                    className: 'ptmod-annotations-btn ptmod-annotations-btn--primary',
                    disabled: readOnly,
                    text: msg.dialogs?.importConfirm,
                    onClick: () => doImport(false)
                  })
                )
              : null
          )
        );
      }

      return el(doc, 'div', { className: 'ptmod-annotations-subpane' }, ...children);
    }

    function renderCard(item) {
      const msg = t();
      const isEditing = state.editingId === item.id;
      const excerpt = item.anchor?.type === 'text' ? item.anchor.quote : (item.anchor?.excerpt || '');
      const roleLabel = msg.roles?.[item.anchor?.message?.role] || item.anchor?.message?.role || '';
      const anchorState = getAnchorState(item);
      const readOnly = state.snapshot.storageMode !== 'read-write';

      if (isEditing && state.editingDraft) {
        const draft = state.editingDraft;
        const tagInput = el(doc, 'input', {
          type: 'text',
          className: 'ptmod-annotations-input ptmod-annotations-input--sm',
          placeholder: msg.placeholders?.tagInput,
          onKeyDown: e => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              e.stopPropagation();
              const val = tagInput.value.trim().replace(/,+$/, '');
              if (val && !draft.tags.includes(val) && draft.tags.length < 12) {
                draft.tags = [...draft.tags, val];
                draft.dirty = true;
                tagInput.value = '';
                render();
              }
            }
          }
        });

        const noteArea = el(doc, 'textarea', {
          className: 'ptmod-annotations-textarea',
          rows: 3,
          placeholder: item.kind === 'bookmark' ? msg.placeholders?.bookmarkNote : msg.placeholders?.note,
          onInput: e => {
            draft.note = e.target.value;
            draft.dirty = true;
          },
          onKeyDown: e => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              handleSaveEdit(item);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              if (!draft.dirty || globalScope.confirm?.(msg.dialogs?.unsavedTitle || 'Discard changes?')) {
                state.editingId = '';
                state.editingDraft = null;
                render();
              }
            }
          }
        });
        noteArea.value = draft.note;

        return el(
          doc,
          'div',
          { className: `ptmod-annotations-card ptmod-annotations-card--editing ptmod-annotations-color-${draft.color}` },
          el(
            doc,
            'div',
            { className: 'ptmod-annotations-color-row' },
            ...colorIds.map(c =>
              el(doc, 'button', {
                type: 'button',
                className: `ptmod-annotations-dot ptmod-annotations-dot--${c}${draft.color === c ? ' is-active' : ''}`,
                'aria-label': msg.colors?.[c] || c,
                onClick: () => {
                  draft.color = c;
                  draft.dirty = true;
                  render();
                }
              })
            )
          ),
          noteArea,
          el(
            doc,
            'div',
            { className: 'ptmod-annotations-tags-edit' },
            ...draft.tags.map(tag =>
              el(
                doc,
                'span',
                { className: 'ptmod-annotations-tag' },
                `#${tag}`,
                el(doc, 'button', {
                  type: 'button',
                  className: 'ptmod-annotations-tag-x',
                  text: '×',
                  'aria-label': 'remove',
                  onClick: () => {
                    draft.tags = draft.tags.filter(x => x !== tag);
                    draft.dirty = true;
                    render();
                  }
                })
              )
            ),
            tagInput
          ),
          el(
            doc,
            'div',
            { className: 'ptmod-annotations-card-actions' },
            el(doc, 'button', {
              type: 'button',
              className: 'ptmod-annotations-btn ptmod-annotations-btn--primary',
              text: msg.actions?.save,
              onClick: () => handleSaveEdit(item)
            }),
            el(doc, 'button', {
              type: 'button',
              className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
              text: msg.actions?.cancel,
              onClick: () => {
                state.editingId = '';
                state.editingDraft = null;
                render();
              }
            })
          )
        );
      }

      const metaBadges = [
        el(doc, 'span', { className: 'ptmod-annotations-badge', text: roleLabel })
      ];
      if (item.kind === 'bookmark') {
        metaBadges.push(el(doc, 'span', { className: 'ptmod-annotations-badge ptmod-annotations-badge--bm', text: msg.actions?.bookmark }));
      }
      if (anchorState !== 'anchored') {
        metaBadges.push(
          el(doc, 'span', {
            className: `ptmod-annotations-badge ptmod-annotations-badge--state-${anchorState}`,
            text: msg.states?.[anchorState] || anchorState
          })
        );
      }

      return el(
        doc,
        'article',
        {
          className: `ptmod-annotations-card ptmod-annotations-color-${item.color}`,
          tabIndex: 0,
          onClick: e => {
            if (e.target.closest('button')) return;
            handleJump(item);
          }
        },
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-card-head' },
          el(doc, 'div', { className: 'ptmod-annotations-badges' }, ...metaBadges),
          el(doc, 'span', { className: 'ptmod-annotations-time', text: formatShortTime(item.createdAt), title: msg.sort.createdAt })
        ),
        excerpt ? el(doc, 'blockquote', { className: 'ptmod-annotations-quote', text: excerpt }) : null,
        item.note?.trim() ? el(doc, 'p', { className: 'ptmod-annotations-note', text: item.note }) : null,
        item.tags?.length
          ? el(
              doc,
              'div',
              { className: 'ptmod-annotations-tags' },
              ...item.tags.map(tag => el(doc, 'span', { className: 'ptmod-annotations-tag', text: `#${tag}` }))
            )
          : null,
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-card-actions' },
          el(doc, 'button', {
            type: 'button',
            className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
            text: msg.actions?.edit,
            disabled: readOnly,
            onClick: () => {
              state.editingId = item.id;
              state.editingDraft = {
                color: item.color,
                note: item.note || '',
                tags: [...(item.tags || [])],
                dirty: false
              };
              render();
            }
          }),
          el(doc, 'button', {
            type: 'button',
            className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
            text: msg.actions?.copy,
            onClick: () => copyToClipboard(item.note?.trim() ? `${excerpt}\n\n${item.note.trim()}` : excerpt)
          }),
          el(doc, 'button', {
            type: 'button',
            className: 'ptmod-annotations-btn ptmod-annotations-btn--ghost',
            text: msg.actions?.quoteToComposer,
            onClick: () => handleQuote(item)
          }),
          el(doc, 'button', {
            type: 'button',
            className: 'ptmod-annotations-btn ptmod-annotations-btn--danger',
            text: msg.actions?.delete,
            disabled: readOnly,
            onClick: () => handleDelete(item)
          })
        )
      );
    }

    let toastHost = null;
    function renderToast() {
      if (!toastHost) return;
      clearChildren(toastHost);
      if (!state.toast) return;
      const msg = t();
      toastHost.appendChild(
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-toast', role: 'status' },
          el(doc, 'span', { text: state.toast.text }),
          state.toast.undoId
            ? el(doc, 'button', {
                type: 'button',
                className: 'ptmod-annotations-btn ptmod-annotations-btn--primary',
                text: msg.actions?.undo,
                onClick: () => {
                  const id = state.toast.undoId;
                  state.toast = null;
                  renderToast();
                  handleUndo(id);
                }
              })
            : null
        )
      );
    }

    function render() {
      const msg = t();
      const activeWin = getActiveWindow();
      const allItems = state.snapshot.items || [];
      const currentCount = activeWin?.conversationId
        ? allItems.filter(i => i.conversationId === activeWin.conversationId && (!activeWin.scopeId || i.scopeId === activeWin.scopeId)).length
        : 0;
      const allTags = collectAllTags();

      clearChildren(container);

      // Drawer top navigation bar with clear Back-to-Overview button on the top-left
      if (onClose) {
        const backSvgNs = 'http://www.w3.org/2000/svg';
        const backSvg = doc.createElementNS(backSvgNs, 'svg');
        backSvg.setAttribute('width', '15');
        backSvg.setAttribute('height', '15');
        backSvg.setAttribute('viewBox', '0 0 24 24');
        backSvg.setAttribute('fill', 'none');
        backSvg.setAttribute('stroke', 'currentColor');
        backSvg.setAttribute('stroke-width', '2');
        backSvg.setAttribute('stroke-linecap', 'round');
        backSvg.setAttribute('stroke-linejoin', 'round');
        backSvg.setAttribute('aria-hidden', 'true');
        const backPath = doc.createElementNS(backSvgNs, 'path');
        backPath.setAttribute('d', 'M15 18l-6-6 6-6');
        backSvg.appendChild(backPath);

        container.appendChild(
          el(
            doc,
            'div',
            { className: 'ptmod-annotations-nav-bar' },
            el(
              doc,
              'button',
              {
                type: 'button',
                className: 'ptmod-annotations-back-btn',
                'aria-label': msg.actions?.backToOverview || 'Back',
                onClick: () => onClose()
              },
              backSvg,
              el(doc, 'span', { text: msg.actions?.backToOverview || 'Back' })
            ),
            el(
              doc,
              'div',
              { className: 'ptmod-annotations-header-actions' },
              el(doc, 'button', {
                type: 'button',
                className: `ptmod-annotations-btn ptmod-annotations-btn--ghost${state.showExportImport ? ' is-active' : ''}`,
                text: msg.actions?.exportMd,
                onClick: () => { state.showExportImport = !state.showExportImport; state.showSettings = false; render(); }
              }),
              el(doc, 'button', {
                type: 'button',
                className: `ptmod-annotations-btn ptmod-annotations-btn--ghost${state.showSettings ? ' is-active' : ''}`,
                text: msg.actions?.settings,
                onClick: () => { state.showSettings = !state.showSettings; state.showExportImport = false; render(); }
              })
            )
          )
        );
      }

      // Header (tabs + Aux-mode actions)
      container.appendChild(
        el(
          doc,
          'header',
          { className: 'ptmod-annotations-header' },
          el(
            doc,
            'div',
            { className: 'ptmod-annotations-tabs', role: 'tablist' },
            el(doc, 'button', {
              type: 'button',
              role: 'tab',
              'aria-selected': String(state.scopeTab === 'current'),
              className: `ptmod-annotations-tab${state.scopeTab === 'current' ? ' is-active' : ''}`,
              text: `${msg.currentSession} (${currentCount})`,
              onClick: () => { state.scopeTab = 'current'; render(); }
            }),
            el(doc, 'button', {
              type: 'button',
              role: 'tab',
              'aria-selected': String(state.scopeTab === 'all'),
              className: `ptmod-annotations-tab${state.scopeTab === 'all' ? ' is-active' : ''}`,
              text: `${msg.allSessions} (${allItems.length})`,
              onClick: () => { state.scopeTab = 'all'; render(); }
            })
          ),
          !onClose
            ? el(
                doc,
                'div',
                { className: 'ptmod-annotations-header-actions' },
                el(doc, 'button', {
                  type: 'button',
                  className: `ptmod-annotations-btn ptmod-annotations-btn--ghost${state.showExportImport ? ' is-active' : ''}`,
                  text: msg.actions?.exportMd,
                  onClick: () => { state.showExportImport = !state.showExportImport; state.showSettings = false; render(); }
                }),
                el(doc, 'button', {
                  type: 'button',
                  className: `ptmod-annotations-btn ptmod-annotations-btn--ghost${state.showSettings ? ' is-active' : ''}`,
                  text: msg.actions?.settings,
                  onClick: () => { state.showSettings = !state.showSettings; state.showExportImport = false; render(); }
                })
              )
            : null
        )
      );

      const banner = renderStatusBanner();
      if (banner) container.appendChild(banner);
      const winSel = renderWindowSelector();
      if (winSel) container.appendChild(winSel);
      const settingsPane = renderSettingsPane();
      if (settingsPane) container.appendChild(settingsPane);
      const expPane = renderExportImportPane();
      if (expPane) container.appendChild(expPane);

      // Search & Filters
      const searchInput = el(doc, 'input', {
        type: 'search',
        className: 'ptmod-annotations-input',
        placeholder: msg.searchPlaceholder,
        value: state.search,
        onInput: e => {
          state.search = e.target.value;
          renderListOnly();
        }
      });

      const filterBar = el(
        doc,
        'div',
        { className: 'ptmod-annotations-filters' },
        searchInput,
        renderSortControls(),
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-filter-row' },
          el(doc, 'button', {
            type: 'button',
            className: `ptmod-annotations-chip${!state.colorFilter ? ' is-active' : ''}`,
            text: msg.allColors,
            onClick: () => { state.colorFilter = ''; render(); }
          }),
          ...colorIds.map(c =>
            el(doc, 'button', {
              type: 'button',
              className: `ptmod-annotations-dot ptmod-annotations-dot--${c}${state.colorFilter === c ? ' is-active' : ''}`,
              'aria-label': msg.colors?.[c] || c,
              onClick: () => { state.colorFilter = state.colorFilter === c ? '' : c; render(); }
            })
          )
        ),
        el(
          doc,
          'div',
          { className: 'ptmod-annotations-filter-row' },
          ...[
            ['all', msg.allTypes],
            ['highlight-only', msg.typeHighlightOnly],
            ['with-note', msg.typeWithNote],
            ['bookmark', msg.typeBookmark],
            ['issues', msg.typeIssues]
          ].map(([id, label]) =>
            el(doc, 'button', {
              type: 'button',
              className: `ptmod-annotations-chip${state.typeFilter === id ? ' is-active' : ''}`,
              text: label,
              onClick: () => { state.typeFilter = id; render(); }
            })
          )
        ),
        allTags.length > 0
          ? el(
              doc,
              'div',
              { className: 'ptmod-annotations-filter-row' },
              el(doc, 'button', {
                type: 'button',
                className: `ptmod-annotations-chip${!state.tagFilter ? ' is-active' : ''}`,
                text: msg.allTags,
                onClick: () => { state.tagFilter = ''; render(); }
              }),
              ...allTags.slice(0, 12).map(tag =>
                el(doc, 'button', {
                  type: 'button',
                  className: `ptmod-annotations-chip${state.tagFilter === tag ? ' is-active' : ''}`,
                  text: `#${tag}`,
                  onClick: () => { state.tagFilter = state.tagFilter === tag ? '' : tag; render(); }
                })
              )
            )
          : null
      );
      container.appendChild(filterBar);

      const listEl = el(doc, 'div', { className: 'ptmod-annotations-list' });
      container.appendChild(listEl);

      toastHost = el(doc, 'div', { className: 'ptmod-annotations-toast-host' });
      container.appendChild(toastHost);
      renderToast();

      function renderListOnly() {
        clearChildren(listEl);
        const list = computeFilteredItems();
        if (!list.length) {
          let emptyText = msg.emptyFiltered;
          if (!state.search && !state.colorFilter && state.typeFilter === 'all' && !state.tagFilter) {
            if (state.scopeTab === 'current') {
              emptyText = activeWin?.conversationId ? msg.emptyCurrent : msg.noActiveConversation;
            } else {
              emptyText = msg.emptyAll;
            }
          }
          listEl.appendChild(el(doc, 'div', { className: 'ptmod-annotations-empty', text: emptyText }));
          return;
        }

        const direction = state.sortDirection === 'asc' ? 1 : -1;
        if (state.sortBy === 'createdAt') {
          // First occurrence also determines the order of groups in All Sessions.
          list.sort((a, b) => direction * compareAdded(a, b));
        }
        function sortConversation(items) {
          if (state.sortBy !== 'conversation') return;
          const { scopeId, conversationId } = items[0];
          const matches = w => w?.scopeId === scopeId && w.conversationId === conversationId;
          const win = matches(activeWin) ? activeWin : state.snapshot.windows.find(matches);
          const positions = win === activeWin ? state.snapshot.positions ?? win?.positions : win?.positions;
          items.sort((a, b) => direction * comparePosition(a, b, positions));
        }

        if (state.scopeTab === 'current') {
          sortConversation(list);
          for (const item of list) listEl.appendChild(renderCard(item));
          return;
        }

        // Group by (scopeId, conversationId)
        const convTitleMap = new Map(
          (state.snapshot.conversations || []).map(c => [`${c.scopeId}::${c.conversationId}`, c.title || c.conversationId])
        );
        const groups = new Map();
        for (const item of list) {
          const key = `${item.scopeId}::${item.conversationId}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(item);
        }

        for (const [key, items] of groups.entries()) {
          sortConversation(items);
          const collapsed = state.collapsedConvs.has(key);
          const title = convTitleMap.get(key) || items[0].conversationId;
          const scopePrefix = items[0].scopeId !== 'local' ? `[${items[0].scopeId}] ` : '';

          listEl.appendChild(
            el(
              doc,
              'section',
              { className: 'ptmod-annotations-group' },
              el(
                doc,
                'button',
                {
                  type: 'button',
                  className: 'ptmod-annotations-group-head',
                  onClick: () => {
                    if (collapsed) state.collapsedConvs.delete(key);
                    else state.collapsedConvs.add(key);
                    renderListOnly();
                  }
                },
                el(doc, 'span', { text: `${collapsed ? '▸' : '▾'} ${scopePrefix}${title}` }),
                el(doc, 'span', { className: 'ptmod-annotations-badge', text: String(items.length) })
              ),
              collapsed ? null : el(doc, 'div', { className: 'ptmod-annotations-group-body' }, ...items.map(renderCard))
            )
          );
        }
      }

      renderListOnly();
    }

    return {
      update(nextSnapshot) {
        if (nextSnapshot.revision !== undefined && nextSnapshot.revision < state.snapshot.revision) {
          // Guard against stale snapshot overwriting newer revision (P1-14)
          return;
        }
        const initialSettings = !state.snapshot.settings;
        state.snapshot = { ...state.snapshot, ...nextSnapshot };
        if (nextSnapshot.settings && (initialSettings || state.snapshot.storageMode === 'read-write')) {
          state.sortBy = nextSnapshot.settings.sortBy ?? 'createdAt';
          state.sortDirection = nextSnapshot.settings.sortDirection ?? 'desc';
        }
        // Do not blow away an active unsaved draft while user is typing
        if (state.editingId && state.editingDraft?.dirty) {
          const updatedItem = (state.snapshot.items || []).find(i => i.id === state.editingId);
          if (updatedItem && updatedItem.note !== state.editingDraft.note) {
            showToast(t().toasts?.saveConflict || 'Updated externally');
          }
          return;
        }
        render();
      },
      showToast,
      setScopeTab(tab) {
        state.scopeTab = tab === 'all' ? 'all' : 'current';
        render();
      },
      dispose() {
        if (state.toast?.timer) clearTimeout(state.toast.timer);
        clearChildren(root);
      }
    };
  }

  globalScope.__ptmodCreateAnnotationsPanel = createAnnotationsPanel;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createAnnotationsPanel };
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
